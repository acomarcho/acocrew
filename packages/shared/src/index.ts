// Types and constants used by both the web app and the server.

// working: Claude is in a turn. waiting: Claude is idle but background work it started is still running.
// needs: Claude waits for someone's answer (an approval or a question). failed: the last turn broke off with
// an error. done: nothing going on.
export type Status = 'working' | 'waiting' | 'needs' | 'failed' | 'done';

// full: Claude acts without asking. ask: Claude asks before anything that is not just reading.
export type Access = 'full' | 'ask';

// The coding engine belongs to the thread, not to the selected model.
export type Agent = 'claude' | 'codex';

// private: only whoever made it sees it, and for a thread also the people it is shared with.
// public: everyone with an account does.
export type Visibility = 'private' | 'public';

// What a person a thread is shared with can do in it. There is one kind for now: everything except sharing.
export type Role = 'member';

// Someone with an account. `username` is what they log in with, `name` is what everyone sees.
// A deleted account stays in the list (without a username), so what the person wrote keeps their name.
export type Person = { id: string; name: string; username: string | null; admin: boolean; deleted: boolean };

// The person logged in on this browser. While `mustChangePassword` is on, the app only lets them set a new one.
export type Me = Person & { mustChangePassword: boolean };

// A channel is one git repository on the server machine.
export type Channel = { id: string; name: string; path: string };

export type Thread = {
  id: string;
  channelId: string;
  agent: Agent;
  title: string;
  model: string;
  effort: string;
  context: string;
  fast: boolean;
  // The faster service tier a Codex thread runs at (see `Model`). Null for standard speed, and for Claude.
  serviceTier: string | null;
  access: Access;
  status: Status;
  // The worktree this thread works in. Null when it works right in the repository folder.
  path: string | null;
  // The branch its folder was on when Claude last finished a turn there. Null when it was on no branch.
  branch: string | null;
  updatedAt: number;
  visibility: Visibility;
  // Who started it, and so who decides who sees it. Null for a thread nobody owns.
  createdBy: string | null;
  // The people it is shared with, as user ids. Kept while the thread is public, where it makes no difference.
  shared: string[];
  // When it was pinned to the top of its repository's thread list, for everyone who sees it. Null when it is
  // not pinned.
  pinnedAt: number | null;
  // Everyone who sent a message in the thread, as user ids. Whoever started it comes first.
  people: string[];
  // The automation that started this thread. Null when a person did, or when that automation is deleted.
  automationId: string | null;
  // How many tokens the conversation took up in the agent's latest call. Null until it has answered once.
  contextUsed: number | null;
  // How many tokens the model keeps in view, as Codex says. Null for Claude, where the model and `context` decide.
  contextWindow: number | null;
  // What Claude is waiting on in the background right now, in its own words. Not stored.
  tasks: string[];
  // Since when Claude has been busy in this thread without a break. Null when it is not. Not stored.
  since: number | null;
};

// What a person has seen: thread id -> the thread's `updatedAt` when they last had it on screen.
// A thread they never opened is not in it.
export type Seen = Record<string, number>;

// One message people wrote to each other in a thread. Claude never gets these. `id` counts up, so it also says
// which one came first. `tagged` are the people it names with an `@`, as user ids: only people who could see
// the thread when it was written, and never whoever wrote it.
export type Chat = { id: number; at: number; userId: string; text: string; tagged: string[] };

// How many chat messages of a thread are new to a person, and whether one of them tags that person.
// A message is new to whoever takes part in the thread (`people`) or is tagged in it, until they had it on screen.
export type Unread = { count: number; tagged: boolean };

// An `@username` in a chat message. It has to start a word, so an email address is left alone, and it does not
// end in a dot, so the full stop after a name is not part of it. Cutting a message up with this gives the
// tags at every second place.
export const TAG = /(?<=^|\s)(@[\w.]*\w)/;
// The usernames a chat message names, in small letters.
export const tagsIn = (text: string) =>
  text
    .split(TAG)
    .filter((_, i) => i % 2)
    .map((tag) => tag.slice(1).toLowerCase());

// A multiple-choice question Claude asks the user.
export type Question = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
};

export type Todo = { id: string; subject: string; status: string };

