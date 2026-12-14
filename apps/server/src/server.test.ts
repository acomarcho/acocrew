import {
  AUTOMATIONS_PATH,
  COMMANDS_PATH,
  GITHUB_PATH,
  USAGE_PATH,
  HEALTH_PATH,
  LOGIN_PATH,
  LOGOUT_PATH,
  ME_PATH,
  MODELS,
  MODELS_PATH,
  PROXY_PATH,
  USERS_PATH,
  WS_PATH,
  type Answer,
  type Automation,
  type Channel,
  type ClientEvent,
  type HistoryPage,
  type Chat,
  type Command,
  type FolderList,
  type GithubAccount,
  type Item,
  type McpServer,
  type Me,
  type Model,
  type Person,
  type Places,
  type ProxySettings,
  type ServerEvent,
  type Status,
  type Temporary,
  type Thread,
} from '@acocrew/shared';
import type {
  McpSdkServerConfigWithInstance,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
  StopHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { eq } from 'drizzle-orm';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vite-plus/test';
import { WebSocket } from 'ws';
import { FIRST_ADMIN } from './auth.ts';
import { CHECK_MS } from './automations.ts';
import { CODEX_DEFAULT_MODEL, CodexTeardownError, createCodex, createCodexTurn, type CodexTurn } from './codex.ts';
import * as gitModule from './git.ts';
import { openDb, type Db } from './db.ts';
import { createProxy, PROXY_DEFAULTS } from './proxy.ts';
import type { QueryFn } from './runner.ts';
import { automations, channels, chats, events, seen, session as sessions, shares, threads } from './schema.ts';
import { createApp, startServer, type Deps } from './server.ts';
import { nextAt } from './translate.ts';

// A line of a recording (see fixtures/record.ts): a real message from Claude, or a marker for what the
// outside world did at that point.
type Ask = { toolName: string; input: Record<string, unknown>; toolUseID: string; suggestions?: never };
type Stop = { session_crons: StopHookInput['session_crons'] };
type Marker = { _user: true } | { _ask: Ask } | { _quiet: true } | { _crash: true } | { _stop: Stop };
type Line = SDKMessage | Marker;

const recording = (name: string): Line[] =>
  readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

// Turn 1 writes notes.txt, turn 2 reads two files.
const TWO_TURNS = recording('two-turns');
const SESSION = (TWO_TURNS[1] as SDKMessage).session_id;
// What Claude said when asked to name a thread that starts with "make notes".
const NAMING = recording('title');
const NAME = '📝 Create note-taking feature';

// Part of what a real Claude said it can run in a repository with skills of its own: three of the repository's
// skills (`broken` has a skill file with no header, `ship` is an old-style command file), one from the home
// folder that the repository also has under the same name (`concise-mode`), one from a plugin, and built-ins.
const COMMANDS = JSON.parse(readFileSync(new URL('./fixtures/commands.json', import.meta.url), 'utf8'));

// What a real Claude process said about its MCP servers once it had tried them all (`mcpServerStatus()`).
// Slack is marked failed here, as it is when a connector drops.
const MCP_STATUS: McpServer[] = JSON.parse(
  readFileSync(new URL('./fixtures/mcp-status.json', import.meta.url), 'utf8'),
);

// What a real CLIProxyAPI with OpenCode Go in it answered at `/v1/models?client_version=1`, cut down to the
// fields of each model that matter here, and the model ids in it, sorted. Its config names each model's levels.
const PROXY_LIST = readFileSync(new URL('./fixtures/proxy-models.json', import.meta.url), 'utf8');
const PROXY_MODELS: string[] = JSON.parse(PROXY_LIST)
  .models.map((model: { slug: string }) => model.slug)
  .sort();
const PROXY_KEY = 'test-proxy-key';
// A stand-in for the model proxy. Like the real one it lists its models only for the right key, and turns
// anything else down the way the real one does.
let proxyServer: Server;
// What the stand-in lists. A test can swap it, and it is put back before each test.
let proxyList = PROXY_LIST;
let proxyUrl: string;
const proxyAsked: string[] = [];
function startProxy() {
  proxyServer = createServer((req, res) => {
    proxyAsked.push(`${req.method} ${req.url}`);
    const listing = req.url === '/v1/models?client_version=1' && req.headers.authorization === `Bearer ${PROXY_KEY}`;
    res.writeHead(listing ? 200 : 401, { 'content-type': 'application/json' });
    res.end(listing ? proxyList : '{"error":"Invalid API key"}');
  });
  return new Promise<void>((resolve) =>
    proxyServer.listen(0, '127.0.0.1', () => {
      proxyUrl = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

// A stand-in for Claude that plays a recording back. Like the real thing it waits for a user message only
// where the recording had one, asks for permission where the recording did, and otherwise talks on its own.
// Asked to name a thread, it plays `naming` back instead.
function fakeClaude(script: Line[], naming: Line[] = []) {
  const calls: Parameters<QueryFn>[0]['options'][] = [];
  // Every time it was asked to name a thread.
  const named: Parameters<QueryFn>[0][] = [];
  const decisions: PermissionResult[] = [];
  // What each user message handed to Claude held.
  const said: SDKUserMessage['message']['content'][] = [];
  const holds: { before: (msg: SDKMessage) => boolean; released: Promise<void> }[] = [];
  const releases: (() => void)[] = [];
  // Set to make Claude fail the next time it is asked what it can run.
  let listing: Error | undefined;
  // MCP servers that are back up, so trying them again works. Every name Claude was asked to try again.
  const reachable = new Set<string>();
  const reconnected: string[] = [];
  // Set to make trying a server again take until it is let go, like a server that is slow to answer.
  let reconnecting: Promise<void> | undefined;
  // Set to make the next process a real one that winds down slowly (see `windDown`).
  let slow: { ms: number; file: string; last: string; exited: () => void } | undefined;
  // Real processes still running, and conversations started while one was.
  let alive = 0;
  let overlaps = 0;
  let closed = 0;
  let interrupted = 0;
  let abandoned = 0;
  let pos = 0;

  async function* name() {
    for (const line of naming) {
      if ('_crash' in line) throw new Error('Claude crashed');
      yield line as SDKMessage;
    }
  }

  const query: QueryFn = ({ prompt, options }) => {
    // Plain words instead of an open conversation: the one question the server asks is what to name a thread.
    if (typeof prompt === 'string') {
      named.push({ prompt, options });
      return Object.assign(name(), {
        close() {},
        async interrupt() {},
        supportedCommands: async () => [],
        mcpServerStatus: async () => [],
        async reconnectMcpServer() {},
      });
    }
    calls.push(options);
    // Each process reaches its MCP servers on its own. Like the real thing, trying a server again throws when it
    // still cannot be reached.
    const mcp = structuredClone(MCP_STATUS);
    if (alive) overlaps++;
    // Started the way the SDK starts Claude when the server gives its own way to.
    const spawning = slow;
    slow = undefined;
    const child =
      spawning &&
      options.spawnClaudeCodeProcess!({
        command: 'sh',
        // Like a real one, it ends once its input does, but only after writing one last entry.
        args: [
          '-c',
          'cat >/dev/null; sleep "$0"; printf "%s\\n" "$1" >> "$2"',
          `${spawning.ms / 1000}`,
          spawning.last,
          spawning.file,
        ],
        env: process.env,
        signal: new AbortController().signal,
      });
    if (child) {
      alive++;
      child.once('exit', () => {
        alive--;
        spawning.exited();
      });
    }
    const abort = new AbortController();
    const users = prompt[Symbol.asyncIterator]();
    let kill = () => {};
    const killed = new Promise<'killed'>((resolve) => (kill = () => resolve('killed')));

    let dead = false;
    async function* talk() {
      try {
        yield* play();
      } finally {
        // The reader walked away while the process was still alive. The real SDK kills the process then.
        if (!dead) abandoned++;
      }
    }
    async function* play() {
      for (;;) {
        const line = script[pos];
        // Nothing left to say: sit idle like a real process until it is closed.
        if (!line) return void (await killed);
        if ('_user' in line) {
          const next = await Promise.race([users.next(), killed]);
          if (next === 'killed') return;
          said.push(next.value.message.content);
        } else if ('_ask' in line) {
          const { toolName, input, toolUseID, suggestions } = line._ask;
          pos++;
          const context = { signal: abort.signal, suggestions, toolUseID, requestId: toolUseID };
          decisions.push((await options.canUseTool!(toolName, input, context))!);
          continue;
        } else if ('_crash' in line) {
          pos++;
          throw new Error('Claude crashed');
        } else if ('_stop' in line) {
          // Claude ends a turn by handing its Stop hooks what it still has scheduled.
          const hook = { ...line._stop, hook_event_name: 'Stop' as const, stop_hook_active: false };
          const stops = options.hooks?.Stop ?? [];
          for (const callback of stops.flatMap((matcher) => matcher.hooks)) {
            await callback({ ...hook, session_id: '', transcript_path: '', cwd: '' }, undefined, {
              signal: abort.signal,
            });
          }
        } else if ('_quiet' in line) {
          await new Promise((resolve) => setImmediate(resolve));
        } else {
          const hold = holds.findIndex((h) => h.before(line));
          if (hold >= 0 && (await Promise.race([holds.splice(hold, 1)[0].released, killed])) === 'killed') return;
          pos++;
          yield line;
          continue;
        }
        pos++;
      }
    }

    return Object.assign(talk(), {
      // Like the real thing, an interrupt makes Claude wrap up: whatever it was holding back comes out.
      async interrupt() {
        interrupted++;
        for (const release of releases) release();
        await new Promise((resolve) => setImmediate(resolve));
      },
      close() {
        closed++;
        dead = true;
        abort.abort();
        kill();
        // The SDK ends the process's input and does not wait for it to exit.
        child?.stdin.end();
        // A killed process never finishes its turn. The next one starts at the next user message.
        while (script[pos] && !('_user' in script[pos])) pos++;
      },
      async supportedCommands() {
        const failure = listing;
        listing = undefined;
        if (failure) throw failure;
        return COMMANDS;
      },
      async mcpServerStatus() {
        if (dead) throw new Error('Query closed');
        return structuredClone(mcp);
      },
      async reconnectMcpServer(name: string) {
        reconnected.push(name);
        await reconnecting;
        const server = mcp.find((s) => s.name === name);
        if (!server) throw new Error(`Server not found: ${name}`);
        if (!reachable.has(name)) throw new Error(server.error);
        Object.assign(server, { status: 'connected', error: undefined });
      },
    });
  };

  // Stops Claude just before the first message that matches, until the returned function is called.
  const pause = (before: (msg: SDKMessage) => boolean) => {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    holds.push({ before, released });
    releases.push(release);
    return release;
  };
  return {
    query,
    calls,
    named,
    decisions,
    said,
    pause,
    failListing: () => void (listing = new Error('Claude is not logged in')),
    reachable,
    reconnected,
    holdReconnect() {
      let release = () => {};
      reconnecting = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    // The next process keeps running for `ms` after it is closed, then writes `last` to the end of `file` (its
    // conversation) and exits. Settles once it has.
    windDown: (ms: number, file: string, last: string) =>
      new Promise<void>((exited) => (slow = { ms, file, last, exited })),
    // How many conversations were started while an earlier process was still running.
    overlaps: () => overlaps,
    closed: () => closed,
    interrupted: () => interrupted,
    abandoned: () => abandoned,
  };
}

const workDir = join(homedir(), 'acocrew-work');
mkdirSync(workDir, { recursive: true });
const home = mkdtempSync(join(workDir, 'test-home-'));
mkdirSync(join(home, 'code', 'notes'), { recursive: true });
mkdirSync(join(home, '.secret'));
symlinkSync('/etc', join(home, 'way-out'));
const images = join(home, '.acocrew', 'attachments');
const worktrees = join(home, '.acocrew', 'worktrees');
// A stand-in for the GitHub CLI, run as a real program (see fixtures/gh.js). It keeps who is logged in in
// `hosts.json` in this folder. The real one is told where its files are the same way, so no test can touch
// the GitHub logins of the machine it runs on.
const GH = fileURLToPath(new URL('./fixtures/gh.js', import.meta.url));
process.env.GH_CONFIG_DIR = join(home, '.gh');
mkdirSync(process.env.GH_CONFIG_DIR);
const githubLogins = join(process.env.GH_CONFIG_DIR, 'hosts.json');
// Claude Code's own files (its conversations) are looked for in this folder too, so no test touches the real ones.
process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
// What a real `gh auth status --json hosts` printed with two accounts logged in (names changed).
const TWO_ACCOUNTS = fileURLToPath(new URL('./fixtures/gh-status.json', import.meta.url));
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const me = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
const commit = (dir: string, file: string, words: string) => {
  writeFileSync(join(dir, file), words);
  git(dir, 'add', '.');
  git(dir, ...me, 'commit', '--quiet', '-m', words.trim());
  return git(dir, 'rev-parse', 'HEAD');
};
// A repository with one commit on `main`.
function makeRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '--initial-branch=main');
  commit(dir, 'post.md', 'hello\n');
  return dir;
}
// `shop` has no remote. `blog` was cloned from `hub`, the way a repository on GitHub is.
const shop = makeRepo(join(home, 'code', 'shop'));
const hub = makeRepo(join(home, '.remotes', 'blog'));
const blog = join(home, 'code', 'blog');
git(home, 'clone', '--quiet', hub, blog);
// A second copy of the same remote repository. Only one test starts threads in it.
const journal = join(home, 'code', 'journal');
git(home, 'clone', '--quiet', hub, journal);
afterAll(() => rmSync(home, { recursive: true }));

let db: Db;
let claude: ReturnType<typeof fakeClaude>;
let server: Awaited<ReturnType<typeof startServer>>;
let sockets: WebSocket[];
// The program the server runs as the GitHub CLI.
let gh = GH;

// Starts (or restarts) the server with a Claude that plays `script`.
async function serve(script: Line[], naming?: Line[], codex: Pick<Deps, 'codex'> = {}) {
  await server?.close();
  claude = fakeClaude(script, naming);
  server = await startServer(0, { db, query: claude.query, home, images, worktrees, secret: 'test', gh, ...codex }); // 0 = any free port
}

// The login cookie of whoever the test is acting as. Every request and every tab sends it, like a browser.
let cookie: string;
// What the first admin changes their password to.
const PASSWORD = 'correct horse';
const DAY = 24 * 60 * 60_000;

// Most tests are about what happens once someone is in. So each one starts from a copy of a database in which
// the first admin has logged in and picked a password, and acts as that admin. Getting there takes a real
// first start and a real login, done once (hashing passwords is slow on purpose).
let fresh: Buffer;
let adminCookie: string;
// The admin has also pointed the machine at the stand-in model proxy, so no test reaches a real one.
beforeAll(async () => {
  db = openDb(':memory:');
  await startProxy();
  await serve(TWO_TURNS);
  cookie = adminCookie = await logIn(FIRST_ADMIN.username, FIRST_ADMIN.password);
  await post(`${ME_PATH}/password`, { currentPassword: FIRST_ADMIN.password, newPassword: PASSWORD });
  await post(PROXY_PATH, { url: proxyUrl, background: PROXY_DEFAULTS.background, key: PROXY_KEY });
  fresh = db.$client.serialize();
});
afterAll(() => void proxyServer.close());

beforeEach(async () => {
  proxyList = PROXY_LIST;
  db = openDb(fresh);
  sockets = [];
  cookie = adminCookie;
  gh = GH;
  copyFileSync(TWO_ACCOUNTS, githubLogins);
  await serve(TWO_TURNS);
});
afterEach(() => {
  vi.useRealTimers();
  for (const socket of sockets) socket.close();
  server.close();
});

const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
// What a browser adds to every request from our own pages: where the page came from, and the login cookie.
const browser = () => ({ origin: url(''), cookie, 'content-type': 'application/json' });
const ask = (path: string, init: RequestInit = {}) =>
  fetch(url(path), { ...init, headers: { ...browser(), ...init.headers } });
const post = (path: string, body?: unknown) => ask(path, { method: 'POST', body: JSON.stringify(body) });

// Fills in the login form. Gives back the cookie the browser would keep, or nothing when the login failed.
async function logIn(username: string, password: string) {
  const res = await post(LOGIN_PATH, { username, password });
  return res.headers
    .getSetCookie()
    .map((line) => line.split(';')[0])
    .join('; ');
}

// What one item looks like on screen, as a short line of text.
function line(item: Item): string {
  if (item.kind === 'todos') return `todos: ${item.todos.map((t) => `${t.subject}=${t.status}`).join(', ')}`;
  if (item.kind !== 'tool') return `${item.kind}: ${item.text}`;
  if (item.ask === 'pending' && !item.done) return `${item.name} asking`;
  return `${item.name} ${item.failed ? 'failed' : item.done ? 'done' : 'running'}`;
}

// A browser tab: remembers every event and can wait for one.
async function connect() {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}${WS_PATH}`, { headers: { cookie } });
  sockets.push(socket);
  const events: ServerEvent[] = [];
  let check = () => {};
  // How far each kind of event has been waited for.
  const read: Record<string, number> = {};
  socket.on('message', (data) => {
    events.push(JSON.parse(String(data)));
    check();
  });
  type Of<K> = Extract<ServerEvent, { type: K }>;
  // Waits for the next event of this type that has not been waited for before.
  const until = <K extends ServerEvent['type']>(type: K, match: (event: Of<K>) => boolean = () => true) =>
    new Promise<Of<K>>((resolve) => {
      check = () => {
        const at = events.findIndex((e, i) => i >= (read[type] ?? 0) && e.type === type && match(e as Of<K>));
        if (at < 0) return;
        read[type] = at + 1;
        check = () => {};
        resolve(events[at] as Of<K>);
      };
      check();
    });
  const hello = await until('hello');

  function items(threadId: string) {
    let list: Item[] = [];
    for (const e of events) {
      if (e.type === 'items' && e.threadId === threadId) list = e.items;
      if (e.type === 'item' && e.threadId === threadId) {
        const { item } = e;
        list = list.some((i) => i.id === item.id) ? list.map((i) => (i.id === item.id ? item : i)) : [...list, item];
      }
      if (e.type === 'delta' && e.threadId === threadId) {
        list = list.map((i) => (i.id === e.itemId && i.kind === 'message' ? { ...i, text: i.text + e.text } : i));
      }
    }
    return list;
  }

  return {
    events,
    hello,
    until,
    // Settles once the server has cut this tab off.
    closed: new Promise<void>((resolve) => socket.once('close', () => resolve())),
    items,
    send: (event: ClientEvent) => socket.send(JSON.stringify(event)),
    // Opens a thread and waits for everything in it so far.
    async open(threadId: string, from?: number) {
      socket.send(JSON.stringify({ type: 'open', threadId, from }));
      await until('items', (e) => e.threadId === threadId);
    },
    // Waits until the thread next reports this status.
    status: async (threadId: string, status: Status) =>
      (await until('thread', (e) => e.thread.id === threadId && e.thread.status === status)).thread,
    // What the screen would show: replays the events the way the web app does. What a subagent did is
    // listed under its card, indented.
    screen(threadId: string) {
      const all = items(threadId);
      const under = (parent?: string, indent = ''): string[] =>
        all.filter((i) => i.parent === parent).flatMap((i) => [indent + line(i), ...under(i.id, `${indent}  `)]);
      return under();
    },
    // Waits until the screen looks right, however it got there.
    shows(threadId: string, right: (screen: string[]) => boolean) {
      return new Promise<void>((resolve) => {
        const look = () => right(this.screen(threadId)) && resolve();
        socket.on('message', look);
        look();
      });
    },
    tool: (threadId: string, name: string) =>
      items(threadId).find((i) => i.kind === 'tool' && i.name === name) as Extract<Item, { kind: 'tool' }>,
  };
}

// What a page gets when it opens the socket: the refusal's status, or 'open'.
const socketFrom = (headers: Record<string, string> = {}) => {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}${WS_PATH}`, { headers: { cookie, ...headers } });
  return new Promise((resolve) => {
    socket.once('unexpected-response', (_, res) => resolve(res.statusCode));
    socket.once('open', () => {
      socket.close();
      resolve('open');
    });
  });
};

// What a message is sent with. A thread or an automation started with these is private.
const HAIKU = {
  model: 'claude-haiku-4-5-20251001',
  effort: 'low',
  context: '1m',
  fast: false,
  access: 'full',
  visibility: 'private',
};
const OPUS = { ...HAIKU, model: 'claude-opus-5-5', effort: 'high' };
// A thread is private unless it is started as one for everyone.
const PUBLIC = { ...HAIKU, visibility: 'public' };

async function addChannel(path = shop) {
  const res = await post('/api/channels', { path });
  return (await res.json()) as Channel;
}

// Works in the current checkout unless `settings` says otherwise.
async function startThread(text: string, settings: object = HAIKU) {
  const channel = await addChannel();
  const res = await post('/api/threads', { channelId: channel.id, text, path: channel.path, ...settings });
  return (await res.json()) as Thread;
}

const say = (thread: Thread, text: string, settings: object = HAIKU) =>
  post(`/api/threads/${thread.id}/messages`, { text, ...settings });
const answer = (thread: Thread, body: Answer) => post(`/api/threads/${thread.id}/answers`, body);

// A tab that has the new thread open before Claude says anything.
async function watch(script: Line[], text: string, settings = HAIKU) {
  await serve(script);
  const release = claude.pause((msg) => msg.type === 'system');
  const tab = await connect();
  const thread = await startThread(text, settings);
  await tab.open(thread.id);
  release();
  return { tab, thread };
}

// Moments to stop Claude at.
const midBubble = (msg: SDKMessage) =>
  msg.type === 'stream_event' &&
  msg.event.type === 'content_block_delta' &&
  'text' in msg.event.delta &&
  msg.event.delta.text === ' created';
const bubbleEnd = (msg: SDKMessage) => msg.type === 'assistant' && msg.message.content[0].type === 'text';
const toolResult = (msg: SDKMessage) => msg.type === 'user';
const taskOver = (msg: SDKMessage) => msg.type === 'system' && msg.subtype === 'task_notification';
const tasksOver = (msg: SDKMessage) =>
  msg.type === 'system' && msg.subtype === 'background_tasks_changed' && !msg.tasks.length;

const TURN_1 = [
  'message: make notes',
  'Write done',
  'message: Done — notes.txt is created with the line "hello from acocrew".',
];

test('health check answers ok', async () => {
  const res = await ask(HEALTH_PATH);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

test('unknown paths are 404', async () => {
  expect((await ask('/nope')).status).toBe(404);
});

test('with the built web app, one server gives out the app, its files and the api', async () => {
  const web = mkdtempSync(join(workDir, 'test-web-'));
  onTestFinished(() => rmSync(web, { recursive: true }));
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'index.html'), '<html>the app</html>');
  writeFileSync(join(web, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(web, 'manifest.webmanifest'), '{}');
  server.close();
  server = await startServer(0, { db, query: claude.query, home, images, worktrees, secret: 'test', web });

  // Any screen's address gets the app, which then shows that screen.
  for (const path of ['/', '/c/some-channel/t/some-thread']) {
    expect(await (await ask(path)).text(), path).toBe('<html>the app</html>');
  }
  expect(await (await ask('/assets/app.js')).text()).toBe('console.log(1)');
  expect(await (await ask(HEALTH_PATH)).json()).toEqual({ ok: true });
  expect((await ask('/api/nope')).status).toBe(404);

  // Files outside assets/ keep their names across builds, so the browser must check before reusing them.
  // Otherwise a phone can keep the old app after an update. Files in assets/ get a new name each build.
  for (const path of ['/', '/c/some-channel/t/some-thread', '/manifest.webmanifest']) {
    expect((await ask(path)).headers.get('cache-control'), path).toBe('no-cache');
  }
  expect((await ask('/assets/app.js')).headers.get('cache-control')).toBeNull();
});

test('folders: lists visible folders and marks git repositories', async () => {
  const top = await (await ask('/api/folders')).json();
  expect(top).toEqual({
    path: home,
    parent: null,
    folders: [{ name: 'code', path: join(home, 'code'), isRepo: false }],
  });

  const res = await ask(`/api/folders?path=${encodeURIComponent(join(home, 'code'))}`);
  const code = (await res.json()) as FolderList;
  expect(code.parent).toBe(home);
  expect(code.folders.map((f) => [f.name, f.isRepo])).toEqual([
    ['blog', true],
    ['journal', true],
    ['notes', false],
    ['shop', true],
  ]);
});

test('folders: nothing outside the home folder can be listed', async () => {
  for (const path of ['/etc', join(home, '..'), join(home, 'way-out'), join(home, 'missing')]) {
    const res = await ask(`/api/folders?path=${encodeURIComponent(path)}`);
    expect(res.status, path).toBe(404);
  }
});

test('add repository: only a git repository inside home becomes a channel, once', async () => {
  for (const path of [join(home, 'code', 'notes'), '/etc', join(home, 'way-out'), undefined]) {
    expect((await post('/api/channels', { path })).status, String(path)).toBe(400);
  }
  const tab = await connect();
  const channel = await addChannel();
  expect(channel).toEqual({ id: channel.id, name: 'shop', path: join(home, 'code', 'shop') });
  expect(await tab.until('channel')).toEqual({ type: 'channel', channel });
  expect(await addChannel()).toEqual(channel);
  expect((await connect()).hello.channels).toEqual([channel]);
});

test('repositories can be put in a new order, which every device gets and keeps, and a new one goes last', async () => {
  const [a, b] = [await addChannel(shop), await addChannel(blog)];
  const tab = await connect();
  expect(tab.hello.channels).toEqual([a, b]);

  expect((await post('/api/channels/order', { ids: [b.id, a.id] })).status).toBe(200);
  expect(await tab.until('order')).toEqual({ type: 'order', ids: [b.id, a.id] });
  expect((await connect()).hello.channels).toEqual([b, a]);

  const c = await addChannel(journal);
  expect((await connect()).hello.channels).toEqual([b, a, c]);

  // Only the full list of repositories, each one once, is an order.
  for (const ids of [
    [a.id, b.id],
    [a.id, b.id, c.id, c.id],
    [a.id, b.id, 'nope'],
    [a.id, b.id, 7],
    'nope',
    undefined,
  ]) {
    expect((await post('/api/channels/order', { ids })).status, JSON.stringify(ids)).toBe(400);
  }
  expect((await connect()).hello.channels).toEqual([b, a, c]);
});

test('a thread runs Claude in the repo folder and streams two turns through one process', async () => {
  const { tab, thread } = await watch(TWO_TURNS, 'make notes\nplease');
  expect(thread).toMatchObject({ title: 'make notes', status: 'working', tasks: [], path: null, ...HAIKU });

  await tab.status(thread.id, 'done');
  expect(tab.screen(thread.id)).toEqual(['message: make notes\nplease', ...TURN_1.slice(1)]);
  // The answer arrived in pieces before it arrived whole.
  expect(tab.events.filter((e) => e.type === 'delta').length).toBeGreaterThan(5);

  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  const screen = tab.screen(thread.id);
  expect(screen.slice(3, 6)).toEqual(['message: what is in them?', 'Read done', 'Read done']);
  expect(screen).toHaveLength(7);

  expect(claude.calls).toHaveLength(1);
  expect(claude.calls[0]).toMatchObject({ cwd: join(home, 'code', 'shop'), resume: undefined, model: HAIKU.model });

  // A tab that opens the thread later sees the same thing, from the database.
  const late = await connect();
  expect(late.hello.threads).toMatchObject([{ id: thread.id, status: 'done' }]);
  await late.open(thread.id);
  expect(late.screen(thread.id)).toEqual(screen);
});

test("a thread says how full Claude's context window is after every call, and that is not news", async () => {
  const { tab, thread } = await watch(TWO_TURNS, 'make notes');
  expect(thread.contextUsed).toBeNull();
  const working = await tab.until('thread', (e) => e.thread.since !== null);
  // The first call ends with Claude asking for a tool, in the middle of the turn.
  const first = await tab.until('thread', (e) => e.thread.contextUsed !== null);
  expect(first.thread).toMatchObject({ id: thread.id, status: 'working', contextUsed: 16531 });
  // The thread keeps its place in the list, and stays seen for whoever saw it.
  expect(first.thread.updatedAt).toBe(working.thread.updatedAt);
  expect((await tab.status(thread.id, 'done')).contextUsed).toBe(17622);

  // It is what the last call took, not everything the turn's calls took together (that would be 35948).
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  expect((await tab.status(thread.id, 'done')).contextUsed).toBe(18122);
  // It is kept, so a tab that opens later, or after a restart, knows it too.
  await serve(TWO_TURNS);
  expect((await connect()).hello.threads).toMatchObject([{ id: thread.id, contextUsed: 18122 }]);
});

test('when Claude summarizes the conversation, the thread says from what size to what size', async () => {
  const { tab, thread } = await watch(recording('compact'), 'what are these files?');
  expect((await tab.status(thread.id, 'done')).contextUsed).toBe(18813);

  await say(thread, '/compact');
  await tab.status(thread.id, 'working');
  expect((await tab.status(thread.id, 'done')).contextUsed).toBe(2470);
  expect(tab.screen(thread.id).at(-1)).toBe(
    'notice: Claude summarized the earlier conversation. Context went from 19K to 2.5K.',
  );

  // Claude's count after a summary leaves out its instructions and tools. Its next call counts them again.
  await say(thread, 'what did we look at?');
  await tab.status(thread.id, 'working');
  expect((await tab.status(thread.id, 'done')).contextUsed).toBe(17070);
});

test('a new thread starts out named after its first line, then gets a name from Claude on every device', async () => {
  await serve(TWO_TURNS, NAMING);
  const release = claude.pause((msg) => msg.type === 'system');
  const tab = await connect();
  // The thread is there before the name is: nothing waits for it.
  const thread = await startThread('make notes\nplease');
  expect(thread.title).toBe('make notes');
  const working = await tab.until('thread', (e) => e.thread.since !== null);
  const named = await tab.until('thread', (e) => e.thread.title === NAME);
  expect(named.thread).toMatchObject({ id: thread.id, channelId: thread.channelId });
  // Getting a name is not news: the thread keeps its place in the list, and stays seen for whoever saw it.
  expect(named.thread.updatedAt).toBe(working.thread.updatedAt);
  release();

  // Claude got the first message and nothing to act with, on the small model whatever the thread runs on.
  expect(claude.named).toHaveLength(1);
  expect(claude.named[0].prompt).toContain('make notes\nplease');
  expect(claude.named[0].options).toMatchObject({ model: HAIKU.model, tools: [], settingSources: [] });

  // The name is given once. A reply does not ask again, and the name stays through the rest of the thread.
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  expect((await tab.status(thread.id, 'done')).title).toBe(NAME);
  expect(claude.named).toHaveLength(1);
  expect((await connect()).hello.threads).toMatchObject([{ id: thread.id, title: NAME }]);
});

test('a thread on a bigger model is still named by the small one, and the thread itself still runs on the big one', async () => {
  await serve(TWO_TURNS, NAMING);
  const tab = await connect();
  const thread = await startThread('make notes', OPUS);
  await tab.until('thread', (e) => e.thread.title === NAME);
  expect(claude.named[0].options.model).toBe(HAIKU.model);
  expect(claude.calls[0].model).toBe('claude-opus-5-5[1m]');
  expect((await tab.status(thread.id, 'done')).model).toBe(OPUS.model);
});

// Ways naming goes wrong: the process dies, it ends without an answer, or its answer is not a name.
const RESULT = NAMING.at(-1) as Extract<SDKMessage, { subtype: 'success' }>;
test.each([
  ['crashes', [NAMING[0], { _crash: true }]],
  ['says nothing', NAMING.slice(0, 1)],
  ['answers with an error', [{ ...RESULT, is_error: true, result: 'API Error: 529 Overloaded' }]],
  ['answers with nothing', [{ ...RESULT, result: '  ' }]],
  // What the real Claude once said when the first message was just "hi".
  [
    'talks back',
    [{ ...RESULT, result: 'I need more context to name this thread. The message "hi" is just a greeting.' }],
  ],
] as [string, Line[]][])('when naming a thread %s, the first line stays as its name', async (_, naming) => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  await serve(TWO_TURNS, naming);
  const tab = await connect();
  const thread = await startThread('make notes');
  expect((await tab.status(thread.id, 'done')).title).toBe('make notes');
  expect(claude.named).toHaveLength(1);
  // The thread itself is not bothered: no error in it, and it does not ask for attention.
  const late = await connect();
  expect(late.hello.threads).toMatchObject([{ title: 'make notes', status: 'done' }]);
  await late.open(thread.id);
  expect(late.screen(thread.id)).toEqual(TURN_1);
});

test('a long name from Claude is cut to one short line', async () => {
  const long = `🧪 ${'word '.repeat(40)}\nand a second line`;
  await serve(TWO_TURNS, [{ ...RESULT, result: long }]);
  const tab = await connect();
  const thread = await startThread('make notes');
  const named = await tab.until('thread', (e) => e.thread.id === thread.id && e.thread.title.startsWith('🧪'));
  expect(named.thread.title).toBe(long.slice(0, 70));
});

test('a thread started in a new worktree runs Claude there, on its own branch, and replies stay there', async () => {
  const tab = await connect();
  const channel = await addChannel(blog);
  const res = await post('/api/threads', { channelId: channel.id, text: 'make notes', from: 'main', ...HAIKU });
  const thread = (await res.json()) as Thread;
  const short = thread.id.slice(0, 8);
  expect(thread.path).toBe(join(worktrees, 'blog', short));

  // The new folder is a second working copy of the repository, on a new branch from the commit it was on.
  expect(git(thread.path!, 'branch', '--show-current')).toBe(`acocrew/${short}`);
  expect(git(thread.path!, 'rev-parse', 'HEAD')).toBe(git(blog, 'rev-parse', 'HEAD'));
  expect(readFileSync(join(thread.path!, 'post.md'), 'utf8')).toBe('hello\n');
  expect(git(blog, 'branch', '--show-current')).toBe('main');

  // A reply that needs a new Claude process starts it in the same folder.
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', OPUS);
  await tab.status(thread.id, 'done');
  expect(claude.calls.map((call) => call.cwd)).toEqual([thread.path, thread.path]);
  expect((await connect()).hello.threads).toMatchObject([{ id: thread.id, path: thread.path }]);

  // A follow up thread works in the same worktree. So can one right in the repository folder. Neither makes a
  // new worktree.
  const before = git(blog, 'worktree', 'list');
  const again = await post('/api/threads', { channelId: channel.id, text: 'make notes', path: thread.path, ...HAIKU });
  expect(await again.json()).toMatchObject({ path: thread.path, branch: `acocrew/${short}` });
  const inRepo = await post('/api/threads', { channelId: channel.id, text: 'make notes', path: blog, ...HAIKU });
  expect(await inRepo.json()).toMatchObject({ path: null, branch: 'main' });
  expect(claude.calls.slice(2).map((call) => call.cwd)).toEqual([thread.path, blog]);
  expect(git(blog, 'worktree', 'list')).toBe(before);
});

const places = async (channel: Channel) => (await (await ask(`/api/channels/${channel.id}/places`)).json()) as Places;

test('a new worktree starts from the newest commit of the remote main branch unless another branch is picked', async () => {
  const channel = await addChannel(journal);
  // The start screen offers the remote's main branch first, and every working copy that exists.
  expect(await places(channel)).toMatchObject({
    branches: [
      { name: 'origin/main', remote: 'origin' },
      { name: 'main', remote: null },
    ],
    worktrees: [{ path: journal, branch: 'main' }],
  });

  // Someone else pushes after our copy was made. The new worktree still gets their commit.
  const pushed = commit(hub, 'post.md', 'hello again\n');
  const tab = await connect();
  const res = await post('/api/threads', {
    channelId: channel.id,
    draftId: 'notes',
    text: 'make notes',
    from: 'origin/main',
    ...HAIKU,
  });
  const thread = (await res.json()) as Thread;
  const branch = `acocrew/${thread.id.slice(0, 8)}`;
  expect(thread.branch).toBe(branch);
  await tab.until('thread', (e) => e.thread.id === thread.id);
  expect(tab.events.filter((event) => event.type === 'setup')).toEqual([
    { type: 'setup', draftId: 'notes', stage: 'fetch' },
    { type: 'setup', draftId: 'notes', stage: 'worktree' },
  ]);
  expect(git(thread.path!, 'rev-parse', 'HEAD')).toBe(pushed);
  // A push from the new branch does not aim at the branch it started from.
  expect(git(journal, 'config', '--get-regexp', '^branch\\.').split('\n')).toEqual([
    'branch.main.remote origin',
    'branch.main.merge refs/heads/main',
  ]);

  // The local main branch was not moved, and a worktree from it starts from where it is.
  const local = await post('/api/threads', { channelId: channel.id, text: 'make notes', from: 'main', ...HAIKU });
  const { path } = (await local.json()) as Thread;
  expect(git(path!, 'rev-parse', 'HEAD')).toBe(git(journal, 'rev-parse', 'main'));
  expect(git(path!, 'rev-parse', 'HEAD')).not.toBe(pushed);
  // A branch on the remote with a name git could take for an option is fetched like any other.
  git(hub, 'update-ref', 'refs/heads/-odd', pushed);
  git(journal, 'fetch', '--quiet');
  const odd = await post('/api/threads', { channelId: channel.id, text: 'make notes', from: 'origin/-odd', ...HAIKU });
  expect(git(((await odd.json()) as Thread).path!, 'rev-parse', 'HEAD')).toBe(pushed);

  const copies = (await places(channel)).worktrees;
  expect(copies[0]).toEqual({ path: journal, branch: 'main' });
  expect(copies.slice(1)).toEqual(
    expect.arrayContaining([{ path: thread.path, branch }, expect.objectContaining({ path })]),
  );
});

test('with no remote, a new worktree starts from the branch the repository folder is on', async () => {
  const channel = await addChannel();
  git(shop, 'checkout', '--quiet', '-b', 'draft');
  try {
    expect((await places(channel)).branches[0]).toEqual({ name: 'draft', remote: null });
  } finally {
    git(shop, 'checkout', '--quiet', 'main');
    git(shop, 'branch', '-D', 'draft');
  }
});

test('a worktree on no branch is offered without one, and a worktree whose folder is gone is not offered', async () => {
  const channel = await addChannel();
  const [loose, gone] = [join(home, '.copies', 'loose'), join(home, '.copies', 'gone')];
  git(shop, 'worktree', 'add', '--quiet', '--detach', loose);
  git(shop, 'worktree', 'add', '--quiet', '-b', 'gone', gone);
  rmSync(gone, { recursive: true });
  expect((await places(channel)).worktrees).toEqual([
    { path: shop, branch: 'main' },
    { path: loose, branch: null },
  ]);
});

test('the thread shows the branch Claude left its folder on, also for threads from before branches were kept', async () => {
  await serve(TWO_TURNS);
  const release = claude.pause(bubbleEnd);
  const tab = await connect();
  const channel = await addChannel(blog);
  const res = await post('/api/threads', { channelId: channel.id, text: 'make notes', from: 'main', ...HAIKU });
  const thread = (await res.json()) as Thread;
  // What Claude would do in the middle of its turn.
  git(thread.path!, 'checkout', '--quiet', '-b', 'notes');
  release();
  await tab.status(thread.id, 'done');
  await tab.until('thread', (e) => e.thread.id === thread.id && e.thread.branch === 'notes');

  // Finding the branch out again is not something that happened in the thread, so its time stays.
  const { updatedAt } = db.update(threads).set({ branch: null }).returning().get();
  await serve(TWO_TURNS);
  const later = await connect();
  // The branch is read while the server starts, so a tab that connects late is told right at the start.
  const onNotes = (t: Thread) => t.id === thread.id && t.branch === 'notes';
  const found = later.hello.threads.find(onNotes) ?? (await later.until('thread', (e) => onNotes(e.thread))).thread;
  expect(found.updatedAt).toBe(updatedAt);
});

test('when git cannot make the worktree, no thread is started and the reason comes back', async () => {
  const channel = await addChannel(blog);
  git(blog, 'remote', 'set-url', 'origin', join(home, 'missing'));
  try {
    const res = await post('/api/threads', {
      channelId: channel.id,
      text: 'make notes',
      from: 'origin/main',
      ...HAIKU,
    });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toMatch(/^Could not make a worktree: .*missing/);
  } finally {
    git(blog, 'remote', 'set-url', 'origin', hub);
  }
  expect(db.select().from(threads).all()).toEqual([]);
  expect(claude.calls).toEqual([]);
});

test('a tool card keeps what went in, what came out and how long it took', async () => {
  const { tab, thread } = await watch(TWO_TURNS, 'make notes');
  await tab.status(thread.id, 'done');
  const write = tab.tool(thread.id, 'Write');
  expect(write.detail).toBe('/home/marcho/acocrew-sample-repo/notes.txt');
  expect(JSON.parse(write.input!)).toMatchObject({ content: 'hello from acocrew' });
  expect(write.output).toMatch(/^File created successfully/);
  expect(write.endAt).toBeGreaterThan(write.at);
});

test('a tab that opens a thread while Claude is writing gets the words so far, then the rest', async () => {
  const release = claude.pause(midBubble);
  const thread = await startThread('make notes');

  const late = await connect();
  await late.open(thread.id);
  expect(late.screen(thread.id)).toEqual([TURN_1[0], TURN_1[1], 'message: Done — notes.txt is']);

  release();
  await late.status(thread.id, 'done');
  expect(late.events.filter((e) => e.type === 'delta').length).toBeGreaterThan(5);
  expect(late.screen(thread.id)).toEqual(TURN_1);
});

test('a message sent while Claude is busy shows right away and is answered after, by the same process', async () => {
  const release = claude.pause(bubbleEnd);
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.open(thread.id);
  // A different model is asked for, but the busy process is left alone.
  await say(thread, 'what is in them?', { ...HAIKU, model: 'claude-opus-5-5' });
  await tab.shows(thread.id, (screen) => screen.at(-1) === 'message: what is in them?');
  expect(tab.screen(thread.id)).toEqual([...TURN_1, 'message: what is in them?']);
  release();
  await tab.status(thread.id, 'done');
  await tab.status(thread.id, 'done');
  const screen = tab.screen(thread.id);
  expect(screen.slice(0, 4)).toEqual([...TURN_1, 'message: what is in them?']);
  expect(screen).toHaveLength(7);
  expect(claude.calls).toHaveLength(1);
  expect(claude.closed()).toBe(0);

  // Same order after a reload.
  const late = await connect();
  await late.open(thread.id);
  expect(late.screen(thread.id)).toEqual(screen);
});

test('changing the model while Claude is idle starts a new process that resumes the same conversation', async () => {
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', OPUS);
  const done = await tab.status(thread.id, 'done');
  expect(done).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' });
  expect(claude.closed()).toBe(1);
  expect(claude.calls).toHaveLength(2);
  expect(claude.calls[1]).toMatchObject({ model: 'claude-opus-5-5[1m]', effort: 'high', resume: SESSION });
});

const SMALL = { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' };

test.each([
  ['Opus has both extras', OPUS, 'claude-opus-5-5[1m]', { fastMode: false, autoCompactEnabled: true, env: {} }],
  [
    '200k switches the 1M window off',
    { ...OPUS, context: '200k' },
    'claude-opus-5-5',
    { fastMode: false, autoCompactEnabled: true, env: SMALL },
  ],
  [
    'fast mode is switched on',
    { ...OPUS, fast: true },
    'claude-opus-5-5[1m]',
    { fastMode: true, autoCompactEnabled: true, env: {} },
  ],
  [
    'Sonnet has no fast mode',
    { ...OPUS, model: 'claude-sonnet-5-5', fast: true },
    'claude-sonnet-5-5[1m]',
    { fastMode: false, autoCompactEnabled: true, env: {} },
  ],
  [
    'Haiku has neither',
    { ...HAIKU, fast: true },
    HAIKU.model,
    { fastMode: false, autoCompactEnabled: true, env: SMALL },
  ],
])('Claude is started with the context window and fast mode the model has: %s', async (_, settings, model, extras) => {
  const tab = await connect();
  const thread = await startThread('make notes', settings);
  expect(thread).toMatchObject({ context: settings.context, fast: settings.fast });
  await tab.status(thread.id, 'done');
  expect(claude.calls[0]).toMatchObject({ model, effort: settings.effort });
  expect(claude.calls[0].settings).toEqual(extras);
});

test('when the account cannot run fast mode, the thread says so once, and only if fast mode was asked for', async () => {
  // What a real account with extra usage switched off answers.
  const noFast = TWO_TURNS.map((msg) =>
    'subtype' in msg && msg.subtype === 'init'
      ? { ...msg, fast_mode_state: 'off' as const, fast_mode_disabled_reason: 'extra_usage_disabled' as const }
      : msg,
  );
  const NOTICE = 'notice: Fast mode is not available (extra usage disabled), so Claude runs at normal speed.';
  await serve(noFast);
  const tab = await connect();
  const fast = await startThread('make notes', { ...OPUS, fast: true });
  await tab.open(fast.id);
  await tab.status(fast.id, 'done');
  expect(tab.screen(fast.id)).toEqual([TURN_1[0], NOTICE, ...TURN_1.slice(1)]);
  await say(fast, 'what is in them?', { ...OPUS, fast: true });
  await tab.status(fast.id, 'done');
  expect(tab.screen(fast.id).filter((shown) => shown === NOTICE)).toHaveLength(1);

  await serve(noFast);
  const late = await connect();
  const standard = await startThread('make notes', OPUS);
  await late.open(standard.id);
  await late.status(standard.id, 'done');
  expect(late.screen(standard.id)).toEqual(TURN_1);
});

test('changing the context window or fast mode while Claude is idle starts a new process', async () => {
  const tab = await connect();
  const thread = await startThread('make notes', OPUS);
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', { ...OPUS, context: '200k', fast: true });
  const done = await tab.status(thread.id, 'done');
  expect(done).toMatchObject({ context: '200k', fast: true });
  expect(claude.closed()).toBe(1);
  expect(claude.calls[1]).toMatchObject({ model: 'claude-opus-5-5', resume: SESSION });
  expect(claude.calls[1].settings).toEqual({ fastMode: true, autoCompactEnabled: true, env: SMALL });
});

test('when Claude starts background work and ends its turn, the thread waits, and what Claude says when the work finishes shows up on its own', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await serve(recording('background'));
  const finish = claude.pause(tasksOver);
  const tab = await connect();
  const thread = await startThread('run it in the background');
  await tab.open(thread.id);

  const waiting = await tab.status(thread.id, 'waiting');
  expect(waiting.tasks).toEqual(['Run a 6-second sleep and then print finished']);
  expect(tab.screen(thread.id)).toEqual(['message: run it in the background', 'Bash running', 'message: Started']);
  // However long the background work takes, the process is kept.
  vi.advanceTimersByTime(60 * 60_000);
  expect(claude.closed()).toBe(0);

  // Nobody sends anything. The work finishes and Claude speaks up by itself.
  finish();
  await tab.status(thread.id, 'working');
  const done = await tab.status(thread.id, 'done');
  expect(done.tasks).toEqual([]);
  expect(tab.screen(thread.id)).toEqual([
    'message: run it in the background',
    'Bash done',
    'message: Started',
    'message: All done',
  ]);
  expect(tab.tool(thread.id, 'Bash').output).toMatch(/^Background command .* completed/);
  expect(claude.calls).toHaveLength(1);
});

test('a thread with a wakeup scheduled waits for it, however long, and Claude speaks up when it fires', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const script = recording('wakeup');
  // The second `init` starts the turn the wakeup gives Claude.
  const wakeup = script.filter((line) => 'type' in line && line.type === 'system' && line.subtype === 'init')[1];
  await serve(script);
  const fire = claude.pause((msg) => msg === wakeup);
  const tab = await connect();
  const thread = await startThread('wake up in a minute');
  await tab.open(thread.id);

  // The recording scheduled it for 02:58.
  const waiting = await tab.status(thread.id, 'waiting');
  expect(waiting.tasks).toEqual(['Wakes up at 02:58']);
  vi.advanceTimersByTime(60 * 60_000);
  expect(claude.closed()).toBe(0);

  fire();
  await tab.status(thread.id, 'working');
  const done = await tab.status(thread.id, 'done');
  expect(done.tasks).toEqual([]);
  expect(tab.screen(thread.id).at(-1)).toBe('message: woke');
  // Nothing is scheduled any more, so a quiet process is closed again.
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(claude.closed()).toBe(1);
});

// Makes the last turn of a recording end in an API error instead. Claude runs no Stop hook after a failed turn.
function failLastTurn(script: Line[]) {
  const last = script.findLastIndex((line) => 'type' in line && line.type === 'result');
  const result = script[last] as Extract<SDKMessage, { subtype: 'success' }>;
  script.splice(last - 1, 2, { ...result, is_error: true, result: 'API Error: 529' });
}

test('when the turn a wakeup starts fails, the thread is not left waiting for a wakeup that already fired', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // The same recording, but the wakeup's turn ends in an API error.
  const script = recording('wakeup');
  failLastTurn(script);
  await serve(script);
  const tab = await connect();
  const thread = await startThread('wake up in a minute');

  const failed = await tab.status(thread.id, 'failed');
  expect(failed.tasks).toEqual([]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(claude.closed()).toBe(1);
});

test('a repeating wakeup outlives a turn that fails', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // The recording with a repeating schedule instead of a one-time one, and the turn it starts fails.
  const script = recording('wakeup');
  const stop = script.find((line) => '_stop' in line) as { _stop: Stop };
  const [cron] = stop._stop.session_crons!;
  stop._stop = { session_crons: [{ ...cron, schedule: '*/5 * * * *', recurring: true }] };
  failLastTurn(script);
  await serve(script);
  const tab = await connect();
  const thread = await startThread('check every five minutes');

  await tab.open(thread.id);
  await tab.shows(thread.id, (screen) => screen.some((line) => line.includes('529')));
  expect(tab.events.findLast((e) => e.type === 'thread')!.thread).toMatchObject({
    status: 'waiting',
    tasks: ['Wakes up on a repeating schedule (*/5 * * * *)'],
  });
  vi.advanceTimersByTime(60 * 60_000);
  expect(claude.closed()).toBe(0);
});

