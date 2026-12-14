import {
  AUTOMATIONS_PATH,
  GITHUB_PATH,
  LOGOUT_PATH,
  ME_PATH,
  MODELS,
  MODELS_PATH,
  PROXY_PATH,
  USAGE_PATH,
  USERS_PATH,
  WS_PATH,
  type Answer,
  type Automation,
  type Channel,
  type Chat,
  type ClientEvent,
  type FolderList,
  type GithubAccount,
  type Item,
  type McpServer,
  type Me,
  type Model,
  type NewAutomation,
  type NewMessage,
  type NewProxySettings,
  type NewThread,
  type NewUser,
  type Page,
  type Person,
  type ProxySettings,
  type UsageStats,
  type Seen,
  type ServerEvent,
  type SetupStage,
  type Temporary,
  type Thread,
  type Unread,
  type Visibility,
} from '@acocrew/shared';
import { create } from 'zustand';

export type Setup = { startedAt: number; stage?: SetupStage } | { error: string };

type State = {
  setups: Record<string, Setup>;
  // False until the server has sent the channels and threads.
  ready: boolean;
  online: boolean;
  channels: Channel[];
  threads: Thread[];
  // The automations of every repository.
  automations: Automation[];
  // How many minutes the server's clock is ahead of UTC. Automations run on that clock.
  utcOffset: number;
  // Everyone who has or had an account.
  people: Person[];
  // What the person logged in has seen of each thread.
  seen: Seen;
  // The GitHub accounts logged in on the server machine. Null until an admin's screen has asked, and on a
  // machine without the GitHub CLI.
  github: GithubAccount[] | null;
  // The models a thread can run on: Claude's own until the server has said which ones the model proxy adds.
  models: Model[];
  // The configured Codex model, or none if Codex is disabled. This is separate from the Claude proxy.
  codexModels: Model[];
  // The thread on screen. `items` is null until the server has sent what is in it. It holds the rows from the
  // time `itemsFrom` on, and what is still going on from before (see the `items` event). `itemsFrom` is null
  // when the whole thread is in.
  openId: string | null;
  items: Item[] | null;
  itemsFrom: number | null;
  // What people wrote to each other in that thread, and the first of it they had not had on screen when it
  // was opened (null when they had seen it all).
  chats: Chat[];
  chatNew: number | null;
  // The id of the last chat message of that thread the person had on screen.
  chatSeen: number;
  // How much chat is new to the person logged in, by thread id.
  unread: Record<string, Unread>;
};

// `older` is the page of rows from before `before`, which was `itemsFrom` when it was asked for.
type Action =
  | ServerEvent
  | { type: 'open'; threadId: string }
  | { type: 'offline' }
  | ({ type: 'older'; threadId: string; before: number } & Page);

export const START: State = {
  setups: {},
  ready: false,
  online: false,
  channels: [],
  threads: [],
  automations: [],
  utcOffset: 0,
  people: [],
  seen: {},
  github: null,
  models: MODELS,
  codexModels: [],
  openId: null,
  items: null,
  itemsFrom: null,
  chats: [],
  chatNew: null,
  chatSeen: 0,
  unread: {},
};

const upsert = <T extends { id: string | number }>(list: T[], next: T) =>
  list.some((x) => x.id === next.id) ? list.map((x) => (x.id === next.id ? next : x)) : [...list, next];

