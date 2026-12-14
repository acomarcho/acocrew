// The Inbox screen: channels, then a thread list, then the open thread, like an email app.
import type { Channel, Thread } from '@acocrew/shared';
import { DragDropProvider, KeyboardSensor, PointerSensor } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import { createFileRoute, Link, Navigate, Outlet, useChildMatches } from '@tanstack/react-router';
import { Hash, ListChecks, ListFilter, Plus, Trash2, Users, X } from 'lucide-react';
import { memo, useCallback, useState } from 'react';
import { draftsIn, useDrafts } from '../drafts';
import { MessageSearch } from '../search';
import { needsYou, orderChannels, pinnedOf, setNavOpen, useApp, useMe } from '../store';
import { AutomationSection } from '../automations';
import {
  DANGER,
  DeleteThreads,
  DraftRows,
  Drawer,
  NavButton,
  NewThreadButton,
  Picker,
  Section,
  statusLabel,
  ThreadRow,
  UserMenu,
} from '../ui';

export const Route = createFileRoute('/c/$channelId')({ component: Inbox });

// Space picks a repository up with the keyboard. Enter is left alone so that it still opens the repository.
const SENSORS = [
  PointerSensor,
  KeyboardSensor.configure({ keyboardCodes: { ...KeyboardSensor.defaults.keyboardCodes, start: ['Space'] } }),
];