test("a subagent's card stays open while it works and lists what it did", async () => {
  await serve(recording('subagent'));
  const finish = claude.pause(taskOver);
  const tab = await connect();
  const thread = await startThread('ask a subagent');
  await tab.open(thread.id);
  await tab.shows(thread.id, (screen) => screen.filter((l) => l === '  Read done').length === 2);
  expect(tab.screen(thread.id)).toEqual(['message: ask a subagent', 'Agent running', '  Read done', '  Read done']);
  // The subagent has a conversation of its own (13786 so far). The thread's is the main one.
  const used = () => tab.events.findLast((e) => e.type === 'thread')!.thread.contextUsed;
  expect(used()).toBe(17668);

  finish();
  await tab.status(thread.id, 'done');
  expect(used()).toBe(19050);
  const screen = tab.screen(thread.id);
  expect(screen.slice(0, 4)).toEqual(['message: ask a subagent', 'Agent done', '  Read done', '  Read done']);
  expect(screen[4]).toMatch(/^message: Here's the report from the subagent/);
  expect(screen).toHaveLength(5);
});

test('a subagent sent to the background keeps its card open after the turn ends, until it reports back', async () => {
  await serve(recording('subagent-background'));
  const finish = claude.pause(tasksOver);
  const tab = await connect();
  const thread = await startThread('ask a subagent in the background');
  await tab.open(thread.id);

  const waiting = await tab.status(thread.id, 'waiting');
  expect(waiting.tasks).toEqual(['Read math.js and report its purpose']);
  await tab.shows(thread.id, (screen) => screen.some((l) => l.startsWith('  message: ')));
  expect(tab.screen(thread.id)).toEqual([
    'message: ask a subagent in the background',
    'Agent running',
    '  Bash done',
    '  Read done',
    '  message: The math.js file exports an `add` function that takes two numbers and returns their sum.',
    'message: Launched.',
  ]);

  finish();
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  const screen = tab.screen(thread.id);
  expect(screen[1]).toBe('Agent done');
  expect(screen.at(-1)).toMatch(/^message: The agent's report/);
  expect(tab.tool(thread.id, 'Agent').output).toMatch(/^The math.js file exports/);
});

// A long thread, shaped like the real ones: after the first turn Claude ran 250 tools, each saved when it started and
// again when it finished, with big outputs. Every 50th is a subagent with two steps of its own. Early on it changed
// its to-do list and sent a subagent to the background that is still at work.
async function longThread() {
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.open(thread.id);
  await tab.status(thread.id, 'done');
  const start = Date.now();
  const tool = (id: string, n: number, parent?: string): Extract<Item, { kind: 'tool' }> => {
    const output = `result ${id} `.repeat(1000);
    const base = {
      id,
      kind: 'tool' as const,
      name: parent ? 'Read' : 'Bash',
      detail: `run ${id}`,
      failed: false,
      parent,
    };
    return {
      ...base,
      input: `{"command": "run ${id}"}`,
      output,
      done: true,
      at: start + n * 10,
      endAt: start + n * 10 + 5,
    };
  };
  const log: Item[] = [
    { id: 'todos', kind: 'todos', todos: [{ id: '1', subject: 'Look', status: 'pending' }], at: start },
  ];
  for (let n = 0; n < 250; n++) {
    const done = tool(`tool-${n}`, n);
    log.push({ ...done, output: '', done: false, endAt: undefined }, done);
    if (n % 50 === 0) log.push(tool(`step-${n}-a`, n + 0.1, done.id), tool(`step-${n}-b`, n + 0.2, done.id));
  }
  const background = { ...tool('background', 2.5), name: 'Agent', output: '', done: false, endAt: undefined };
  log.push(background);
  db.insert(events)
    .values(log.map((item) => ({ threadId: thread.id, item })))
    .run();
  return { tab, thread, start, background };
}

const page = async (thread: Thread, before: number) =>
  (await (await ask(`/api/threads/${thread.id}/items?before=${before}`)).json()) as {
    items: Item[];
    from: number | null;
  };

test('a long thread opens with its last 100 rows, and the ones before come a page at a time', async () => {
  const { tab, thread, start, background } = await longThread();
  await tab.open(thread.id);
  const opened = tab.events.findLast((e) => e.type === 'items') as Extract<ServerEvent, { type: 'items' }>;
  const ids = (items: Item[]) => items.map((item) => item.id);
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `tool-${from + i}`);

  // The last 100 rows and the steps inside them. Also, wherever they are, the to-do list and what is still going on.
  expect(opened.from).toBe(start + 1500);
  expect(ids(opened.items.filter((item) => !item.parent && item.at >= opened.from!))).toEqual(rows(150, 250));
  expect(ids(opened.items.filter((item) => item.parent))).toEqual([
    'step-150-a',
    'step-150-b',
    'step-200-a',
    'step-200-b',
  ]);
  expect(opened.items.find((item) => item.id === 'todos')).toBeDefined();
  // A finished card comes without what went in and out: that is most of a thread, and only shows on a card someone
  // opens. What is still going on comes whole.
  expect(opened.items.find((item) => item.id === 'tool-249')).toEqual({
    id: 'tool-249',
    kind: 'tool',
    name: 'Bash',
    detail: 'run tool-249',
    done: true,
    failed: false,
    at: start + 2490,
    endAt: start + 2495,
  });
  expect(opened.items.find((item) => item.id === 'background')).toEqual(background);
  expect(JSON.stringify(opened).length).toBeLessThan(50_000);

  const second = await page(thread, opened.from!);
  expect(second.from).toBe(start + 500);
  const withSteps = (n: number) => [`tool-${n}`, `step-${n}-a`, `step-${n}-b`];
  expect(ids(second.items)).toEqual([...withSteps(50), ...rows(51, 100), ...withSteps(100), ...rows(101, 150)]);
  expect(second.items[0]).not.toHaveProperty('output');

  // The last page reaches the start of the thread, which the first turn is part of.
  const last = await page(thread, second.from!);
  expect(last.from).toBeNull();
  expect(ids(last.items).filter((id) => id.startsWith('tool-'))).toEqual(rows(0, 50));
  expect(last.items[0]).toMatchObject({ kind: 'message', text: 'make notes' });

  // After a reconnect the browser opens the thread again, from as far back as it had it. 0 is all of it.
  const again = async (from: number) => {
    await tab.open(thread.id, from);
    return tab.events.findLast((e) => e.type === 'items') as Extract<ServerEvent, { type: 'items' }>;
  };
  const back = await again(second.from!);
  expect(back.from).toBe(second.from);
  expect(ids(back.items.filter((item) => !item.parent && item.at >= back.from!))).toEqual(rows(50, 250));
  const whole = await again(0);
  expect(whole.from).toBeNull();
  // The to-do list and the background card came with the opening and with the last page.
  expect(whole.items).toHaveLength(opened.items.length + second.items.length + last.items.length - 2);
});

test('a search result lands on its own page with context, even far above the opening page', async () => {
  const { thread, start } = await longThread();
  const url = `/api/channels/${thread.channelId}/search?q=make%20not`;
  const result = await ask(url);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.json()).toContainEqual(
    expect.objectContaining({ threadId: thread.id, by: 'user', snippet: 'make notes' }),
  );
  const around = (at: number) => ask(`/api/threads/${thread.id}/items?around=${at}`);
  const first = (await (await around(start + 501)).json()) as HistoryPage;
  expect(first.items.find((item) => item.id === 'step-50-b')).toMatchObject({ parent: 'tool-50' });
  expect(first.items.some((item) => item.id === 'tool-249')).toBe(false);
  expect(first.until).toBe(start + 750);
  const next = (await (await around(first.until!)).json()) as HistoryPage;
  expect(next.items.some((item) => item.id === 'tool-75')).toBe(true);
  expect(next.until).toBeGreaterThan(first.until!);

  const jordan = await teammate('jordan');
  await as(jordan.cookie, async () => {
    expect(await (await ask(url)).json()).toEqual([]);
    expect((await around(start)).status).toBe(404);
  });
  cookie = '';
  expect((await ask(url)).status).toBe(401);
});