// One thing shown in a thread. `at` is a timestamp in milliseconds.
// `parent` is set on things a subagent did: it is the id of the tool card that started that subagent.
// `images` on a message are ids of uploaded images, each one served at `IMAGES_PATH/<id>`.
// `files` on a message are ids of other uploaded files (see `fileName`).
// `userId` on a message says which person wrote it. Claude's own messages have none.
export type Item = { id: string; at: number; parent?: string } & (
  | { kind: 'message'; by: 'user' | Agent; userId?: string; text: string; images?: string[]; files?: string[] }
  | {
      kind: 'tool';
      name: string;
      detail: string;
      // Left out of a finished card when a thread is opened: they are most of a thread, and only show on a card
      // someone opens. The card asks for them then.
      input?: string;
      output?: string;
      done: boolean;
      failed: boolean;
      endAt?: number;
      // Set when Claude had to ask before running this tool.
      ask?: 'pending' | 'approved' | 'declined';
      questions?: Question[];
    }
  | { kind: 'error'; text: string }
  | { kind: 'notice'; text: string }
  | { kind: 'todos'; todos: Todo[] }
);

// How hard a model thinks, from least to most. Claude Code can ask for all but `ultra`, which only Codex has.
export const EFFORTS = [
  { id: 'low', name: 'Low', hint: 'Quick answers' },
  { id: 'medium', name: 'Medium', hint: 'Everyday work' },
  { id: 'high', name: 'High', hint: 'Thinks harder' },
  { id: 'xhigh', name: 'Extra high', hint: 'Thinks a lot harder' },
  { id: 'max', name: 'Max', hint: 'Slowest, most careful' },
  { id: 'ultra', name: 'Ultra', hint: 'Thinks the longest and hands parts of the work to helpers' },
];

// `bigContext`: the model can run with the 1M context window. `fast`: it has fast mode. `efforts`: the ids of the
// `EFFORTS` it has, none when how hard it thinks cannot be set. `defaultEffort`: the one it starts with, when the
// model says. `speeds`: the faster service tiers a Codex model offers on top of standard speed. `window`: how many
// tokens it keeps in view, for a model that has one size only (a proxy model whose size the proxy knows). Null for
// Claude's own models, where the thread's `context` picks the size.
// A setting the picked model does not have is not offered, and is ignored when Claude starts.
export type Model = {
  id: string;
  name: string;
  hint: string;
  bigContext: boolean;
  fast: boolean;
  efforts: string[];
  defaultEffort?: string;
  speeds?: { id: string; name: string; hint: string }[];
  window: number | null;
};

// The levels Claude Code accepts. It ignores any other, so only these are offered for Claude.
export const CLAUDE_EFFORTS = EFFORTS.map((effort) => effort.id).filter((id) => id !== 'ultra');

// Claude's own models, run with the server machine's Claude login. Any other model a thread uses comes from the
// model proxy (see `ProxySettings`): Claude Code runs as always, but talks to the proxy instead of Anthropic.
export const MODELS: Model[] = [
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    hint: 'Most capable',
    bigContext: true,
    fast: true,
    efforts: CLAUDE_EFFORTS,
    window: null,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    hint: 'Balanced',
    bigContext: true,
    fast: false,
    efforts: CLAUDE_EFFORTS,
    window: null,
  },
  {
    id: 'claude-haiku-4-5-20251001',
    name: 'Claude Haiku 4.5',
    hint: 'Fastest',
    bigContext: false,
    fast: false,
    efforts: CLAUDE_EFFORTS,
    window: null,
  },
];

// How much of the conversation Claude can keep in view at once. `tokens` is that size as a number.
export const CONTEXTS = [
  { id: '200k', name: '200k', hint: 'Standard context window', tokens: 200_000 },
  { id: '1m', name: '1M', hint: 'Keeps far more in view', tokens: 1_000_000 },
];
// A token count the way it is shown: 182000 is "182K".
const short = new Intl.NumberFormat('en', { notation: 'compact' });
export const tokens = (count: number) => short.format(count);
// The size these settings give. The size Codex reported for a thread comes first. A model with a size of its own has
// that one. A model without the 1M window has the standard one, whatever was picked. `models` are the ones known:
// Claude's, and the proxy's once it has said.
type Sized = { model: string; context: string; contextWindow?: number | null };
export function contextWindow({ model, context, contextWindow: reported }: Sized, models: Model[] = MODELS) {
  if (reported) return reported;
  const spec = models.find((option) => option.id === model);
  if (spec?.window) return spec.window;
  const picked = CONTEXTS.find((option) => spec?.bigContext && option.id === context);
  return (picked ?? CONTEXTS[0]).tokens;
}

export const VISIBILITY = [
  { id: 'private', name: 'Private', hint: 'Only you and people you share it with' },
  { id: 'public', name: 'Public', hint: 'Everyone on the team' },
];

export const ACCESS = [
  { id: 'full', name: 'Full access', hint: 'Claude acts without asking' },
  { id: 'ask', name: 'Ask first', hint: 'Asks before changing things' },
];

