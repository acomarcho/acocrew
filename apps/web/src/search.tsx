import { SEARCH_WORD, searchTerms, type Channel, type SearchHit, type Thread } from '@acocrew/shared';
import { useNavigate } from '@tanstack/react-router';
import { Search, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { messageHash } from './chat';
import { request, setNavOpen, useApp } from './store';
import { when } from './ui';

const authors = { claude: 'Claude', codex: 'Codex', user: 'User', chat: 'Chat' };

export function highlight(query: string) {
  const { matches } = searchTerms(query);
  return (snippet: string) =>
    snippet.split(SEARCH_WORD).map((part, index) => {
      if (index % 2 === 0 || !matches(part)) return part;
      return (
        <mark key={index} className="rounded-sm bg-primary/20 font-medium text-foreground">
          {part}
        </mark>
      );
    });
}

// A thread can disappear or stop being shared while a search is in flight or its results are on screen.
export function visibleHits(
  hits: SearchHit[],
  threads: Pick<Thread, 'id' | 'title' | 'channelId'>[],
  channelId: string,
) {
  const titles = new Map(threads.filter((t) => t.channelId === channelId).map((t) => [t.id, t.title]));
  return hits.filter((hit) => titles.has(hit.threadId)).map((hit) => ({ ...hit, title: titles.get(hit.threadId)! }));
}

function status(query: string, hits: SearchHit[] | null | undefined, count: number) {
  if (!query) return 'Find a message from a thread or chat.';
  if (hits === undefined) return 'Searching…';
  if (hits === null) return 'Could not search messages. Please try again.';
  if (!count) return 'No matching messages.';
  return count === 1 ? '1 result' : `${count} results`;
}

// The repository header can be hidden on a phone. The shortcut and modal still work in an open thread.
export function MessageSearch({ channel }: { channel: Channel }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return (
    <>
      <button
        type="button"
        aria-label="Search messages"
        aria-keyshortcuts="Meta+K Control+K"
        aria-haspopup="dialog"
        title="Search messages (⌘K or Ctrl+K)"
        onClick={() => setOpen(true)}
        className="grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <Search size={18} />
      </button>
      {open && createPortal(<SearchDialog channel={channel} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function SearchDialog({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const navigate = useNavigate();
  const threads = useApp((s) => s.threads);
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [result, setResult] = useState<{ query: string; hits: SearchHit[] | null }>();
  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const url = `/api/channels/${channel.id}/search?q=${encodeURIComponent(query)}`;
      request<SearchHit[]>(url, undefined, controller.signal).then(
        (hits) => !controller.signal.aborted && setResult({ query, hits }),
        () => !controller.signal.aborted && setResult({ query, hits: null }),
      );
    }, 45);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [channel.id, query]);

  // Only the current query's results can be picked, even while its request is waiting to start.
  const hits = result?.query === query ? result.hits : undefined;
  const rows = useMemo(() => {
    if (!hits?.length) return [];
    const mark = highlight(query);
    return visibleHits(hits, threads, channel.id).map((hit) => ({
      ...hit,
      excerpt: mark(hit.snippet),
      date: when(hit.at),
    }));
  }, [hits, query, threads, channel.id]);
  const active = Math.min(index, rows.length - 1);
  const pick = (hit: SearchHit) => {
    dialog.current?.close();
    setNavOpen(false);
    const hash = messageHash(hit.at, hit.id, hit.by === 'chat');
    // Picking the same result again doesn't change the URL, but the reader may have scrolled away.
    const current = useApp.getState().openId === hit.threadId && document.getElementById(hash);
    if (current) return current.scrollIntoView({ block: 'start' });
    void navigate({
      to: '/c/$channelId/t/$threadId',
      params: { channelId: channel.id, threadId: hit.threadId },
      hash,
      hashScrollIntoView: false,
    });
  };

  return (
    <dialog
      ref={dialog}
      aria-label={`Search messages in #${channel.name}`}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}
      className="fixed top-[4dvh] mx-auto w-[calc(100%-1rem)] max-w-xl overflow-hidden rounded-xl border border-border bg-card p-0 text-foreground shadow-xl backdrop:bg-black/30 sm:top-[12dvh]"
    >
      <div className="flex items-center gap-3 border-b border-border py-2 pr-2 pl-4 text-muted-foreground">
        <Search size={18} className="shrink-0" />
        <input
          role="combobox"
          aria-label="Search messages"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={id}
          aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
          placeholder={`Search messages in #${channel.name}`}
          autoComplete="off"
          maxLength={200}
          className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground"
          onChange={(e) => {
            setQuery(e.currentTarget.value.trim());
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (!rows.length || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              // Closing returns focus to the previous button. Don't also activate it with this Enter.
              e.preventDefault();
              return pick(rows[active]);
            }
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
            setIndex(next);
            list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
          }}
        />
        <button
          type="button"
          aria-label="Close search"
          onClick={() => dialog.current?.close()}
          className="grid size-9 place-items-center rounded-md hover:bg-muted hover:text-foreground"
        >
          <X size={18} />
        </button>
      </div>
      <div role="status" className={rows.length ? 'sr-only' : 'px-4 py-8 text-center text-sm text-muted-foreground'}>
        {status(query, hits, rows.length)}
      </div>
      <div
        key={query}
        id={id}
        role="listbox"
        ref={list}
        aria-label="Messages"
        hidden={!rows.length}
        onMouseDown={(e) => e.preventDefault()}
        className="max-h-[min(55dvh,32rem)] scroll-py-1 overflow-y-auto overscroll-contain p-1"
      >
        {rows.map((hit, i) => (
          <button
            key={`${hit.threadId}-${hit.by}-${hit.id}`}
            id={`${id}-${i}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={active === i}
            onMouseMove={() => setIndex(i)}
            onClick={() => pick(hit)}
            className="block w-full rounded-lg px-3 py-2.5 text-left text-sm aria-selected:bg-muted"
          >
            <span className="flex items-baseline gap-2">
              <span className="flex-1 truncate font-semibold">{hit.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {authors[hit.by]} · {hit.date}
              </span>
            </span>
            <span className="mt-1 block wrap-anywhere text-foreground/80">{hit.excerpt}</span>
          </button>
        ))}
      </div>
      <div className="flex gap-2 border-t border-border bg-background px-4 py-2 text-xs text-muted-foreground">
        <span className="flex-1 truncate font-medium">#{channel.name}</span>
        <span className="hidden sm:inline">↑ ↓ Select &nbsp; ↵ Open &nbsp; Esc Close</span>
      </div>
    </dialog>
  );
}