test('previews leave the subscription alone, and an unchanged open subscribes without resending the page', async () => {
  const tab = await connect();
  const first = await startThread('make notes');
  await tab.status(first.id, 'done');
  const [second] = db
    .insert(threads)
    .values({ ...db.select().from(threads).where(eq(threads.id, first.id)).get()!, id: 'second' })
    .returning()
    .all();
  await tab.open(first.id);
  tab.send({ type: 'open', threadId: second.id, preview: true });
  const preview = await tab.until('items');
  expect(preview).toMatchObject({ threadId: second.id, preview: true, version: expect.any(String) });
  // A fresh tab can subscribe with only the version it got by hovering. The next preview
  // serves as a barrier so there's no sleep to check for a missing response.
  const fresh = await connect();
  fresh.send({ type: 'open', threadId: first.id, preview: true });
  const known = (await fresh.until('items')).version;
  expect(known).toBeTruthy();
  fresh.send({ type: 'open', threadId: first.id, known });
  fresh.send({ type: 'open', threadId: second.id, preview: true });
  expect((await fresh.until('items')).threadId).toBe(second.id);
  await say(first, 'what is in them?');
  await Promise.all([tab.status(first.id, 'done'), fresh.status(first.id, 'done')]);
  for (const client of [tab, fresh]) expect(client.screen(first.id)).toContain('message: what is in them?');
  fresh.send({ type: 'open', threadId: first.id, known });
  const changed = await fresh.until('items');
  expect(changed.version).not.toBe(known);
  await write(first, 'new chat');
  fresh.send({ type: 'open', threadId: first.id, known: changed.version });
  expect((await fresh.until('items')).chats).toMatchObject([{ text: 'new chat' }]);
});

test('opening a card gets what went in and out of it, for people who see the thread only', async () => {
  const { thread } = await longThread();
  const res = await ask(`/api/threads/${thread.id}/items/tool-7`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    id: 'tool-7',
    input: '{"command": "run tool-7"}',
    output: expect.stringMatching(/^result tool-7 /),
  });
  expect((await ask(`/api/threads/${thread.id}/items/nothing`)).status).toBe(404);

  const jordan = await teammate('jordan');
  await as(jordan.cookie, async () => {
    expect((await ask(`/api/threads/${thread.id}/items/tool-7`)).status).toBe(404);
    expect((await ask(`/api/threads/${thread.id}/items?before=${Date.now()}`)).status).toBe(404);
  });
});

test('with "Ask first", Claude waits for a yes before changing things, but reads without asking', async () => {
  const { tab, thread } = await watch(recording('approve'), 'read then write', { ...HAIKU, access: 'ask' });
  expect(await tab.status(thread.id, 'needs')).toMatchObject({ access: 'ask' });
  expect(tab.screen(thread.id)).toEqual(['message: read then write', 'Read done', 'Write asking']);
  expect(claude.decisions).toEqual([]);

  const write = tab.tool(thread.id, 'Write');
  expect((await answer(thread, { toolId: write.id, decision: 'approve' })).status).toBe(200);
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toMatchObject([{ behavior: 'allow', updatedInput: { content: 'yes' } }]);
  expect(claude.decisions[0]).not.toHaveProperty('updatedPermissions');
  expect(tab.screen(thread.id)).toEqual(['message: read then write', 'Read done', 'Write done', 'message: Done.']);
  expect(tab.tool(thread.id, 'Write').ask).toBe('approved');

  // The prompt is gone, so a second answer has nowhere to go.
  expect((await answer(thread, { toolId: write.id, decision: 'approve' })).status).toBe(409);
});

test('"Always allow" passes on the rule Claude suggested, scoped to the running process', async () => {
  // Claude suggests saving the rule for good. We only ever let it last for the running process.
  const forGood = JSON.parse(
    JSON.stringify(recording('approve')).replaceAll('"destination":"session"', '"destination":"userSettings"'),
  );
  const { tab, thread } = await watch(forGood, 'read then write', { ...HAIKU, access: 'ask' });
  await tab.status(thread.id, 'needs');
  await answer(thread, { toolId: tab.tool(thread.id, 'Write').id, decision: 'always' });
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toMatchObject([
    { behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] },
  ]);
});

test('a declined action does not run, and Claude carries on', async () => {
  const { tab, thread } = await watch(recording('decline'), 'write it', { ...HAIKU, access: 'ask' });
  await tab.status(thread.id, 'needs');
  await answer(thread, { toolId: tab.tool(thread.id, 'Write').id, decision: 'decline' });
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toEqual([{ behavior: 'deny', message: 'The user declined this action.', interrupt: false }]);
  expect(tab.screen(thread.id)).toEqual([
    'message: write it',
    'Write failed',
    "message: I'm not allowed to create that file.",
  ]);
  expect(tab.tool(thread.id, 'Write').ask).toBe('declined');
});

test('Cancel is a no that also tells Claude to end its turn', async () => {
  const { tab, thread } = await watch(recording('decline'), 'write it', { ...HAIKU, access: 'ask' });
  await tab.status(thread.id, 'needs');
  await answer(thread, { toolId: tab.tool(thread.id, 'Write').id, decision: 'cancel' });
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toEqual([{ behavior: 'deny', message: 'The user declined this action.', interrupt: true }]);
  expect(tab.tool(thread.id, 'Write')).toMatchObject({ ask: 'declined', failed: true });
});

test("a typed answer to Claude's question is passed on as written", async () => {
  const { tab, thread } = await watch(recording('question'), 'ask me');
  await tab.status(thread.id, 'needs');
  const answers = { 'Which color do you prefer?': 'Actually, purple' };
  await answer(thread, { toolId: tab.tool(thread.id, 'AskUserQuestion').id, decision: 'approve', answers });
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toMatchObject([{ behavior: 'allow', updatedInput: { answers } }]);
});

test('with "Full access", Claude is told yes right away and nobody is asked', async () => {
  const { tab, thread } = await watch(recording('approve'), 'read then write');
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toMatchObject([{ behavior: 'allow' }]);
  expect(tab.events.some((e) => e.type === 'thread' && e.thread.status === 'needs')).toBe(false);
  expect(tab.tool(thread.id, 'Write').ask).toBeUndefined();
});

test("Claude's question shows its choices and waits for a pick, even with full access", async () => {
  const { tab, thread } = await watch(recording('question'), 'ask me');
  await tab.status(thread.id, 'needs');
  const card = tab.tool(thread.id, 'AskUserQuestion');
  expect(card.questions).toMatchObject([
    { question: 'Which color do you prefer?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] },
  ]);

  await answer(thread, { toolId: card.id, decision: 'approve', answers: { 'Which color do you prefer?': 'Blue' } });
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toMatchObject([
    { behavior: 'allow', updatedInput: { answers: { 'Which color do you prefer?': 'Blue' } } },
  ]);
  expect(tab.screen(thread.id).at(-1)).toMatch(/^message: You picked \*\*Blue\*\*/);
});

test('Stop interrupts Claude, marks what was running as failed, and the next message resumes', async () => {
  const { tab, thread } = await watch(TWO_TURNS, 'make notes');
  claude.pause(toolResult); // never released: Stop arrives while the Write tool is running
  await tab.until('item', (e) => e.item.kind === 'tool');

  // Two people press Stop at once.
  const stops = await Promise.all([post(`/api/threads/${thread.id}/stop`), post(`/api/threads/${thread.id}/stop`)]);
  expect(stops.map((res) => res.status)).toEqual([200, 200]);
  await tab.status(thread.id, 'done');
  expect(claude.interrupted()).toBe(1);
  expect(claude.closed()).toBe(1);
  // Claude was given the chance to wind down: the process was closed, not dropped mid-sentence.
  expect(claude.abandoned()).toBe(0);
  expect(tab.screen(thread.id)).toEqual(['message: make notes', 'Write failed', 'notice: Stopped.']);

  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  expect(claude.calls[1]).toMatchObject({ resume: SESSION });
  expect(tab.screen(thread.id)).toHaveLength(7);
});

test('after Stop, Claude gets a no to anything it still asks for, even with full access', async () => {
  await serve(recording('approve'));
  // Stop arrives just before Claude decides to write the file.
  claude.pause(
    (msg) =>
      msg.type === 'assistant' && msg.message.content[0].type === 'tool_use' && msg.message.content[0].name === 'Write',
  );
  const tab = await connect();
  const thread = await startThread('read then write');
  await tab.open(thread.id);
  await tab.shows(thread.id, (screen) => screen.includes('Read done'));

  await post(`/api/threads/${thread.id}/stop`);
  expect(claude.decisions).toEqual([{ behavior: 'deny', message: 'Stopped.' }]);
  expect(tab.screen(thread.id)).toEqual(['message: read then write', 'Read done', 'notice: Stopped.']);
});

test('Stop while Claude is waiting for a yes cancels the question for good', async () => {
  const { tab, thread } = await watch(recording('approve'), 'read then write', { ...HAIKU, access: 'ask' });
  await tab.status(thread.id, 'needs');
  await post(`/api/threads/${thread.id}/stop`);
  await tab.status(thread.id, 'done');
  expect(claude.decisions).toEqual([{ behavior: 'deny', message: 'Stopped.' }]);
  expect(tab.screen(thread.id)).toEqual(['message: read then write', 'Read done', 'Write failed', 'notice: Stopped.']);

  const late = await connect();
  await late.open(thread.id);
  expect(late.screen(thread.id)).toEqual(tab.screen(thread.id));
});

test("Claude's to-do list is kept up to date as it works", async () => {
  const { tab, thread } = await watch(recording('todos'), 'make a list');
  await tab.status(thread.id, 'done');
  expect(tab.screen(thread.id)).toContain('todos: Read math.js=completed, Say hi=completed');
  const steps = tab.events.flatMap((e) => (e.type === 'item' && e.item.kind === 'todos' ? [line(e.item)] : []));
  expect(steps[0]).toBe('todos: Read math.js=pending');
  expect(steps).toContain('todos: Read math.js=in_progress, Say hi=pending');
});

test('when Claude fails, the thread shows the error and says it failed, and the next message still works', async () => {
  const upToFirstTool = TWO_TURNS.findIndex(toolResult as (line: Line) => boolean);
  const { tab, thread } = await watch(
    [...TWO_TURNS.slice(0, upToFirstTool), { _crash: true }, ...TWO_TURNS],
    'make notes',
  );
  await tab.status(thread.id, 'failed');
  expect(tab.screen(thread.id)).toEqual(['message: make notes', 'Write failed', 'error: Claude crashed']);

  await say(thread, 'try again');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  expect(claude.calls).toHaveLength(2);
});

test('a restart while Claude is waiting for a yes closes the prompt and says why', async () => {
  const { tab, thread } = await watch(recording('approve'), 'read then write', { ...HAIKU, access: 'ask' });
  const asking = await tab.status(thread.id, 'needs');
  await new Promise((resolve) => setTimeout(resolve, 2));
  await serve([]);
  const after = await connect();
  // Nobody can answer any more, so the thread no longer waits for someone. That is news.
  expect(after.hello.threads).toMatchObject([{ id: thread.id, status: 'failed' }]);
  expect(after.hello.threads[0].updatedAt).toBeGreaterThan(asking.updatedAt);
  await after.open(thread.id);
  const screen = after.screen(thread.id);
  expect(screen.slice(0, 3)).toEqual(['message: read then write', 'Read done', 'Write failed']);
  expect(screen[3]).toMatch(/^error: The server restarted/);
});

test('a thread that was mid-answer when the server stopped says it failed after a restart', async () => {
  claude.pause(bubbleEnd); // never released: the old server dies mid-answer
  const thread = await startThread('make notes');
  await serve([]);
  const after = await connect();
  expect(after.hello.threads).toMatchObject([{ id: thread.id, status: 'failed', since: null }]);
  await after.open(thread.id);
  const screen = after.screen(thread.id);
  expect(screen.slice(0, 2)).toEqual(TURN_1.slice(0, 2));
  expect(screen[2]).toMatch(/^error: The server restarted/);
});

test('a thread says since when Claude has been busy, through a turn and the background work after it', async () => {
  await serve(recording('background'));
  const release = claude.pause(tasksOver);
  const tab = await connect();
  const thread = await startThread('run it in the background');
  const working = await tab.until('thread', (e) => e.thread.since !== null);
  expect(working.thread.status).toBe('working');
  expect(working.thread.since).toBeGreaterThanOrEqual(thread.updatedAt);
  // The turn ends and the background work goes on: still the same stretch of being busy.
  expect((await tab.status(thread.id, 'waiting')).since).toBe(working.thread.since);
  // A tab opened in the middle of it is told the same.
  expect((await connect()).hello.threads[0].since).toBe(working.thread.since);
  release();
  expect((await tab.status(thread.id, 'done')).since).toBeNull();
});

test('a thread on screen is seen by that person, on all their devices and after a reload, until something new happens in it', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const phone = await connect();
  const theirs = await as(jordan.cookie, connect);
  expect(tab.hello.seen).toEqual({});
  const thread = await startThread('make notes');
  const done = await tab.status(thread.id, 'done');

  const see = (at: unknown) => post(`/api/threads/${thread.id}/seen`, { at });
  expect((await see(done.updatedAt)).status).toBe(200);
  const seen = { [thread.id]: done.updatedAt };
  expect((await tab.until('seen')).seen).toEqual(seen);
  expect((await phone.until('seen')).seen).toEqual(seen);
  expect((await connect()).hello.seen).toEqual(seen);

  // What comes after is newer than what was seen, until that is seen too.
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  const again = await tab.status(thread.id, 'done');
  expect(again.updatedAt).toBeGreaterThan(done.updatedAt);
  expect((await connect()).hello.seen).toEqual(seen);
  // A browser cannot have seen more than there is: something may have happened since what it shows.
  await see(again.updatedAt + DAY);
  expect((await tab.until('seen')).seen).toEqual({ [thread.id]: again.updatedAt });
  expect((await connect()).hello.seen).toEqual({ [thread.id]: again.updatedAt });
  // A device that is behind cannot take back what was seen.
  await see(done.updatedAt);
  expect((await tab.until('seen')).seen).toEqual({ [thread.id]: again.updatedAt });

  // A teammate has not seen it, and is not told what others saw.
  expect((await as(jordan.cookie, connect)).hello.seen).toEqual({});
  expect(theirs.events.some((event) => event.type === 'seen')).toBe(false);

  expect((await post('/api/threads/nope/seen', { at: 1 })).status).toBe(404);
  expect((await see('yesterday')).status).toBe(400);
});

test('a thread is pinned and unpinned for everyone, stays pinned through a reload and a reply, and is not news', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const thread = await startThread('make notes', PUBLIC);
  const done = await tab.status(thread.id, 'done');
  expect(done.pinnedAt).toBeNull();

  const pin = (pinned: unknown, id = thread.id) => post(`/api/threads/${id}/pin`, { pinned });
  const told = async (to: typeof tab, pinned: boolean) =>
    (await to.until('thread', (e) => (e.thread.pinnedAt !== null) === pinned)).thread;
  // A teammate pins it. Everyone is told, and nothing else about the thread changes: it is not new to anyone.
  expect((await as(jordan.cookie, () => pin(true))).status).toBe(200);
  const pinned = await told(tab, true);
  expect(pinned).toEqual({ ...done, pinnedAt: expect.any(Number) });
  expect(await told(theirs, true)).toEqual(pinned);
  expect((await connect()).hello.threads).toEqual([pinned]);

  // What Claude does in it afterwards leaves it pinned.
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  expect((await tab.status(thread.id, 'done')).pinnedAt).toBe(pinned.pinnedAt);

  expect((await pin(false)).status).toBe(200);
  expect((await told(theirs, false)).pinnedAt).toBeNull();
  expect((await connect()).hello.threads[0].pinnedAt).toBeNull();

  expect((await pin(true, 'nope')).status).toBe(404);
  expect((await pin('yes')).status).toBe(400);
  expect((await pin(undefined)).status).toBe(400);
});

test('a Claude process with nothing to do for ten minutes is closed, and the next message resumes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');
  expect(claude.closed()).toBe(0);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(claude.closed()).toBe(1);
  vi.useRealTimers();

  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  expect(claude.calls[1]).toMatchObject({ resume: SESSION });
});

const reconnect = async (thread: Thread) =>
  (await (await post(`/api/threads/${thread.id}/mcp`, {})).json()) as { servers: McpServer[] | null };

test("the MCP servers that failed in a thread's Claude process are tried again, and each one's state comes back", async () => {
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');
  claude.reachable.add('claude.ai Slack');

  const { servers } = await reconnect(thread);
  // Only the failed ones: one that needs a login, or already works, is left alone.
  expect(claude.reconnected).toEqual(['atlassian', 'claude.ai Slack']);
  expect(servers?.map(({ name, status }) => `${name}: ${status}`)).toEqual([
    'plugin:figma:figma: needs-auth',
    'atlassian: failed',
    'browse: connected',
    'treg: connected',
    'claude.ai Slack: connected',
    'claude.ai Gmail: connected',
  ]);
  expect(servers?.find((s) => s.name === 'atlassian')?.error).toContain('timed out');
  // The same process carries on: nothing was restarted.
  expect(claude.calls).toHaveLength(1);
  expect(claude.closed()).toBe(0);
});

test('with no Claude process running in the thread there is nothing to reconnect, and the answer says so', async () => {
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');
  await post(`/api/threads/${thread.id}/stop`, {});

  expect(await reconnect(thread)).toEqual({ servers: null });
  expect(claude.reconnected).toEqual([]);
});

test('a thread stopped while its MCP servers are being tried again answers that Claude is not running', async () => {
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');
  const release = claude.holdReconnect();

  const answer = reconnect(thread);
  await vi.waitFor(() => expect(claude.reconnected).toHaveLength(2));
  await post(`/api/threads/${thread.id}/stop`, {});
  release();
  expect(await answer).toEqual({ servers: null });
});

const commands = (from: string) => ask(`${COMMANDS_PATH}?${from}`);
const names = (list: Command[], skill: boolean) => list.filter((c) => c.skill === skill).map((c) => c.name);

test('the message box is offered what Claude says it can run where the thread works', async () => {
  const tab = await connect();
  const channel = await addChannel(blog);
  const res = await post('/api/threads', { channelId: channel.id, text: 'make notes', from: 'main', ...HAIKU });
  const thread = (await res.json()) as Thread;
  await tab.status(thread.id, 'done');

  const list = (await (await commands(`thread=${thread.id}`)).json()) as Command[];
  // Skills come from the repository, the home folder and plugins. Claude picked them, so a skill only Claude
  // may start is not there and a name used twice is there once.
  expect(names(list, true)).toEqual(['release-notes', 'concise-mode', 'broken', 'ship', 'figma:figma-use']);
  // What only makes sense in a terminal, or would change the shared machine's settings, is left out.
  expect(names(list, false)).toEqual(['code-review', 'simplify', 'compact', 'context', 'usage', 'init']);
  expect(list[0]).toEqual({
    name: 'release-notes',
    description: 'Write release notes for the shop from the latest commits. (project)',
    hint: '[version]',
    skill: true,
  });

  // Claude was asked in the thread's own worktree, by a process that was closed again without a message.
  expect(claude.calls.map((call) => call.cwd)).toEqual([thread.path, thread.path]);
  expect(claude.said).toHaveLength(1);
  expect(claude.closed()).toBe(1);
  // The thread's own process was left alone.
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  expect(claude.calls).toHaveLength(2);
});

test('before a thread exists the repository folder is asked, and the answer is kept for a minute', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const channel = await addChannel(blog);
  const first = await (await commands(`channel=${channel.id}`)).json();
  expect(claude.calls.map((call) => call.cwd)).toEqual([blog]);
  expect(first).toHaveLength(11);

  // Two tabs asking at once, or the same one again soon after, do not start more Claude processes.
  const again = await Promise.all([commands(`channel=${channel.id}`), commands(`channel=${channel.id}`)]);
  expect(await again[0].json()).toEqual(first);
  expect(claude.calls).toHaveLength(1);

  // Skills change on disk, so after a minute Claude is asked again.
  vi.advanceTimersByTime(60_000);
  await commands(`channel=${channel.id}`);
  expect(claude.calls).toHaveLength(2);
  expect(claude.closed()).toBe(2);
});

