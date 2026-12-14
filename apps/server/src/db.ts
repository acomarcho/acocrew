import type { Agent, Item, Page, Seen, Thread, Unread, Visibility } from '@acocrew/shared';
import Database from 'better-sqlite3';
import { and, asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { automations, channels, chats, events, seen, threadItems, threads } from './schema.ts';

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));

// Opens the database file (or ':memory:', or a copy of a database held in memory) and applies any migrations
// that have not run yet.
export function openDb(file: string | Buffer) {
  if (typeof file === 'string' && file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const sqlite = new Database(file);
  // Every query blocks the server (better-sqlite3 is synchronous), so a write must not wait for the disk to
  // flush. With WAL, commits are appended to a side file and flushed only at checkpoints, and NORMAL is still
  // crash-safe there: a power cut can lose the last few commits but never corrupts the file. A database held
  // in memory stays in its own 'memory' mode.
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: MIGRATIONS });
  return db;
}

export type Db = ReturnType<typeof openDb>;

// The columns the web app sees.
export const channelCols = { id: channels.id, name: channels.name, path: channels.path };
export const threadCols = {
  id: threads.id,
  channelId: threads.channelId,
  title: threads.title,
  agent: threads.agent,
  model: threads.model,
  effort: threads.effort,
  context: threads.context,
  fast: threads.fast,
  serviceTier: threads.serviceTier,
  access: threads.access,
  status: threads.status,
  path: threads.path,
  branch: threads.branch,
  contextUsed: threads.contextUsed,
  contextWindow: threads.contextWindow,
  people: threads.people,
  automationId: threads.automationId,
  updatedAt: threads.updatedAt,
  pinnedAt: threads.pinnedAt,
  visibility: threads.visibility,
  createdBy: threads.createdBy,
  // Read with the row, so that a thread never goes anywhere without the people it is shared with. The ones
  // added first come first.
  shared: sql<string>`(select json_group_array(user_id order by created_at, rowid) from shares
    where thread_id = threads.id)`.mapWith((ids): string[] => JSON.parse(ids)),
};

// A thread as it is stored: without what is only known while Claude runs.
export type StoredThread = Omit<Thread, 'tasks' | 'since'>;

// The one rule for who sees a thread or an automation: everyone when it is public, otherwise whoever made
// it and, for a thread, the people it is shared with.
type Owned = { visibility: Visibility; createdBy: string | null; shared?: string[] };
export const canSee = (thing: Owned, userId: string) =>
  thing.visibility === 'public' || thing.createdBy === userId || Boolean(thing.shared?.includes(userId));

export const automationCols = {
  id: automations.id,
  channelId: automations.channelId,
  text: automations.text,
  time: automations.time,
  days: automations.days,
  from: automations.from,
  on: automations.on,
  model: automations.model,
  effort: automations.effort,
  context: automations.context,
  fast: automations.fast,
  access: automations.access,
  visibility: automations.visibility,
  createdBy: automations.createdBy,
};

export const listChannels = (db: Db) => db.select(channelCols).from(channels).orderBy(asc(channels.position)).all();
export const listThreads = (db: Db) => db.select(threadCols).from(threads).orderBy(asc(threads.createdAt)).all();
export const listAutomations = (db: Db) =>
  db.select(automationCols).from(automations).orderBy(asc(automations.createdAt)).all();

// What this person has seen of every thread they ever opened.
export const listSeen = (db: Db, userId: string): Seen =>
  Object.fromEntries(
    db
      .select()
      .from(seen)
      .where(eq(seen.userId, userId))
      .all()
      .map((row) => [row.threadId, row.at]),
  );

export const saveItem = (db: Db, threadId: string, item: Item) => db.insert(events).values({ threadId, item }).run();

// A finished card's full input and output live only in the log. The index points straight to its last event.
export const findItem = (db: Db, threadId: string, id: string) =>
  db
    .select({ item: events.item })
    .from(threadItems)
    .innerJoin(events, eq(events.seq, threadItems.seq))
    .where(and(eq(threadItems.threadId, threadId), eq(threadItems.id, id)))
    .get()?.item;

const unpack = ({ brief }: { brief: string }): Item => JSON.parse(brief);

export function ongoingItems(db: Db, threadId: string) {
  return db
    .all<{ brief: string }>(sql`
    select brief from thread_items where thread_id = ${threadId} and ongoing = 1 order by first_seq
  `)
    .map(unpack);
}

// Use the message-only index for the first few lines used for naming, or the last ones for read_thread.
export function titleMessages(db: Db, threadId: string, limit: number) {
  return db.all<{ by: 'user' | 'claude'; text: string }>(sql`
    select brief ->> 'by' as "by", brief ->> 'text' as text from thread_items
    where thread_id = ${threadId} and kind = 'message' and parent is null
      and brief ->> 'by' != 'codex' and brief ->> 'text' != ''
    order by first_seq limit ${limit}
  `);
}

export function lastMessages(db: Db, threadId: string, limit: number) {
  return db
    .all<{ by: 'user' | Agent; text: string }>(sql`
    select brief ->> 'by' as "by", brief ->> 'text' as text from thread_items
    where thread_id = ${threadId} and kind = 'message' order by first_seq desc limit ${limit}
  `)
    .reverse();
}

