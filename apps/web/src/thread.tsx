// The open thread: everything said and done in it, and the box to reply.
import {
  contextWindow,
  tokens,
  type Answer,
  type Channel,
  type HistoryPage,
  type Item,
  type Person,
  type Thread,
  type Todo,
} from '@acocrew/shared';
import { code } from '@streamdown/code';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  Clock,
  Copy,
  Hand,
  Info,
  LoaderCircle,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import {
  createContext,
  memo,
  useMemo,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import { defaultRehypePlugins, Streamdown, type StreamdownProps } from 'streamdown';
import {
  byDay,
  ChatBox,
  ChatWords,
  dayLabel,
  dayOf,
  follows,
  messageHash,
  messageTarget,
  timeline,
  type Entry,
  type Show,
} from './chat';
import { ApprovalPanel, isAsking, QuestionPanel, useQuestions } from './pending';
import { useCommands } from './commands';
import { draftOf, editDraft, useDraft } from './drafts';
import {
  answer,
  closeThread,
  loadOlder,
  loadTool,
  markChatSeen,
  markSeen,
  openThread,
  request,
  sendMessage,
  stopThread,
  useApp,
} from './store';
import { ShareButton } from './sharing';
import { imageUrl } from './images';
import { pluginsFor, ShownFile, shownPrefix } from './shown';
import {
  agentName,
  Avatar,
  Composer,
  Elapsed,
  FileChip,
  Picture,
  PinButton,
  McpButton,
  ThreadMenu,
  Segments,
  StatusBadge,
  UnreadBadge,
  type Settings,
} from './ui';

type Tool = Extract<Item, { kind: 'tool' }>;

// Both are made once, so a bubble that did not change is not drawn again while another one streams.
const plugins = { code };
// Claude reads files we do not control, and those could trick it into writing an image link that leaks data
// the moment the browser loads it. So images from other sites are not loaded, only files from the thread's folder
// (see shown.tsx). Everything else is the default.
type RehypePlugins = NonNullable<StreamdownProps['rehypePlugins']>;
const [harden, hardenOptions] = defaultRehypePlugins.harden as [RehypePlugins[number], object];
const rehypePlugins = Object.values({
  ...defaultRehypePlugins,
  harden: [harden, { ...hardenOptions, defaultOrigin: location.origin, allowedImagePrefixes: [shownPrefix()] }],
}) as RehypePlugins;
const components = { img: ShownFile };

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format;

// Whether a person wrote this row (or nothing came before). What Claude does next starts under its own name.
const byUser = (entry?: Entry) => !entry || entry.kind === 'chat' || (entry.kind === 'message' && entry.by === 'user');

// Gives a card the steps a subagent took under it.
const ThreadCtx = createContext<(id: string) => Item[]>(null!);

// One row of the chat. `lead` rows show who is talking; the rows under them belong to the same speaker.
// `by` is the person's user id. `note` is a few words after the time.
type Speaker = { agent?: Thread['agent']; by?: string; note?: string };
function Row({ agent, by, note, lead, at, children }: Speaker & { lead: boolean; at?: number; children: ReactNode }) {
  const people = useApp((state) => state.people);
  const person: Person | undefined = people.find((known) => known.id === by);
  // Rows off screen are not laid out or painted (content-visibility), so a long thread stays quick while
  // Claude writes. Each keeps the height it last had, so the scroll bar does not jump.
  return (
    <div
      className={`flex gap-3 px-4 [contain-intrinsic-size:auto_120px] [content-visibility:auto] ${lead ? 'pt-2 pb-1' : 'py-1'}`}
    >
      {lead ? <Avatar agent={agent} person={person} /> : <div className="w-9 shrink-0" />}
      <div className="min-w-0 flex-1">
        {lead && (
          <div className="mb-1 flex items-baseline gap-2">
            <span className="font-semibold">{agent ? agentName(agent) : (person?.name ?? 'Someone')}</span>
            {agent && <span className="rounded bg-primary/15 px-1.5 text-[11px] font-medium text-primary">Agent</span>}
            {at && <span className="text-xs text-muted-foreground">{clock(at)}</span>}
            {note && <span className="truncate text-[11px] text-sky-700">{note}</span>}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

// A message, with a button under it to copy its text that shows while the mouse is over it. `at` puts the time
// next to that button, where it can be seen without a mouse (on a phone that row is otherwise empty).
function Copyable({ text, at, children }: { text: string; at?: number; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const reset = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(reset);
  }, [copied]);
  const label = copied ? 'Copied' : 'Copy message';
  return (
    <div className="group">
      {children}
      {/* Sits in its own row under the text, so it never covers it. The row is always there, so nothing jumps on hover. */}
      {text && (
        <div className="mt-0.5 flex items-center gap-2.5 text-muted-foreground">
          {at && <span className="text-xs">{clock(at)}</span>}
          <button
            type="button"
            onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
            className="-ml-1.5 rounded-md p-1.5 opacity-0 group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100"
            aria-label={label}
            title={label}
          >
            {copied ? <Check size={14} className="text-emerald-500" /> : <Copy size={14} />}
          </button>
        </div>
      )}
    </div>
  );
}

function Block({ label, text }: { label: string; text: string }) {
  if (!text) return null;
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
      <pre className="max-h-72 overflow-auto rounded-md border border-border bg-card p-2 font-mono text-xs break-words whitespace-pre-wrap">
        {text}
      </pre>
    </div>
  );
}

// One thing Claude did. Click it to see what went in, what came out, and (for a subagent) every step it took.
function ToolCard({ tool }: { tool: Tool }) {
  const under = useContext(ThreadCtx);
  const threadId = useApp((state) => state.openId)!;
  const asking = tool.ask === 'pending' && !tool.done;
  const [open, setOpen] = useState(false);
  const loaded = tool.input !== undefined;
  useEffect(() => {
    if (open && !loaded) loadTool(threadId, tool.id).catch(() => {});
  }, [open, loaded, threadId, tool.id]);
  const steps = under(tool.id);
  const stepTools = steps.filter((step) => step.kind === 'tool');
  const lastStep = stepTools.at(-1);
  return (
    <div className="rounded-md border border-border bg-muted text-xs">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left"
      >
        {asking && <Hand size={13} className="shrink-0 text-rose-500" />}
        {!asking && !tool.done && <LoaderCircle size={13} className="shrink-0 animate-spin text-muted-foreground" />}
        {tool.done && !tool.failed && <Check size={13} className="shrink-0 text-emerald-500" />}
        {tool.failed && <X size={13} className="shrink-0 text-rose-500" />}
        <span className="shrink-0 font-medium">{tool.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{tool.detail}</span>
        {stepTools.length > 0 && (
          <span className="max-w-[40%] shrink-0 truncate text-muted-foreground">
            {!tool.done && lastStep && `${lastStep.name} ${lastStep.detail.split('/').at(-1)} · `}
            {stepTools.length} {stepTools.length === 1 ? 'step' : 'steps'}
          </span>
        )}
        {tool.ask === 'declined' && <span className="shrink-0 text-rose-500">Declined</span>}
        {!tool.ask && (tool.endAt || !tool.done) && (
          <Elapsed from={tool.at} to={tool.endAt} className="text-muted-foreground" />
        )}
        <ChevronRight
          size={13}
          className={`shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`}
        />
      </button>
      {open && (
        <div className="space-y-2.5 border-t border-border p-2.5">
          <Block label="What went in" text={tool.input ?? 'Loading…'} />
          {steps.length > 0 && (
            <div className="rounded-md border border-border bg-background py-1">
              {steps.map((step) => (
                <ItemView key={step.id} item={step} lead={false} nested />
              ))}
            </div>
          )}
          <Block label="What came out" text={tool.output ?? ''} />
        </div>
      )}
    </div>
  );
}

// The agent’s tools, answers and errors sit under the same heading.
// `nested` rows are a subagent's steps inside its card, which has no room for avatars.
const ItemView = memo(function ItemView({
  item,
  lead,
  agent,
  nested,
}: {
  item: Item;
  lead: boolean;
  agent?: Thread['agent'];
  nested?: boolean;
}) {
  const threadId = useApp((state) => state.openId)!;
  if (item.kind === 'todos') return null;
  if (item.kind === 'message' && item.by === 'user') {
    return (
      <Row by={item.userId} lead at={item.at}>
        <Copyable text={item.text}>
          {/* A set height, so the chat does not jump when an image finishes loading. */}
          {item.images?.map((id) => (
            <span key={id} className="mr-2 mb-1 inline-block">
              <Picture src={imageUrl(id)} className="h-40 bg-card object-contain" />
            </span>
          ))}
          {item.files?.map((id) => (
            <span key={id} className="mr-2 mb-1 inline-block">
              <FileChip id={id} />
            </span>
          ))}
          <p className="break-words whitespace-pre-wrap">{item.text}</p>
        </Copyable>
      </Row>
    );
  }
  const body = (
    <>
      {item.kind === 'tool' && <ToolCard tool={item} />}
      {item.kind === 'error' && (
        <Copyable text={item.text}>
          <p className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-sm whitespace-pre-wrap text-rose-500">
            {item.text}
          </p>
        </Copyable>
      )}
      {item.kind === 'notice' && (
        <Copyable text={item.text}>
          <p className="flex items-center gap-1.5">
            <Info size={15} className="shrink-0 text-muted-foreground" />
            {item.text}
          </p>
        </Copyable>
      )}
      {item.kind === 'message' && (
        <Copyable text={item.text} at={item.at}>
          <Streamdown
            className="space-y-2 break-words"
            plugins={plugins}
            rehypePlugins={pluginsFor(threadId, rehypePlugins)}
            components={components}
          >
            {item.text}
          </Streamdown>
        </Copyable>
      )}
    </>
  );
  if (nested) return <div className="px-2.5 py-1">{body}</div>;
  return (
    <Row agent={item.kind === 'message' && item.by !== 'user' ? item.by : agent} lead={lead} at={item.at}>
      {body}
    </Row>
  );
});

// Something a person wrote to the other people in the thread. It is tinted, so it cannot be taken for a
// message to Claude.
function ChatRow({ chat, fresh }: { chat: Extract<Entry, { kind: 'chat' }>; fresh: boolean }) {
  return (
    <>
      {fresh && (
        <div className="flex items-center gap-2 px-4 pt-2 text-[11px] font-semibold text-primary uppercase">
          <span className="h-px flex-1 bg-primary/40" />
          New
          <span className="h-px flex-1 bg-primary/40" />
        </div>
      )}
      <div className="my-1 border-l-2 border-sky-400 bg-sky-500/[0.07]">
        <Row by={chat.userId} lead at={chat.at} note="People only">
          <p className="break-words whitespace-pre-wrap">
            <ChatWords chat={chat} />
          </p>
        </Row>
      </div>
    </>
  );
}

// One day of the chat, under a line that says which day it is. The day's pill stays at the top while its
// rows scroll by, and the next day's section pushes it away, since a sticky thing never leaves its section.
function DaySection({ at, children }: { at: number; children: ReactNode }) {
  return (
    <section className="relative before:absolute before:inset-x-4 before:top-3.5 before:border-t before:border-border">
      <div className="pointer-events-none sticky top-0 z-10 flex h-7 items-center justify-center">
        <span className="rounded-full border border-border bg-background px-3 py-0.5 text-xs font-medium shadow-sm">
          {dayLabel(at)}
        </span>
      </div>
      {children}
    </section>
  );
}

function Working({ agent, lead, since }: { agent: Thread['agent']; lead: boolean; since: number | null }) {
  return (
    <Row agent={agent} lead={lead}>
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span>Working {since && <Elapsed from={since} label="for" />}</span>
        <span className="flex gap-1">
          {[0, 150, 300].map((d) => (
            <span
              key={d}
              className="size-1.5 animate-bounce rounded-full bg-muted-foreground"
              style={{ animationDelay: `${d}ms` }}
            />
          ))}
        </span>
      </div>
    </Row>
  );
}

// How full Claude's context window is after its latest call, as a bar and as "182K / 1M".
function ContextBar({ thread }: { thread: Thread }) {
  const models = useApp((state) => state.models);
  const used = thread.contextUsed;
  if (used === null) return null;
  const max = contextWindow(thread, models);
  return (
    <Row lead={false}>
      <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums" title="Context window used">
        <div
          role="progressbar"
          aria-label="Context window used"
          aria-valuenow={used}
          aria-valuemax={max}
          className="h-1 w-24 overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full bg-primary" style={{ width: `${(used / max) * 100}%` }} />
        </div>
        {tokens(used)} / {tokens(max)}
      </div>
    </Row>
  );
}

// Claude's own to-do list, shown until everything on it is done.
function Todos({ agent, todos }: { agent: Thread['agent']; todos: Todo[] }) {
  const left = todos.filter((todo) => todo.status !== 'completed');
  if (left.length === 0) return null;
  return (
    <div className="mb-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
      <div className="mb-1 text-xs font-medium text-muted-foreground">
        {agentName(agent)}'s to-do list · {todos.length - left.length} of {todos.length} done
      </div>
      {todos.map((todo) => (
        <div key={todo.id} className="flex items-center gap-2 py-0.5">
          {todo.status === 'completed' && <CircleCheck size={14} className="shrink-0 text-emerald-500" />}
          {todo.status === 'in_progress' && <CircleDot size={14} className="shrink-0 text-amber-500" />}
          {todo.status === 'pending' && <Circle size={14} className="shrink-0 text-muted-foreground" />}
          <span className={todo.status === 'completed' ? 'text-muted-foreground line-through' : ''}>
            {todo.subject}
          </span>
        </div>
      ))}
    </div>
  );
}

// Keep 100 rows ready in memory, but only mount a screenful of markdown and tools at a time.
const PAGE = 18;

// The rows of the timeline that show: those from `from` (a time) on. Gives back where they start in `rows`.
const shownFrom = (rows: Entry[], from: number) => {
  const start = rows.findIndex((row) => row.at >= from);
  return start < 0 ? rows.length : start;
};

// The thread's rows, from the last PAGE on. Near the top, PAGE earlier ones are added, and the view is kept
// where it was. Once all the rows the browser has are shown, the next page is asked of the server, and shown
// when it is in. Made once the thread's content is in, so it starts at its last PAGE rows.
// `loadedFrom` is the time the rows the browser has start at, null when they are all in.
function Rows({
  agent,
  rows,
  loadedFrom,
  scroller,
  stick,
  target,
  older,
}: {
  target: ReturnType<typeof messageTarget>;
  older: () => Promise<void>;
  agent: Thread['agent'];
  rows: Entry[];
  loadedFrom: number | null;
  scroller: RefObject<HTMLDivElement | null>;
  stick: RefObject<boolean>;
}) {
  const chatNew = useApp((state) => state.chatNew);
  // A time, not a count, so new rows at the bottom do not push rows out at the top.
  const [from, setFrom] = useState(() => {
    if (!target) return rows.at(-PAGE)?.at ?? 0;
    const index = shownFrom(rows, target.at) - PAGE;
    return rows[Math.max(0, index)]?.at ?? 0;
  });
  const match = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    match.current?.scrollIntoView({ block: 'start' });
  }, [target]);
  // While the reader is at the bottom, it is the last PAGE rows again whenever rows come or go (new ones
  // streaming in, a switch of what shows), so the thread does not grow back to thousands of rows.
  const [count, setCount] = useState(rows.length);
  const last = rows.at(-PAGE)?.at ?? 0;
  if (rows.length !== count) {
    setCount(rows.length);
    if (!target && stick.current && last > from) setFrom(last);
  }
  const start = shownFrom(rows, from);
  const top = useRef<HTMLDivElement>(null);
  // The scroller and how far its view was from the bottom before earlier rows came in, to put it back there.
  const kept = useRef<{ el: HTMLDivElement; gap: number } | null>(null);
  const earlier = useEffectEvent((el: HTMLDivElement) => {
    if (start === 0) return void older().catch(() => {});
    kept.current = { el, gap: el.scrollHeight - el.scrollTop };
    setFrom(rows[Math.max(0, start - PAGE)].at);
  });
  useEffect(() => {
    const el = scroller.current;
    if (!top.current || !el) return;
    // Watched again after each load, so a short page keeps loading until it fills the screen.
    const watch = new IntersectionObserver(([seen]) => seen.isIntersecting && earlier(el), {
      root: el,
      rootMargin: '240px 0px 0px 0px',
    });
    watch.observe(top.current);
    return () => watch.disconnect();
  }, [start, loadedFrom, scroller]);
  useLayoutEffect(() => {
    if (!kept.current) return;
    const { el, gap } = kept.current;
    el.scrollTop = el.scrollHeight - gap;
    kept.current = null;
  }, [from]);
  return (
    <>
      {(start > 0 || loadedFrom !== null) && <div ref={top} className="h-px" />}
      {byDay(rows.slice(start)).map((day) => (
        // Keyed by the day, so switching what shows does not redraw a day (and close its open cards).
        <DaySection key={dayOf(day[0].at)} at={day[0].at}>
          {day.map((row, i) => {
            const key = row.kind === 'chat' ? `chat-${row.id}` : row.id;
            const content =
              row.kind === 'chat' ? (
                <ChatRow key={key} chat={row} fresh={row.id === chatNew} />
              ) : (
                <ItemView key={key} item={row} agent={agent} lead={byUser(day[i - 1])} />
              );
            if (!target || target.hash !== messageHash(row.at, row.id, row.kind === 'chat')) return content;
            return (
              <div
                key={key}
                ref={match}
                id={target.hash}
                className="scroll-mt-12 bg-primary/10 ring-1 ring-inset ring-primary/30"
              >
                {content}
              </div>
            );
          })}
        </DaySection>
      ))}
    </>
  );
}

const mergeItems = (before: Item[], after: Item[]) => [
  ...new Map([...before, ...after].map((item) => [item.id, item])).values(),
];

// A search can land thousands of rows from the end. Keep that window separate from the live
// subscription so replies, approvals, and a jump back to the latest never wait for intervening pages.
function Timeline({
  thread,
  items,
  from,
  show,
  target,
  scroller,
  stick,
}: {
  thread: Thread;
  items: Item[];
  from: number | null;
  show: Show;
  target: ReturnType<typeof messageTarget>;
  scroller: RefObject<HTMLDivElement | null>;
  stick: RefObject<boolean>;
}) {
  const chats = useApp((state) => state.chats);
  const at = target?.at ?? Infinity;
  const distant = at < (from ?? 0);
  const [history, setHistory] = useState<HistoryPage>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const path = `/api/threads/${thread.id}/items?`;
  useEffect(() => {
    if (!distant) return;
    const controller = new AbortController();
    request<HistoryPage>(path + 'around=' + at, undefined, controller.signal).then(setHistory, () => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [path, at, distant]);

  const extend = async (direction: 'before' | 'around') => {
    if (!history || loading) return;
    setLoading(true);
    setError(false);
    const earlier = direction === 'before';
    try {
      const next = await request<HistoryPage>(path + direction + '=' + (earlier ? history.from : history.until));
      setHistory({
        items: mergeItems(history.items, next.items),
        from: earlier ? next.from : history.from,
        until: earlier ? history.until : next.until,
      });
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  };
  const until = history?.until ?? Infinity;
  const gap = until < (from ?? 0);
  const all = useMemo(() => {
    if (!history) return items;
    // Overlapping pages, live changes and expanded tool cards each win over earlier versions.
    return mergeItems(history.items, items);
  }, [history, items]);
  const children = useMemo(() => {
    const groups = new Map<string, Item[]>();
    for (const item of all) {
      if (!item.parent) continue;
      if (!groups.has(item.parent)) groups.set(item.parent, []);
      groups.get(item.parent)!.push(item);
    }
    return (id: string) => groups.get(id) ?? [];
  }, [all]);

  if (distant && !history)
    return <p className="p-4 text-muted-foreground">{error ? 'Could not load message.' : 'Loading message…'}</p>;
  const loadedFrom = show === 'people' ? null : history ? history.from : from;
  const rows = timeline(
    all.filter((item) => !item.parent),
    chats,
    show,
    loadedFrom,
  ).filter((row) => !gap || row.at < until);
  return (
    <ThreadCtx.Provider value={children}>
      <Rows
        agent={thread.agent}
        rows={rows}
        loadedFrom={loadedFrom}
        scroller={scroller}
        stick={stick}
        target={target}
        older={history ? () => extend('before') : loadOlder}
      />
      {error && (
        <p role="alert" className="text-center text-sm text-rose-500">
          Could not load more messages.
        </p>
      )}
      {gap ? (
        <button
          type="button"
          disabled={loading}
          onClick={() => void extend('around')}
          className="mx-auto my-3 block rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
        >
          {loading ? 'Loading…' : 'Show newer messages'}
        </button>
      ) : (
        <>
          {thread.status === 'working' && show !== 'people' && (
            <Working agent={thread.agent} lead={byUser(rows.at(-1))} since={thread.since} />
          )}
          {show !== 'people' && <ContextBar thread={thread} />}
        </>
      )}
    </ThreadCtx.Provider>
  );
}

// Typing redraws only the reply box, not the whole thread.
function Reply({
  thread,
  questions,
  active,
  onSend,
}: {
  thread: Thread;
  questions: ReturnType<typeof useQuestions>;
  active: boolean;
  onSend: () => void;
}) {
  const codex = thread.agent === 'codex';
  // Looking up commands can start an agent process in this worktree. Skip threads we just pass through.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 300);
    return () => clearTimeout(timer);
  }, []);
  const commands = useCommands(ready ? `thread=${thread.id}` : undefined);
  // What this person typed and has not sent yet. Of the settings it holds only what they changed. The rest
  // follows the thread, so a teammate's change shows up here and is not undone by the next reply.
  const draft = useDraft(thread.id);
  const { model, effort, context, fast, serviceTier, access } = thread;
  const settings: Settings = { model, effort, context, fast, serviceTier, access, ...draft.settings };
  return (
    <Composer
      placeholder={
        questions
          ? 'Type your own answer, or leave this blank to use the selected option'
          : codex
            ? 'Reply to Codex'
            : 'Reply in thread'
      }
      agent={thread.agent}
      onFocus={() => setReady(true)}
      value={draft}
      onChange={(change) => editDraft(thread.id, change(draftOf(thread.id)))}
      settings={settings}
      onSettings={(next) => {
        const changed = Object.entries(next).filter(([key, value]) => thread[key as keyof Settings] !== value);
        editDraft(thread.id, { settings: Object.fromEntries(changed) });
      }}
      commands={commands}
      canSendEmpty={questions?.canSend}
      textOnly={Boolean(questions)}
      onSend={async (message, settings) => {
        onSend();
        // While Claude has a question open, the message box answers it.
        if (questions) return questions.send(message.text);
        await sendMessage(thread.id, { ...message, ...settings });
        editDraft(thread.id, { settings: {} });
      }}
      onStop={active ? () => void stopThread(thread.id).catch(() => {}) : undefined}
    />
  );
}

// Whether the person can see this browser tab right now.
const watchTab = (changed: () => void) => {
  document.addEventListener('visibilitychange', changed);
  return () => document.removeEventListener('visibilitychange', changed);
};
const tabVisible = () => !document.hidden;

// The full chat for one thread.
export function ThreadView({ thread, channel }: { thread: Thread; channel: Channel }) {
  const { agent } = thread;
  const name = agentName(agent);
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const target = useMemo(() => messageTarget(hash), [hash]);
  const latest = (next: Show = 'all') => {
    setShow(next);
    return navigate({
      to: '/c/$channelId/t/$threadId',
      params: { channelId: channel.id, threadId: thread.id },
      replace: true,
    });
  };
  const items = useApp((state) => (state.openId === thread.id ? state.items : null));
  const itemsFrom = useApp((state) => state.itemsFrom);
  const chats = useApp((state) => state.chats);
  const unread = useApp((state) => state.unread[thread.id]);
  const seenAt = useApp((state) => state.seen[thread.id] ?? 0);
  // Which part of the thread shows, and who the message box writes to.
  const [filter, setShow] = useState<Show>('all');
  const show = target ? 'all' : filter;
  const [to, setTo] = useState<'claude' | 'people'>('claude');
  // Follow new content only while the reader is at the bottom, so reading further up is not interrupted (see
  // `follows`). `lastTop` also records where our own jumps land, so a jump's scroll event (which can arrive
  // after the reader already turned the wheel up) does not count as the reader moving down.
  const stick = useRef(true);
  const lastTop = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const all = items ?? [];
  const todos = all.find((item) => item.kind === 'todos');
  // The first thing Claude is waiting on the user for, wherever it is (a subagent's step counts too).
  const asking = all.find(isAsking);
  const reply = (body: Omit<Answer, 'toolId'>) => answer(thread.id, { toolId: asking!.id, ...body });
  const questions = useQuestions(asking, reply);
  const active =
    thread.status === 'working' || thread.status === 'waiting' || all.some((i) => i.kind === 'tool' && !i.done);

  useLayoutEffect(() => {
    openThread(thread.id);
    return closeThread;
  }, [thread.id]);

  // Whatever happens in the thread while the person has it in front of them is seen. Said before the screen
  // is drawn, so the thread never shows as new in the list while it is being looked at.
  const visible = useSyncExternalStore(watchTab, tabVisible);
  // A search in an older page can leave the entire latest page out of view.
  const readingHistory = target && (!items || target.at < (itemsFrom ?? 0));
  const unseen = !readingHistory && thread.updatedAt > seenAt;
  useLayoutEffect(() => {
    if (visible && unseen) markSeen(thread);
  }, [visible, unseen, thread]);

  // The same goes for the chat, while it is not filtered away: it is read up to its last message. Not before
  // the store holds this thread's chat (right after a switch it still has the last thread's).
  const lastChat = chats.at(-1)?.id ?? 0;
  const unseenChat =
    useApp((state) => state.openId === thread.id && lastChat > state.chatSeen) && show !== 'claude' && !readingHistory;
  useEffect(() => {
    if (visible && unseenChat) markChatSeen(thread.id, lastChat);
  }, [visible, unseenChat, thread.id, lastChat]);

  useLayoutEffect(() => {
    stick.current = !target;
  }, [target]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !stick.current || target) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, [items, chats, show, thread.status, target]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-border px-3 py-2.5">
        <Link
          to="/c/$channelId"
          params={{ channelId: channel.id }}
          className="-ml-1 rounded-md p-1.5 text-muted-foreground hover:bg-muted md:hidden"
          aria-label="Back"
        >
          <ChevronLeft size={20} />
        </Link>
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold">{thread.title}</div>
          <div className="truncate font-mono text-xs text-muted-foreground">{thread.path ?? channel.path}</div>
        </div>
        <ShareButton thread={thread} />
        {thread.agent !== 'codex' && <McpButton thread={thread} />}
        <PinButton thread={thread} />
        <ThreadMenu thread={thread} />
        <StatusBadge status={thread.status} />
      </header>
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
        <Segments
          value={show}
          onChange={(value) => {
            if (target) void latest(value);
            else setShow(value);
          }}
          options={[
            { id: 'all', name: 'Everything' },
            { id: 'claude', name },
            // The chat is not read while it is filtered away, so what is new in it is counted here.
            { id: 'people', name: 'People', after: <UnreadBadge unread={unread} /> },
          ]}
        />
        {target && (
          <button
            type="button"
            className="text-xs font-medium text-primary hover:underline"
            onClick={() => void latest()}
          >
            Jump to latest
          </button>
        )}
      </div>
      <div
        ref={scroller}
        // A wheel says "up" before the page moves, so a new chunk arriving mid-scroll cannot cancel it.
        onWheel={(e) => {
          if (e.deltaY < 0 && e.currentTarget.scrollTop > 0) stick.current = false;
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          stick.current = follows(stick.current, el.scrollTop, lastTop.current, fromBottom);
          lastTop.current = el.scrollTop;
        }}
        className="min-h-0 flex-1 overflow-y-auto py-3"
      >
        {items && (
          <Timeline
            key={hash}
            thread={thread}
            items={items}
            from={itemsFrom}
            show={show}
            target={target}
            scroller={scroller}
            stick={stick}
          />
        )}
      </div>
      <div className="p-3 pt-0">
        {todos?.kind === 'todos' && <Todos agent={agent} todos={todos.todos} />}
        {thread.tasks.length > 0 && (
          <p className="mb-2 flex items-start gap-1.5 px-1 text-xs text-muted-foreground">
            <Clock size={13} className="mt-0.5 shrink-0" />
            <span>
              {thread.status === 'waiting' ? `${name} is waiting` : 'Running in the background'}:{' '}
              {thread.tasks.join('; ')}
            </span>
          </p>
        )}
        {questions && <QuestionPanel flow={questions} />}
        {asking && !questions && <ApprovalPanel key={asking.id} tool={asking} reply={reply} agent={agent} />}
        <div className="mb-2">
          <Segments
            value={to}
            onChange={setTo}
            options={[
              { id: 'claude', name: `To ${name}`, after: <Sparkles size={12} /> },
              { id: 'people', name: 'To people', after: <Users size={12} /> },
            ]}
          />
        </div>
        {to === 'people' && <ChatBox thread={thread} />}
        {to === 'claude' && (
          <Reply
            thread={thread}
            questions={questions}
            active={active}
            onSend={() => {
              stick.current = true;
              if (target) void latest();
            }}
          />
        )}
      </div>
    </div>
  );
}