test('when Claude cannot say what it can run, the request fails and the next one asks again', async () => {
  const channel = await addChannel();
  claude.failListing();
  expect((await commands(`channel=${channel.id}`)).status).toBe(500);
  expect(claude.closed()).toBe(1);
  expect(await (await commands(`channel=${channel.id}`)).json()).toHaveLength(11);

  expect((await commands('channel=nope')).status).toBe(404);
  expect((await commands('thread=nope')).status).toBe(404);
  expect((await commands('')).status).toBe(404);
});

const PNG = readFileSync(new URL('./fixtures/image.png', import.meta.url));
const upload = (body: Uint8Array, type: string) =>
  ask('/api/images', { method: 'POST', body, headers: { 'content-type': type } });
const uploaded = async () => ((await (await upload(PNG, 'image/png')).json()) as { id: string }).id;

test('an uploaded image shows in the thread on every device and is handed to Claude before the words', async () => {
  const id = await uploaded();
  const back = await ask(`/api/images/${id}`);
  expect(back.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await back.arrayBuffer())).toEqual(PNG);

  const tab = await connect();
  const thread = await startThread('what is this?', { ...HAIKU, images: [id] });
  await tab.open(thread.id);
  await tab.status(thread.id, 'done');
  expect(tab.items(thread.id)[0]).toMatchObject({ kind: 'message', by: 'user', text: 'what is this?', images: [id] });
  expect(claude.said).toEqual([
    [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
      { type: 'text', text: 'what is this?' },
    ],
  ]);

  // Words alone go to Claude as before.
  await say(thread, 'thanks');
  await tab.status(thread.id, 'done');
  expect(claude.said[1]).toBe('thanks');

  const late = await connect();
  await late.open(thread.id);
  expect(late.items(thread.id)[0]).toMatchObject({ images: [id] });
});

test('an image can be sent with no words, to start a thread or to reply', async () => {
  const id = await uploaded();
  const tab = await connect();
  const thread = await startThread('', { ...HAIKU, images: [id] });
  expect(thread.title).toBe('Image');
  await tab.status(thread.id, 'done');
  // With no words there is nothing to name the thread after.
  expect(claude.named).toEqual([]);
  expect((await say(thread, ' ', { ...HAIKU, images: [id, id] })).status).toBe(200);
  await tab.status(thread.id, 'done');
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } };
  expect(claude.said).toEqual([[image], [image, image]]);
});

test('only png, jpeg, gif and webp up to 10MB are taken, and a message can only point at an uploaded image', async () => {
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    const res = await upload(PNG, type);
    expect(res.status, type).toBe(200);
    const back = await ask(`/api/images/${((await res.json()) as { id: string }).id}`);
    expect(back.headers.get('content-type')).toBe(type);
    expect(back.headers.get('x-content-type-options')).toBe('nosniff');
  }
  for (const type of ['image/svg+xml', 'text/html', 'application/pdf', 'constructor', '']) {
    expect((await upload(PNG, type)).status, type).toBe(400);
  }
  expect((await upload(new Uint8Array(0), 'image/png')).status).toBe(400);
  expect((await upload(new Uint8Array(10 * 1024 * 1024), 'image/png')).status).toBe(200);
  expect((await upload(new Uint8Array(10 * 1024 * 1024 + 1), 'image/png')).status).toBe(413);

  writeFileSync(join(home, '.acocrew', 'secret.png'), 'private');
  const thread = await startThread('make notes');
  for (const id of ['nope.png', '../secret.png', '..', '', 7]) {
    expect((await say(thread, 'hi', { ...HAIKU, images: [id] })).status, String(id)).toBe(400);
    expect((await ask(`/api/images/${encodeURIComponent(id)}`)).status, String(id)).toBe(404);
  }
  expect((await say(thread, 'hi', { ...HAIKU, images: 'nope' })).status).toBe(400);
  expect((await say(thread, '', HAIKU)).status).toBe(400);
});

test('a message can show images, pages and drawings from anywhere, but not attachments or files of other kinds', async () => {
  const thread = await startThread('make a chart');
  const shown = (path: unknown) => ask(`/api/threads/${thread.id}/shown?path=${encodeURIComponent(String(path))}`);
  mkdirSync(join(shop, 'out'), { recursive: true });
  writeFileSync(join(shop, 'out', 'chart.png'), PNG);
  writeFileSync(join(shop, 'out', 'page.html'), '<script>document.cookie</script>');
  writeFileSync(join(shop, 'out', 'flow.excalidraw'), '{"elements":[]}');
  writeFileSync(join(shop, 'out', 'notes.txt'), 'not shown');
  writeFileSync(join(home, 'elsewhere.png'), PNG);
  symlinkSync(join(home, 'elsewhere.png'), join(shop, 'out', 'link.png'));
  // A link named like an image, to a file that is not one (the database, say).
  symlinkSync(join(shop, 'out', 'notes.txt'), join(shop, 'out', 'sneaky.png'));
  // An image someone attached, maybe in a thread not everyone may see.
  const attachment = join(images, await uploaded());
  symlinkSync(attachment, join(shop, 'out', 'attached.png'));

  const png = await shown('out/chart.png');
  expect(png.headers.get('content-type')).toBe('image/png');
  expect(png.headers.get('x-content-type-options')).toBe('nosniff');
  expect(Buffer.from(await png.arrayBuffer())).toEqual(PNG);
  // A page runs scripts, but in a sandbox with its own origin, so it never gets the login cookie.
  const page = await shown('out/page.html');
  expect(page.headers.get('content-type')).toMatch(/^text\/html/);
  expect(page.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/);
  expect(page.headers.get('content-security-policy')).not.toMatch(/same-origin/);
  expect((await shown('out/flow.excalidraw')).headers.get('content-type')).toBe('application/json');
  // Outside the thread folder: by its full path, by going up, and through a link.
  for (const path of [join(home, 'elsewhere.png'), '../../elsewhere.png', 'out/link.png']) {
    const res = await shown(path);
    expect(res.status, path).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
  }

  for (const path of ['out/notes.txt', 'out/sneaky.png', attachment, 'out/attached.png', 'out', 'out/gone.png', '']) {
    expect((await shown(path)).status, path).toBe(404);
  }
  // A thread someone else may not see shows them nothing.
  const jordan = await teammate('jordan');
  expect((await as(jordan.cookie, () => shown('out/chart.png'))).status).toBe(404);
});

// A real zip, made with `zip -X` from two small files (notes.txt and stock.csv).
const ZIP = readFileSync(new URL('./fixtures/notes.zip', import.meta.url));
const sendFile = (body: Uint8Array, name: string) =>
  ask(`/api/files?name=${encodeURIComponent(name)}`, { method: 'POST', body });
const sent = async (name = 'notes.zip') => ((await (await sendFile(ZIP, name)).json()) as { id: string }).id;

test('a file is copied into the folder Claude works in, kept out of git, and Claude is told where it is', async () => {
  const id = await sent();
  expect(id).toMatch(/-notes\.zip$/);
  const tab = await connect();
  const thread = await startThread('what is in here?', { ...HAIKU, files: [id] });
  await tab.open(thread.id);
  await tab.status(thread.id, 'done');
  expect(tab.items(thread.id)[0]).toMatchObject({ kind: 'message', text: 'what is in here?', files: [id] });
  expect(readFileSync(join(shop, '.attachments', id))).toEqual(ZIP);
  expect(git(shop, 'status', '--porcelain')).not.toContain('.attachments');
  expect(claude.said).toEqual([`what is in here?\n\nAttached files:\n- .attachments/${id}`]);

  // With an image too, the image still goes first, and the words carry the list of files.
  const image = await uploaded();
  await say(thread, 'and this?', { ...HAIKU, images: [image], files: [id] });
  await tab.status(thread.id, 'done');
  expect(claude.said[1]).toEqual([
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
    { type: 'text', text: `and this?\n\nAttached files:\n- .attachments/${id}` },
  ]);

  const late = await connect();
  await late.open(thread.id);
  expect(late.items(thread.id)[0]).toMatchObject({ files: [id] });
});

test('a file can be sent with no words, and the thread is named after it', async () => {
  const id = await sent('stock report.zip');
  const tab = await connect();
  const thread = await startThread('', { ...HAIKU, files: [id] });
  expect(thread.title).toBe('stock report.zip');
  await tab.status(thread.id, 'done');
  expect(claude.named).toEqual([]);
  expect(claude.said).toEqual([`Attached files:\n- .attachments/${id}`]);
});

test('any kind of file up to 100MB is taken, its name stays in the folder, and a message can only point at one', async () => {
  // A long name in Japanese or emoji is many more bytes than letters, and a file name can only be 255 bytes.
  for (const name of ['../../.bashrc', 'a/b\\c.txt', '', `${'議事録'.repeat(40)}.zip`, `${'🦀'.repeat(80)}.zip`]) {
    const res = await sendFile(ZIP, name);
    expect(res.status, name).toBe(200);
    const { id } = (await res.json()) as { id: string };
    expect(id, name).not.toMatch(/[/\\]/);
    expect(Buffer.byteLength(id), name).toBeLessThanOrEqual(255);
  }
  expect((await sendFile(new Uint8Array(0), 'empty.txt')).status).toBe(400);
  expect((await sendFile(new Uint8Array(100 * 1024 * 1024), 'big.bin')).status).toBe(200);
  expect((await sendFile(new Uint8Array(100 * 1024 * 1024 + 1), 'big.bin')).status).toBe(413);

  const image = await uploaded();
  const thread = await startThread('make notes');
  for (const id of ['nope.zip', '..', '.', '', 'a\0', 7, image, `../${image}`]) {
    expect((await say(thread, 'hi', { ...HAIKU, files: [id] })).status, String(id)).toBe(400);
  }
  expect((await say(thread, 'hi', { ...HAIKU, files: 'nope' })).status).toBe(400);
});

test('requests from another website are refused, our own pages are not', async () => {
  const channel = await addChannel();
  const body = JSON.stringify({ channelId: channel.id, text: 'hi', path: channel.path, ...HAIKU });
  const from = (headers: Record<string, string>) => ask('/api/threads', { method: 'POST', body, headers });
  const viaProxy = { origin: 'https://team.example:5273', 'x-forwarded-host': 'team.example:5273' };
  expect((await from({ origin: 'https://evil.example' })).status).toBe(403);
  expect((await from({ ...viaProxy, origin: 'https://evil.example' })).status).toBe(403);
  expect((await from({ origin: `http://127.0.0.1:${server.port}` })).status).toBe(200);
  expect((await from(viaProxy)).status).toBe(200);

  expect(await socketFrom({ origin: 'https://evil.example' })).toBe(403);
  expect(await socketFrom(viaProxy)).toBe('open');
});

test('bad requests are turned away', async () => {
  const thread = await startThread('make notes');
  const bad = [
    ['/api/threads', { channelId: 'nope', text: 'hi', path: shop, ...HAIKU }],
    ['/api/threads', { channelId: thread.channelId, text: '  ', path: shop, ...HAIKU }],
    ['/api/threads', { channelId: thread.channelId, text: 'hi', path: shop, ...HAIKU, model: 'gpt' }],
    ['/api/threads', { channelId: thread.channelId, text: 'hi', path: shop, ...HAIKU, access: 'root' }],
    // Only a branch or a worktree that git lists for this repository can be picked.
    ['/api/threads', { channelId: thread.channelId, text: 'hi', ...HAIKU }],
    ['/api/threads', { channelId: thread.channelId, text: 'hi', from: 'nope', ...HAIKU }],
    ['/api/threads', { channelId: thread.channelId, text: 'hi', from: '--detach', ...HAIKU }],
    ['/api/threads', { channelId: thread.channelId, text: 'hi', from: 'origin/main', ...HAIKU }],
    ['/api/threads', { channelId: thread.channelId, text: 'hi', path: blog, ...HAIKU }],
    ['/api/threads', { channelId: thread.channelId, text: 'hi', path: '/etc', ...HAIKU }],
    [`/api/threads/${thread.id}/messages`, { text: 'hi', ...HAIKU, effort: 'huge' }],
    [`/api/threads/${thread.id}/messages`, { text: 'hi', ...HAIKU, context: '2m' }],
    [`/api/threads/${thread.id}/messages`, { text: 'hi', ...HAIKU, fast: 'yes' }],
  ] as const;
  for (const [path, body] of bad) expect((await post(path, body)).status, JSON.stringify(body)).toBe(400);
  expect((await post('/api/threads/nope/messages', { text: 'hi', ...HAIKU })).status).toBe(404);
  expect((await answer(thread, { toolId: 'nope', decision: 'approve' })).status).toBe(409);
  expect((await answer(thread, { toolId: 'nope' } as never)).status).toBe(400);
  expect(db.select().from(threads).where(eq(threads.channelId, thread.channelId)).all()).toHaveLength(1);
});

// The two GitHub accounts logged in on the machine. The first one is the active one.
const MONA = { host: 'github.com', login: 'monalisa' };
const HUBOT = { host: 'github.com', login: 'hubot' };
const githubAccounts = async (res: Response) => (await res.json()) as GithubAccount[] | null;

// Runs `what` as the person this cookie belongs to.
async function as<T>(theirs: string, what: () => Promise<T>) {
  const mine = cookie;
  cookie = theirs;
  try {
    return await what();
  } finally {
    cookie = mine;
  }
}

const error = async (res: Response) => ((await res.json()) as { error: string }).error;
const whoAmI = async () => (await (await ask(ME_PATH)).json()) as Me;
const addUser = (username: string, name?: string) => post(USERS_PATH, { username, name });
// What the server answers when it has made a temporary password: the password, once.
const given = async (res: Response) => (await res.json()) as Person & Temporary;
const setPassword = (currentPassword: string, newPassword: string) =>
  post(`${ME_PATH}/password`, { currentPassword, newPassword });
const NEW = { username: 'Jordan.Lee', name: 'Jordan' };
// Long and random enough that nobody guesses it, in letters, digits, - and _.
const STRONG = /^[\w-]{16,}$/;

// A teammate who got an account from the admin, logged in and picked a password. Gives back their cookie.
async function teammate(username: string, name?: string) {
  const { password, ...person } = await given(await addUser(username, name));
  const theirs = await logIn(username, password);
  await as(theirs, () => setPassword(password, `${username} password`));
  return { ...person, cookie: theirs };
}

test('nothing is given out without a login', async () => {
  const thread = await startThread('make notes');
  const mine = cookie;
  const closed = () =>
    Promise.all([
      ask(ME_PATH),
      ask('/api/folders'),
      ask(`${COMMANDS_PATH}?thread=${thread.id}`),
      ask('/api/images/some-image.png'),
      ask('/api/files?name=a.zip', { method: 'POST', body: ZIP }),
      post('/api/channels', { path: shop }),
      post('/api/threads', { channelId: thread.channelId, text: 'hi', path: shop, ...HAIKU }),
      post(`/api/threads/${thread.id}/messages`, { text: 'hi', ...HAIKU }),
      post(`/api/threads/${thread.id}/stop`),
      post(USERS_PATH, { username: 'sneaky', name: 'Sneaky', password: 'sneaky password' }),
      ask(GITHUB_PATH),
      post(GITHUB_PATH, HUBOT),
      ask(PROXY_PATH),
      post(PROXY_PATH, { url: proxyUrl, background: 'x', key: 'stolen' }),
      ask(MODELS_PATH),
      ask(USAGE_PATH),
      post('/api/auth/sign-up/email', { email: 'a@b.co', name: 'Sneaky', password: 'sneaky password' }),
    ]);

  cookie = '';
  for (const res of await closed()) expect(res.status, res.url).toBe(401);
  expect(await socketFrom()).toBe(401);
  // The page itself has to load, or there would be nowhere to log in.
  expect((await ask(HEALTH_PATH)).status).toBe(200);

  // A wrong password or a made-up cookie gets nowhere.
  expect(await logIn(FIRST_ADMIN.username, 'not the password')).toBe('');
  expect(await logIn('nobody', PASSWORD)).toBe('');
  cookie = mine.replace(/=.{8}/, '=AAAAAAAA');
  expect((await ask(ME_PATH)).status).toBe(401);

  // Logging out ends the login for good, even for someone who kept the cookie, and hangs up on open tabs.
  cookie = mine;
  const tab = await connect();
  expect((await post(LOGOUT_PATH, {})).status).toBe(200);
  await tab.closed;
  expect((await ask(ME_PATH)).status).toBe(401);
  expect(await socketFrom()).toBe(401);
  expect(claude.said).toHaveLength(1);
});

test('accounts cannot be made or changed through the login library, only through our own routes', async () => {
  const bodies = {
    '/api/auth/sign-up/email': { email: 'a@b.co', name: 'Sneaky', username: 'sneaky', password: 'sneaky password' },
    '/api/auth/update-user': { name: 'Boss', admin: true },
    '/api/auth/change-password': { currentPassword: PASSWORD, newPassword: 'another password' },
    '/api/auth/change-email': { newEmail: 'a@b.co' },
    '/api/auth/delete-user': {},
    '/api/auth/sign-in/email': { email: 'a@b.co', password: PASSWORD },
  };
  for (const [path, body] of Object.entries(bodies)) expect((await post(path, body)).status, path).toBe(404);
  const tab = await connect();
  expect(tab.hello.people).toEqual([
    { id: expect.any(String), name: 'Admin', username: 'admin', admin: true, deleted: false },
  ]);
  expect(await logIn(FIRST_ADMIN.username, PASSWORD)).not.toBe('');
});

test('the first start makes an admin who owns what was there before, and who must pick a password first', async () => {
  // A database from before there were logins: a thread, what its one user wrote, and what Claude did.
  db = openDb(':memory:');
  const old = { id: 'thread-1', channelId: 'channel-1', title: 'Make notes', createdAt: 1, updatedAt: 1 };
  db.insert(channels).values({ id: 'channel-1', name: 'shop', path: shop, createdAt: 1 }).run();
  db.insert(threads)
    .values({ ...old, model: HAIKU.model, effort: HAIKU.effort, status: 'done', branch: 'main' })
    .run();
  const before: Item[] = [
    { id: 'item-1', kind: 'message', by: 'user', text: 'make notes', images: [], at: 1 },
    { id: 'item-2', kind: 'message', by: 'claude', text: 'Done.', at: 2 },
    { id: 'item-3', kind: 'notice', text: 'Stopped.', at: 3 },
  ];
  db.insert(events)
    .values(before.map((item) => ({ threadId: old.id, item })))
    .run();
  await serve(TWO_TURNS);

  cookie = await logIn(FIRST_ADMIN.username, FIRST_ADMIN.password);
  const me = await whoAmI();
  expect(me).toEqual({ ...me, name: 'Admin', username: 'admin', admin: true, mustChangePassword: true });

  // Until the password is changed, the app stays shut.
  expect((await ask('/api/folders')).status).toBe(403);
  expect((await post(ME_PATH, { name: 'Boss' })).status).toBe(403);
  expect((await addUser('jordan')).status).toBe(403);
  expect(await socketFrom()).toBe(403);
  expect(await error(await setPassword(FIRST_ADMIN.password, FIRST_ADMIN.password))).toMatch(/different/);
  expect(await error(await setPassword(FIRST_ADMIN.password, 'short'))).toMatch(/too short/i);
  expect((await setPassword('not the password', PASSWORD)).status).toBe(400);
  expect((await setPassword(undefined as never, undefined as never)).status).toBe(400);
  expect((await whoAmI()).mustChangePassword).toBe(true);

  // Someone else who logged in with the default password is logged out the moment a new one is picked.
  const other = await logIn(FIRST_ADMIN.username, FIRST_ADMIN.password);
  expect((await setPassword(FIRST_ADMIN.password, PASSWORD)).status).toBe(200);
  expect((await as(other, () => ask(ME_PATH))).status).toBe(401);
  // That goes for later changes too, and for the tabs the other login has open.
  const theirs = await as(await logIn(FIRST_ADMIN.username, PASSWORD), connect);
  expect((await setPassword(PASSWORD, 'another password')).status).toBe(200);
  await theirs.closed;
  expect((await setPassword('another password', PASSWORD)).status).toBe(200);
  expect((await whoAmI()).mustChangePassword).toBe(false);
  expect((await ask('/api/folders')).status).toBe(200);
  expect(await logIn(FIRST_ADMIN.username, FIRST_ADMIN.password)).toBe('');
  expect(await logIn(FIRST_ADMIN.username, PASSWORD)).not.toBe('');

  // The old thread and the message in it are the admin's now. What Claude said is nobody's.
  const tab = await connect();
  // Like every thread from before threads could be shared, it is private to whoever it belongs to.
  expect(tab.hello.threads).toMatchObject([{ id: old.id, people: [me.id], createdBy: me.id, visibility: 'private' }]);
  await tab.open(old.id);
  expect(tab.items(old.id)).toEqual([{ ...before[0], userId: me.id }, before[1], before[2]]);
  expect(db.select().from(threads).get()!.createdBy).toBe(me.id);

  // A restart does not make a second admin, and leaves the password alone.
  await serve(TWO_TURNS);
  expect((await connect()).hello.people).toHaveLength(1);
  expect(await logIn(FIRST_ADMIN.username, FIRST_ADMIN.password)).toBe('');
});

test('an admin makes an account, and its owner picks a password of their own on first login', async () => {
  const tab = await connect();
  // The admin does not pick the temporary password. The server makes one and says it in its answer only.
  const { password, ...jordan } = await given(await post(USERS_PATH, { ...NEW, password: 'typed by the admin' }));
  expect(password).toMatch(STRONG);
  expect(await logIn('jordan.lee', 'typed by the admin')).toBe('');
  // Usernames are kept in small letters. Everyone connected hears about the new teammate, not the password.
  expect(jordan).toEqual({ id: jordan.id, name: 'Jordan', username: 'jordan.lee', admin: false, deleted: false });
  expect((await tab.until('person')).person).toEqual(jordan);

  // What cannot be an account says why, in words for the admin who typed it.
  expect(await error(await addUser('jordan.lee'))).toMatch(/already taken/i);
  expect(await error(await addUser('jo'))).toMatch(/too short/i);
  expect(await error(await addUser('jordan lee'))).toMatch(/username/i);
  expect((await post(USERS_PATH, {})).status).toBe(400);
  // Without a display name, the username stands in for it. Every account gets a password of its own.
  const robin = await given(await addUser('robin', '  '));
  expect(robin.name).toBe('robin');
  expect(robin.password).toMatch(STRONG);
  expect(robin.password).not.toBe(password);

  // The temporary password only opens the screen that asks for a new one.
  cookie = await logIn('JORDAN.LEE', password);
  expect(await whoAmI()).toEqual({ ...jordan, mustChangePassword: true });
  expect((await ask('/api/folders')).status).toBe(403);
  expect(await socketFrom()).toBe(403);
  expect((await setPassword(password, 'jordan password')).status).toBe(200);
  expect((await ask('/api/folders')).status).toBe(200);
  expect(await socketFrom()).toBe('open');

  // Someone who is not an admin cannot make or change accounts.
  for (const path of [USERS_PATH, `${USERS_PATH}/${jordan.id}/admin`, `${USERS_PATH}/${jordan.id}/delete`]) {
    expect((await post(path, { username: 'sam', admin: true })).status, path).toBe(403);
  }
  expect((await post(`${USERS_PATH}/${tab.hello.people[0].id}/password`, {})).status).toBe(403);
  // Nor see what the machine spent: its logs are of everyone's work.
  expect((await ask(USAGE_PATH)).status).toBe(403);
  expect((await connect()).hello.people.map((person) => person.username)).toEqual(['admin', 'jordan.lee', 'robin']);
});

test('a message says who wrote it, and a thread lists everyone who wrote in it', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const thread = await startThread('make notes', PUBLIC);
  expect(thread.people).toEqual([admin.id]);
  await tab.open(thread.id);
  await tab.status(thread.id, 'done');

  await as(jordan.cookie, () => say(thread, 'read both files'));
  const joined = await tab.until('thread', (e) => e.thread.people.length === 2);
  expect(joined.thread.people).toEqual([admin.id, jordan.id]);
  await tab.status(thread.id, 'done');
  const wrote = tab
    .items(thread.id)
    .flatMap((item) => (item.kind === 'message' ? [[item.by, item.text.slice(0, 15), item.userId]] : []));
  expect(wrote).toEqual([
    ['user', 'make notes', admin.id],
    ['claude', 'Done — notes.tx', undefined],
    ['user', 'read both files', jordan.id],
    ['claude', 'math.js is a si', undefined],
  ]);

  // Writing again does not list a person twice. A tab opened later is told the same.
  await say(thread, 'thanks');
  await as(jordan.cookie, () => say(thread, 'thanks'));
  const late = await as(jordan.cookie, connect);
  expect(late.hello.threads[0].people).toEqual([admin.id, jordan.id]);
  expect(late.hello.people.map((person) => person.name)).toEqual(['Admin', 'Jordan']);
  expect(db.select().from(threads).get()!.createdBy).toBe(admin.id);
});

test('a new display name is told to everyone', async () => {
  const tab = await connect();
  const me = await whoAmI();
  expect((await post(ME_PATH, { name: '  Marcho  ' })).status).toBe(200);
  expect((await tab.until('person')).person).toEqual({ ...tab.hello.people[0], name: 'Marcho' });
  expect((await whoAmI()).name).toBe('Marcho');
  expect((await connect()).hello.people).toMatchObject([{ id: me.id, name: 'Marcho', username: 'admin' }]);

  for (const name of ['', '   ', 'x'.repeat(51), 7, undefined]) {
    expect((await post(ME_PATH, { name })).status, String(name)).toBe(400);
  }
  expect((await whoAmI()).name).toBe('Marcho');
  expect((await addUser('jordan', 'x'.repeat(51))).status).toBe(400);
});