export function reduce(state: State, action: Action): State {
  // Thread content only matters for the thread on screen.
  if ('threadId' in action && action.type !== 'open' && action.threadId !== state.openId) return state;
  switch (action.type) {
    case 'hello': {
      const { type: _, ...lists } = action;
      return { ...state, ready: true, online: true, ...lists };
    }
    case 'setup': {
      const setup = state.setups[action.draftId];
      // A socket update can arrive after the POST finished, or in a different tab.
      if (!setup || 'error' in setup) return state;
      return { ...state, setups: { ...state.setups, [action.draftId]: { ...setup, stage: action.stage } } };
    }
    case 'offline':
      return { ...state, online: false };
    case 'channel':
      return { ...state, channels: upsert(state.channels, action.channel) };
    case 'order': {
      // A channel the list does not name stays at the end.
      const at = (channel: Channel) => action.ids.indexOf(channel.id) + 1 || action.ids.length + 1;
      return { ...state, channels: state.channels.toSorted((a, b) => at(a) - at(b)) };
    }
    case 'person':
      return { ...state, people: upsert(state.people, action.person) };
    case 'github':
      return { ...state, github: action.accounts };
    case 'thread': {
      // The same row can arrive twice (as the answer to a request and over the socket). The newest wins.
      const known = state.threads.find((t) => t.id === action.thread.id);
      if (known && known.updatedAt > action.thread.updatedAt) return state;
      return { ...state, threads: upsert(state.threads, action.thread) };
    }
    case 'thread-gone':
      return { ...state, threads: state.threads.filter((thread) => thread.id !== action.id) };
    case 'seen':
      return { ...state, seen: { ...state.seen, ...action.seen } };
    case 'automation':
      return { ...state, automations: upsert(state.automations, action.automation) };
    case 'automation-gone': {
      // The threads it started stay, and no longer say that an automation started them.
      const loose = (thread: Thread) =>
        thread.automationId === action.id ? { ...thread, automationId: null } : thread;
      const automations = state.automations.filter((automation) => automation.id !== action.id);
      return { ...state, automations, threads: state.threads.map(loose) };
    }
    case 'open':
      return { ...state, openId: action.threadId, items: null, itemsFrom: null, chats: [], chatNew: null, chatSeen: 0 };
    case 'items': {
      const { items, from, chats, chatSeen } = action;
      const chatNew = chats.find((chat) => chat.id > chatSeen)?.id ?? null;
      return { ...state, items, itemsFrom: from, chats, chatSeen, chatNew };
    }
    case 'older': {
      // The thread was loaded again since (after a reconnect), so this page may not fit on what is there now.
      if (action.before !== state.itemsFrom) return state;
      // What is still going on came with the thread already, and may have changed since.
      const known = new Set(state.items?.map((item) => item.id));
      const older = action.items.filter((item) => !known.has(item.id));
      return { ...state, items: [...older, ...(state.items ?? [])], itemsFrom: action.from };
    }
    case 'chat':
      return { ...state, chats: upsert(state.chats, action.chat) };
    case 'unread':
      return { ...state, unread: { ...state.unread, ...action.unread } };
    case 'item':
      return { ...state, items: upsert(state.items ?? [], action.item) };
    case 'delta':
      return {
        ...state,
        items: (state.items ?? []).map((item) =>
          item.id === action.itemId && item.kind === 'message' ? { ...item, text: item.text + action.text } : item,
        ),
      };
  }
}

// Whether this person should look at the thread: Claude waits for an answer in it, or Claude stopped (it
// finished or it failed) and they have not seen how. Only threads they take part in count.
export function needsYou(thread: Thread, seen: Seen, me: string) {
  if (!thread.people.includes(me)) return false;
  if (thread.status === 'needs') return true;
  const stopped = thread.status === 'done' || thread.status === 'failed';
  return stopped && thread.updatedAt > (seen[thread.id] ?? 0);
}

// The pinned ones of these threads. The one pinned last comes first.
export const pinnedOf = (threads: Thread[]) =>
  threads.filter((thread) => thread.pinnedAt !== null).sort((a, b) => b.pinnedAt! - a.pinnedAt!);

const JSON_BODY = { 'content-type': 'application/json' };

export async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const post = { method: 'POST', body: JSON.stringify(body), headers: JSON_BODY };
  const res = await fetch(path, { ...(body ? post : {}), signal });
  const data = await res.json();
  // The login has run out, or was ended from somewhere else. The app is told, and shows the login screen.
  if (res.status === 401) window.dispatchEvent(new Event(LOGGED_OUT));
  // The login library words its refusals as `message`, our own routes as `error`.
  if (!res.ok) throw new Error(data.error ?? data.message);
  return data;
}

// What the window is told when the server says nobody is logged in.
export const LOGGED_OUT = 'acocrew:logged-out';

// Who is logged in on this browser. null: nobody. undefined: the server did not say (it cannot be reached).
export async function whoAmI(): Promise<Me | null | undefined> {
  const res = await fetch(ME_PATH).catch(() => null);
  if (res?.ok) return res.json();
  return res?.status === 401 ? null : undefined;
}

export const changePassword = (currentPassword: string, newPassword: string) =>
  request(`${ME_PATH}/password`, { currentPassword, newPassword });