// A GitHub account that is logged in on the server machine, with the GitHub CLI (`gh`). `host` is which GitHub
// it is an account of (`github.com`, or a company's own). One account per host is the `active` one: what Claude
// does on GitHub in any thread, and what git pushes, is done as that account.
export type GithubAccount = { host: string; login: string; active: boolean };

// The model proxy: a program such as CLIProxyAPI that answers like Anthropic's API and passes the calls on to
// other model providers (OpenCode Go, for example). `url` is where it listens. `background` is the model Claude
// Code uses for its small side jobs while a thread runs on a proxy model. The key is never sent to a browser:
// `keySet` says whether there is one. `models` is what the proxy offers right now, and `error` why that could
// not be read.
export type ProxySettings = {
  url: string;
  background: string;
  keySet: boolean;
  models: string[];
  error: string | null;
};
// What an admin saves. An empty `key` keeps the one there is.
export type NewProxySettings = { url: string; background: string; key: string };

// What the machine's Claude Code and Codex would have cost at API prices, read from their logs on the machine.
// `daily` has one row per day of the server's clock ('YYYY-MM-DD'), oldest first, also for days with nothing.
// A model's `cost` is null when the price list does not know it.
export type UsageProvider = 'claude' | 'codex';
export type UsageTokens = { input: number; cacheRead: number; cacheWrite: number; output: number };
export type UsageStats = {
  days: number;
  total: number;
  daily: ({ day: string } & Record<UsageProvider, number>)[];
  models: { provider: UsageProvider; model: string; cost: number | null; tokens: UsageTokens }[];
};

// When an automation runs: at `time` ('HH:MM', 24 hours) on `days` of the week (0 is Monday, 6 is Sunday).
// The time is the server machine's own clock. The first WebSocket message says which clock that is (`utcOffset`).
export type Schedule = { time: string; days: number[] };

// What an automation sends, when, and how Claude runs. Every run is a fresh thread in a new worktree that
// starts from the branch `from`. `visibility` says who sees the automation, and each thread it starts from then on.
export type NewAutomation = Omit<NewMessage, 'images' | 'files'> &
  Schedule & { channelId: string; from: string; visibility: Visibility };

// A message that is sent in a fresh thread of a repository, again and again. `on` is false while it is paused.
// `createdBy` is the person its threads are started as. `nextAt` is when it runs next, null while paused.
export type Automation = NewAutomation & { id: string; on: boolean; createdBy: string; nextAt: number | null };

// What the server pushes over the WebSocket. `item` carries the whole item, so getting it twice is harmless.
// `utcOffset` is how many minutes the server machine's clock is ahead of UTC right now (420 for UTC+7).
export type ServerEvent =
  | { type: 'setup'; draftId: string; stage: SetupStage }
  | {
      type: 'hello';
      channels: Channel[];
      threads: Thread[];
      people: Person[];
      seen: Seen;
      // The person's unread chat, by thread id. A thread with none is not in it.
      unread: Record<string, Unread>;
      automations: Automation[];
      utcOffset: number;
    }
  // An automation was made or changed, or has just run (so it runs next at another time).
  | { type: 'automation'; automation: Automation }
  // It was deleted, or the person may no longer see it.
  | { type: 'automation-gone'; id: string }
  // Threads the person just saw, on this device or another one of theirs.
  | { type: 'seen'; seen: Seen }
  | { type: 'channel'; channel: Channel }
  // The ids of all channels, in the order the sidebar shows them.
  | { type: 'order'; ids: string[] }
  | { type: 'person'; person: Person }
  // Every GitHub account on the machine, after an admin switched which one is active. Sent to admins only.
  | { type: 'github'; accounts: GithubAccount[] }
  | { type: 'thread'; thread: Thread }
  // The person may no longer see this thread.
  | { type: 'thread-gone'; id: string }
  // A thread as it is opened: its last rows, and what is still going on in it however long ago it started (the
  // to-do list, unfinished tools). `from` is the time those rows start at, null when they are the whole thread.
  // The rows before come a page at a time (see `Page`). `chatSeen` is the id of the last chat message this person
  // had on screen.
  | {
      type: 'items';
      threadId: string;
      preview?: boolean;
      version?: string;
      items: Item[];
      from: number | null;
      chats: Chat[];
      chatSeen: number;
    }
  // Someone wrote in a thread's chat. Sent to everyone who sees the thread, wherever they are in the app.
  | { type: 'chat'; threadId: string; chat: Chat }
  // How much chat is new to the person now, for the threads where that changed.
  | { type: 'unread'; unread: Record<string, Unread> }
  | { type: 'item'; threadId: string; item: Item }
  // Words to add to the end of a bubble that Claude is still writing.
  | { type: 'delta'; threadId: string; itemId: string; text: string };

export type SearchHit = { threadId: string; id: string; at: number; by: 'user' | Agent | 'chat'; snippet: string };