test('a login that is used does not run out, and a site that is not ours cannot log anyone in or out', async () => {
  // Three days on, the login has four of its seven days left.
  const [row] = db.select().from(sessions).all();
  db.update(sessions)
    .set({ updatedAt: new Date(Date.now() - 3 * DAY), expiresAt: new Date(Date.now() + 4 * DAY) })
    .run();
  const res = await ask('/api/folders');
  expect(res.status).toBe(200);
  // The browser gets a cookie that lasts the full week again, and the login itself does too.
  expect(res.headers.getSetCookie().join()).toMatch(/Max-Age=604800/);
  expect(db.select().from(sessions).get()!.expiresAt.getTime()).toBeGreaterThan(row.expiresAt.getTime() - DAY);

  // Behind a tunnel, our own pages come from the address the tunnel has.
  const viaProxy = { origin: 'https://team.example', 'x-forwarded-host': 'team.example' };
  const login = { method: 'POST', body: JSON.stringify({ username: FIRST_ADMIN.username, password: PASSWORD }) };
  expect((await ask(LOGIN_PATH, { ...login, headers: viaProxy })).status).toBe(200);
  expect((await ask(LOGIN_PATH, { ...login, headers: { origin: 'https://evil.example' } })).status).toBe(403);
  const logout = { method: 'POST', body: '{}' };
  expect((await ask(LOGOUT_PATH, { ...logout, headers: { origin: 'https://evil.example' } })).status).toBe(403);
  // Neither can a request that does not say which site it comes from.
  const { origin: _, ...noSite } = browser();
  expect((await fetch(url(LOGOUT_PATH), { ...logout, headers: noSite })).status).toBe(403);
  expect((await ask(ME_PATH)).status).toBe(200);
});

test('admins make and unmake admins, but one always stays', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan');
  const tab = await connect();
  const setAdmin = (id: string, admin: boolean) => post(`${USERS_PATH}/${id}/admin`, { admin });

  expect((await as(jordan.cookie, () => addUser('robin'))).status).toBe(403);
  expect((await setAdmin(jordan.id, true)).status).toBe(200);
  expect((await tab.until('person')).person).toMatchObject({ id: jordan.id, admin: true });
  expect((await as(jordan.cookie, () => addUser('robin'))).status).toBe(200);

  // With two admins, either can step down or be taken down. The one left cannot.
  expect((await as(jordan.cookie, () => setAdmin(admin.id, false))).status).toBe(200);
  expect((await addUser('sam')).status).toBe(403);
  expect(await error(await as(jordan.cookie, () => setAdmin(jordan.id, false)))).toMatch(/at least one admin/);
  expect((await as(jordan.cookie, whoAmI)).admin).toBe(true);
  expect((await as(jordan.cookie, () => setAdmin('nobody', true))).status).toBe(404);
});

test('a deleted account is logged out at once, keeps its name on what it wrote, and frees its username', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan', 'Jordan');
  const thread = await startThread('make notes', PUBLIC);
  await as(jordan.cookie, () => say(thread, 'read both files'));
  const theirs = await as(jordan.cookie, connect);
  const tab = await connect();
  const remove = (id: string) => post(`${USERS_PATH}/${id}/delete`);

  expect(await error(await remove(admin.id))).toMatch(/your own account/);
  expect((await remove(jordan.id)).status).toBe(200);
  await theirs.closed;
  expect((await as(jordan.cookie, () => ask(ME_PATH))).status).toBe(401);
  expect(await as(jordan.cookie, socketFrom)).toBe(401);
  expect(await logIn('jordan', 'jordan password')).toBe('');

  // Everyone still knows whose messages those were.
  const left = { id: jordan.id, name: 'Jordan', username: null, admin: false, deleted: true };
  expect((await tab.until('person')).person).toEqual(left);
  const late = await connect();
  expect(late.hello.people).toEqual([tab.hello.people[0], left]);
  expect(late.hello.threads[0].people).toEqual([admin.id, jordan.id]);
  await late.open(thread.id);
  expect(late.items(thread.id).filter((item) => item.kind === 'message' && item.userId === jordan.id)).toHaveLength(1);

  // An account that is gone cannot be changed, and its username can go to someone new.
  expect((await remove(jordan.id)).status).toBe(404);
  expect((await post(`${USERS_PATH}/${jordan.id}/admin`, { admin: true })).status).toBe(404);
  expect((await post(`${USERS_PATH}/${jordan.id}/password`, {})).status).toBe(404);
  const next = await teammate('jordan', 'Jordan B');
  expect(next.id).not.toBe(jordan.id);
  expect((await as(next.cookie, () => ask('/api/folders'))).status).toBe(200);
});

test('a password reset by an admin logs the person out and makes them pick a new one', async () => {
  const jordan = await teammate('jordan');
  const theirs = await as(jordan.cookie, connect);
  const reset = async (body: object) => given(await post(`${USERS_PATH}/${jordan.id}/password`, body));

  // The admin does not pick this one either. The server's answer is the password it made and nothing else.
  const { password: first, ...rest } = await reset({ password: 'typed by the admin' });
  expect(first).toMatch(STRONG);
  expect(rest).toEqual({});
  await theirs.closed;
  expect((await as(jordan.cookie, () => ask(ME_PATH))).status).toBe(401);
  expect(await logIn('jordan', 'jordan password')).toBe('');
  expect(await logIn('jordan', 'typed by the admin')).toBe('');

  // A password that was shown and lost is replaced by resetting again. Only the newest one works.
  const { password: second } = await reset({});
  expect(second).toMatch(STRONG);
  expect(second).not.toBe(first);
  expect(await logIn('jordan', first)).toBe('');

  cookie = await logIn('jordan', second);
  expect((await whoAmI()).mustChangePassword).toBe(true);
  expect((await ask('/api/folders')).status).toBe(403);
  expect((await setPassword(second, 'jordan password 2')).status).toBe(200);
  expect((await ask('/api/folders')).status).toBe(200);
  expect(await logIn('jordan', second)).toBe('');
});

test('told that people come in over https, the login cookie is for https only', async () => {
  const cookieLine = async () =>
    (await post(LOGIN_PATH, { username: FIRST_ADMIN.username, password: PASSWORD })).headers.getSetCookie()[0];
  expect(await cookieLine()).not.toMatch(/Secure/);

  server.close();
  const deps = { db, query: claude.query, home, images, worktrees, secret: 'test' };
  server = await startServer(0, { ...deps, https: true });
  const secure = await cookieLine();
  expect(secure).toMatch(/; Secure/);
  // The cookie from before the switch has another name and no longer counts. The new one does.
  expect((await ask(ME_PATH)).status).toBe(401);
  cookie = secure.split(';')[0];
  expect((await ask(ME_PATH)).status).toBe(200);
  expect(await socketFrom()).toBe('open');
});

// What an automation is made with. It runs every day unless a test says otherwise.
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const DIGEST = { text: 'write a digest', time: '09:00', days: EVERY_DAY, from: 'main', ...HAIKU };
async function automate(parts: object = {}) {
  const channel = await addChannel();
  const res = await post(AUTOMATIONS_PATH, { channelId: channel.id, ...DIGEST, ...parts });
  return (await res.json()) as Automation;
}
const change = (automation: Automation, parts: object) =>
  post(`${AUTOMATIONS_PATH}/${automation.id}`, { ...automation, ...parts });
const remove = (automation: Automation) => post(`${AUTOMATIONS_PATH}/${automation.id}/delete`);
const allThreads = () => db.select().from(threads).all();

// Stops the clock at half a minute past a minute, so that the server's next look falls in the minute after.
// Gives back what a schedule needs to name a moment that many minutes from now.
function stopClock() {
  const now = new Date();
  now.setSeconds(30, 0);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now });
  return (minutes: number) => {
    const at = new Date(now.getTime() + minutes * 60_000 - 30_000);
    return { time: at.toTimeString().slice(0, 5), days: [(at.getDay() + 6) % 7] };
  };
}
const aMinuteLater = () => vi.advanceTimersByTime(CHECK_MS);

test('an automation is made, changed, paused and deleted, and every device hears of it', async () => {
  const tab = await connect();
  const made = await automate();
  expect(made).toMatchObject({ ...DIGEST, on: true, createdBy: tab.hello.people[0].id });
  // It runs next at nine, today or tomorrow (a day that can be an hour longer when the clocks change).
  expect(new Date(made.nextAt!).toTimeString().slice(0, 5)).toBe('09:00');
  expect(made.nextAt! - Date.now()).toBeLessThanOrEqual(DAY + 60 * 60_000);
  // The first message says how far the server's clock is ahead of UTC, so the web app can name that nine.
  // JavaScript counts the other way around, so the two add up to nothing.
  expect(tab.hello.utcOffset + new Date().getTimezoneOffset()).toBe(0);
  expect((await tab.until('automation')).automation).toEqual(made);

  const paused = {
    ...made,
    text: 'write a long digest',
    time: '18:30',
    days: [0, 4],
    ...OPUS,
    on: false,
    nextAt: null,
  };
  expect(await (await change(made, paused)).json()).toEqual(paused);
  expect((await tab.until('automation')).automation).toEqual(paused);
  // A device that connects later gets it too.
  expect((await connect()).hello.automations).toEqual([paused]);

  expect((await remove(made)).status).toBe(200);
  expect(await tab.until('automation-gone')).toMatchObject({ id: made.id });
  expect((await connect()).hello.automations).toEqual([]);
  expect((await remove(made)).status).toBe(404);
});

test('when its time comes, an automation sends its message in a fresh thread in a new worktree, as whoever made it', async () => {
  const at = stopClock();
  await serve(TWO_TURNS, NAMING);
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const digest = await as(jordan.cookie, () => automate({ ...at(1), visibility: 'public' }));
  // These three are due at the same moment, and must not run: one is paused, one is deleted, one is for another day.
  await automate({ ...at(1), text: 'paused' }).then((made) => change(made, { on: false }));
  await automate({ ...at(1), text: 'deleted' }).then(remove);
  await automate({ ...at(1), text: 'another day', days: [(at(1).days[0] + 1) % 7] });

  aMinuteLater();
  const { thread } = await tab.until('thread', (e) => e.thread.automationId !== null);
  expect(thread).toMatchObject({ automationId: digest.id, title: 'write a digest', people: [jordan.id], ...PUBLIC });
  expect(thread).toMatchObject({
    branch: `acocrew/${thread.id.slice(0, 8)}`,
    path: join(worktrees, 'shop', thread.id.slice(0, 8)),
  });
  // Every device is told when it runs next: at the same time on that day a week later.
  const next = await tab.until(
    'automation',
    (e) => e.automation.id === digest.id && e.automation.nextAt !== digest.nextAt,
  );
  expect(Math.round((next.automation.nextAt! - digest.nextAt!) / DAY)).toBe(7);

  await tab.open(thread.id);
  await tab.status(thread.id, 'done');
  expect(tab.screen(thread.id)[0]).toBe('message: write a digest');
  expect(claude.calls).toMatchObject([{ cwd: thread.path, model: HAIKU.model, resume: undefined }]);
  expect(claude.said).toEqual(['write a digest']);
  // Like any new thread, it gets a proper name.
  expect(claude.named).toHaveLength(1);

  // One run per moment, and only of what was due: a minute later it is another automation's turn.
  const second = await automate({ ...at(2), text: 'second' });
  aMinuteLater();
  await tab.until('thread', (e) => e.thread.automationId === second.id);
  expect(allThreads().map((row) => row.automationId)).toEqual([digest.id, second.id]);
});

test('a run that was missed while the server was off is skipped', async () => {
  const at = stopClock();
  await serve(TWO_TURNS);
  const tab = await connect();
  await automate({ ...at(1), text: 'missed' });
  const later = await automate({ ...at(6), text: 'on time' });
  server.close();
  vi.advanceTimersByTime(5 * CHECK_MS);

  await serve(TWO_TURNS);
  const back = await connect();
  aMinuteLater();
  const { thread } = await back.until('thread', (e) => e.thread.automationId !== null);
  expect(thread).toMatchObject({ automationId: later.id, title: 'on time' });
  // Long enough for the missed one to have started too, if it were going to.
  await back.status(thread.id, 'done');
  expect(allThreads()).toHaveLength(1);
  expect(tab.events.filter((e) => e.type === 'thread')).toEqual([]);
});

test('an automation can be run right away, also while paused, and its threads stay when it is deleted', async () => {
  const tab = await connect();
  const made = await automate();
  await change(made, { on: false });
  const thread = (await (await post(`${AUTOMATIONS_PATH}/${made.id}/run`)).json()) as Thread;
  expect(thread).toMatchObject({ automationId: made.id, title: 'write a digest', status: 'working' });
  await tab.status(thread.id, 'done');

  await remove(made);
  expect((await connect()).hello.threads).toMatchObject([{ id: thread.id, automationId: null }]);
  expect((await post(`${AUTOMATIONS_PATH}/${made.id}/run`)).status).toBe(404);
});

test('an automation whose branch is gone starts no thread and says why, and can still be paused', async () => {
  git(shop, 'branch', 'short-lived');
  const made = await automate({ from: 'short-lived' });
  git(shop, 'branch', '-D', 'short-lived');
  const res = await post(`${AUTOMATIONS_PATH}/${made.id}/run`);
  expect([res.status, await error(res)]).toEqual([400, 'Pick a branch to start from, or a worktree that exists.']);
  expect(allThreads()).toEqual([]);
  expect(await (await change(made, { on: false })).json()).toMatchObject({ on: false, from: 'short-lived' });
});

test('a time that had passed already when the automation was saved waits for its next day', async () => {
  const at = stopClock();
  await serve(TWO_TURNS);
  const tab = await connect();
  // Half a minute after its time, one is made and another is switched back on. Both say they run next week.
  const paused = await automate({ ...at(1), text: 'switched on late' }).then(async (made) => {
    await change(made, { on: false });
    return made;
  });
  vi.advanceTimersByTime(CHECK_MS / 2 + 1000);
  const late = await automate({ ...at(1), text: 'made late' });
  await change(paused, { on: true });
  expect(Math.round((late.nextAt! - Date.now()) / DAY)).toBe(7);
  const due = await automate({ ...at(2), text: 'on time' });

  // The server's next look comes half a minute after that time. Neither runs. A look later, the one for the
  // minute after does.
  vi.advanceTimersByTime(CHECK_MS / 2 - 1000);
  aMinuteLater();
  const { thread } = await tab.until('thread', (e) => e.thread.automationId !== null);
  await tab.status(thread.id, 'done');
  expect(allThreads().map((row) => row.automationId)).toEqual([due.id]);
});

test('an automation needs a message, a real time, a day, a branch git lists and a full set of settings', async () => {
  const made = await automate();
  const bad = [
    { channelId: 'nope' },
    { text: '  ' },
    { time: '9:00' },
    { time: '24:00' },
    { time: '09:60' },
    { days: [] },
    { days: [7] },
    { days: 'monday' },
    { from: 'nope' },
    { from: undefined },
    { model: 'gpt' },
    { access: 'root' },
  ];
  for (const parts of bad) {
    const body = { channelId: made.channelId, ...DIGEST, ...parts };
    expect((await post(AUTOMATIONS_PATH, body)).status, JSON.stringify(parts)).toBe(400);
  }
  expect((await change(made, { time: 'noon' })).status).toBe(400);
  expect((await change(made, { on: 'yes' })).status).toBe(400);
  expect((await post(`${AUTOMATIONS_PATH}/nope`, made)).status).toBe(404);
  expect((await connect()).hello.automations).toEqual([made]);
  // Without a login there is nothing to make, change, run or delete.
  cookie = '';
  for (const path of ['', `/${made.id}`, `/${made.id}/run`, `/${made.id}/delete`])
    expect((await post(AUTOMATIONS_PATH + path, made)).status, path).toBe(401);
});

// Who can see what. A thread and an automation are private unless made public.
const show = (thread: Thread, visibility: unknown) => post(`/api/threads/${thread.id}/visibility`, { visibility });
const share = (thread: Thread, userId: unknown, shared: unknown = true) =>
  post(`/api/threads/${thread.id}/shares`, { userId, shared });
// What people write to each other in a thread, and what they say they have read of it.
const write = (thread: Thread, text: unknown) => post(`/api/threads/${thread.id}/chats`, { text });
const read = (thread: Thread, id: unknown) => post(`/api/threads/${thread.id}/chats/seen`, { id });
// Everything a browser can ask about one thread.
const reach = (thread: Thread) =>
  Promise.all([
    say(thread, 'let me in'),
    answer(thread, { toolId: 'nope', decision: 'approve' }),
    post(`/api/threads/${thread.id}/stop`),
    post(`/api/threads/${thread.id}/pin`, { pinned: true }),
    post(`/api/threads/${thread.id}/seen`, { at: 1 }),
    write(thread, 'let me in'),
    read(thread, 1),
    show(thread, 'public'),
    share(thread, 'nobody'),
    post(`/api/threads/${thread.id}/title`, { title: 'mine' }),
    post(`/api/threads/${thread.id}/retitle`),
    post(`/api/threads/${thread.id}/delete`),
    ask(`${COMMANDS_PATH}?thread=${thread.id}`),
  ]);
// What this tab was told about threads and what is in them.
const heard = (tab: Awaited<ReturnType<typeof connect>>) =>
  tab.events.filter((e) => ['thread', 'thread-gone', 'items', 'item', 'delta'].includes(e.type));

test('a new thread is private: only whoever started it gets it, and to anyone else it does not exist', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const thread = await startThread('make notes');
  expect(thread).toMatchObject({ visibility: 'private', createdBy: admin.id, shared: [] });
  await tab.open(thread.id);
  await tab.status(thread.id, 'done');
  expect(tab.screen(thread.id)).toEqual(TURN_1);

  // The teammate heard nothing while it ran, gets nothing on a reload, and cannot ask for what is in it.
  const late = await as(jordan.cookie, connect);
  expect(late.hello.threads).toEqual([]);
  for (const res of await as(jordan.cookie, () => reach(thread))) expect(res.status, res.url).toBe(404);
  // Nor does opening it by its id get them what is in it, or what happens in it next.
  void late.open(thread.id);
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  expect(heard(late)).toEqual([]);
  expect(heard(theirs)).toEqual([]);
  expect(claude.said).toHaveLength(2);
  expect((await connect()).hello.threads[0]).toMatchObject({ pinnedAt: null, visibility: 'private' });

  // Being an admin changes nothing about that.
  await post(`${USERS_PATH}/${jordan.id}/admin`, { admin: true });
  expect((await as(jordan.cookie, connect)).hello.threads).toEqual([]);
  expect((await as(jordan.cookie, () => say(thread, 'let me in'))).status).toBe(404);

  // A new thread has to say who sees it.
  for (const visibility of ['secret', undefined]) {
    const odd = { channelId: thread.channelId, text: 'hi', path: shop, ...HAIKU, visibility };
    expect((await post('/api/threads', odd)).status).toBe(400);
  }
});

test('a public thread is for everyone, and when its owner makes it private it leaves the other screens at once', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const thread = await startThread('make notes', PUBLIC);
  expect(thread.visibility).toBe('public');
  await theirs.open(thread.id);
  await theirs.status(thread.id, 'done');
  expect(theirs.screen(thread.id)).toEqual(TURN_1);
  expect((await as(jordan.cookie, connect)).hello.threads).toMatchObject([{ id: thread.id }]);

  // Only whoever started it decides who sees it.
  const refused = await as(jordan.cookie, () => show(thread, 'private'));
  expect([refused.status, await error(refused)]).toEqual([403, 'Only the person who started a thread can share it.']);

  expect((await show(thread, 'private')).status).toBe(200);
  expect(await theirs.until('thread-gone')).toEqual({ type: 'thread-gone', id: thread.id });
  expect((await tab.until('thread', (e) => e.thread.visibility === 'private')).thread).toMatchObject({
    id: thread.id,
    createdBy: admin.id,
  });
  // The tab that had it open hears nothing of what happens in it from now on.
  const before = heard(theirs).length;
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  expect(heard(theirs)).toHaveLength(before);
  for (const res of await as(jordan.cookie, () => reach(thread))) expect(res.status, res.url).toBe(404);
  expect(claude.said).toHaveLength(2);
});

test('the owner shares a private thread with people and takes that back, and the list is kept while the thread is public', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const robin = await teammate('robin', 'Robin');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const robins = await as(robin.cookie, connect);
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');

  // Shared with Jordan: it shows up on their screen, and they can do what the owner can, except share it.
  expect((await share(thread, jordan.id)).status).toBe(200);
  const got = (await theirs.until('thread')).thread;
  expect(got).toMatchObject({ id: thread.id, visibility: 'private', shared: [jordan.id], status: 'done' });
  expect((await tab.until('thread', (e) => e.thread.shared.length === 1)).thread).toEqual(got);
  await as(jordan.cookie, async () => {
    await theirs.open(thread.id);
    expect(theirs.screen(thread.id)).toEqual(TURN_1);
    expect((await say(thread, 'read both files')).status).toBe(200);
    await theirs.status(thread.id, 'done');
    expect((await post(`/api/threads/${thread.id}/pin`, { pinned: true })).status).toBe(200);
    expect((await post(`/api/threads/${thread.id}/stop`)).status).toBe(200);
    // Claude is not asking anything right now, but the answer got as far as Claude.
    expect((await answer(thread, { toolId: 'nope', decision: 'approve' })).status).toBe(409);
    expect((await show(thread, 'public')).status).toBe(403);
    expect((await share(thread, robin.id)).status).toBe(403);
    expect((await share(thread, jordan.id, false)).status).toBe(403);
    expect((await connect()).hello.threads).toMatchObject([{ id: thread.id, people: [got.createdBy, jordan.id] }]);
  });
  expect(heard(robins)).toEqual([]);

  // Public: Robin gets it too. Private again: Robin loses it, and Jordan is still on the list.
  await show(thread, 'public');
  expect((await robins.until('thread')).thread).toMatchObject({ visibility: 'public', shared: [jordan.id] });
  await show(thread, 'private');
  expect(await robins.until('thread-gone')).toMatchObject({ id: thread.id });
  expect((await theirs.until('thread', (e) => e.thread.visibility === 'private')).thread.shared).toEqual([jordan.id]);
  expect(theirs.events.some((e) => e.type === 'thread-gone')).toBe(false);

  // Taken back: gone from Jordan's screen, and no longer theirs to write in.
  await share(thread, jordan.id, false);
  expect(await theirs.until('thread-gone')).toMatchObject({ id: thread.id });
  expect((await as(jordan.cookie, () => say(thread, 'still here?'))).status).toBe(404);
  expect((await as(jordan.cookie, connect)).hello.threads).toEqual([]);
  expect((await connect()).hello.threads).toMatchObject([{ id: thread.id, shared: [] }]);

  // Two changes made at the same moment both count, and adding someone twice lists them once.
  await Promise.all([share(thread, jordan.id), share(thread, robin.id), share(thread, jordan.id)]);
  expect((await connect()).hello.threads[0].shared.toSorted()).toEqual([jordan.id, robin.id].toSorted());
  await Promise.all([share(thread, jordan.id, false), share(thread, robin.id, false)]);

  // Only someone else with an account can be added.
  await post(`${USERS_PATH}/${robin.id}/delete`);
  for (const bad of ['nobody', robin.id, got.createdBy, undefined]) {
    expect((await share(thread, bad)).status, String(bad)).toBe(400);
  }
  expect((await share(thread, jordan.id, 'yes')).status).toBe(400);
  expect((await show(thread, 'secret')).status).toBe(400);
  expect((await show(thread, undefined)).status).toBe(400);
  expect((await post('/api/threads/nope/visibility', { visibility: 'public' })).status).toBe(404);
  expect((await connect()).hello.threads).toMatchObject([{ visibility: 'private', shared: [] }]);
});

test('a private automation and the threads it starts are its maker’s alone, a public one is for everyone, and a change only counts for new runs', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const made = await automate();
  expect(made).toMatchObject({ visibility: 'private', createdBy: admin.id });
  const run = async () => (await (await post(`${AUTOMATIONS_PATH}/${made.id}/run`)).json()) as Thread;
  const first = await run();
  expect(first.visibility).toBe('private');
  await tab.status(first.id, 'done');

  // To the teammate there is no automation and no thread.
  await as(jordan.cookie, async () => {
    expect((await connect()).hello).toMatchObject({ automations: [], threads: [] });
    for (const path of [`/${made.id}`, `/${made.id}/run`, `/${made.id}/delete`])
      expect((await post(AUTOMATIONS_PATH + path, made)).status, path).toBe(404);
  });
  expect(theirs.events.filter((e) => e.type !== 'hello' && e.type !== 'channel')).toEqual([]);

  // Made public: the automation shows up for everyone, and so do the threads it starts from now on.
  const open = { ...made, visibility: 'public' };
  expect(await (await change(made, open)).json()).toMatchObject({ visibility: 'public' });
  expect((await theirs.until('automation')).automation).toMatchObject({ id: made.id, visibility: 'public' });
  const second = await as(jordan.cookie, run);
  expect(second).toMatchObject({ visibility: 'public', createdBy: admin.id, automationId: made.id });
  await theirs.status(second.id, 'done');
  expect((await as(jordan.cookie, connect)).hello.threads.map((t) => t.id)).toEqual([second.id]);

  // A teammate can change a public automation, but not who sees it.
  await as(jordan.cookie, async () => {
    expect((await change(made, { ...open, text: 'write a short digest' })).status).toBe(200);
    expect((await change(made, { ...open, visibility: 'private' })).status).toBe(403);
    expect((await change(made, { ...open, visibility: 'secret' })).status).toBe(400);
  });

  // Private again: it leaves the teammate's screen. The thread from while it was public stays theirs to see.
  await change(made, { ...open, visibility: 'private' });
  expect(await theirs.until('automation-gone')).toMatchObject({ id: made.id });
  const late = (await as(jordan.cookie, connect)).hello;
  expect(late.automations).toEqual([]);
  expect(late.threads.map((t) => t.id)).toEqual([second.id]);
  expect((await remove(made)).status).toBe(200);
  await tab.until('automation-gone');
  expect(theirs.events.filter((e) => e.type === 'automation-gone')).toHaveLength(1);
});

