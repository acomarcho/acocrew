import {
  ACCESS,
  AUTOMATIONS_PATH,
  COMMANDS_PATH,
  CONTEXTS,
  DECISIONS,
  EFFORTS,
  FILE_MAX_BYTES,
  FILES_PATH,
  GITHUB_PATH,
  HEALTH_PATH,
  IMAGE_MAX_BYTES,
  IMAGE_TYPES,
  IMAGES_PATH,
  LOGIN_PATH,
  LOGOUT_PATH,
  ME_PATH,
  MODELS_PATH,
  PROXY_PATH,
  USAGE_PATH,
  USERS_PATH,
  VISIBILITY,
  WS_PATH,
  fileName,
  tagsIn,
  type Answer,
  type ClientEvent,
  type Command,
  type Me,
  type Model,
  type NewAutomation,
  type NewMessage,
  type Places,
  type Thread,
  type Visibility,
} from '@acocrew/shared';
import { serve, upgradeWebSocket } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { and, eq, max, ne, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import { findShown } from './shown.ts';
import {
  createAuth,
  createUser,
  deleteUser,
  findPerson,
  listPeople,
  resetPassword,
  seedAdmin,
  temporaryPassword,
} from './auth.ts';
import { CHECK_MS, nextRun, readSchedule, shown, type Stored } from './automations.ts';
import { codexCommandSuggestions, parseCodexCommand } from './codex-commands.ts';
import { CODEX_DEFAULT_MODEL, type CodexTurn } from './codex.ts';
import {
  automationCols,
  canSee,
  channelCols,
  chatCols,
  chatSeen,
  findItem,
  listAutomations,
  listChannels,
  listSeen,
  listThreads,
  listUnread,
  loadChats,
  loadItems,
  opening,
  pageOf,
  threadCols,
  type Db,
  type StoredThread,
} from './db.ts';
import { folderInside, isRepo, listFolders } from './folders.ts';
import { addWorktree, listPlaces, removeWorktree } from './git.ts';
import { listAccounts, switchAccount } from './github.ts';
import { createHub } from './hub.ts';
import { openFiles, type Files } from './files.ts';
import { openImages, type Images } from './images.ts';
import { createProxy } from './proxy.ts';
import { createRunner, type QueryFn } from './runner.ts';
import { automations, channels, chats, events, seen, session as sessions, shares, threads, user } from './schema.ts';
import { firstLine } from './title.ts';
import { threadTools } from './tools.ts';
import { createUsage } from './usage.ts';

// `home` is the only folder tree that repositories can be picked from.
// `images` is the folder where images and other files attached to messages are kept.
// `worktrees` is the folder where threads get their own working copy of a repository.
// `web` is the folder with the built web app. Without it the server only answers `/api` and `/ws`.
// `secret` signs the login cookies. `https` marks them as for https only.
// `gh` is the GitHub CLI: the program that is asked which GitHub accounts the machine is logged in to.
// `prices` is where the model price list for Statistics is fetched from.
export type Deps = {
  db: Db;
  query: QueryFn;
  home: string;
  images: string;
  worktrees: string;
  secret: string;
  https?: boolean;
  web?: string;
  gh?: string;
  prices?: string;
  codexTurn?: CodexTurn;
  codexModels?: () => Promise<Model[]>;
  codexCommands?: (cwd: string) => Promise<Command[]>;
};

const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

const NAME_MAX = 50;
// A display name as it is kept, or nothing when it cannot be used.
function readName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length <= NAME_MAX ? name : '';
}

// Says no to a request, with the reason as words a person can read.
const refuse = (c: Context, err: unknown) => c.json({ error: err instanceof Error ? err.message : String(err) }, 400);

// The parts of a message, or null if any of them is not usable. Whether the model is one a thread can run on
// right now is for the caller to ask (see `unoffered`).
function readMessage(body: Partial<NewMessage>, store: Images, attached: Files, codex = false): NewMessage | null {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const { images = [], files = [], model, effort, context, fast, access, codexStandard = false } = body;
  const known = (list: { id: string }[], id?: string) => list.some((option) => option.id === id);
  const usable =
    Array.isArray(images) &&
    images.every(store.find) &&
    Array.isArray(files) &&
    files.every(attached.has) &&
    (text || images.length || files.length) &&
    (codex ? typeof effort === 'string' && effort.length <= 64 : known(EFFORTS, effort)) &&
    known(CONTEXTS, context) &&
    typeof fast === 'boolean' &&
    (!codex || (typeof codexStandard === 'boolean' && !(fast && codexStandard))) &&
    known(ACCESS, access) &&
    typeof model === 'string';
  if (!usable) return null;
  return {
    text,
    images,
    files,
    model: model!,
    effort: effort!,
    context: context!,
    fast,
    access: access!,
    ...(codex && { codexStandard }),
  };
}

// Who sees a thread or an automation, or null if the value is not one of the choices.
const readVisibility = (value: unknown) =>
  VISIBILITY.some((option) => option.id === value) ? (value as Visibility) : null;