// One repository in the sidebar. It can be dragged to another place in the list.
const Repo = memo(function Repo({ channel, index }: { channel: Channel; index: number }) {
  const threads = useApp((state) => state.threads);
  const seen = useApp((state) => state.seen);
  const unread = useApp((state) => state.unread);
  const me = useMe();
  const { ref, isDragging } = useSortable({ id: channel.id, index });
  const here = threads.filter((t) => t.channelId === channel.id);
  // The number is what waits for this person. Claude being busy only gets a small dot.
  // A tag in a thread's chat counts like Claude needing them there.
  const count = here.filter((t) => needsYou(t, seen, me.id) || unread[t.id]?.tagged).length;
  const busy = here.filter((t) => t.since).length;
  const chat = here.some((t) => unread[t.id]?.count);
  return (
    <Link
      ref={ref}
      to="/c/$channelId"
      params={{ channelId: channel.id }}
      onClick={() => setNavOpen(false)}
      // Something that can be dragged is called a button unless it says what it is.
      role="link"
      // Without this an iPhone answers a long press with a preview of the link.
      className={`flex items-center gap-2 rounded-md px-2 py-1.5 [-webkit-touch-callout:none] ${
        isDragging ? 'cursor-grabbing shadow-lg ring-1 ring-border' : ''
      }`}
      activeProps={{ className: 'bg-sidebar-primary text-sidebar-primary-foreground' }}
      inactiveProps={{ className: isDragging ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent' }}
    >
      <Hash size={15} className="opacity-60" />
      <span className="flex-1 truncate">{channel.name}</span>
      {busy > 0 && (
        <span
          title={`${busy} ${busy === 1 ? 'thread is' : 'threads are'} working`}
          className="size-1.5 shrink-0 animate-pulse rounded-full bg-amber-500"
        />
      )}
      {chat && <span title="New in a chat" className="size-1.5 shrink-0 rounded-full bg-sky-500" />}
      {count > 0 && (
        <span
          title={`${count} ${count === 1 ? 'thread needs' : 'threads need'} you`}
          className="shrink-0 rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-foreground tabular-nums"
        >
          {count}
        </span>
      )}
    </Link>
  );
});

// The two things the list can be narrowed by: whose threads, and in which state.
const WHOSE = [
  { id: 'all', name: 'All threads', hint: "Everyone's" },
  { id: 'mine', name: 'Yours', hint: 'You started it or wrote in it' },
];
// 'you' is only the threads that need this person, which covers the ones where Claude waits for an answer.
const STATES = [
  { id: 'all', name: 'Any state', hint: 'Nothing is left out' },
  { id: 'you', name: 'Needs you', hint: 'Your answer, new to you, or a tag' },
  { id: 'working', name: statusLabel('working'), hint: 'The agent is working' },
  { id: 'waiting', name: statusLabel('waiting'), hint: 'Background work is running or a wakeup is scheduled' },
  { id: 'failed', name: statusLabel('failed'), hint: 'Broke off with an error' },
  { id: 'done', name: statusLabel('done'), hint: 'Nothing going on' },
];

function Inbox() {
  const { channelId } = Route.useParams();
  const channels = useApp((state) => state.channels);
  const threads = useApp((state) => state.threads);
  const seen = useApp((state) => state.seen);
  const unread = useApp((state) => state.unread);
  const me = useMe();
  const [whose, setWhose] = useState('all');
  const [state, setState] = useState('all');
  // The threads ticked to be deleted, while picking them. Null the rest of the time. Another repository starts
  // without any.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const pick = useCallback((id: string) => {
    setPicked((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  const [pickedIn, setPickedIn] = useState(channelId);
  const [asking, setAsking] = useState(false);
  if (pickedIn !== channelId) {
    setPickedIn(channelId);
    setPicked(null);
  }
  // How many threads this person began here and has not sent yet.
  const drafts = useDrafts((state) => draftsIn(state.drafts, channelId).length);
  // On phones the list and the detail take turns. The detail shows when a thread or "new" is open.
  const detailOpen = useChildMatches({ select: (matches) => matches.some((m) => m.routeId !== '/c/$channelId/') });
  const channel = channels.find((c) => c.id === channelId);
  if (!channel) return <Navigate to="/" replace />;
  const calls = (t: Thread) => needsYou(t, seen, me.id) || unread[t.id]?.tagged;
  const rows = threads
    .filter((t) => t.channelId === channel.id)
    .filter((t) => state === 'all' || (state === 'you' ? calls(t) : t.status === state))
    .filter((t) => whose === 'all' || t.people.includes(me.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  // Pinned threads get a part of their own, and are not repeated under the rest.
  const pinned = pinnedOf(rows);
  const rest = rows.filter((t) => t.pinnedAt === null);
  // Only this person's own can be deleted, and only what the list still shows is.
  const mine = rows.filter((t) => t.createdBy === me.id);
  const chosen = rows.filter((t) => picked?.has(t.id));
  const row = (t: Thread) => <ThreadRow key={t.id} thread={t} picked={picked?.has(t.id)} onPick={pick} />;

  return (
    <div className="relative flex h-full overflow-hidden">
      <Drawer className="md:w-56 md:border-r md:border-border">
        <div className="px-4 py-3.5 text-lg font-bold">acocrew</div>
        <div className="px-4 pb-1 text-xs font-medium uppercase tracking-wide text-sidebar-muted">Repositories</div>
        <DragDropProvider
          sensors={SENSORS}
          onDragEnd={({ canceled, operation: { source } }) => {
            if (canceled || !isSortable(source) || source.index === source.initialIndex) return;
            const ids = channels.map((c) => c.id);
            ids.splice(source.index, 0, ...ids.splice(source.initialIndex, 1));
            orderChannels(ids);
          }}
        >
          {/* The space at the sides is kept off the rows, so that a row stays under the finger while dragged. */}
          <div className="px-2">
            {channels.map((c, index) => (
              <Repo key={c.id} channel={c} index={index} />
            ))}
          </div>
        </DragDropProvider>
        <Link
          to="/add"
          onClick={() => setNavOpen(false)}
          className="mx-2 mt-1 flex items-center gap-2 rounded-md px-2 py-1.5 text-sidebar-muted hover:bg-sidebar-accent"
        >
          <Plus size={15} />
          Add repository
        </Link>
        <UserMenu />
      </Drawer>

      <section
        className={`w-full min-w-0 flex-col border-border md:flex md:w-[360px] md:shrink-0 md:border-r ${detailOpen ? 'hidden' : 'flex'}`}
      >
        {picked ? (
          <header className="flex items-center gap-2 bg-primary/[0.07] px-3 py-2.5">
            <button
              type="button"
              aria-label="Stop picking"
              title="Stop picking"
              onClick={() => setPicked(null)}
              className="grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted"
            >
              <X size={18} />
            </button>
            <div className="min-w-0 flex-1 truncate font-bold">{chosen.length} picked</div>
            <button
              type="button"
              onClick={() =>
                setPicked(new Set(mine.filter((t) => t.status === 'done' || t.status === 'failed').map((t) => t.id)))
              }
              className="rounded-md px-2 py-1 text-sm font-medium text-primary hover:bg-muted"
            >
              All finished
            </button>
          </header>
        ) : (
          <header className="flex items-center gap-2 px-3 py-2.5">
            <NavButton />
            <div className="min-w-0 flex-1">
              <div className="truncate font-bold">#{channel.name}</div>
              <div className="truncate font-mono text-xs text-muted-foreground">{channel.path}</div>
            </div>
            <MessageSearch key={channel.id} channel={channel} />
            {mine.length > 0 && (
              <button
                type="button"
                aria-label="Pick threads to delete"
                title="Pick threads to delete"
                onClick={() => setPicked(new Set())}
                className="grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <ListChecks size={18} />
              </button>
            )}
            <NewThreadButton channelId={channel.id} iconOnly />
          </header>
        )}
        {/* Two filters side by side: whose threads, then in which state. */}
        <div className="flex items-center gap-1 border-b border-border px-1.5 pb-1.5">
          <Picker icon={<Users size={14} />} value={whose} options={WHOSE} onChange={setWhose} down fullLabel />
          <span className="h-4 w-px shrink-0 bg-border" />
          <Picker icon={<ListFilter size={14} />} value={state} options={STATES} onChange={setState} down fullLabel />
        </div>
        {/* A list of its own per repository, so that what was folded or scrolled in one does not carry over. */}
        <div key={channel.id} className="min-h-0 flex-1 overflow-y-auto">
          <AutomationSection channelId={channel.id} />
          {/* Not there when everything begun was sent. */}
          {drafts > 0 && (
            <Section title="Drafts" count={drafts} short>
              <DraftRows channelId={channel.id} />
            </Section>
          )}
          {/* Not there when nothing is pinned. */}
          {pinned.length > 0 && (
            <Section title="Pinned" count={pinned.length} short>
              {pinned.map(row)}
            </Section>
          )}
          <Section title="Threads" count={rest.length}>
            {rest.map(row)}
            {rest.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">Nothing here.</p>}
          </Section>
        </div>
        {picked && (
          <div className="flex items-center gap-2 border-t border-border px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">Tick your threads to delete</span>
            <button
              type="button"
              disabled={!chosen.length}
              onClick={() => setAsking(true)}
              className={`${DANGER} flex items-center gap-1.5`}
            >
              <Trash2 size={15} />
              Delete {chosen.length || ''}
            </button>
          </div>
        )}
        {asking && (
          <DeleteThreads
            threads={chosen}
            onClose={() => setAsking(false)}
            onDeleted={() => {
              setAsking(false);
              setPicked(null);
            }}
          />
        )}
      </section>

      <section className={`min-w-0 flex-1 flex-col md:flex ${detailOpen ? 'flex' : 'hidden'}`}>
        <Outlet />
      </section>
    </div>
  );
}