test('a private automation that runs when its time comes is heard of by its maker alone', async () => {
  const at = stopClock();
  await serve(TWO_TURNS);
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const digest = await as(jordan.cookie, () => automate(at(1)));

  aMinuteLater();
  const { thread } = await theirs.until('thread');
  expect(thread).toMatchObject({ automationId: digest.id, visibility: 'private', createdBy: jordan.id });
  // Its maker is told when it runs next.
  expect((await theirs.until('automation', (e) => e.automation.nextAt !== digest.nextAt)).automation.id).toBe(
    digest.id,
  );
  await theirs.status(thread.id, 'done');
  expect(tab.events.filter((e) => e.type === 'automation')).toEqual([]);
  expect(heard(tab)).toEqual([]);
});

test('a deleted account’s private threads stay hidden, and its private automations stop running', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const robin = await teammate('robin', 'Robin');
  const tab = await connect();
  const made = await as(jordan.cookie, async () => {
    const theirs = await connect();
    const thread = await startThread('make notes');
    await theirs.status(thread.id, 'done');
    await automate();
    await share(await startThread('for robin'), robin.id);
    const open = await automate({ visibility: 'public', text: 'for everyone' });
    return { thread, open };
  });
  await post(`${USERS_PATH}/${jordan.id}/delete`);

  const late = (await connect()).hello;
  expect(late.threads).toEqual([]);
  expect(late.automations).toMatchObject([{ id: made.open.id, on: true }]);
  expect((await say(made.thread, 'whose is this?')).status).toBe(404);
  // What they shared before stays with whoever it was shared with.
  expect((await as(robin.cookie, connect)).hello.threads).toMatchObject([{ title: 'for robin', shared: [robin.id] }]);
  expect(heard(tab)).toEqual([]);
  const kept = db.select().from(automations).all();
  expect(kept.map((row) => [row.text, row.on])).toEqual([
    ['write a digest', false],
    ['for everyone', true],
  ]);
});

test('an admin sees the GitHub accounts of the machine and switches between them, and the other admins are told', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const robin = await teammate('robin', 'Robin');
  await post(`${USERS_PATH}/${robin.id}/admin`, { admin: true });
  const theirs = await as(robin.cookie, connect);
  const outsider = await as(jordan.cookie, connect);
  // Nothing of what gh prints besides the host, the name and which one is active is passed on.
  expect(await githubAccounts(await ask(GITHUB_PATH))).toEqual([
    { ...MONA, active: true },
    { ...HUBOT, active: false },
  ]);

  const switched = [
    { ...MONA, active: false },
    { ...HUBOT, active: true },
  ];
  expect(await githubAccounts(await post(GITHUB_PATH, HUBOT))).toEqual(switched);
  expect((await theirs.until('github')).accounts).toEqual(switched);
  // It is the machine's account that changed, so it is still that one when asked again, by any admin.
  expect(await as(robin.cookie, async () => githubAccounts(await ask(GITHUB_PATH)))).toEqual(switched);

  // Someone who is not an admin can neither look nor switch, and is not told.
  await as(jordan.cookie, async () => {
    expect((await ask(GITHUB_PATH)).status).toBe(403);
    expect((await post(GITHUB_PATH, MONA)).status).toBe(403);
  });
  await post(ME_PATH, { name: 'Boss' });
  await outsider.until('person', (e) => e.person.name === 'Boss');
  expect(outsider.events.filter((e) => e.type === 'github')).toEqual([]);
  expect(await githubAccounts(await ask(GITHUB_PATH))).toEqual(switched);
});

test('only a GitHub account that is logged in on the machine can be switched to', async () => {
  const bad = [
    { host: 'github.com', login: 'nobody' },
    { host: 'evil.example', login: 'monalisa' },
    { host: '--help', login: 'monalisa' },
    { login: 'hubot' },
    {},
  ];
  for (const body of bad) expect((await post(GITHUB_PATH, body)).status, JSON.stringify(body)).toBe(400);
  expect(await githubAccounts(await ask(GITHUB_PATH))).toEqual([
    { ...MONA, active: true },
    { ...HUBOT, active: false },
  ]);
});

test('each GitHub host has an active account of its own', async () => {
  // A company's own GitHub next to github.com, the way gh lists a second host.
  const status = JSON.parse(readFileSync(TWO_ACCOUNTS, 'utf8'));
  const work = { host: 'github.acme.example', login: 'mona-acme' };
  const bot = { host: 'github.acme.example', login: 'deploy-bot' };
  status.hosts[work.host] = [
    { ...status.hosts['github.com'][0], ...work },
    { ...status.hosts['github.com'][1], ...bot },
  ];
  writeFileSync(githubLogins, JSON.stringify(status));

  expect(await githubAccounts(await post(GITHUB_PATH, bot))).toEqual([
    { ...MONA, active: true },
    { ...HUBOT, active: false },
    { ...work, active: false },
    { ...bot, active: true },
  ]);
});

test('with nobody logged in to GitHub the list is empty, and on a machine without gh there is no list', async () => {
  // What a real gh prints when nobody is logged in.
  writeFileSync(githubLogins, '{"hosts":{}}');
  expect(await githubAccounts(await ask(GITHUB_PATH))).toEqual([]);

  gh = join(home, 'no-gh-here');
  await serve(TWO_TURNS);
  const res = await ask(GITHUB_PATH);
  expect([res.status, await githubAccounts(res)]).toEqual([200, null]);
  expect((await post(GITHUB_PATH, MONA)).status).toBe(400);
});

test('a gh that cannot say who is logged in gets the admin the reason, not a broken page', async () => {
  // The program stops with an error, the way a gh too old to know `--json` does.
  writeFileSync(githubLogins, 'not json');
  const res = await ask(GITHUB_PATH);
  expect(res.status).toBe(400);
  expect(await error(res)).toBeTruthy();
});

type Tab = Awaited<ReturnType<typeof connect>>;
// What a tab that opens the thread now is given of its chat.
const chatOf = async (thread: Thread) => {
  const tab = await connect();
  await tab.open(thread.id);
  const { chats, chatSeen } = tab.events.findLast((e) => e.type === 'items')!;
  return { said: chats.map((chat) => chat.text), chatSeen };
};
// Waits until the tab is told this much chat is new in the thread.
const unread = async (tab: Tab, thread: Thread, count: number) =>
  (await tab.until('unread', (e) => e.unread[thread.id]?.count === count)).unread[thread.id];

test('people write to each other in a thread: everyone who sees it gets it, it is kept, and Claude never hears of it', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const thread = await startThread('make notes', PUBLIC);
  await tab.open(thread.id);
  const done = await tab.status(thread.id, 'done');
  expect(await chatOf(thread)).toEqual({ said: [], chatSeen: 0 });
  const logged = db.select().from(events).all().length;

  const res = await as(jordan.cookie, () => write(thread, '  looks good to me  '));
  expect(res.status).toBe(200);
  const chat = (await res.json()) as Chat;
  expect(chat).toMatchObject({ userId: jordan.id, text: 'looks good to me', tagged: [] });
  // The tab that has the thread open hears of it, and so does one that is somewhere else in the app.
  expect(await tab.until('chat')).toEqual({ type: 'chat', threadId: thread.id, chat });
  expect(await theirs.until('chat')).toEqual({ type: 'chat', threadId: thread.id, chat });
  // Writing in the chat is taking part in the thread. It is not news about Claude, so the thread is no newer.
  const joined = (await tab.until('thread', (e) => e.thread.people.length === 2)).thread;
  expect(joined).toMatchObject({ people: [admin.id, jordan.id], updatedAt: done.updatedAt, status: 'done' });

  // Whoever writes has read everything up to their own message.
  expect(await unread(tab, thread, 1)).toEqual({ count: 1, tagged: false });
  await write(thread, 'thanks');
  const last = (await (await write(thread, 'thanks')).json()) as Chat;
  expect(await unread(tab, thread, 0)).toEqual({ count: 0, tagged: false });
  expect(await chatOf(thread)).toEqual({ said: ['looks good to me', 'thanks', 'thanks'], chatSeen: last.id });
  expect((await connect()).hello.threads[0].people).toEqual([admin.id, jordan.id]);

  // Nothing of it reached Claude, or the log of what Claude and people said to each other.
  expect(claude.said).toHaveLength(1);
  expect(db.select().from(events).all()).toHaveLength(logged);
  expect(tab.screen(thread.id)).toEqual(TURN_1);

  for (const text of ['', '   ', 5, undefined]) expect((await write(thread, text)).status, String(text)).toBe(400);
  expect((await post('/api/threads/nope/chats', { text: 'hi' })).status).toBe(404);
});

test('a chat message is new to whoever takes part in the thread or is tagged, on all their devices, until they had it on screen', async () => {
  const admin = await whoAmI();
  const jordan = await teammate('jordan', 'Jordan');
  const robin = await teammate('Robin.Lee', 'Robin');
  const tab = await connect();
  const phone = await connect();
  const robins = await as(robin.cookie, connect);
  const thread = await startThread('make notes', PUBLIC);
  await tab.status(thread.id, 'done');
  const chat = async (text: string) => (await (await as(jordan.cookie, () => write(thread, text))).json()) as Chat;

  // The admin started the thread. Robin has nothing to do with it yet.
  const first = await chat('are the notes done?');
  expect(await unread(tab, thread, 1)).toEqual({ count: 1, tagged: false });
  expect(await unread(phone, thread, 1)).toEqual({ count: 1, tagged: false });
  expect(await unread(robins, thread, 0)).toEqual({ count: 0, tagged: false });

  // A tag reaches someone who does not take part. The full stop after a name is not part of it, capital
  // letters do not matter, and an email address tags nobody.
  const second = await chat('@admin can you look? Ask @Robin.Lee. Or mail me at jordan@admin');
  expect(second.tagged).toEqual([admin.id, robin.id]);
  expect(await unread(tab, thread, 2)).toEqual({ count: 2, tagged: true });
  expect(await unread(robins, thread, 1)).toEqual({ count: 1, tagged: true });
  // It is the same after a reload. What someone wrote themselves is never new to them.
  expect((await connect()).hello.unread).toEqual({ [thread.id]: { count: 2, tagged: true } });
  expect((await as(robin.cookie, connect)).hello.unread).toEqual({ [thread.id]: { count: 1, tagged: true } });
  expect((await as(jordan.cookie, connect)).hello.unread).toEqual({});

  // Read up to the first one: the tag is still new. Every device of the person is told.
  expect((await read(thread, first.id)).status).toBe(200);
  expect(await unread(tab, thread, 1)).toEqual({ count: 1, tagged: true });
  expect(await unread(phone, thread, 1)).toEqual({ count: 1, tagged: true });
  expect((await chatOf(thread)).chatSeen).toBe(first.id);
  // A browser cannot have read more than there is, and a device that is behind cannot take back what was read.
  await read(thread, second.id + 100);
  expect(await unread(tab, thread, 0)).toEqual({ count: 0, tagged: false });
  expect((await chatOf(thread)).chatSeen).toBe(second.id);
  await read(thread, first.id);
  expect((await chatOf(thread)).chatSeen).toBe(second.id);
  expect((await connect()).hello.unread).toEqual({});
  // What one person read says nothing about another.
  expect((await as(robin.cookie, connect)).hello.unread).toEqual({ [thread.id]: { count: 1, tagged: true } });

  // Once Robin wrote in the chat, Robin takes part: what comes next is new to them without a tag.
  await as(robin.cookie, () => read(thread, second.id));
  await unread(robins, thread, 0);
  await as(robin.cookie, () => write(thread, 'on it'));
  await chat('thanks both');
  expect(await unread(robins, thread, 1)).toEqual({ count: 1, tagged: false });
  expect(await unread(tab, thread, 2)).toEqual({ count: 2, tagged: false });

  // Someone who only looked reads the chat too. When they then take part, none of it is new to them.
  const sam = await teammate('sam', 'Sam');
  expect((await as(sam.cookie, connect)).hello.unread).toEqual({});
  await as(sam.cookie, () => read(thread, second.id + 100));
  await as(sam.cookie, () => say(thread, 'what is in them?'));
  await tab.until('thread', (e) => e.thread.people.includes(sam.id));
  expect((await as(sam.cookie, connect)).hello.unread).toEqual({});

  for (const id of ['last', 1.5, undefined]) expect((await read(thread, id)).status, String(id)).toBe(400);
});

test('the chat of a private thread is for the people who see it, and only they can be tagged', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const robin = await teammate('robin', 'Robin');
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');
  await share(thread, jordan.id);
  const theirs = await as(jordan.cookie, connect);
  const robins = await as(robin.cookie, connect);
  const tagged = async (text: string) => ((await (await write(thread, text)).json()) as Chat).tagged;

  // Robin cannot see the thread, nobody tags themselves, and nobody is called that.
  expect(await tagged('@jordan @robin @admin @nobody what now?')).toEqual([jordan.id]);
  expect(await unread(theirs, thread, 1)).toEqual({ count: 1, tagged: true });
  for (const res of await as(robin.cookie, () => reach(thread))) expect(res.status, res.url).toBe(404);
  expect((await as(robin.cookie, connect)).hello.unread).toEqual({});

  // Jordan no longer sees the thread: nothing of its chat is theirs any more, old or new.
  await share(thread, jordan.id, false);
  await theirs.until('thread-gone');
  const before = theirs.events.length;
  expect(await tagged('@jordan are you still there?')).toEqual([]);
  await tab.until('chat', (e) => e.chat.text.includes('still there'));
  expect((await as(jordan.cookie, connect)).hello.unread).toEqual({});
  expect(theirs.events).toHaveLength(before);
  expect(robins.events.some((e) => e.type === 'chat' || e.type === 'unread')).toBe(false);

  // Someone whose account is gone cannot be tagged.
  await show(thread, 'public');
  expect(await tagged('@robin welcome')).toEqual([robin.id]);
  await post(`${USERS_PATH}/${robin.id}/delete`);
  expect(await tagged('@robin bye')).toEqual([]);
});

// The model proxy.

const proxySettings = async (res: Response) => (await res.json()) as ProxySettings;
const SIDE = PROXY_DEFAULTS.background;
// A thread on a model of the stand-in proxy.
const DEEPSEEK = { ...HAIKU, model: 'deepseek-v4-pro', effort: 'high' };

test('out of the box the proxy is CLIProxyAPI at its own address, with a quick model for side jobs and no key', () => {
  expect(createProxy(openDb(':memory:')).read()).toEqual({
    url: 'http://127.0.0.1:8317',
    key: '',
    background: 'deepseek-v4.1-flash',
  });
});

test('an admin sets up the model proxy and sees what it offers, but never the key', async () => {
  const res = await ask(PROXY_PATH);
  expect(await res.clone().text()).not.toContain(PROXY_KEY);
  expect(await proxySettings(res)).toEqual({
    url: proxyUrl,
    background: SIDE,
    keySet: true,
    models: PROXY_MODELS,
    error: null,
  });

  // An empty key keeps the one there is. A slash at the end of the address is dropped.
  const kept = await proxySettings(
    await post(PROXY_PATH, { url: `${proxyUrl}/`, background: 'glm-5.3-flash', key: '' }),
  );
  expect(kept).toMatchObject({ url: proxyUrl, background: 'glm-5.3-flash', keySet: true, models: PROXY_MODELS });

  // A wrong key is saved, and the admin sees what the proxy said about it.
  const wrong = await proxySettings(await post(PROXY_PATH, { url: proxyUrl, background: SIDE, key: 'wrong' }));
  expect(wrong).toMatchObject({ keySet: true, models: [], error: expect.stringContaining('Invalid API key') });

  // Someone who is not an admin can neither look nor change it.
  const jordan = await teammate('jordan', 'Jordan');
  await as(jordan.cookie, async () => {
    expect((await ask(PROXY_PATH)).status).toBe(403);
    expect((await post(PROXY_PATH, { url: 'http://evil.example', background: SIDE, key: 'theirs' })).status).toBe(403);
  });
  expect(await proxySettings(await ask(PROXY_PATH))).toMatchObject({ url: proxyUrl, error: expect.any(String) });
});

test('a proxy set-up that cannot work is turned down and changes nothing', async () => {
  const bad = [
    { url: 'not an address', background: SIDE },
    { url: 'file:///etc/passwd', background: SIDE },
    { url: proxyUrl, background: '  ' },
    { url: proxyUrl },
    {},
  ];
  for (const body of bad) expect((await post(PROXY_PATH, body)).status, JSON.stringify(body)).toBe(400);
  expect(await proxySettings(await ask(PROXY_PATH))).toMatchObject({ url: proxyUrl, background: SIDE, error: null });
});

test("the model picker offers Claude's models and then the proxy's, and only Claude's while the proxy is away", async () => {
  // Anyone with an account gets the list, not just admins.
  const jordan = await teammate('jordan', 'Jordan');
  const list = await as(jordan.cookie, async () => (await (await ask(MODELS_PATH)).json()) as Model[]);
  expect(list.map((model) => model.id)).toEqual([...MODELS.map((model) => model.id), ...PROXY_MODELS]);
  expect(list.find((model) => model.id === 'deepseek-v4-pro')).toEqual({
    id: 'deepseek-v4-pro',
    name: 'deepseek-v4-pro',
    hint: 'Through the model proxy',
    bigContext: false,
    fast: false,
    efforts: ['high', 'max'],
    window: 1_000_000,
  });
  // Each model has the levels the proxy names for it, in order, and only ones Claude Code can ask for: MiniMax M3's
  // "none" and Kimi K3's "ultra" (a Codex level) are not among them, and the MiMo models cannot be told how hard to
  // think at all.
  const efforts = Object.fromEntries(list.map((model) => [model.id, model.efforts]));
  expect(efforts).toMatchObject({
    'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'kimi-k3': ['max'],
    'qwen3.8-max': ['low', 'medium', 'xhigh'],
    hy3: ['low', 'high'],
    'minimax-m3': [],
    'mimo-v2.6-pro': [],
  });
  // And the window the proxy gives it. Claude's own models have none: the thread's context setting picks theirs.
  const windows = Object.fromEntries(list.map((model) => [model.id, model.window]));
  expect(windows).toMatchObject({
    'claude-opus-5-5': null,
    hy3: 256_000,
    'kimi-k2.7-code': 262_144,
    'kimi-k3': 1_048_576,
  });

  // Port 1 has nothing listening on it.
  await post(PROXY_PATH, { url: 'http://127.0.0.1:1', background: SIDE, key: '' });
  expect(((await (await ask(MODELS_PATH)).json()) as Model[]).map((model) => model.id)).toEqual(
    MODELS.map((model) => model.id),
  );
  expect((await proxySettings(await ask(PROXY_PATH))).error).toBe('Nothing answers at http://127.0.0.1:1.');
});

const CODEX_MESSAGE = { ...HAIKU, model: 'gpt-5.6-luna', context: '200k', effort: 'medium', access: 'ask' };
const CODEX_START = { ...CODEX_MESSAGE, agent: 'codex' };
const CODEX_SESSION = '8eca93b4-0ee0-4fd1-9517-27f87c92347f';
const FAKE_CODEX = fileURLToPath(new URL('./codex.fake.mjs', import.meta.url));
// Codex as the server gets it: this turn, and the models and skills of the stand-in App Server.
const withCodex = (turn: CodexTurn): Pick<Deps, 'codex'> => ({ codex: { ...createCodex(FAKE_CODEX, home), turn } });

function codexFixture() {
  const approvals: (Answer | null)[] = [];
  const turn = vi.fn<CodexTurn>(async ({ access, sessionId, text, onSession, onApproval, onItem, onUsage, signal }) => {
    if (!sessionId) onSession(CODEX_SESSION);
    onUsage(14_428, 258_400);
    if (!sessionId && access === 'ask') {
      const item = {
        id: 'codex-approval',
        at: nextAt(),
        kind: 'tool',
        name: 'Approve command',
        detail: 'printf hello',
        done: false,
        failed: false,
        ask: 'pending',
      } as const;
      const decision = await onApproval(item);
      approvals.push(decision);
      if (!signal.aborted) {
        const approved = decision?.decision === 'approve';
        onItem(
          { ...item, done: true, endAt: nextAt(), failed: !approved, ask: approved ? 'approved' : 'declined' },
          true,
        );
      }
    }
    if (signal.aborted) return 'interrupted';
    onItem({ id: `codex-${text}`, at: nextAt(), kind: 'message', by: 'codex', text: `Codex: ${text}` }, true);
    return 'completed';
  });
  return { approvals, turn };
}

test('offers Codex’s own models when the CLI is available, separately from the Claude model list', async () => {
  const models = (query = '') => ask(`${MODELS_PATH}${query}`).then((res) => res.json()) as Promise<Model[]>;
  const channel = await addChannel();
  const create = (settings: object) =>
    post('/api/threads', {
      channelId: channel.id,
      text: 'hello',
      path: channel.path,
      ...settings,
    });
  const available = await models();
  expect(await models('?agent=codex')).toEqual([]);
  expect((await create(CODEX_START)).status).toBe(400);
  const { turn } = codexFixture();
  await serve(TWO_TURNS, undefined, withCodex(turn));
  expect(await models()).toEqual(available);
  const before = proxyAsked.length;
  const offered = await models('?agent=codex');
  expect(offered).toHaveLength(12);
  expect(offered[0]).toMatchObject({ id: 'gpt-6.3-astra', hint: expect.stringMatching(/^Default\./) });
  for (const settings of [
    { agent: 'other' },
    { model: HAIKU.model },
    { context: '1m' },
    { fast: true },
    { model: 'gpt-5.5', effort: 'max' },
    { serviceTier: 'ultrafast' },
    { serviceTier: 1 },
    // Codex compacts on its own terms. Anything sent along would make it an ordinary paid prompt instead.
    { text: '/compact keep the API notes' },
    { text: '/compact', images: [await uploaded()] },
  ])
    expect((await create({ ...CODEX_START, ...settings })).status, JSON.stringify(settings)).toBe(400);
  expect(allThreads()).toEqual([]);
  expect(turn).not.toHaveBeenCalled();
  expect(proxyAsked).toHaveLength(before);
  // Ultra is Codex's alone. Claude Code would quietly run at its default level instead.
  expect(await create({ ...HAIKU, effort: 'ultra' }).then((res) => res.json())).toEqual({
    error: 'Claude does not support the ultra effort setting.',
  });
  // A speed is Codex's alone too. Claude has fast mode instead.
  const claude = (await create({ ...HAIKU, serviceTier: 'priority' }).then((res) => res.json())) as Thread;
  expect(claude.agent).toBe('claude');
  expect(db.select().from(threads).where(eq(threads.id, claude.id)).get()?.serviceTier).toBeNull();
  // The new thread says its speed right away, so a quick reply cannot fall back to standard speed.
  const fast = (await create({ ...CODEX_START, serviceTier: 'priority' }).then((res) => res.json())) as Thread;
  expect(fast.serviceTier).toBe('priority');
});

test('Codex creates, asks permission across WebSocket reconnect, and resumes after a server restart', async () => {
  const { turn, approvals } = codexFixture();
  const config = withCodex(turn);
  await serve([], NAMING, config);
  const tab = await connect();
  const before = proxyAsked.length;
  const thread = await startThread('first prompt', CODEX_START);
  expect(thread).toMatchObject({ ...CODEX_START, title: 'first prompt' });
  expect((await tab.until('thread', ({ thread: row }) => row.id === thread.id)).thread.agent).toBe('codex');
  await tab.open(thread.id);
  await tab.shows(thread.id, (screen) => screen.includes('Approve command asking'));
  const reconnect = await connect();
  expect(reconnect.hello.threads).toContainEqual(expect.objectContaining({ id: thread.id, agent: 'codex' }));
  await reconnect.open(thread.id);
  expect(reconnect.screen(thread.id)).toContain('Approve command asking');
  const offered = (await (await commands(`thread=${thread.id}`)).json()) as Command[];
  expect(offered.map(({ name }) => name)).toEqual(expect.arrayContaining(['compact', 'acowork', 'logbook']));
  expect((await retitle(thread)).status).toBe(400);
  expect((await rename(thread, 'By hand')).status).toBe(200);
  for (const notSupported of [{ decision: 'always' }, { decision: 'approve', answers: { a: 'b' } }] as const)
    expect((await answer(thread, { toolId: 'codex-approval', ...notSupported })).status).toBe(400);
  expect(approvals).toHaveLength(0);
  const allow = { toolId: 'codex-approval', decision: 'approve' } as const;
  expect((await answer(thread, allow)).status).toBe(200);
  await reconnect.status(thread.id, 'done');
  expect(approvals).toEqual([allow]);
  expect(reconnect.tool(thread.id, 'Approve command')).toMatchObject({ ask: 'approved', done: true });
  expect(reconnect.items(thread.id)).toContainEqual(
    expect.objectContaining({ by: 'codex', text: 'Codex: first prompt' }),
  );
  expect(turn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      cwd: shop,
      text: 'first prompt',
      model: 'gpt-5.6-luna',
      access: 'ask',
      effort: 'medium',
    }),
  );
  expect(reconnect.hello.threads.find(({ id }) => id === thread.id)).toMatchObject({
    contextUsed: 14_428,
    contextWindow: 258_400,
  });
  expect(claude.calls).toEqual([]);

  // A fresh app has only the database to recover the Codex session and its saved items from.
  db = openDb(db.$client.serialize());
  await serve([], NAMING, config);
  const after = await connect();
  expect(after.hello.threads).toContainEqual(
    expect.objectContaining({ id: thread.id, agent: 'codex', title: 'By hand' }),
  );
  await after.open(thread.id);
  expect(after.items(thread.id)).toContainEqual(expect.objectContaining({ by: 'codex', text: 'Codex: first prompt' }));
  for (const settings of [{ agent: 'claude' }, { model: 'other' }, { context: '1m' }, { fast: true }])
    expect((await say(thread, 'rejected', { ...CODEX_MESSAGE, ...settings })).status, JSON.stringify(settings)).toBe(
      400,
    );
  expect(turn).toHaveBeenCalledTimes(1);
  expect(after.screen(thread.id)).not.toContain('message: rejected');
  // Like a Claude reply, a Codex reply can pick other settings and carry images and files.
  const image = await uploaded();
  const file = await sent();
  const picked = { model: 'gpt-6.2-sol', effort: 'ultra', serviceTier: 'ultrafast', access: 'full' } as const;
  const second = { ...CODEX_MESSAGE, ...picked, images: [image], files: [file] };
  expect((await say(thread, 'second prompt', second)).status).toBe(200);
  await after.status(thread.id, 'done');
  expect(turn).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      sessionId: CODEX_SESSION,
      text: `second prompt\n\nAttached files:\n- .attachments/${file}`,
      images: [expect.stringMatching(/^data:image\/png;base64,/)],
      ...picked,
    }),
  );
  expect(db.select().from(threads).where(eq(threads.id, thread.id)).get()).toMatchObject(picked);
  expect(after.items(thread.id)).toContainEqual(
    expect.objectContaining({ by: 'codex', text: expect.stringMatching(/^Codex: second prompt/) }),
  );
  expect(claude.calls).toEqual([]);
  expect(proxyAsked).toHaveLength(before);
});