// Both the excerpt and its highlights use the same words as the full-text query. Only the last word
// may be incomplete. Keep accents in the original text even when the query left them out.
export const SEARCH_WORD = /([\p{L}\p{M}\p{N}]+)/gu;
export function searchTerms(query: string) {
  const fold = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const words = query.slice(0, 200).match(SEARCH_WORD) ?? [];
  const prefix = fold(words.at(-1) ?? '');
  const exact = new Set(words.slice(0, -1).map(fold));
  const matches = (part: string) => {
    const word = fold(part);
    return exact.has(word) || (prefix !== '' && word.startsWith(prefix));
  };
  return { words, matches };
}

// The rows of a thread before some time: as many as a thread opens with, and the steps inside them. `from` is like
// the one in the `items` event.
export type Page = { items: Item[]; from: number | null };
export type HistoryPage = Page & { until: number | null };

// What the web app sends over the WebSocket: which thread it is looking at. `from` is set when it opens the thread
// again (after a reconnect). A preview reads the last page without switching the live subscription.
export type ClientEvent = { type: 'open'; threadId: string; from?: number; preview?: boolean; known?: string };

export type Folder = { name: string; path: string; isRepo: boolean };
export type FolderList = { path: string; parent: string | null; folders: Folder[] };

// The kinds of image a message can carry, and the file ending each one is stored under.
export const IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

// Any other kind of file (a zip, a PDF, a spreadsheet) is handed to Claude as a file in the folder it works in.
// Its id is a random UUID, a dash, and the name it had, so the name is what follows the first 37 characters.
export const FILE_MAX_BYTES = 100 * 1024 * 1024;
export const fileName = (id: string) => id.slice(37);

// `fast` turns on Claude's fast mode: quicker answers at a higher price. `serviceTier` is the same for Codex: one of
// the model's `speeds`, or null for standard speed.
// `images` and `files` are ids of what was uploaded before. A message needs words, something attached, or both.
export type NewMessage = {
  text: string;
  images: string[];
  files: string[];
  model: string;
  effort: string;
  context: string;
  fast: boolean;
  serviceTier?: string | null;
  access: Access;
};
// `from`: the thread gets its own new worktree, on a new branch that starts from this branch.
// `path`: the thread works in a folder that exists already: the repository folder or one of its worktrees.
export type NewThread = NewMessage & { channelId: string; visibility: Visibility; agent?: Agent } & (
    | { from: string }
    | { path: string }
  );

export type SetupStage = 'fetch' | 'worktree';

// Where a new thread in a repository can work.
export type Places = {
  // Branches a new worktree can start from. The default comes first, then the ones changed last.
  // `remote` names the remote a branch is kept on. Such a branch is fetched before it is used.
  branches: { name: string; remote: string | null }[];
  // Working copies that exist already, the repository folder first. `branch` is null when it is on no branch.
  worktrees: { path: string; branch: string | null }[];
};

// The user's reply to an approval prompt or a question.
// `always` is a yes that also stops Claude asking about this kind of action. `cancel` is a no that also ends
// Claude's turn. `answers` maps each question to what the user picked or typed.
export const DECISIONS = ['approve', 'always', 'decline', 'cancel'] as const;
export type Answer = { toolId: string; decision: (typeof DECISIONS)[number]; answers?: Record<string, string> };

// Something Claude runs when a message starts with `/name`. `hint` says what may follow the name.
// A skill is also picked up when `/name` comes later in the message. Other commands are not.
export type Command = { name: string; description: string; hint: string; skill: boolean };

// An MCP server the thread's Claude process uses (Slack, Atlassian and so on), and whether Claude can reach it now.
// `error` says why it could not, when it failed.
export type McpServer = {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  error?: string;
};

// What an admin fills in to make an account.
export type NewUser = { username: string; name: string };
// What the server made for an account an admin added or reset. It is said once, in the answer to that admin.
export type Temporary = { password: string };

export const SERVER_PORT = 5274;
export const HEALTH_PATH = '/api/health';
export const WS_PATH = '/ws';
export const IMAGES_PATH = '/api/images';
export const FILES_PATH = '/api/files';
export const COMMANDS_PATH = '/api/commands';
export const ME_PATH = '/api/me';
export const USERS_PATH = '/api/users';
export const AUTOMATIONS_PATH = '/api/automations';
export const GITHUB_PATH = '/api/github';
export const PROXY_PATH = '/api/proxy';
export const MODELS_PATH = '/api/models';
export const USAGE_PATH = '/api/usage';
// These two are answered by Better Auth itself.
export const LOGIN_PATH = '/api/auth/sign-in/username';
export const LOGOUT_PATH = '/api/auth/sign-out';