// Everything the screens know is kept here. A screen reads only the parts it shows, so it is drawn again
// only when those change. `login` is who logged in, and is set before any screen is drawn.
// `tag` is the chat message that last tagged the person somewhere they were not looking, until it is put away.
export const useApp = create<State & { login: Me; navOpen: boolean; tag: Tag | null }>(() => ({
  ...START,
  login: null!,
  navOpen: false,
  tag: null,
}));
type Tag = { threadId: string; chat: Chat };

const dispatch = (action: Action) => useApp.setState((state) => reduce(state, action));

// The person logged in, as everyone sees them right now (the name or admin rights may have changed).
export const useMe = () =>
  useApp((state) => state.people.find((person) => person.id === state.login.id) ?? state.login);

export const setNavOpen = (navOpen: boolean) => useApp.setState({ navOpen });

let socket: WebSocket | null = null;

const tell = (event: ClientEvent) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
};

// Only keep small opening pages of settled threads. Every real open still subscribes and
// checks the snapshot version in one server turn. A preview never subscribes, marks read or changes the screen.
type Snapshot = Extract<ServerEvent, { type: 'items' }>;
const previews = new Map<string, Snapshot>();
const settled = (thread: Thread) => thread.status === 'done' || thread.status === 'failed';

export function prefetchThread(thread: Thread) {
  if (!settled(thread) || previews.has(thread.id) || useApp.getState().openId === thread.id) return;
  tell({ type: 'open', threadId: thread.id, preview: true });
}

function receive(event: ServerEvent, size: number) {
  if (event.type === 'hello') previews.clear();
  if (event.type === 'thread-gone') previews.delete(event.id);
  if (event.type === 'thread') previews.delete(event.thread.id);
  if ('threadId' in event && event.type !== 'items') previews.delete(event.threadId);
  if (event.type !== 'items') return dispatch(event);

  const { threadId, preview } = event;
  const state = useApp.getState();
  previews.delete(threadId);
  const thread = state.threads.find((t) => t.id === threadId);
  if (event.version && thread && settled(thread) && size <= 512_000) {
    previews.set(threadId, event);
    if (previews.size > 12) previews.delete(previews.keys().next().value!);
  }
  if (!preview) dispatch(event);
}

// Everything the screens know comes down the WebSocket. Changes go up as plain requests.
// `recheck` asks the server again whether the person is still logged in. Gives back what hangs up again,
// which also forgets everything, so the next person to log in starts with nothing.
export function connect(recheck: () => Promise<unknown>) {
  let retry: ReturnType<typeof setTimeout>;
  let stopped = false;
  const open = () => {
    const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + WS_PATH);
    socket = ws;
    // After a reconnect, ask again for the thread on screen so nothing is missed, from as far back as it was in
    // (0 when all of it was).
    ws.onopen = () => {
      const { openId, items, itemsFrom } = useApp.getState();
      if (openId) tell({ type: 'open', threadId: openId, from: items ? (itemsFrom ?? 0) : undefined });
    };
    ws.onmessage = (message) => {
      if (stopped) return;
      const event: ServerEvent = JSON.parse(message.data);
      receive(event, message.data.length);
      // A tag pops up, unless the person is looking at that thread right now.
      const { login, openId } = useApp.getState();
      const looking = event.type === 'chat' && event.threadId === openId && !document.hidden;
      if (event.type === 'chat' && event.chat.tagged.includes(login.id) && !looking)
        useApp.setState({ tag: { threadId: event.threadId, chat: event.chat } });
    };
    ws.onclose = () => {
      if (stopped) return;
      previews.clear();
      dispatch({ type: 'offline' });
      // The server also hangs up on someone it logged out (a deleted account, a password reset).
      void recheck();
      retry = setTimeout(open, 1000);
    };
  };
  open();
  return () => {
    stopped = true;
    previews.clear();
    clearTimeout(retry);
    socket?.close();
    useApp.setState({ ...START, navOpen: false, tag: null });
  };
}

export const openThread = (threadId: string) => {
  const cached = previews.get(threadId);
  useApp.setState((state) => {
    const opened = reduce(state, { type: 'open', threadId });
    return cached ? reduce(opened, cached) : opened;
  });
  tell({ type: 'open', threadId, known: cached?.version });
};

// The thread left the screen. Nothing is on screen until another one is opened, so what happens in this one
// is news again: a tag in it pops up, and its chat is not read.
export const closeThread = () => {
  const { openId, items, itemsFrom, chats, chatNew, chatSeen } = START;
  useApp.setState({ openId, items, itemsFrom, chats, chatNew, chatSeen });
};