test('opening an active Codex thread returns the latest version of each live item once', async () => {
  const turn: CodexTurn = async ({ onItem, signal }) => {
    const message = { id: 'stream', at: nextAt(), kind: 'message', by: 'codex' } as const;
    const tool = {
      id: 'command',
      at: nextAt(),
      kind: 'tool',
      name: 'Command',
      detail: 'printf hello',
      done: false,
      failed: false,
    } as const;
    onItem({ ...message, text: 'Hello' }, false);
    onItem(tool, false);
    onItem({ ...tool, output: 'hello' }, false);
    onItem({ ...message, text: 'Hello there' }, false);
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    return 'interrupted';
  };
  await serve([], undefined, withCodex(turn));
  const tab = await connect();
  const thread = await startThread('hello', CODEX_START);
  await tab.open(thread.id);
  expect(tab.items(thread.id).filter((item) => item.id === 'command')).toEqual([
    expect.objectContaining({ output: 'hello' }),
  ]);
  expect(tab.items(thread.id)).toContainEqual(expect.objectContaining({ id: 'stream', text: 'Hello there' }));
  expect((await post(`/api/threads/${thread.id}/stop`)).status).toBe(200);
});

test('revoking a share while its Codex approval arrives cannot authorize the command', async () => {
  const jordan = await teammate('jordan');
  const channel = await addChannel();
  const { turn, approvals } = codexFixture();
  const { app, close } = await createApp({
    db,
    query: claude.query,
    home,
    images,
    worktrees,
    secret: 'test',
    ...withCodex(turn),
  });
  onTestFinished(async () => {
    await close();
  });
  const headers = { ...browser(), host: new URL(url('')).host };
  const send = (path: string, body: unknown) =>
    app.request(url(path), { method: 'POST', headers, body: JSON.stringify(body) });
  const thread = (await (
    await send('/api/threads', {
      ...CODEX_START,
      channelId: channel.id,
      path: channel.path,
      text: 'approval test',
      visibility: 'private',
    })
  ).json()) as Thread;
  const path = `/api/threads/${thread.id}`;
  expect((await send(`${path}/shares`, { userId: jordan.id, shared: true })).status).toBe(200);
  const answer = JSON.stringify({ toolId: 'codex-approval', decision: 'approve' });
  let startReading!: () => void;
  const reading = new Promise<void>((resolve) => (startReading = resolve));
  let sendBody!: () => void;
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        sendBody = () => {
          controller.enqueue(new TextEncoder().encode(answer));
          controller.close();
        };
      },
      pull: startReading,
    },
    { highWaterMark: 0 },
  );
  const init = { method: 'POST', headers: { ...headers, cookie: jordan.cookie }, duplex: 'half' as const, body };
  const request = app.fetch(new Request(url(`${path}/answers`), init));
  await reading;
  expect((await send(`${path}/shares`, { userId: jordan.id, shared: false })).status).toBe(200);
  sendBody();
  expect((await request).status).toBe(404);
  expect(approvals).toEqual([]);
});

test('a request withdrawn by Codex closes its approval and rejects stale browser answers', async () => {
  let withdraw!: () => void;
  const withdrawn = new Promise<void>((resolve) => (withdraw = resolve));
  onTestFinished(withdraw);
  const turn: CodexTurn = async ({ onApproval, onItem }) => {
    const item = {
      id: 'codex-withdrawn',
      at: nextAt(),
      kind: 'tool',
      name: 'Approve command',
      detail: 'printf hello',
      done: false,
      failed: false,
      ask: 'pending',
    } as const;
    const waiting = onApproval(item);
    await withdrawn;
    onItem({ ...item, done: true, failed: true, ask: 'declined' }, true);
    expect(await waiting).toBeNull();
    return 'completed';
  };
  await serve([], undefined, withCodex(turn));
  const tab = await connect();
  const thread = await startThread('first prompt', CODEX_START);
  await tab.status(thread.id, 'needs');
  withdraw();
  await tab.status(thread.id, 'done');
  await tab.open(thread.id);
  expect(tab.items(thread.id)).toContainEqual(expect.objectContaining({ id: 'codex-withdrawn', ask: 'declined' }));
  expect((await answer(thread, { toolId: 'codex-withdrawn', decision: 'approve' })).status).toBe(409);
});

test('Codex permission prompts expire after a restart, but the next prompt still resumes the session', async () => {
  const { turn, approvals } = codexFixture();
  const config = withCodex(turn);
  await serve([], undefined, config);
  const tab = await connect();
  const thread = await startThread('first prompt', CODEX_START);
  await tab.status(thread.id, 'needs');

  // Keep the database as it was at the time of the crash, without a graceful shutdown.
  db = openDb(db.$client.serialize());
  await serve([], undefined, config);
  const after = await connect();
  expect(after.hello.threads).toContainEqual(
    expect.objectContaining({ id: thread.id, status: 'failed', agent: 'codex' }),
  );
  await after.open(thread.id);
  expect(after.screen(thread.id)).toEqual([
    'message: first prompt',
    'Approve command failed',
    'error: The server restarted while Codex was busy. Send a message to continue.',
  ]);
  expect(approvals).toEqual([null]);
  expect((await answer(thread, { toolId: 'codex-approval', decision: 'approve' })).status).toBe(409);
  expect((await say(thread, 'continue', CODEX_MESSAGE)).status).toBe(200);
  await after.status(thread.id, 'done');
  expect(turn).toHaveBeenNthCalledWith(2, expect.objectContaining({ sessionId: CODEX_SESSION, text: 'continue' }));
});

test.each([
  [CODEX_DEFAULT_MODEL, 'gpt-6.3-astra'],
  ['gpt-5.5', 'gpt-5.5'],
])('Codex recovers an unwritten session with model %s', async (model, runsOn) => {
  const cwd = makeRepo(join(home, 'code', `codex-first-turn-crash-${model}`));
  writeFileSync(join(cwd, 'scenario'), 'normal');
  const codexHome = join(cwd, 'codex-home');
  mkdirSync(codexHome);
  vi.stubEnv('CODEX_HOME', codexHome);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const pendingRollout = join(codexHome, `${CODEX_SESSION}.jsonl`);
  const turn: CodexTurn = async ({ onSession, signal }) => {
    onSession(CODEX_SESSION, pendingRollout);
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    return 'interrupted';
  };
  await serve([], undefined, withCodex(turn));
  const thread = await startThread('first prompt', {
    ...CODEX_START,
    path: cwd,
    channelId: (await addChannel(cwd)).id,
  });
  const saved = () => db.select().from(threads).where(eq(threads.id, thread.id)).get();
  await vi.waitFor(() =>
    expect(saved()).toMatchObject({ sessionId: CODEX_SESSION, codexPendingRollout: pendingRollout }),
  );

  // A thread created before the local default was offered already has an explicit model in SQLite.
  db.update(threads).set({ model }).where(eq(threads.id, thread.id)).run();
  // Copy SQLite before graceful shutdown can change it, then use the real adapter with the stand-in App Server.
  db = openDb(db.$client.serialize());
  await serve([], undefined, withCodex(createCodexTurn(FAKE_CODEX)));
  const after = await connect();
  expect((await say(thread, 'continue', { ...CODEX_MESSAGE, model })).status).toBe(200);
  await after.status(thread.id, 'done');
  expect(saved()).toMatchObject({ codexPendingRollout: null });
  expect(saved()?.sessionId).not.toBe(CODEX_SESSION);
  const wire = readFileSync(join(cwd, 'wire.jsonl'), 'utf8');
  expect(wire).toContain('"method":"thread/start"');
  // `codex-default` from before models could be picked runs on Codex's default.
  expect(wire).toContain(`"model":"${runsOn}"`);
  expect(wire).not.toContain(`"model":"${CODEX_DEFAULT_MODEL}"`);
  expect(wire).not.toContain('"method":"thread/resume"');
  expect(wire).toContain('"text":"continue"');
  expect(wire).not.toContain('"text":"first prompt"');
});