export function pageVersion(db: Db, threadId: string, seen: number) {
  const last = db.get<{ event: number | null; chat: number | null }>(sql`
    select (select max(seq) from events where thread_id = ${threadId}) as event,
           (select max(id) from chats where thread_id = ${threadId}) as chat
  `)!;
  return `${last.event}:${last.chat}:${seen}`;
}

export const PAGE = 100;

// Read just one range of top-level rows and follow the parent index for their subagent steps, including
// steps recorded after the end of the range. Reconnects can supply the start of an already loaded range.
export function loadPage(db: Db, threadId: string, before = Infinity, start?: number, live: Item[] = []): Page {
  const roots = sql`thread_id = ${threadId} and parent is null`;
  // Page by time, keeping rows with equal timestamps together. Live rows count toward the same limit.
  if (start === undefined) {
    const times = db.all<{ at: number }>(sql`
      select at from thread_items where ${roots} and at < ${before} order by at desc limit ${PAGE}
    `);
    if (live.length) {
      times.push(...live.filter((item) => !item.parent));
      times.sort((a, b) => b.at - a.at);
    }
    start = times[PAGE - 1]?.at ?? 0;
  }
  const older = start > 0 && db.get(sql`select 1 from thread_items where ${roots} and at < ${start} limit 1`);
  // CROSS JOIN keeps SQLite looking up each child by parent and each brief by rowid.
  // Without that loop order SQLite can scan the entire table for one small page.
  const items = db
    .all<{ brief: string }>(sql`
    with recursive page(first_seq, id) as (
      select first_seq, id from thread_items where ${roots} and at >= ${start} and at < ${before}
      union all
      select child.first_seq, child.id from page cross join thread_items child
        on child.thread_id = ${threadId} and child.parent = page.id
    )
    select brief from page cross join thread_items using (first_seq) order by at, first_seq
  `)
    .map(unpack);
  return { items, from: older ? start : null };
}

// Leave room for context above a search match, and include the rows immediately following it.
// The exclusive upper bound is also the next page's first timestamp, including for a hit in chat.
export function aroundMessage(db: Db, threadId: string, at: number) {
  const next = db.get<{ at: number }>(sql`
    select at from thread_items where thread_id = ${threadId} and parent is null and at > ${at}
    order by at limit 1 offset 24
  `);
  return { ...loadPage(db, threadId, next?.at), until: next?.at ?? null };
}

// Always carry the to-do list and unfinished tools, even if their cards are on an older page.
// A live version supersedes the last saved one, e.g. a Codex tool after approval.
export function opening(db: Db, threadId: string, live: Item[] = [], start?: number): Page {
  const page = loadPage(db, threadId, Infinity, start, live);
  const ongoing = ongoingItems(db, threadId);
  if (!live.length && !ongoing.length) return page;
  const items = new Map(page.items.map((item) => [item.id, item]));
  for (const item of live) {
    if (item.parent ? items.has(item.parent) : item.at >= (page.from ?? 0)) items.set(item.id, item);
  }
  for (const item of [...ongoing, ...live]) {
    if (item.kind === 'todos' || (item.kind === 'tool' && !item.done)) items.set(item.id, item);
  }
  return { items: [...items.values()].sort((a, b) => a.at - b.at), from: page.from };
}

export const chatCols = { id: chats.id, at: chats.at, userId: chats.userId, text: chats.text, tagged: chats.tagged };
export const loadChats = (db: Db, threadId: string) =>
  db.select(chatCols).from(chats).where(eq(chats.threadId, threadId)).orderBy(asc(chats.id)).all();

// The id of the last chat message of a thread that this person had on screen. 0 when none.
export const chatSeen = (db: Db, userId: string, threadId: string) =>
  db
    .select({ chat: seen.chat })
    .from(seen)
    .where(and(eq(seen.userId, userId), eq(seen.threadId, threadId)))
    .get()?.chat ?? 0;

// The one rule for which chat messages are new to a person: it came after the last one they had on screen
// (their own are on screen as they write them), and they take part in the thread or it tags them. Counted per
// thread, for every thread or for one. A thread with nothing new is not in the answer.
export function listUnread(db: Db, userId: string, threadId?: string): Record<string, Unread> {
  const has = (list: unknown) => sql`exists (select 1 from json_each(${list}) where value = ${userId})`;
  const rows = db.all<{ threadId: string; count: number; tagged: number }>(sql`
    select ${chats.threadId} as threadId, count(*) as count, max(${has(chats.tagged)}) as tagged
    from ${chats}
    join ${threads} on ${threads.id} = ${chats.threadId}
    left join ${seen} on ${seen.threadId} = ${chats.threadId} and ${seen.userId} = ${userId}
    where ${chats.id} > coalesce(${seen.chat}, 0)
      and (${has(threads.people)} or ${has(chats.tagged)})
      and ${threadId ? eq(chats.threadId, threadId) : sql`true`}
    group by ${chats.threadId}`);
  return Object.fromEntries(rows.map((row) => [row.threadId, { count: row.count, tagged: Boolean(row.tagged) }]));
}