// Adds the page of rows before the ones the open thread has, for a reader who scrolled up to them. A page that
// is on its way is not asked for again.
const loading = new Set<string>();
export async function loadOlder() {
  const { openId, itemsFrom: before } = useApp.getState();
  if (!openId || before === null) return;
  const key = `${openId}:${before}`;
  if (loading.has(key)) return;
  loading.add(key);
  try {
    const page = await request<Page>(`/api/threads/${openId}/items?before=${before}`);
    dispatch({ type: 'older', threadId: openId, before, ...page });
  } finally {
    loading.delete(key);
  }
}

// What went in and out of a finished tool card, for a reader who opened it (see `Item`).
export const loadTool = async (threadId: string, id: string) =>
  dispatch({
    type: 'item',
    threadId,
    item: await request<Item>(`/api/threads/${threadId}/items/${encodeURIComponent(id)}`),
  });

// The person has the thread in front of them. Shown right away, and kept by the server for their other
// devices. If the server did not get it, it says so on the next connect and the thread asks again.
export const markSeen = (thread: Thread) => {
  dispatch({ type: 'seen', seen: { [thread.id]: thread.updatedAt } });
  request(`/api/threads/${thread.id}/seen`, { at: thread.updatedAt }).catch(() => {});
};

// What a person writes to the other people in a thread. It shows when the server tells everyone.
export const sendChat = (threadId: string, text: string) => request(`/api/threads/${threadId}/chats`, { text });
// The person has the open thread's chat in front of them, up to the message with this id. Like `markSeen`.
// Said for everyone who looks, also someone the chat was not new to: it would be once they take part.
export const markChatSeen = (threadId: string, id: number) => {
  previews.delete(threadId);
  useApp.setState({ chatSeen: id });
  dispatch({ type: 'unread', unread: { [threadId]: { count: 0, tagged: false } } });
  request(`/api/threads/${threadId}/chats/seen`, { id }).catch(() => {});
};

export const listFolders = (path?: string) =>
  request<FolderList>(`/api/folders${path ? `?path=${encodeURIComponent(path)}` : ''}`);

export const addChannel = async (path: string) => {
  const channel = await request<Channel>('/api/channels', { path });
  dispatch({ type: 'channel', channel });
  return channel;
};

// Shows the new order right away. If the server turns it down, the old order comes back.
export const orderChannels = (ids: string[]) => {
  const before = useApp.getState().channels.map((channel) => channel.id);
  dispatch({ type: 'order', ids });
  request('/api/channels/order', { ids }).catch(() => dispatch({ type: 'order', ids: before }));
};

export const clearSetup = (draftId: string) =>
  useApp.setState((state) => {
    const setups = { ...state.setups };
    delete setups[draftId];
    return { setups };
  });

export const createThread = async (draftId: string, body: NewThread) => {
  const current = useApp.getState().setups[draftId];
  if (current && 'startedAt' in current) return;
  const setSetup = (setup: Setup) => useApp.setState((state) => ({ setups: { ...state.setups, [draftId]: setup } }));
  setSetup({ startedAt: Date.now() });
  try {
    const thread = await request<Thread>('/api/threads', { ...body, draftId });
    // Logging out clears all starts. A later response must not reach the next account.
    if (!useApp.getState().setups[draftId]) return;
    dispatch({ type: 'thread', thread });
    clearSetup(draftId);
    return thread;
  } catch (err) {
    if (useApp.getState().setups[draftId])
      setSetup({ error: err instanceof Error ? err.message : 'Could not start thread.' });
  }
};

// Makes an automation, or with an `id` changes that one (`on` says whether it stays switched on).
export const saveAutomation = async (body: NewAutomation & { on?: boolean }, id?: string) => {
  const automation = await request<Automation>(id ? `${AUTOMATIONS_PATH}/${id}` : AUTOMATIONS_PATH, body);
  dispatch({ type: 'automation', automation });
  return automation;
};
export const deleteAutomation = (id: string) => request(`${AUTOMATIONS_PATH}/${id}/delete`, {});
// Runs it right now, whatever its schedule says. Gives back the thread that started.
export const runAutomation = async (id: string) => {
  const thread = await request<Thread>(`${AUTOMATIONS_PATH}/${id}/run`, {});
  dispatch({ type: 'thread', thread });
  return thread;
};