test.each(['steer', 'reject-steer'])('Codex follow-ups during work (%s)', async (scenario) => {
  const cwd = makeRepo(join(home, 'code', scenario));
  writeFileSync(join(cwd, 'scenario'), scenario);
  mkdirSync(join(cwd, 'codex-home'));
  vi.stubEnv('CODEX_HOME', join(cwd, 'codex-home'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await serve([], undefined, withCodex(createCodexTurn(FAKE_CODEX)));
  const tab = await connect();
  const thread = await startThread('working', { ...CODEX_START, path: cwd, channelId: (await addChannel(cwd)).id });
  await tab.open(thread.id);
  const wire = () =>
    readFileSync(join(cwd, 'wire.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const requests = (name: string) =>
    wire()
      .filter((line) => line.method === name)
      .map((line) => line.params);
  const image = await uploaded();
  const file = await sent();
  expect((await say(thread, '/compact', CODEX_MESSAGE)).status).toBe(409);
  expect((await say(thread, 'change permissions', { ...CODEX_MESSAGE, access: 'full' })).status).toBe(409);
  expect((await say(thread, 'send the link', CODEX_MESSAGE)).status).toBe(200);
  if (scenario === 'reject-steer') {
    await tab.status(thread.id, 'done');
    expect(tab.screen(thread.id)).toContainEqual(expect.stringContaining('Could not confirm delivery'));
    expect(requests('turn/start')).toHaveLength(1);
    expect(requests('turn/steer')).toHaveLength(1);
    return;
  }
  await vi.waitFor(() => expect(requests('turn/steer')).toHaveLength(1));
  expect((await say(thread, 'where is it?', { ...CODEX_MESSAGE, effort: 'high' })).status).toBe(200);
  expect((await say(thread, 'stop checking', { ...CODEX_MESSAGE, images: [image], files: [file] })).status).toBe(200);
  await tab.status(thread.id, 'done');
  expect(requests('turn/start')).toHaveLength(1);
  expect(tab.screen(thread.id)).not.toContainEqual(expect.stringContaining('Could not confirm delivery'));
  expect(requests('turn/steer')).toMatchObject([
    {
      threadId: requests('turn/start')[0].threadId,
      expectedTurnId: '019fed00-0000-7000-8000-000000000002',
      input: [{ type: 'text', text: 'send the link' }],
    },
    { input: [{ text: 'where is it?' }] },
    {
      input: [
        { text: `stop checking\n\nAttached files:\n- .attachments/${file}` },
        { type: 'image', url: expect.stringMatching(/^data:image/) },
      ],
    },
  ]);
});

test('through App Server, a Codex thread sends images, compacts on /compact and shows how full its context is', async () => {
  const cwd = makeRepo(join(home, 'code', 'codex-app-server'));
  writeFileSync(join(cwd, 'scenario'), 'normal');
  mkdirSync(join(cwd, 'codex-home'));
  vi.stubEnv('CODEX_HOME', join(cwd, 'codex-home'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await serve([], undefined, withCodex(createCodexTurn(FAKE_CODEX)));
  const tab = await connect();
  const image = await uploaded();
  const where = { path: cwd, channelId: (await addChannel(cwd)).id };
  const thread = await startThread('what is this?', { ...CODEX_START, ...where, access: 'full', images: [image] });
  await tab.open(thread.id);
  await tab.status(thread.id, 'done');
  expect((await say(thread, '/compact', { ...CODEX_MESSAGE, access: 'full' })).status).toBe(200);
  await tab.shows(thread.id, (screen) => screen.includes('notice: Codex summarized the earlier conversation.'));
  const row = await tab.status(thread.id, 'done');
  expect(row).toMatchObject({ contextUsed: 4_790, contextWindow: 258_400 });
  const wire = readFileSync(join(cwd, 'wire.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const sent = (name: string) => wire.filter((line) => line.method === name).map((line) => line.params);
  expect(sent('turn/start')).toMatchObject([
    {
      model: 'gpt-5.6-luna',
      input: [{ type: 'text' }, { type: 'image', url: expect.stringMatching(/^data:image\/png;/) }],
    },
  ]);
  expect(sent('thread/compact/start')).toEqual([{ threadId: expect.any(String) }]);
});

test.each([false, true])(
  'a failed Codex teardown blocks Stop and Delete (failure already reported: %s)',
  async (failed) => {
    const turn: CodexTurn = async ({ signal }) => {
      if (!failed)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new CodexTeardownError('Could not confirm that Codex and its commands stopped.');
    };
    await serve([], undefined, withCodex(turn));
    const tab = await connect();
    const thread = await startThread('first prompt', CODEX_START);
    if (failed) await tab.status(thread.id, 'failed');
    const stop = await post(`/api/threads/${thread.id}/stop`);
    expect(stop.status).toBe(500);
    expect(await stop.json()).toEqual({ error: 'Could not confirm that Codex and its commands stopped.' });
    if (!failed) await tab.status(thread.id, 'failed');
    expect((await say(thread, 'not sent', CODEX_MESSAGE)).status).toBe(409);
    expect((await post(`/api/threads/${thread.id}/delete`)).status).toBe(500);
    expect(allThreads().map((row) => row.id)).toEqual([thread.id]);
  },
);

test.each(['browser', 'MCP'])('shutdown waits for a Codex start from %s to roll back its worktree', async (source) => {
  const channel = await addChannel();
  const { turn } = codexFixture();
  const { app, close } = await createApp({
    db,
    query: claude.query,
    home,
    images,
    worktrees,
    secret: 'test',
    ...withCodex(turn),
  });
  const initial = await gitModule.listPlaces(channel.path);
  const from = initial.worktrees[0].branch;
  const headers = { ...browser(), host: new URL(url('')).host };
  const request = async (settings: object = { ...CODEX_START, from }) =>
    app.request(url('/api/threads'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ channelId: channel.id, text: 'first prompt', ...settings }),
    });
  let tools: Awaited<ReturnType<typeof acocrewTools>> | undefined;
  if (source === 'MCP') {
    expect((await request({ ...HAIKU, path: channel.path })).ok).toBe(true);
    tools = await acocrewTools();
  }
  const before = allThreads().map((thread) => thread.id);
  let placed!: () => void;
  let release!: () => void;
  const made = new Promise<void>((resolve) => {
    placed = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const add = gitModule.addWorktree;
  const git = vi.spyOn(gitModule, 'addWorktree').mockImplementationOnce(async (...args) => {
    await add(...args);
    placed();
    await waiting;
  });
  onTestFinished(async () => {
    release();
    git.mockRestore();
    await close();
  });
  const launch = async (): Promise<{ error?: string; status?: number }> => {
    if (tools) return tools.call('start_thread', { agent: 'codex', text: 'first prompt', from });
    const res = await request();
    const { error } = (await res.json()) as { error?: string };
    return { error, status: res.status };
  };
  const refusal = {
    error: 'The server is shutting down. Try again after it restarts.',
    ...(tools ? {} : { status: 503 }),
  };
  const response = launch();
  await Promise.race([
    made,
    response.then((result) => {
      throw new Error(JSON.stringify(result));
    }),
  ]);
  const pending = (await gitModule.listPlaces(channel.path)).worktrees.find(
    ({ path }) => !initial.worktrees.some((worktree) => worktree.path === path),
  );
  expect(pending).toBeDefined();
  const choices = await app.request(url(`/api/channels/${channel.id}/places`), { headers });
  expect(((await choices.json()) as Places).worktrees).toEqual(initial.worktrees);
  expect((await request({ ...HAIKU, path: pending!.path })).status).toBe(400);
  expect((await request({ ...CODEX_START, path: pending!.path })).status).toBe(400);

  let drained = false;
  const closing = close().then(() => {
    drained = true;
  });
  expect(await launch()).toEqual(refusal);
  expect(drained).toBe(false);
  release();
  await closing;
  expect(await response).toEqual(refusal);
  expect(allThreads().map((thread) => thread.id)).toEqual(before);
  expect(turn).not.toHaveBeenCalled();
  expect(await gitModule.listPlaces(channel.path)).toEqual(initial);
});

test.each(['stop', 'delete'])('Codex %s rejects replies until the running turn ends', async (action) => {
  let abort!: () => void;
  let finish!: () => void;
  const aborted = new Promise<void>((resolve) => (abort = resolve));
  const finished = new Promise<void>((resolve) => (finish = resolve));
  onTestFinished(finish);
  const turn = vi.fn<CodexTurn>(async ({ signal }) => {
    signal.addEventListener('abort', abort, { once: true });
    await finished;
    return 'interrupted';
  });
  await serve([], undefined, withCodex(turn));
  const tab = await connect();
  const thread = await startThread('first prompt', CODEX_START);
  const res = post(`/api/threads/${thread.id}/${action}`);
  await aborted;
  expect(allThreads().map((row) => row.id)).toEqual([thread.id]);
  expect((await say(thread, 'not sent', CODEX_MESSAGE)).status).toBe(409);
  finish();
  expect((await res).status).toBe(200);
  expect(turn).toHaveBeenCalledTimes(1);
  if (action === 'delete') {
    expect(allThreads()).toEqual([]);
  } else {
    await tab.status(thread.id, 'done');
    await tab.open(thread.id);
    expect(tab.screen(thread.id)).toEqual(['message: first prompt', 'notice: Stopped.']);
  }
});

test('a thread on a proxy model runs Claude pointed at the proxy, signed in with its key', async () => {
  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  expect(thread.model).toBe('deepseek-v4-pro');
  await tab.status(thread.id, 'done');
  const [call] = claude.calls;
  expect(call).toMatchObject({ model: 'deepseek-v4-pro', effort: 'high' });
  // Every one of Claude Code's model slots is filled, so nothing it does on its own goes to Anthropic.
  expect(call.settings).toEqual({
    fastMode: false,
    autoCompactEnabled: true,
    env: {
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      ANTHROPIC_BASE_URL: proxyUrl,
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: SIDE,
      // Its real window, so Claude Code does not summarize the conversation at the 200K it would assume.
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
    },
  });
  // The key is in the environment Claude gets, next to the server's own, and nowhere in its settings.
  expect(call.env).toEqual({ ...process.env, ANTHROPIC_AUTH_TOKEN: PROXY_KEY });
  expect(JSON.stringify(call.settings)).not.toContain(PROXY_KEY);
});

test("a Claude thread keeps the machine's own Claude login and settings, and never waits on the proxy", async () => {
  const tab = await connect();
  const asked = proxyAsked.length;
  const thread = await startThread('make notes', OPUS);
  await tab.status(thread.id, 'done');
  expect(proxyAsked.length).toBe(asked);
  expect(claude.calls[0].env).toBeUndefined();
  expect(claude.calls[0].settings).toEqual({ fastMode: false, autoCompactEnabled: true, env: {} });
});

test('a model neither Claude nor the proxy has is turned down', async () => {
  const channel = await addChannel();
  const res = await post('/api/threads', {
    channelId: channel.id,
    text: 'hi',
    path: channel.path,
    ...HAIKU,
    model: 'gpt-9',
  });
  expect(res.status).toBe(400);
  expect(claude.calls).toEqual([]);
});

test('an idle thread can go from a proxy model to Claude and back, in the same conversation', async () => {
  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', OPUS);
  await tab.status(thread.id, 'done');
  expect(claude.closed()).toBe(1);
  expect(claude.calls[1]).toMatchObject({ model: 'claude-opus-5-5[1m]', resume: SESSION, env: undefined });
  expect(claude.calls[1].settings).toEqual({ fastMode: false, autoCompactEnabled: true, env: {} });
});

// A real conversation Claude Code kept: a turn on Opus, then two on DeepSeek through the proxy. DeepSeek's
// thinking is not signed, and one block of it is a single space (taken from a thread that broke this way).
// Anthropic turns the whole conversation down over that block, so Claude's models get it without unsigned thinking.
test('going from a proxy model to Claude takes the thinking Anthropic did not sign out of the conversation', async () => {
  const kept = fileURLToPath(new URL('./fixtures/proxy-thinking.jsonl', import.meta.url));
  const file = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-code-notes', `${SESSION}.jsonl`);
  mkdirSync(join(file, '..'), { recursive: true });
  copyFileSync(kept, file);
  onTestFinished(() => rmSync(file));
  const thinking = (path: string) =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => JSON.parse(line).message?.content ?? [])
      .filter((block: { type: string }) => block.type === 'thinking');

  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', OPUS);
  await tab.status(thread.id, 'done');
  expect(thinking(kept).filter((block) => !block.signature)).toHaveLength(6);
  expect(thinking(file)).toEqual(thinking(kept).filter((block) => block.signature));
});

// A real conversation Claude Code kept: a turn on Opus, then two on DeepSeek through the proxy. DeepSeek's
// thinking is not signed, and one block of it is a single space (taken from a thread that broke this way).
// `proxyConversation` puts a copy where Claude Code keeps the test thread's conversation.
const PROXY_THINKING = fileURLToPath(new URL('./fixtures/proxy-thinking.jsonl', import.meta.url));
function proxyConversation() {
  const file = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-code-notes', `${SESSION}.jsonl`);
  mkdirSync(join(file, '..'), { recursive: true });
  copyFileSync(PROXY_THINKING, file);
  onTestFinished(() => rmSync(file));
  return file;
}
const thinking = (path: string) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => JSON.parse(line).message?.content ?? [])
    .filter((block: { type: string }) => block.type === 'thinking');
// The entry with a blank thinking block that DeepSeek wrote, the one Anthropic turns the conversation down over.
const BLANK_THINKING = readFileSync(PROXY_THINKING, 'utf8')
  .split('\n')
  .find((line) => line.includes('"thinking":" "'))!;

// Anthropic turns the whole conversation down over that block, so Claude's models get it without unsigned thinking.
test('going from a proxy model to Claude takes the thinking Anthropic did not sign out of the conversation', async () => {
  const file = proxyConversation();

  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', OPUS);
  await tab.status(thread.id, 'done');
  expect(thinking(PROXY_THINKING).filter((block) => !block.signature)).toHaveLength(6);
  expect(thinking(file)).toEqual(thinking(PROXY_THINKING).filter((block) => block.signature));
});

test('a message right after Stop waits until the stopped Claude has stopped writing the conversation', async () => {
  const file = proxyConversation();
  // DeepSeek is stopped mid-turn, and on its way out writes one more blank thinking block.
  const stopped = claude.windDown(300, file, BLANK_THINKING);
  const release = claude.pause((msg) => msg.type === 'system');
  claude.pause(toolResult); // never released: Stop arrives while the Write tool is running
  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.open(thread.id);
  release();
  await tab.until('item', (e) => e.item.kind === 'tool');

  await post(`/api/threads/${thread.id}/stop`);
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', OPUS);
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  await stopped;
  expect(thinking(file).filter((block) => !block.signature)).toEqual([]);
  expect(claude.overlaps()).toBe(0);
  expect(claude.calls[1]).toMatchObject({ model: 'claude-opus-5-5[1m]', resume: SESSION });
});

test('a change of model on an idle thread starts the new Claude once the old one has exited', async () => {
  const file = proxyConversation();
  const closed = claude.windDown(300, file, BLANK_THINKING);
  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.status(thread.id, 'done');

  await say(thread, 'what is in them?', OPUS);
  await tab.status(thread.id, 'done');
  await closed;
  expect(thinking(file).filter((block) => !block.signature)).toEqual([]);
  expect(claude.closed()).toBe(1);
  expect(claude.overlaps()).toBe(0);
  expect(claude.calls[1]).toMatchObject({ model: 'claude-opus-5-5[1m]', resume: SESSION });
});

test('Stop on a message still waiting for the stopped Claude to exit means it never reaches Claude', async () => {
  const stopped = claude.windDown(300, join(home, 'late.jsonl'), '{}');
  const release = claude.pause((msg) => msg.type === 'system');
  claude.pause(toolResult); // never released: Stop arrives while the Write tool is running
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.open(thread.id);
  release();
  await tab.until('item', (e) => e.item.kind === 'tool');
  await post(`/api/threads/${thread.id}/stop`);
  await tab.status(thread.id, 'done');
  await say(thread, 'never mind');
  await tab.status(thread.id, 'working');
  await post(`/api/threads/${thread.id}/stop`);
  await tab.status(thread.id, 'done');
  await stopped;
  expect(claude.calls).toHaveLength(1);

  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  expect(claude.calls[1]).toMatchObject({ resume: SESSION });
  expect(claude.said.at(-1)).toBe('what is in them?');
});

test('a new proxy set-up reaches an idle proxy thread with its next message', async () => {
  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.status(thread.id, 'done');
  await post(PROXY_PATH, { url: proxyUrl, background: 'glm-5.3-flash', key: '' });
  await say(thread, 'what is in them?', DEEPSEEK);
  await tab.status(thread.id, 'done');
  expect(claude.closed()).toBe(1);
  expect(claude.calls[1]).toMatchObject({ model: 'deepseek-v4-pro', resume: SESSION });
  expect(claude.calls[1].settings).toMatchObject({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash' } });
});

test('while the proxy is away, a proxy thread is told so, and a proxy automation can still be paused', async () => {
  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.status(thread.id, 'done');
  const made = await automate(DEEPSEEK);
  expect(made.model).toBe('deepseek-v4-pro');

  // Port 1 has nothing listening on it.
  await post(PROXY_PATH, { url: 'http://127.0.0.1:1', background: SIDE, key: '' });
  const res = await say(thread, 'what is in them?', DEEPSEEK);
  expect(res.status).toBe(400);
  expect(await error(res)).toBe('deepseek-v4-pro is not offered right now. Is the model proxy running?');
  expect((await change(made, { on: false })).status).toBe(200);
  // Picking it anew is another matter.
  expect((await change(made, { model: 'kimi-k3' })).status).toBe(400);
});

test('the next message on an idle proxy thread with nothing changed goes to the same Claude process', async () => {
  const tab = await connect();
  const thread = await startThread('make notes', DEEPSEEK);
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?', DEEPSEEK);
  await tab.status(thread.id, 'done');
  expect(claude.closed()).toBe(0);
  expect(claude.calls).toHaveLength(1);
});

test('a proxy model whose size the proxy config does not give is not given a made-up one', async () => {
  // What a real CLIProxyAPI listed for a model without `max-context-length`, next to one with it.
  const level = (effort: string) => ({ description: '', effort });
  const listed = (slug: string, context_window: number, max_context_window: number) => ({
    slug,
    display_name: slug,
    context_window,
    max_context_window,
    default_reasoning_level: 'high',
    supported_reasoning_levels: [level('high')],
  });
  proxyList = JSON.stringify({ models: [listed('no-size', 500_000, 872_000), listed('has-size', 256_000, 256_000)] });
  // Saving the set-up makes the server ask the proxy again.
  await post(PROXY_PATH, { url: proxyUrl, background: SIDE, key: '' });
  const list = (await (await ask(MODELS_PATH)).json()) as Model[];
  expect(Object.fromEntries(list.map((model) => [model.id, model.window]))).toMatchObject({
    'no-size': null,
    'has-size': 256_000,
  });

  // So Claude Code is left to assume its standard size for it.
  const tab = await connect();
  const thread = await startThread('make notes', { ...HAIKU, model: 'no-size', effort: 'high' });
  await tab.status(thread.id, 'done');
  expect(claude.calls[0].settings).toMatchObject({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'no-size' } });
  expect(claude.calls[0].settings).not.toMatchObject({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: expect.anything() } });
});

// What Claude in a thread can do in acocrew itself: the tools the server handed the Claude process it started
// `nth`, reached the way Claude reaches them (over MCP). Each call gives back what the tool answered, or
// `{ error }` with the words Claude is told when the tool says no.
async function acocrewTools(nth = 0) {
  const tools = claude.calls[nth].mcpServers?.acocrew as McpSdkServerConfigWithInstance;
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await tools.instance.connect(theirs);
  const client = new Client({ name: 'claude', version: '1' });
  await client.connect(ours);
  onTestFinished(() => client.close());
  return {
    instructions: client.getInstructions(),
    async call(name: string, args: Record<string, unknown> = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text: string }[])[0].text;
      return res.isError ? { error: text } : JSON.parse(text);
    },
  };
}

// A thread in its own new worktree of `blog`, from `main`, that Claude has answered.
async function workingIn(tab: Awaited<ReturnType<typeof connect>>) {
  const channel = await addChannel(blog);
  const res = await post('/api/threads', { channelId: channel.id, text: 'research the docs', from: 'main', ...HAIKU });
  const thread = (await res.json()) as Thread;
  await tab.status(thread.id, 'done');
  return thread;
}

test('Claude in a thread can start another thread, by default in a new worktree from the newest remote main, on Opus 5.5 at medium with 1M and full access', async () => {
  const tab = await connect();
  const caller = await workingIn(tab);
  const tools = await acocrewTools();
  expect(tools.instructions).toMatch(/start_thread/);

  // Someone pushes after the repository was cloned. The new thread still starts from their commit.
  const pushed = commit(hub, 'todo.md', 'newer\n');
  const made = await tools.call('start_thread', { text: 'look into the login page' });
  const short = made.id.slice(0, 8);
  expect(made).toMatchObject({ path: join(worktrees, 'blog', short), branch: `acocrew/${short}`, status: 'working' });
  expect(git(made.path, 'rev-parse', 'HEAD')).toBe(pushed);

  // It is a thread like any other: in the same repository, owned by whoever owns the thread that started it, and
  // seen by the same people.
  const child = (await connect()).hello.threads.find((thread) => thread.id === made.id);
  expect(child).toMatchObject({
    channelId: caller.channelId,
    title: 'look into the login page',
    model: 'claude-opus-5-5',
    effort: 'medium',
    context: '1m',
    fast: false,
    access: 'full',
    visibility: 'private',
    createdBy: caller.createdBy,
  });
  await tab.status(made.id, 'done');
  expect(claude.calls[1]).toMatchObject({ cwd: made.path, model: 'claude-opus-5-5[1m]', effort: 'medium' });
  expect(claude.said.at(-1)).toBe('look into the login page');
});

test('asked for a thread in this worktree, Claude starts it in its own folder, and every setting can be picked', async () => {
  const tab = await connect();
  const caller = await workingIn(tab);
  const tools = await acocrewTools();
  expect(tools.instructions).toMatch(/this worktree/);
  const copies = git(blog, 'worktree', 'list');

  const settings = {
    model: HAIKU.model,
    effort: 'low',
    context: '200k',
    fast: true,
    access: 'ask',
  };
  const here = await tools.call('start_thread', { text: 'carry on here', worktree: 'this', ...settings });
  expect(here).toMatchObject({ path: caller.path, branch: caller.branch });
  expect(git(blog, 'worktree', 'list')).toBe(copies);
  const threads = (await connect()).hello.threads;
  expect(threads.find((thread) => thread.id === here.id)).toMatchObject(settings);

  // A new worktree can start from another branch.
  const fromLocal = await tools.call('start_thread', { text: 'try it', from: 'main' });
  expect(git(fromLocal.path, 'rev-parse', 'HEAD')).toBe(git(blog, 'rev-parse', 'main'));

  // A thread that works in the repository folder itself starts the new one there too.
  await startThread('make notes');
  const inRepo = await acocrewTools(claude.calls.length - 1);
  expect(await inRepo.call('start_thread', { text: 'more', worktree: 'this' })).toMatchObject({ path: null });
});

test('Codex threads accept direct messages only; MCP and automations default to Claude', async () => {
  const { turn } = codexFixture();
  await serve(TWO_TURNS, undefined, withCodex(turn));
  const tab = await connect();
  const claudeThread = await startThread('make notes');
  await tab.status(claudeThread.id, 'done');
  expect((await say(claudeThread, 'switch', CODEX_START)).status).toBe(400);
  const codexThread = await startThread('hello', { ...CODEX_START, access: 'full' });
  await tab.status(codexThread.id, 'done');
  expect(turn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ access: 'full' }));
  const tools = await acocrewTools();
  expect(await tools.call('send_message', { id: codexThread.id, text: 'not direct' })).toEqual({
    error: 'Send messages to Codex threads from the app.',
  });
  const child = await tools.call('start_thread', { text: 'another thread', worktree: 'this' });
  expect((await tab.status(child.id, 'done')).agent).toBe('claude');
  const automation = await automate();
  const run = (await (await post(`${AUTOMATIONS_PATH}/${automation.id}/run`)).json()) as Thread;
  expect(run.agent).toBe('claude');
  expect(turn).toHaveBeenCalledTimes(1);
});

test('MCP can start a Codex thread with the caller’s sharing and access, and Codex resumes it', async () => {
  const { turn, approvals } = codexFixture();
  await serve(TWO_TURNS, undefined, withCodex(turn));
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const caller = await startThread('make notes', { ...HAIKU, access: 'ask' });
  await tab.status(caller.id, 'done');
  await post(`/api/threads/${caller.id}/shares`, { userId: jordan.id, shared: true });
  const jordanTab = await as(jordan.cookie, connect);
  const tools = await acocrewTools();
  const made = await tools.call('start_thread', { agent: 'codex', text: 'check the notes', worktree: 'this' });
  expect(made).toMatchObject({ id: expect.any(String), agent: 'codex', path: caller.path });
  const child = await tab.status(made.id, 'needs');
  expect(child).toMatchObject({
    ...CODEX_START,
    model: 'gpt-6.3-astra',
    channelId: caller.channelId,
    createdBy: caller.createdBy,
    visibility: 'private',
    shared: [jordan.id],
  });
  const heard = await jordanTab.until('thread', (event) => event.thread.id === child.id);
  expect(heard.thread).toMatchObject({ agent: 'codex', shared: [jordan.id] });
  expect(await answer(child, { toolId: 'codex-approval', decision: 'approve' })).toMatchObject({ status: 200 });
  await tab.status(child.id, 'done');
  expect(approvals).toEqual([{ toolId: 'codex-approval', decision: 'approve' }]);
  expect((await say(child, 'keep going', CODEX_MESSAGE)).status).toBe(200);
  await tab.status(child.id, 'done');
  expect(turn.mock.calls.map(([call]) => [call.text, call.sessionId, call.model, call.access])).toEqual([
    ['check the notes', null, 'gpt-6.3-astra', 'ask'],
    ['keep going', CODEX_SESSION, 'gpt-5.6-luna', 'ask'],
  ]);
  expect(await tools.call('read_thread', { id: child.id })).toMatchObject({
    agent: 'codex',
    messages: expect.arrayContaining([{ by: 'codex', text: 'Codex: keep going' }]),
  });
  expect(claude.calls).toHaveLength(1);
});

test('MCP refuses a Codex start when Codex is missing or the supplied settings are invalid', async () => {
  const start = async (settings: object = {}) => {
    await startThread('make notes');
    const tools = await acocrewTools();
    return tools.call('start_thread', { agent: 'codex', text: 'do not start', ...settings });
  };
  const copies = git(shop, 'worktree', 'list');
  expect(await start()).toEqual({ error: 'Codex is not installed on this server’s PATH.' });
  const { turn } = codexFixture();
  await serve(TWO_TURNS, undefined, withCodex(turn));
  expect(await start({ model: HAIKU.model })).toEqual({ error: `${HAIKU.model} is not offered by Codex.` });
  expect(turn).not.toHaveBeenCalled();
  expect(git(shop, 'worktree', 'list')).toBe(copies);
});

test('Claude can list the threads in its repository that its owner sees, read one, and write in it', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const caller = await startThread('make notes');
  await tab.status(caller.id, 'done');
  const other = await startThread('what is in them?');
  await tab.status(other.id, 'done');
  // Someone else's private thread, and a thread in another repository.
  const theirs = await as(jordan.cookie, () => startThread('secret plans'));
  await post('/api/threads', { channelId: (await addChannel(blog)).id, text: 'hi', path: blog, ...HAIKU });
  const tools = await acocrewTools();

  const listed = (await tools.call('list_threads')) as { id: string; this?: boolean }[];
  // Not someone else's private thread, nor one in another repository.
  expect(listed.map((thread) => thread.id)).toEqual([other.id, caller.id]);
  expect(listed.find((thread) => thread.id === caller.id)).toMatchObject({ this: true, status: 'done' });

  const read = await tools.call('read_thread', { id: other.id });
  expect(read).toMatchObject({ title: 'what is in them?', status: 'done', path: null });
  expect(read.messages[0]).toEqual({ by: 'user', text: 'what is in them?' });
  expect(read.messages.at(-1)).toMatchObject({ by: 'claude' });
  expect((await tools.call('read_thread', { id: other.id, last: 1 })).messages).toEqual([read.messages.at(-1)]);
  expect(await tools.call('read_thread', { id: theirs.id })).toEqual({ error: 'Thread not found.' });

  // A message goes in with the settings the thread has, as its owner.
  await tab.open(other.id);
  expect(await tools.call('send_message', { id: other.id, text: 'and now the tests' })).toEqual({ ok: true });
  await tab.shows(other.id, (screen) => screen.includes('message: and now the tests'));
  expect(tab.items(other.id).at(-1)).toMatchObject({ kind: 'message', by: 'user', userId: caller.createdBy });
  expect((await connect()).hello.threads.find((thread) => thread.id === other.id)).toMatchObject(HAIKU);
  expect(await tools.call('send_message', { id: theirs.id, text: 'hi' })).toEqual({ error: 'Thread not found.' });

  // What a tool gives back shows in the calling thread. So once Jordan can see that thread, it no longer reaches
  // threads Jordan cannot see: shared with Jordan, or public, it reaches only what is public or shared with Jordan.
  await post(`/api/threads/${caller.id}/shares`, { userId: jordan.id, shared: true });
  expect(await tools.call('read_thread', { id: other.id })).toEqual({ error: 'Thread not found.' });
  // A thread it starts is shared with the same people, so it can still check on it, and Jordan gets it too.
  const jordanTab = await as(jordan.cookie, connect);
  const child = await tools.call('start_thread', { text: 'split off', worktree: 'this' });
  const heardOf = await jordanTab.until('thread', (e) => e.thread.id === child.id);
  expect(heardOf.thread).toMatchObject({ visibility: 'private', shared: [jordan.id] });
  expect(await tools.call('read_thread', { id: child.id })).toMatchObject({ id: child.id });
  await post(`/api/threads/${other.id}/shares`, { userId: jordan.id, shared: true });
  expect(await tools.call('read_thread', { id: other.id })).toMatchObject({ id: other.id });
  await post(`/api/threads/${caller.id}/visibility`, { visibility: 'public' });
  // A thread it starts from there is public too: Claude cannot pick who sees it.
  const open = await tools.call('start_thread', { text: 'in the open', worktree: 'this', visibility: 'private' });
  expect((await connect()).hello.threads.find((thread) => thread.id === open.id)?.visibility).toBe('public');
  expect(await tools.call('read_thread', { id: other.id })).toEqual({ error: 'Thread not found.' });
  expect(await tools.call('send_message', { id: other.id, text: 'hi' })).toEqual({ error: 'Thread not found.' });
  expect((await tools.call('list_threads')).map((thread: Thread) => thread.id)).toEqual([open.id, caller.id]);
  await post(`/api/threads/${other.id}/visibility`, { visibility: 'public' });
  expect(await tools.call('read_thread', { id: other.id })).toMatchObject({ id: other.id });
});

test('a thread on Ask first starts threads on Ask first, unless Claude asks for full access', async () => {
  const caller = await startThread('make notes', { ...HAIKU, access: 'ask' });
  const tools = await acocrewTools();
  const access = async (args: object) => {
    const { id } = await tools.call('start_thread', { text: 'go', worktree: 'this', ...args });
    return (await connect()).hello.threads.find((thread) => thread.id === id)?.access;
  };
  expect(await access({})).toBe('ask');
  expect(await access({ access: 'full' })).toBe('full');
  expect(caller.access).toBe('ask');
});

test('Claude is told why a thread cannot be started', async () => {
  const tab = await connect();
  await workingIn(tab);
  const tools = await acocrewTools();
  expect(await tools.call('start_thread', { text: 'go', from: 'nope' })).toEqual({
    error: 'Pick a branch to start from, or a worktree that exists.',
  });
  expect(await tools.call('start_thread', { text: 'go', model: 'gpt-9' })).toEqual({
    error: 'gpt-9 is not offered right now. Is the model proxy running?',
  });
  expect(await tools.call('start_thread', { text: '  ' })).toMatchObject({ error: expect.any(String) });
  expect(await tools.call('start_thread', { text: 'go', effort: 'huge' })).toMatchObject({ error: expect.any(String) });
});

// Deleting a thread, and naming it again.
const deleteThread = (thread: Thread) => post(`/api/threads/${thread.id}/delete`);
const rename = (thread: Thread, title: unknown) => post(`/api/threads/${thread.id}/title`, { title });
const retitle = (thread: Thread) => post(`/api/threads/${thread.id}/retitle`);
// Everything that is kept about a thread, in every table.
const keptOf = (id: string) =>
  [events, chats, seen, shares].flatMap((table) => db.select().from(table).where(eq(table.threadId, id)).all());
const branches = (repo: string) => git(repo, 'branch', '--format=%(refname:short)').split('\n');

test('whoever started a thread deletes it: it leaves every screen at once, and nothing of it is kept', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const thread = await startThread('make notes', PUBLIC);
  await theirs.open(thread.id);
  await tab.status(thread.id, 'done');
  await as(jordan.cookie, () => write(thread, 'nice'));
  await post(`/api/threads/${thread.id}/seen`, { at: Date.now() });
  await share(thread, jordan.id);
  expect(keptOf(thread.id).length).toBeGreaterThan(3);

  // Someone else who sees it cannot.
  const refused = await as(jordan.cookie, () => deleteThread(thread));
  expect([refused.status, await error(refused)]).toEqual([403, 'Only the person who started a thread can delete it.']);

  const worktreesBefore = git(shop, 'worktree', 'list');
  expect((await deleteThread(thread)).status).toBe(200);
  expect(await tab.until('thread-gone')).toEqual({ type: 'thread-gone', id: thread.id });
  expect(await theirs.until('thread-gone')).toEqual({ type: 'thread-gone', id: thread.id });
  expect(db.select().from(threads).all()).toEqual([]);
  expect(keptOf(thread.id)).toEqual([]);
  expect((await connect()).hello.threads).toEqual([]);
  expect((await as(jordan.cookie, connect)).hello.threads).toEqual([]);
  for (const res of await reach(thread)) expect(res.status, res.url).toBe(404);
  expect((await deleteThread(thread)).status).toBe(404);
  // It worked right in the repository folder, which stays as it was.
  expect(git(shop, 'worktree', 'list')).toBe(worktreesBefore);
  expect(readFileSync(join(shop, 'post.md'), 'utf8')).toBe('hello\n');
});

test('a deleted thread takes its worktree and branches with it, changes and all, once no other thread works there', async () => {
  const tab = await connect();
  const channel = await addChannel(blog);
  const first = (await (
    await post('/api/threads', { channelId: channel.id, text: 'make notes', from: 'main', ...HAIKU })
  ).json()) as Thread;
  const folder = first.path!;
  const made = `acocrew/${first.id.slice(0, 8)}`;
  await tab.status(first.id, 'done');
  // What Claude would leave behind: a branch of its own with a commit on it, and a change it never committed.
  git(folder, 'checkout', '--quiet', '-b', 'fix/notes');
  commit(folder, 'notes.md', 'notes\n');
  writeFileSync(join(folder, 'draft.md'), 'not committed\n');
  // A follow up thread in the same worktree.
  const res = await post('/api/threads', { channelId: channel.id, text: 'more notes', path: folder, ...HAIKU });
  const second = (await res.json()) as Thread;
  await tab.status(second.id, 'done');
  expect(branches(blog)).toEqual(expect.arrayContaining([made, 'fix/notes']));

  // The other thread still works there, so the worktree stays.
  expect((await deleteThread(first)).status).toBe(200);
  expect(readFileSync(join(folder, 'draft.md'), 'utf8')).toBe('not committed\n');
  expect(git(blog, 'worktree', 'list')).toContain(folder);

  // The last thread out takes it, with both branches. The repository and its main branch stay.
  expect((await deleteThread(second)).status).toBe(200);
  expect(existsSync(folder)).toBe(false);
  expect(git(blog, 'worktree', 'list')).not.toContain(folder);
  expect(branches(blog)).not.toContain(made);
  expect(branches(blog)).not.toContain('fix/notes');
  expect(git(blog, 'branch', '--show-current')).toBe('main');
  expect((await places(channel)).worktrees.map((worktree) => worktree.path)).not.toContain(folder);
});

// The thread list deletes all the threads someone ticked at once, so their worktrees go from one repository at once.
test('threads deleted at the same time each take their own worktree and branch', async () => {
  const channel = await addChannel(blog);
  const worktreesBefore = git(blog, 'worktree', 'list');
  const start = async (text: string) =>
    (await (await post('/api/threads', { channelId: channel.id, text, from: 'main', ...HAIKU })).json()) as Thread;
  const made = [await start('one'), await start('two'), await start('three'), await start('four')];

  for (const res of await Promise.all(made.map(deleteThread))) expect(res.status).toBe(200);
  for (const thread of made) {
    expect(existsSync(thread.path!)).toBe(false);
    expect(branches(blog)).not.toContain(`acocrew/${thread.id.slice(0, 8)}`);
  }
  expect(git(blog, 'worktree', 'list')).toBe(worktreesBefore);
});

test('a branch that was there before the thread, and that Claude only checked out in its worktree, stays', async () => {
  const channel = await addChannel();
  // Someone's own branch, from yesterday, with a commit of its own that is nowhere else.
  const yesterday = { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() - DAY).toISOString() };
  execFileSync('git', ['-C', shop, 'branch', 'older'], { env: yesterday });
  onTestFinished(() => void git(shop, 'branch', '-D', 'older'));
  const tab = await connect();
  const res = await post('/api/threads', { channelId: channel.id, text: 'make notes', from: 'main', ...HAIKU });
  const thread = (await res.json()) as Thread;
  await tab.status(thread.id, 'done');
  git(thread.path!, 'checkout', '--quiet', 'older');
  const work = commit(thread.path!, 'older.md', 'mine\n');

  expect((await deleteThread(thread)).status).toBe(200);
  expect(existsSync(thread.path!)).toBe(false);
  expect(branches(shop)).not.toContain(`acocrew/${thread.id.slice(0, 8)}`);
  expect(git(shop, 'rev-parse', 'older')).toBe(work);
});

test('a worktree someone made by hand stays when the thread in it is deleted', async () => {
  const channel = await addChannel();
  const mine = join(home, '.copies', 'mine');
  git(shop, 'worktree', 'add', '--quiet', '-b', 'mine', mine);
  onTestFinished(() => {
    git(shop, 'worktree', 'remove', '--force', mine);
    git(shop, 'branch', '-D', 'mine');
  });
  const tab = await connect();
  const res = await post('/api/threads', { channelId: channel.id, text: 'make notes', path: mine, ...HAIKU });
  const thread = (await res.json()) as Thread;
  await tab.status(thread.id, 'done');
  expect((await deleteThread(thread)).status).toBe(200);
  expect(git(mine, 'branch', '--show-current')).toBe('mine');
});

test('a thread deleted while Claude is busy ends Claude at once, and nothing more is heard of it', async () => {
  await serve(TWO_TURNS);
  const release = claude.pause(bubbleEnd);
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.open(thread.id);
  await tab.status(thread.id, 'working');
  expect((await deleteThread(thread)).status).toBe(200);
  await tab.until('thread-gone');
  expect(claude.closed()).toBe(1);
  const heardBefore = heard(tab).length;
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The killed process said nothing more, and nothing was kept of what it was saying.
  expect(heard(tab)).toHaveLength(heardBefore);
  expect(keptOf(thread.id)).toEqual([]);
  // The server carries on.
  const next = await startThread('make notes');
  expect((await tab.status(next.id, 'done')).id).toBe(next.id);
});

test('whoever started a thread renames it by hand, which every device hears and is not news', async () => {
  const jordan = await teammate('jordan', 'Jordan');
  const tab = await connect();
  const theirs = await as(jordan.cookie, connect);
  const thread = await startThread('make notes', PUBLIC);
  const done = await tab.status(thread.id, 'done');

  expect((await rename(thread, '  🛒 Shop notes \nand more')).status).toBe(200);
  const renamed = await theirs.until('thread', (e) => e.thread.title === '🛒 Shop notes');
  expect(renamed.thread).toEqual({ ...done, title: '🛒 Shop notes' });
  expect((await connect()).hello.threads[0].title).toBe('🛒 Shop notes');
  // Cut to one short line, like any name.
  await rename(thread, 'x'.repeat(100));
  expect((await tab.until('thread', (e) => e.thread.title.startsWith('x'))).thread.title).toBe('x'.repeat(70));

  for (const title of ['', '  \n', 7, undefined]) expect((await rename(thread, title)).status, String(title)).toBe(400);
  for (const res of [
    await as(jordan.cookie, () => rename(thread, 'mine')),
    await as(jordan.cookie, () => retitle(thread)),
  ])
    expect([res.status, await error(res)]).toEqual([403, 'Only the person who started a thread can rename it.']);
  expect((await connect()).hello.threads[0].title).toBe('x'.repeat(70));
});

test('asked to, Claude names a thread again from its first five messages, its own included', async () => {
  await serve(TWO_TURNS, NAMING);
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.until('thread', (e) => e.thread.title === NAME);
  await rename(thread, 'something else');
  await tab.status(thread.id, 'done');
  await say(thread, 'what is in them?');
  await tab.status(thread.id, 'working');
  await tab.status(thread.id, 'done');
  // Claude has nothing more to say to these, but they are in the thread.
  for (const text of ['and now?', 'one more']) await say(thread, text);

  const res = await retitle(thread);
  expect(await res.json()).toEqual({ title: NAME });
  expect((await tab.until('thread', (e) => e.thread.title === NAME)).thread.id).toBe(thread.id);
  expect(claude.named).toHaveLength(2);
  expect(claude.named[1].prompt).toBe(
    [
      ['user', 'make notes'],
      ['claude', 'Done — notes.txt is created with the line "hello from acocrew".'],
      ['user', 'what is in them?'],
      [
        'claude',
        'math.js is a simple module that exports an `add` function which takes two numbers and returns their sum. notes.txt contains the line "hello from acocrew" that we just created.',
      ],
      ['user', 'and now?'],
    ]
      .map(([by, text]) => `<message from="${by}">\n${text}\n</message>`)
      .join('\n'),
  );
  expect(claude.named[1].options).toMatchObject({ model: HAIKU.model, tools: [], settingSources: [] });
});

test('when Claude gives no new name, the thread keeps the one it has and the person is told', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  await serve(TWO_TURNS, [{ _crash: true }]);
  const tab = await connect();
  const thread = await startThread('make notes');
  await tab.status(thread.id, 'done');
  const res = await retitle(thread);
  expect([res.status, await error(res)]).toEqual([500, 'Claude did not come up with a name. Try again.']);
  expect((await connect()).hello.threads[0].title).toBe('make notes');
});