export async function createApp({
  db,
  query,
  home,
  images,
  worktrees,
  secret,
  https = false,
  web,
  gh = 'gh',
  prices,
  codexTurn,
  codexModels: discoverModels,
  codexCommands,
}: Deps) {
  const codexDefault: Model = {
    id: CODEX_DEFAULT_MODEL,
    name: 'Codex default',
    hint: 'Uses the model configured in Codex',
    bigContext: false,
    fast: false,
    efforts: CODEX_EFFORTS,
    window: null,
  };
  async function codexModels() {
    if (!codexTurn) return [];
    const models = (await discoverModels?.()) ?? [];
    return models[0]?.id === CODEX_DEFAULT_MODEL ? models : [codexDefault, ...models];
  }
  const auth = createAuth(db, secret, https);
  await seedAdmin(auth, db);
  const hub = createHub();
  const store = openImages(images);
  const attached = openFiles(join(images, 'files'));
  const proxy = createProxy(db);
  const usage = createUsage(home, prices);
  const runner = createRunner(db, hub, query, store, attached, proxy, tools, codexTurn);
  // Why a thread cannot run on this model right now, or nothing when it can. A proxy model is off the list while
  // the proxy is away, which is worth saying in so many words.
  const unoffered = async (model: string) =>
    !(await proxy.offers(model)) && `${model} is not offered right now. Is the model proxy running?`;
  const codexIdle = (thread: StoredThread) => thread.status === 'done' || thread.status === 'failed';
  const hasCodexSession = (id: string) =>
    !!db.select({ id: threads.sessionId }).from(threads).where(eq(threads.id, id)).get()?.id;
  // An empty string means a valid native action. Undefined means a normal prompt.
  function codexAction(message: NewMessage, thread?: StoredThread): string | undefined {
    try {
      if (!parseCodexCommand(message.text)) return;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (!thread || !hasCodexSession(thread.id)) return 'Send a message before running a Codex command.';
    if (!codexIdle(thread)) return 'Wait for Codex to finish before running a command.';
    if (message.files.length || message.images.length) return 'Codex commands do not take attachments.';
    if (
      thread.model !== message.model ||
      thread.effort !== message.effort ||
      thread.fast !== message.fast ||
      Boolean(thread.codexStandard) !== Boolean(message.codexStandard) ||
      thread.access !== message.access
    )
      return 'Send a normal message to change settings before running a Codex command.';
    return '';
  }
  async function codexRefusal(message: NewMessage, thread?: StoredThread) {
    if (!codexTurn) return 'Codex is not installed on this server’s PATH.';
    // The shared format needs a context value. Codex sizes its window itself.
    if (message.context !== '200k') return 'Codex chooses its own context window.';
    const action = codexAction(message, thread);
    if (action !== undefined) return action || undefined;
    const model = (await codexModels()).find((option) => option.id === message.model);
    if (model?.imageInput === false && message.images.length) return 'This Codex model does not accept images.';
    // Saved choices can resume unchanged if a model disappears or discovery is temporarily unavailable.
    if (thread?.model === message.model && thread.effort === message.effort && thread.fast === message.fast) return;
    if (!model) {
      return `${message.model} is not offered by Codex.`;
    }
    if (message.fast && !model.fast) return 'This Codex model does not offer Fast mode.';
    if (message.effort && !model.efforts.includes(message.effort))
      return 'This Codex model does not offer that reasoning level.';
  }
  // `user` is whoever is logged in on the browser that sent the request, and `login` is the id of that login.
  // `thread` is the thread a request is about (see the routes under `/api/threads/:id`).
  const app = new Hono<{ Variables: { user: Me; login: string; thread: StoredThread } }>();

  // Browsers say which site a request comes from. Only our own pages may talk to the server, so that some
  // other website open in a teammate's browser cannot start threads here. A proxy in front (Tailscale, the
  // dev server) passes the address the browser used as `x-forwarded-host`.
  app.use(async (c, next) => {
    const origin = c.req.header('origin');
    const host = c.req.header('x-forwarded-host') ?? c.req.header('host');
    if (origin && new URL(origin).host !== host) return c.json({ error: 'Wrong site.' }, 403);
    await next();
  });

  app.get(HEALTH_PATH, (c) => c.json({ ok: true }));

  // Logging in and out is Better Auth's. Nothing else of it can be reached from outside: accounts are made
  // and changed only through the routes below, which follow our own rules.
  app.post(LOGIN_PATH, (c) => auth.handler(c.req.raw));
  // Logging out also hangs up on the person's open tabs. The ones still logged in connect again by themselves.
  app.post(LOGOUT_PATH, async (c) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    const res = await auth.handler(c.req.raw);
    if (session) hub.kick(session.user.id);
    return res;
  });

  // From here on, everything needs a login.
  for (const path of ['/api/*', WS_PATH]) {
    app.use(path, async (c, next) => {
      const found = await auth.api.getSession({ headers: c.req.raw.headers, returnHeaders: true });
      if (!found.response) return c.json({ error: 'Log in first.' }, 401);
      const { id, name, username = null, admin, deleted, mustChangePassword } = found.response.user;
      c.set('user', { id, name, username, admin, deleted, mustChangePassword });
      c.set('login', found.response.session.id);
      // A login that is used keeps getting longer. The browser is handed the cookie that says so.
      for (const cookie of found.headers.getSetCookie()) c.header('set-cookie', cookie, { append: true });
      await next();
    });
  }

  app.get(ME_PATH, (c) => c.json(c.get('user')));

  app.post(`${ME_PATH}/password`, async (c) => {
    const { currentPassword, newPassword } = await c.req.json().catch(() => ({}));
    if (currentPassword === newPassword) return refuse(c, 'The new password has to be a different one.');
    try {
      await auth.api.changePassword({ body: { currentPassword, newPassword }, headers: c.req.raw.headers });
    } catch (err) {
      return refuse(c, err);
    }
    const { id } = c.get('user');
    db.update(user).set({ mustChangePassword: false }).where(eq(user.id, id)).run();
    // Whoever else was logged in to this account (with the old password) is not any more.
    db.delete(sessions)
      .where(and(eq(sessions.userId, id), ne(sessions.id, c.get('login'))))
      .run();
    hub.kick(id);
    return c.json({ ok: true });
  });

  // And everything from here on needs a password the person picked themselves.
  for (const path of ['/api/*', WS_PATH]) {
    app.use(path, async (c, next) => {
      if (c.get('user').mustChangePassword) return c.json({ error: 'Set a new password first.' }, 403);
      await next();
    });
  }

  const changed = (id: string) => hub.toAll({ type: 'person', person: findPerson(db, id)! });

  app.post(ME_PATH, async (c) => {
    const name = readName((await c.req.json().catch(() => ({}))).name);
    if (!name) return refuse(c, `A name needs 1 to ${NAME_MAX} characters.`);
    db.update(user)
      .set({ name })
      .where(eq(user.id, c.get('user').id))
      .run();
    changed(c.get('user').id);
    return c.json({ ok: true });
  });

  // Accounts are made and changed by admins only. So are which GitHub account the machine works as, and how it
  // reaches the model proxy. What the machine spent is for admins too: its logs are of everything run on it.
  for (const path of [USERS_PATH, `${USERS_PATH}/*`, GITHUB_PATH, PROXY_PATH, USAGE_PATH]) {
    app.use(path, async (c, next) => {
      if (!c.get('user').admin) return c.json({ error: 'Only an admin can do this.' }, 403);
      await next();
    });
  }
  // The account a request is about, unless it is gone.
  const target = (c: Context) => {
    const person = findPerson(db, c.req.param('id')!);
    return person && !person.deleted ? person : null;
  };
  const gone = (c: Context) => c.json({ error: 'User not found.' }, 404);

  // The password of a new or reset account is made here and said once, in the answer to the admin who asked.
  app.post(USERS_PATH, async (c) => {
    const { username, name } = await c.req.json().catch(() => ({}));
    // Without a display name, the username stands in for it.
    const typed = typeof name === 'string' ? name.trim() : '';
    const shown = typed ? readName(typed) : username;
    if (!shown) return refuse(c, `A name can have ${NAME_MAX} characters at most.`);
    const password = temporaryPassword();
    try {
      const id = await createUser(auth, { username, password, name: shown });
      changed(id);
      return c.json({ ...findPerson(db, id), password });
    } catch (err) {
      return refuse(c, err);
    }
  });

  app.post(`${USERS_PATH}/:id/password`, async (c) => {
    const person = target(c);
    if (!person) return gone(c);
    const password = await resetPassword(auth, db, person.id);
    hub.kick(person.id);
    return c.json({ password });
  });

  app.post(`${USERS_PATH}/:id/admin`, async (c) => {
    const person = target(c);
    if (!person) return gone(c);
    const admin = (await c.req.json().catch(() => ({}))).admin === true;
    const others = db
      .select({ id: user.id })
      .from(user)
      .where(and(eq(user.admin, true), ne(user.id, person.id)))
      .all();
    if (!admin && !others.length) return refuse(c, 'There has to be at least one admin.');
    db.update(user).set({ admin }).where(eq(user.id, person.id)).run();
    changed(person.id);
    return c.json({ ok: true });
  });

  // Whoever deletes is an admin and cannot delete themselves, so an admin is always left.
  app.post(`${USERS_PATH}/:id/delete`, (c) => {
    const person = target(c);
    if (!person) return gone(c);
    if (person.id === c.get('user').id) return refuse(c, 'You cannot delete your own account.');
    deleteUser(db, person.id);
    hub.kick(person.id);
    changed(person.id);
    return c.json({ ok: true });
  });

  // The GitHub accounts logged in on the machine. Null when it has no GitHub CLI, so there is nothing to show.
  app.get(GITHUB_PATH, (c) =>
    listAccounts(gh).then(
      (accounts) => c.json(accounts),
      (err) => refuse(c, err),
    ),
  );

  // Switches which GitHub account is the active one. That goes for the whole machine: every thread, and
  // everyone. Only an account gh itself lists can be picked. The other admins are told.
  app.post(GITHUB_PATH, async (c) => {
    const { host, login } = await c.req.json().catch(() => ({}));
    try {
      const before = (await listAccounts(gh)) ?? [];
      const picked = before.find((account) => account.host === host && account.login === login);
      if (!picked) return refuse(c, 'That GitHub account is not logged in on this machine.');
      await switchAccount(gh, picked);
      // A host has one active account, so the rest of the list is as it was.
      const accounts = before.map((account) =>
        account.host === host ? { ...account, active: account === picked } : account,
      );
      hub.toSome({ type: 'github', accounts }, (id) => findPerson(db, id)!.admin);
      return c.json(accounts);
    } catch (err) {
      return refuse(c, err);
    }
  });

  app.get(PROXY_PATH, async (c) => c.json(await proxy.shown()));

  app.post(PROXY_PATH, async (c) => {
    const why = proxy.save(await c.req.json().catch(() => ({})));
    return why ? refuse(c, why) : c.json(await proxy.shown());
  });

  // What the machine's Claude Code and Codex would have cost at API prices, over the last 30 days.
  app.get(USAGE_PATH, (c) =>
    usage.stats().then(
      (stats) => c.json(stats),
      (err) => refuse(c, err),
    ),
  );

  // The models a thread can run on, for the model picker.
  app.get(MODELS_PATH, async (c) =>
    c.json(c.req.query('agent') === 'codex' ? await codexModels() : await proxy.models()),
  );

  app.get('/api/folders', (c) => {
    const list = listFolders(home, c.req.query('path') ?? home);
    return list ? c.json(list) : c.json({ error: 'Folder not found.' }, 404);
  });

  app.post('/api/channels', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const path = folderInside(home, String(body.path));
    if (!path || !isRepo(path)) return c.json({ error: 'Pick a git repository inside the home folder.' }, 400);
    const existing = db.select(channelCols).from(channels).where(eq(channels.path, path)).get();
    if (existing) return c.json(existing);
    const position = sql`(select count(*) from ${channels})`;
    const row = { id: randomUUID(), name: basename(path), path, position, createdAt: Date.now() };
    const channel = db.insert(channels).values(row).returning(channelCols).get();
    hub.toAll({ type: 'channel', channel });
    return c.json(channel);
  });

  // The sidebar's new order: the id of every channel, each one once.
  app.post('/api/channels/order', async (c) => {
    const { ids } = await c.req.json().catch(() => ({}));
    const known = new Set(listChannels(db).map((channel) => channel.id));
    const full = Array.isArray(ids) && ids.length === known.size && new Set(ids).size === known.size;
    if (!full || !ids.every((id) => known.has(id))) return c.json({ error: 'Needs every repository once.' }, 400);
    db.transaction((tx) => {
      ids.forEach((id, position) => tx.update(channels).set({ position }).where(eq(channels.id, id)).run());
    });
    hub.toAll({ type: 'order', ids });
    return c.json({ ok: true });
  });

  const pendingCodexStarts = new Set<Promise<Thread | Refusal>>();
  const pendingWorktrees = new Set<string>();
  const worktreeInUse = (path: string) =>
    db.select({ id: threads.id }).from(threads).where(eq(threads.path, path)).get();

  // What the start screen offers: branches a new worktree can start from, and worktrees that exist.
  app.get('/api/channels/:id/places', async (c) => {
    const channel = db
      .select()
      .from(channels)
      .where(eq(channels.id, c.req.param('id')))
      .get();
    if (!channel) return c.json({ error: 'Channel not found.' }, 404);
    const places = await listPlaces(channel.path);
    return c.json({ ...places, worktrees: places.worktrees.filter(({ path }) => !pendingWorktrees.has(path)) });
  });

  // Starts a thread: saves it, tells everyone and hands the first message to its agent. People and automations
  // both start threads through here. Gives back the thread, or why there is none.
  type Where = { from?: unknown; path?: unknown };
  type Refusal = { error: string; status: 400 | 500 | 503 };
  const codexClosing = { error: 'The server is shutting down. Try again after it restarts.', status: 503 } as const;
  // `shared`: the people it is shared with from the start.
  type Starter = { userId: string; visibility: Visibility; automationId?: string; shared?: string[] };
  async function startThread(
    channel: typeof channels.$inferSelect,
    message: NewMessage,
    pick: Where,
    { userId, visibility, automationId, shared = [] }: Starter,
    agent: Thread['agent'] = 'claude',
  ): Promise<Thread | Refusal> {
    if (agent === 'codex' && runner.codexClosing()) return codexClosing;
    const id = randomUUID();
    const short = id.slice(0, 8);
    // The thread works in a folder that exists already, or in a new worktree: a second working copy of the
    // repository, on a new branch. Only what git itself lists can be picked.
    let place: Places['worktrees'][number];
    try {
      const places = await listPlaces(channel.path);
      if (agent === 'codex' && runner.codexClosing()) return codexClosing;
      const existing = places.worktrees.find(
        ({ path }) => path === pick.path && !pendingWorktrees.has(path) && existsSync(path),
      );
      const from = places.branches.find((branch) => branch.name === pick.from);
      if (!existing && !from) return { error: 'Pick a branch to start from, or a worktree that exists.', status: 400 };
      place = existing ?? { path: join(worktrees, channel.name, short), branch: `acocrew/${short}` };
      if (!existing) {
        if (agent === 'codex') pendingWorktrees.add(place.path);
        try {
          await addWorktree(channel.path, place.path, place.branch!, from!);
          if (agent === 'codex' && runner.codexClosing()) {
            if (!worktreeInUse(place.path))
              await removeWorktree(channel.path, place.path, place.branch!).catch(console.error);
            return codexClosing;
          }
        } finally {
          pendingWorktrees.delete(place.path);
        }
      }
    } catch (err) {
      return { error: `Could not make a worktree: ${(err as { stderr?: string }).stderr || err}`, status: 500 };
    }
    const now = Date.now();
    const row = {
      id,
      channelId: channel.id,
      path: place.path === channel.path ? null : place.path,
      branch: place.branch,
      title: firstLine(message.text) || (message.files[0] ? fileName(message.files[0]) : 'Image'),
      agent,
      model: message.model,
      effort: message.effort,
      context: message.context,
      fast: message.fast,
      codexStandard: message.codexStandard,
      access: message.access,
      status: 'working' as const,
      createdBy: userId,
      visibility,
      automationId,
      people: [userId],
      createdAt: now,
      updatedAt: now,
    };
    const saved = db.transaction((tx) => {
      tx.insert(threads).values(row).run();
      for (const person of shared) tx.insert(shares).values({ threadId: id, userId: person, createdAt: now }).run();
      return tx.select(threadCols).from(threads).where(eq(threads.id, id)).get()!;
    });
    const thread = runner.withLive(saved);
    hub.thread(thread);
    runner.send(thread.id, message, userId);
    // In the background: nothing waits for the name.
    if (agent === 'claude') void runner.name(thread.id);
    return thread;
  }
  // Browser and MCP starts share model validation and shutdown tracking.
  async function startCheckedThread(
    channel: typeof channels.$inferSelect,
    message: NewMessage,
    pick: Where,
    starter: Starter,
    agent: Thread['agent'],
  ): Promise<Thread | Refusal> {
    const why = agent === 'codex' ? await codexRefusal(message) : await unoffered(message.model);
    if (why) return { error: why, status: 400 };
    const starting = startThread(channel, message, pick, starter, agent);
    if (agent !== 'codex') return starting;
    pendingCodexStarts.add(starting);
    try {
      return await starting;
    } finally {
      pendingCodexStarts.delete(starting);
    }
  }

  // What Claude in a thread can do on acocrew itself, checked like what a person sends.
  function tools(threadId: string) {
    return threadTools(threadId, {
      db,
      start: (channelId, message, pick, starter, agent) =>
        startCheckedThread(findChannel(channelId)!, message, pick, starter, agent),
      async send(id, message, userId) {
        const row = db.select({ agent: threads.agent }).from(threads).where(eq(threads.id, id)).get();
        if (row?.agent === 'codex') return 'Send messages to Codex threads from the app.';
        const why = await unoffered(message.model);
        if (!why) runner.send(id, message, userId);
        return why || undefined;
      },
    });
  }
  const findChannel = (id: unknown) =>
    db
      .select()
      .from(channels)
      .where(eq(channels.id, String(id)))
      .get();

  app.post('/api/threads', async (c) => {
    const body = (await c.req.json().catch(() => null)) ?? {};
    const { agent = 'claude' } = body;
    if (agent !== 'claude' && agent !== 'codex') return refuse(c, 'Pick Claude or Codex.');
    const message = readMessage(body, store, attached, agent === 'codex');
    const channel = findChannel(body.channelId);
    const visibility = readVisibility(body.visibility);
    if (!message || !channel || !visibility)
      return c.json({ error: 'Needs a channel, a message and a full set of settings.' }, 400);
    const thread = await startCheckedThread(channel, message, body, { userId: c.get('user').id, visibility }, agent);
    return 'error' in thread ? c.json({ error: thread.error }, thread.status) : c.json(thread);
  });

  // One run of an automation: its message in a fresh thread, in a new worktree, as the person who made it.
  // The thread is seen by whoever sees the automation at that moment.
  const runAutomation = ({ id, channelId, from, createdBy, visibility, ...message }: Stored) => {
    const starter = { userId: createdBy, visibility, automationId: id };
    return startThread(findChannel(channelId)!, { ...message, images: [], files: [] }, { from }, starter);
  };
  // How an automation is now, to everyone who sees it.
  const announce = (row: Stored) =>
    hub.toSome({ type: 'automation', automation: shown(row) }, (userId) => canSee(row, userId));

  // Once a minute, every automation that is on and whose time came since the last look is run. The first look
  // counts from when the server started, so a run that was missed while the server was off is skipped.
  // A time that had passed already when the automation was saved does not count either: it was told to
  // everyone as running next on another day.
  let looked = Date.now();
  const saved = new Map<string, number>();
  const check = setInterval(() => {
    const before = looked;
    looked = Date.now();
    for (const automation of listAutomations(db).filter((automation) => automation.on)) {
      if (nextRun(automation, Math.max(before, saved.get(automation.id) ?? 0)) > looked) continue;
      // Nobody is there to be told when it fails, so the reason goes to the server's log.
      const failed = (why: unknown) => console.error(`Automation ${automation.id} did not run:`, why);
      runAutomation(automation).then((thread) => 'error' in thread && failed(thread.error), failed);
      // It runs next at another time now.
      announce(automation);
    }
    // What was saved before this look is behind it from now on.
    saved.clear();
  }, CHECK_MS).unref();

  // What an automation is made of, or null if any part cannot be used. A newly picked branch has to be one
  // git lists, and a newly picked model one a thread can run on. The branch and model it had (`kept`) are taken
  // as they are, so that an automation whose branch is gone, or whose proxy model is away, can still be paused.
  async function readAutomation(body: Partial<NewAutomation>, kept?: Stored) {
    const message = readMessage({ ...body, images: [], files: [] }, store, attached);
    const schedule = readSchedule(body);
    const channel = findChannel(body.channelId);
    const visibility = readVisibility(body.visibility);
    if (!message?.text || !schedule || !channel || !visibility || typeof body.from !== 'string') return null;
    const listed =
      body.from === kept?.from || (await listPlaces(channel.path)).branches.some((b) => b.name === body.from);
    if (!listed || (message.model !== kept?.model && (await unoffered(message.model)))) return null;
    const { images: _, files: __, ...settings } = message;
    return { ...settings, ...schedule, channelId: channel.id, from: body.from, visibility };
  }
  const NOT_AN_AUTOMATION =
    'Needs a channel, a message, a time, at least one day, a branch and a full set of settings.';
  // The automation a request is about. One the person may not see does not exist for them.
  const findAutomation = (c: Context) => {
    const row = db
      .select(automationCols)
      .from(automations)
      .where(eq(automations.id, c.req.param('id')!))
      .get();
    return row && canSee(row, c.get('user').id) ? row : undefined;
  };
  const noAutomation = (c: Context) => c.json({ error: 'Automation not found.' }, 404);
  const tellAutomation = (c: Context, row: Stored) => {
    saved.set(row.id, Date.now());
    announce(row);
    return c.json(shown(row));
  };

  app.post(AUTOMATIONS_PATH, async (c) => {
    const parts = await readAutomation(await c.req.json().catch(() => ({})));
    if (!parts) return refuse(c, NOT_AN_AUTOMATION);
    const row = { ...parts, id: randomUUID(), createdBy: c.get('user').id, createdAt: Date.now() };
    return tellAutomation(c, db.insert(automations).values(row).returning(automationCols).get());
  });

  // Changes what it sends, when and how, and whether it is on. It stays in its repository.
  app.post(`${AUTOMATIONS_PATH}/:id`, async (c) => {
    const old = findAutomation(c);
    if (!old) return noAutomation(c);
    const body = await c.req.json().catch(() => ({}));
    const parts = await readAutomation({ ...body, channelId: old.channelId }, old);
    if (!parts || typeof body.on !== 'boolean') return refuse(c, NOT_AN_AUTOMATION);
    if (parts.visibility !== old.visibility && old.createdBy !== c.get('user').id)
      return c.json({ error: 'Only the person who made an automation can change who sees it.' }, 403);
    const set = { ...parts, on: body.on as boolean };
    const row = db.update(automations).set(set).where(eq(automations.id, old.id)).returning(automationCols).get();
    // Whoever saw it and no longer does is told it is gone.
    hub.toSome({ type: 'automation-gone', id: old.id }, (userId) => canSee(old, userId) && !canSee(row, userId));
    return tellAutomation(c, row);
  });

  // The threads it started stay, and no longer say an automation started them.
  app.post(`${AUTOMATIONS_PATH}/:id/delete`, (c) => {
    const old = findAutomation(c);
    if (!old) return noAutomation(c);
    db.delete(automations).where(eq(automations.id, old.id)).run();
    hub.toSome({ type: 'automation-gone', id: old.id }, (userId) => canSee(old, userId));
    return c.json({ ok: true });
  });

  // Runs it right now, whatever its schedule says, also while it is paused.
  app.post(`${AUTOMATIONS_PATH}/:id/run`, async (c) => {
    const automation = findAutomation(c);
    if (!automation) return noAutomation(c);
    const thread = await runAutomation(automation);
    return 'error' in thread ? c.json({ error: thread.error }, thread.status) : c.json(thread);
  });

  // The thread with this id, if this person sees it. A thread they may not see does not exist for them.
  const findThread = (id: string, userId: string) => {
    const thread = db.select(threadCols).from(threads).where(eq(threads.id, id)).get();
    return thread && canSee(thread, userId) ? thread : undefined;
  };

  // Every route about one thread starts here.
  app.use('/api/threads/:id/*', async (c, next) => {
    const thread = findThread(c.req.param('id'), c.get('user').id);
    if (!thread) return c.json({ error: 'Thread not found.' }, 404);
    c.set('thread', thread);
    await next();
  });

  // A file Claude shows in a message. It may change while Claude works, so the browser asks again each time.
  app.get('/api/threads/:id/shown', (c) => {
    const thread = c.get('thread');
    const channel = db.select().from(channels).where(eq(channels.id, thread.channelId)).get()!;
    const shown = findShown(thread.path ?? channel.path, c.req.query('path'), images);
    if (!shown) return c.json({ error: 'File not found.' }, 404);
    return c.body(readFileSync(shown.file), 200, {
      'content-type': shown.type,
      'content-security-policy': shown.csp,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
    });
  });

  // The rows of a thread before a time, for a reader who scrolled up to them (see `Page`).
  app.get('/api/threads/:id/items', (c) => {
    const before = Number(c.req.query('before'));
    if (!before) return c.json({ error: 'Needs the time to go back from.' }, 400);
    return c.json(pageOf(loadItems(db, c.get('thread').id), before));
  });

  // A tool card as it is now, with what went in and out of it, for a reader who opened it.
  app.get('/api/threads/:id/items/:itemId', (c) => {
    const item = findItem(db, c.get('thread').id, c.req.param('itemId'));
    return item ? c.json(item) : c.json({ error: 'Not found.' }, 404);
  });

  app.post('/api/threads/:id/messages', async (c) => {
    const body = (await c.req.json().catch(() => null)) ?? {};
    const thread = c.get('thread');
    const { agent = thread.agent } = body;
    if (agent !== thread.agent) return refuse(c, 'The agent of a thread cannot be changed.');
    const message = readMessage(body, store, attached, agent === 'codex');
    if (!message) return c.json({ error: 'Needs a message and a full set of settings.' }, 400);
    const why = agent === 'codex' ? await codexRefusal(message, thread) : await unoffered(message.model);
    if (why) return refuse(c, why);
    const userId = c.get('user').id;
    if (agent === 'codex') {
      if (runner.codexClosing()) return c.json({ error: codexClosing.error }, codexClosing.status);
      const latest = findThread(thread.id, userId);
      if (!latest) return c.json({ error: 'Thread not found.' }, 404);
      const action = codexAction(message, latest);
      if (action) return refuse(c, action);
      const stopping = runner.codexStopReason(thread.id);
      if (stopping) return c.json({ error: stopping }, 409);
    }
    const at = runner.send(thread.id, message, userId);
    return c.json({ ok: true, ...(agent === 'codex' && { at }) });
  });

  // Some things about a thread are for whoever started it to decide: who sees it (whether it is private or public,
  // and who it is shared with), its name, and whether it is deleted. The people it is shared with stay on the list
  // while it is public, for when it is private again.
  const OWNERS_ONLY = { visibility: 'share', shares: 'share', title: 'rename', retitle: 'rename', delete: 'delete' };
  for (const [part, what] of Object.entries(OWNERS_ONLY)) {
    app.use(`/api/threads/:id/${part}`, async (c, next) => {
      if (c.get('thread').createdBy !== c.get('user').id)
        return c.json({ error: `Only the person who started a thread can ${what} it.` }, 403);
      await next();
    });
  }
  // Makes such a change and tells everyone how the thread is now. Whoever saw it and no longer does is told
  // it is gone. How the thread was is read right before the change, so that two changes made close together
  // cannot miss each other. This is not news: the thread keeps its `updatedAt`.
  const reshare = (id: string, change: () => unknown) => {
    const read = () => db.select(threadCols).from(threads).where(eq(threads.id, id)).get()!;
    const old = read();
    change();
    const row = read();
    hub.drop(id, (userId) => canSee(old, userId) && !canSee(row, userId));
    hub.thread(runner.withLive(row));
    return { ok: true };
  };

  app.post('/api/threads/:id/visibility', async (c) => {
    const visibility = readVisibility((await c.req.json().catch(() => ({}))).visibility);
    if (!visibility) return c.json({ error: 'Needs private or public.' }, 400);
    const { id } = c.get('thread');
    return c.json(reshare(id, () => db.update(threads).set({ visibility }).where(eq(threads.id, id)).run()));
  });

  // Shares the thread with one person, or takes that back. One person at a time, so that two changes made
  // close together cannot undo each other.
  app.post('/api/threads/:id/shares', async (c) => {
    const { userId, shared } = await c.req.json().catch(() => ({}));
    const thread = c.get('thread');
    const person = findPerson(db, String(userId));
    const addable = person && !person.deleted && person.id !== thread.createdBy;
    if (typeof shared !== 'boolean' || (shared && !addable))
      return c.json({ error: 'Needs someone else with an account, and shared or not.' }, 400);
    const row = { threadId: thread.id, userId: String(userId), createdAt: Date.now() };
    const mine = and(eq(shares.threadId, row.threadId), eq(shares.userId, row.userId));
    return c.json(
      reshare(thread.id, () =>
        shared ? db.insert(shares).values(row).onConflictDoNothing().run() : db.delete(shares).where(mine).run(),
      ),
    );
  });

  app.post('/api/threads/:id/answers', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Answer | null;
    if (!body || !DECISIONS.includes(body.decision)) return c.json({ error: 'Not an answer.' }, 400);
    const { id, agent } = c.get('thread');
    if (agent === 'codex' && body.decision === 'always')
      return refuse(c, 'Codex approvals only apply to the current request.');
    if (!findThread(id, c.get('user').id)) return c.json({ error: 'Thread not found.' }, 404);
    if (runner.answer(id, body)) return c.json({ ok: true });
    const name = agent === 'codex' ? 'Codex' : 'Claude';
    return c.json({ error: `${name} is no longer waiting for this answer.` }, 409);
  });

  // The person has the thread on screen, as it was at `at` (its `updatedAt` in their browser). What happened
  // after that is still new to them. Their other devices are told.
  app.post('/api/threads/:id/seen', async (c) => {
    const { at } = await c.req.json().catch(() => ({}));
    const thread = c.get('thread');
    if (!Number.isFinite(at)) return c.json({ error: 'Needs a time.' }, 400);
    // What was seen once stays seen: a device that is behind cannot take it back.
    const row = { userId: c.get('user').id, threadId: thread.id, at: Math.min(at, thread.updatedAt) };
    const kept = db
      .insert(seen)
      .values(row)
      .onConflictDoUpdate({ target: [seen.userId, seen.threadId], set: { at: sql`max(${seen.at}, excluded.at)` } })
      .returning()
      .get();
    hub.toUser(kept.userId, { type: 'seen', seen: { [kept.threadId]: kept.at } });
    return c.json({ ok: true });
  });

  // How much of a thread's chat is new to this person, as they are told.
  const unreadIn = (userId: string, threadId: string) => ({
    type: 'unread' as const,
    unread: { [threadId]: listUnread(db, userId, threadId)[threadId] ?? { count: 0, tagged: false } },
  });

  // Notes that the person had the thread's chat on screen up to the message with this id. What was read once
  // stays read: a device that is behind cannot take it back.
  const readChat = (userId: string, threadId: string, chat: number) =>
    db
      .insert(seen)
      .values({ userId, threadId, at: 0, chat })
      .onConflictDoUpdate({
        target: [seen.userId, seen.threadId],
        set: { chat: sql`max(${seen.chat}, excluded.chat)` },
      })
      .run();

  // Something a person writes to the other people in the thread. It is kept apart from what is said to Claude
  // and never handed to it. Everyone who sees the thread is told, wherever they are in the app. This is not
  // news about Claude: the thread keeps its `updatedAt`.
  app.post('/api/threads/:id/chats', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return c.json({ error: 'Needs a message.' }, 400);
    const me = c.get('user').id;
    // How the thread is right now: who sees it may have changed while the message came in.
    const thread = findThread(c.get('thread').id, me);
    if (!thread) return c.json({ error: 'Thread not found.' }, 404);
    // Only someone else who sees the thread can be tagged.
    const names = tagsIn(text);
    const tagged = listPeople(db)
      .filter((person) => person.id !== me && canSee(thread, person.id))
      .filter((person) => person.username && names.includes(person.username.toLowerCase()))
      .map((person) => person.id);
    const chat = db
      .insert(chats)
      .values({ threadId: thread.id, userId: me, text, tagged, at: Date.now() })
      .returning(chatCols)
      .get();
    // Whoever writes has the chat in front of them, so everything up to their own message is read.
    readChat(me, thread.id, chat.id);
    // Writing in the chat is taking part in the thread.
    if (!thread.people.includes(me)) {
      thread.people.push(me);
      const set = { people: thread.people };
      hub.thread(
        runner.withLive(db.update(threads).set(set).where(eq(threads.id, thread.id)).returning(threadCols).get()),
      );
    }
    hub.toSome({ type: 'chat', threadId: thread.id, chat }, (userId) => canSee(thread, userId));
    hub.toEach((userId) => (canSee(thread, userId) ? unreadIn(userId, thread.id) : undefined));
    return c.json(chat);
  });

  // The person had the thread's chat on screen, up to the message with this id. Their other devices are told.
  app.post('/api/threads/:id/chats/seen', async (c) => {
    const { id } = await c.req.json().catch(() => ({}));
    const thread = c.get('thread');
    if (!Number.isInteger(id)) return c.json({ error: 'Needs the id of a chat message.' }, 400);
    // Nobody can have read more than there is.
    const me = c.get('user').id;
    const { last } = db
      .select({ last: max(chats.id) })
      .from(chats)
      .where(eq(chats.threadId, thread.id))
      .get()!;
    readChat(me, thread.id, Math.min(id, last ?? 0));
    hub.toUser(me, unreadIn(me, thread.id));
    return c.json({ ok: true });
  });

  // Pins the thread to the top of the list for everyone who sees it, or takes it off again. This is not news:
  // the thread keeps its `updatedAt`, so it does not turn up as new for anyone.
  app.post('/api/threads/:id/pin', async (c) => {
    const { pinned } = await c.req.json().catch(() => ({}));
    if (typeof pinned !== 'boolean') return c.json({ error: 'Needs pinned or not.' }, 400);
    runner.setThread(c.get('thread').id, { pinnedAt: pinned ? Date.now() : null }, false);
    return c.json({ ok: true });
  });

  // A name typed by hand. Like a name from Claude it is one short line, and it is not news.
  app.post('/api/threads/:id/title', async (c) => {
    const { title } = await c.req.json().catch(() => ({}));
    const name = typeof title === 'string' ? firstLine(title).trim() : '';
    if (!name) return refuse(c, 'Needs a name.');
    runner.setThread(c.get('thread').id, { title: name }, false);
    return c.json({ ok: true });
  });

  // Asks Claude for a new name, from how the thread starts now. Gives back the name.
  app.post('/api/threads/:id/retitle', async (c) => {
    const { agent, id } = c.get('thread');
    if (agent === 'codex') return refuse(c, 'Codex threads can only be renamed by hand.');
    const title = await runner.name(id);
    return title ? c.json({ title }) : c.json({ error: 'Claude did not come up with a name. Try again.' }, 500);
  });

  // Deletes the thread and everything in it, for everyone. Its worktree goes too, with whatever is in it and its
  // branches, once no other thread works there. Only a worktree acocrew made itself can go: never the repository
  // folder, and never one that someone made by hand and a thread was started in.
  app.post('/api/threads/:id/delete', async (c) => {
    const thread = c.get('thread');
    try {
      await runner.end(thread.id);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
    db.transaction((tx) => {
      for (const table of [events, chats, seen, shares]) tx.delete(table).where(eq(table.threadId, thread.id)).run();
      tx.delete(threads).where(eq(threads.id, thread.id)).run();
    });
    hub.drop(thread.id, (userId) => canSee(thread, userId));
    const ours = thread.path?.startsWith(worktrees + sep) && thread.path;
    const inUse = ours && worktreeInUse(ours);
    // The branch it was made on is named after its folder (see `startThread`).
    if (ours && !inUse)
      await removeWorktree(findChannel(thread.channelId)!.path, ours, `acocrew/${basename(ours)}`).catch((err) =>
        console.error(`Could not delete the worktree ${ours}:`, err),
      );
    return c.json({ ok: true });
  });

  app.post('/api/threads/:id/stop', async (c) => {
    try {
      await runner.stop(c.get('thread').id);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
    return c.json({ ok: true });
  });

  // What the agent can run in this checkout, for command and skill suggestions in the message box.
  app.get(COMMANDS_PATH, async (c) => {
    const id = c.req.query('thread');
    const thread = id ? findThread(id, c.get('user').id) : undefined;
    if (id && !thread) return c.json({ error: 'Thread not found.' }, 404);
    const channel = findChannel(thread?.channelId ?? c.req.query('channel') ?? '');
    if (!channel) return c.json({ error: 'Needs a thread or a channel.' }, 404);
    const agent = thread?.agent ?? c.req.query('agent');
    if (agent !== 'codex') return c.json(await runner.commands(thread?.path ?? channel.path));
    const picked = thread ? undefined : c.req.query('path');
    if (
      picked &&
      (pendingWorktrees.has(picked) || !(await listPlaces(channel.path)).worktrees.some(({ path }) => path === picked))
    )
      return refuse(c, 'Pick a worktree that exists.');
    const skills = (await codexCommands?.(thread?.path ?? picked ?? channel.path)) ?? [];
    return c.json(
      thread && codexIdle(thread) && hasCodexSession(thread.id) ? [...codexCommandSuggestions, ...skills] : skills,
    );
  });

  // The browser sends one image as the whole request, and puts the id it gets back in the message.
  const tooBig = bodyLimit({
    maxSize: IMAGE_MAX_BYTES,
    onError: (c) => c.json({ error: 'An image can be 10MB at most.' }, 413),
  });
  app.post(IMAGES_PATH, tooBig, async (c) => {
    const type = c.req.header('content-type') ?? '';
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!Object.hasOwn(IMAGE_TYPES, type) || !bytes.length)
      return c.json({ error: 'Only PNG, JPEG, GIF and WebP images can be attached.' }, 400);
    return c.json({ id: store.save(IMAGE_TYPES[type], bytes) });
  });

  // Any other file is sent the same way, with its name in the address.
  const fileTooBig = bodyLimit({
    maxSize: FILE_MAX_BYTES,
    onError: (c) => c.json({ error: 'A file can be 100MB at most.' }, 413),
  });
  app.post(FILES_PATH, fileTooBig, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length) return c.json({ error: 'The file is empty.' }, 400);
    return c.json({ id: attached.save(c.req.query('name') ?? '', bytes) });
  });

  // An image never changes, so browsers may keep it. `nosniff` makes them treat it as an image and nothing else.
  app.get(`${IMAGES_PATH}/:id`, (c) => {
    const image = store.find(c.req.param('id'));
    if (!image) return c.json({ error: 'Image not found.' }, 404);
    return c.body(readFileSync(image.file), 200, {
      'content-type': image.type,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=31536000, immutable',
    });
  });

  app.get(
    WS_PATH,
    upgradeWebSocket((c) => ({
      onOpen(_, ws) {
        const { id } = c.get('user');
        hub.add(ws, id);
        // Only what this person sees.
        const mine = (row: Parameters<typeof canSee>[0]) => canSee(row, id);
        const threads = listThreads(db).filter(mine).map(runner.withLive);
        const seen = listSeen(db, id);
        // Chat in a thread the person no longer sees is not theirs any more.
        const unread = Object.fromEntries(
          Object.entries(listUnread(db, id)).filter(([threadId]) => threads.some((thread) => thread.id === threadId)),
        );
        const automated = listAutomations(db).filter(mine).map(shown);
        const channels = listChannels(db);
        const lists = { channels, threads, people: listPeople(db), seen, unread, automations: automated };
        // JavaScript counts how far UTC is ahead of this machine. We say it the other way around.
        hub.send(ws, { type: 'hello', ...lists, utcOffset: -new Date().getTimezoneOffset() });
      },
      // The browser says which thread it is looking at. It is signed up for that thread's events and gets
      // how the thread is now (see `opening`) in the same step, so nothing can slip in between.
      onMessage(message, ws) {
        const { threadId, from } = JSON.parse(String(message.data)) as ClientEvent;
        const { id } = c.get('user');
        if (!findThread(threadId, id)) return;
        hub.open(ws, threadId);
        const page = opening(
          [...loadItems(db, threadId), ...runner.live(threadId)],
          typeof from === 'number' ? from : undefined,
        );
        const chat = { chats: loadChats(db, threadId), chatSeen: chatSeen(db, id, threadId) };
        hub.send(ws, { type: 'items', threadId, ...page, ...chat });
      },
      onClose: (_, ws) => void hub.remove(ws),
    })),
  );

  // The built web app. A path that is not a file gets the app itself, which then shows the right screen.
  // Files in assets/ get a new name each build. All others (index.html, the manifest, icons) keep theirs, so
  // the browser must ask before reusing its copy. Otherwise a phone can keep running the old app after an update.
  if (web) {
    const onFound = (path: string, c: Context) => {
      if (!path.includes('/assets/')) c.header('Cache-Control', 'no-cache');
    };
    app.all('/api/*', (c) => c.json({ error: 'Not found.' }, 404));
    app.use(serveStatic({ root: web, onFound }));
    app.get('*', serveStatic({ root: web, path: 'index.html', onFound }));
  }

  return {
    app,
    close() {
      clearInterval(check);
      return Promise.allSettled([runner.shutdown(), ...pendingCodexStarts]);
    },
  };
}

// Listens on localhost only. Tailscale or a tunnel sits in front of it.
export async function startServer(port: number, deps: Deps) {
  const { app, close } = await createApp(deps);
  const websocket = { server: new WebSocketServer({ noServer: true }) };
  return new Promise<{ port: number; close: typeof close }>((resolve) => {
    const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1', websocket }, (info) =>
      resolve({
        port: info.port,
        close() {
          server.close();
          return close();
        },
      }),
    );
  });
}