export const sendMessage = (threadId: string, body: NewMessage) => request(`/api/threads/${threadId}/messages`, body);
export const answer = (threadId: string, body: Answer) => request(`/api/threads/${threadId}/answers`, body);
export const stopThread = (threadId: string) => request(`/api/threads/${threadId}/stop`, {});
// Pins the thread for everyone, or unpins it. The list changes when the server tells everyone.
export const pinThread = (threadId: string, pinned: boolean) => request(`/api/threads/${threadId}/pin`, { pinned });
// What only whoever started a thread can do: name it, have Claude name it again from how it starts, and delete
// it for everyone (with its worktree, once no other thread works there). The list changes when the server says so.
export const renameThread = (threadId: string, title: string) => request(`/api/threads/${threadId}/title`, { title });
export const retitleThread = (threadId: string) => request(`/api/threads/${threadId}/retitle`, {});
export const deleteThread = (threadId: string) => request(`/api/threads/${threadId}/delete`, {});
// Tries the MCP servers that failed in the thread's Claude process again. Null: no process runs right now.
export const reconnectMcp = (threadId: string) =>
  request<{ servers: McpServer[] | null }>(`/api/threads/${threadId}/mcp`, {}).then((res) => res.servers);

// Who sees the thread: private or public, and one person it is shared with or no longer. Only whoever
// started it can. The thread changes when the server says so.
export const showThread = (threadId: string, visibility: Visibility) =>
  request(`/api/threads/${threadId}/visibility`, { visibility });
export const shareThread = (threadId: string, userId: string, shared: boolean) =>
  request(`/api/threads/${threadId}/shares`, { userId, shared });

export const rename = (name: string) => request(ME_PATH, { name });
// The app is told, and shows the login screen.
export const logOut = () => request(LOGOUT_PATH, {}).then(() => window.dispatchEvent(new Event(LOGGED_OUT)));
// What an admin does to accounts. The list itself updates when the server tells everyone.
// Both give back the temporary password the server made, which is the only time it can be seen.
export const addUser = (body: NewUser) => request<Person & Temporary>(USERS_PATH, body);
export const resetPassword = (id: string) => request<Temporary>(`${USERS_PATH}/${id}/password`, {});
export const setAdmin = (id: string, admin: boolean) => request(`${USERS_PATH}/${id}/admin`, { admin });
export const deleteUser = (id: string) => request(`${USERS_PATH}/${id}/delete`, {});

// Where there is a GitHub account to switch to: the accounts of each host that has more than one logged in.
export function githubChoices(accounts: GithubAccount[] | null) {
  const all = accounts ?? [];
  const hosts = [...new Set(all.map((account) => account.host))];
  return hosts.map((host) => all.filter((account) => account.host === host)).filter((list) => list.length > 1);
}

// Asks which models a thread can run on now, the model proxy's included.
export const loadModels = async () => useApp.setState({ models: await request<Model[]>(MODELS_PATH) });
export const loadCodexModels = async () =>
  useApp.setState({ codexModels: await request<Model[]>(`${MODELS_PATH}?agent=codex`) });

// How the machine reaches the model proxy. Only an admin can look or change it. Saving also asks again which
// models there are.
export const loadProxy = () => request<ProxySettings>(PROXY_PATH);
export const loadUsage = () => request<UsageStats>(USAGE_PATH);
export const saveProxy = async (body: NewProxySettings) => {
  const shown = await request<ProxySettings>(PROXY_PATH, body);
  await loadModels();
  return shown;
};

// Asks which GitHub accounts the machine is logged in to. Only an admin is told.
export const loadGithub = async () => useApp.setState({ github: await request<GithubAccount[] | null>(GITHUB_PATH) });
// Makes this GitHub account the active one, for the whole machine. Shows it right away, as the server takes a
// moment. If the server turns it down, the accounts are shown as they were and the caller gets the reason.
export const switchGithub = async ({ host, login }: GithubAccount) => {
  const before = useApp.getState().github ?? [];
  const picked = (account: GithubAccount) =>
    account.host === host ? { ...account, active: account.login === login } : account;
  dispatch({ type: 'github', accounts: before.map(picked) });
  const accounts = await request<GithubAccount[]>(GITHUB_PATH, { host, login }).catch((err) => {
    dispatch({ type: 'github', accounts: before });
    throw err;
  });
  dispatch({ type: 'github', accounts });
};
