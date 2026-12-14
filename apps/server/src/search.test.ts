import type { Agent } from '@acocrew/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { openDb, saveItem, type Db } from './db.ts';
import { channels, chats, events, shares, threads, user } from './schema.ts';
import { searchMessages } from './search.ts';

function fixture(db: Db = openDb(':memory:')) {
  onTestFinished(() => void db.$client.close());
  for (const id of ['owner', 'reader']) {
    db.insert(user)
      .values({ id, name: id, email: id, createdAt: new Date(1), updatedAt: new Date(1) })
      .run();
  }
  for (const id of ['repo', 'other']) {
    db.insert(channels)
      .values({ id, name: id, path: '/' + id, createdAt: 1 })
      .run();
  }
  function thread(id: string, agent: Agent, channelId = 'repo') {
    db.insert(threads)
      .values({
        id,
        channelId,
        agent,
        title: id,
        model: 'example',
        effort: 'high',
        status: 'done',
        createdBy: 'owner',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  thread('a', 'claude');
  thread('b', 'codex');
  thread('c', 'codex', 'other');
  const search = (query: string, viewer = 'owner') => searchMessages(db, 'repo', viewer, query);
  const chat = (threadId: string, at: number, text: string) =>
    db.insert(chats).values({ threadId, userId: 'owner', at, text, tagged: [] }).run();
  return { db, search, chat };
}

test('searches messages and chat across agents with current access, only inside the selected repository', () => {
  const { db, search, chat } = fixture();
  saveItem(db, 'a', { id: 'q', at: 1, kind: 'message', by: 'user', text: 'Fix build' });
  saveItem(db, 'a', { id: 'r', at: 2, kind: 'message', by: 'claude', text: 'Build failed' });
  chat('a', 3, 'Try another build');
  saveItem(db, 'b', { id: 'r', at: 4, kind: 'message', by: 'codex', text: 'Build passed' });
  saveItem(db, 'c', { id: 'r', at: 5, kind: 'message', by: 'codex', text: 'Other build' });
  chat('c', 6, 'Other build chat');
  db.update(threads).set({ visibility: 'public' }).where(eq(threads.id, 'b')).run();
  const expected = [
    { threadId: 'b', id: 'r', at: 4, by: 'codex', snippet: 'Build passed' },
    { threadId: 'a', id: '1', at: 3, by: 'chat', snippet: 'Try another build' },
    { threadId: 'a', id: 'r', at: 2, by: 'claude', snippet: 'Build failed' },
    { threadId: 'a', id: 'q', at: 1, by: 'user', snippet: 'Fix build' },
  ];
  expect(search('bui')).toEqual(expected);
  expect(search('BUILd', 'reader')).toEqual(expected.slice(0, 1));
  db.insert(shares).values({ threadId: 'a', userId: 'reader', createdAt: 7 }).run();
  expect(search('build', 'reader')).toEqual(expected);
  db.delete(shares).run();
  db.update(threads).set({ visibility: 'private' }).run();
  expect(search('build', 'reader')).toEqual([]);
});

test('only indexes current top-level messages and removes them when a thread is deleted', () => {
  const { db, search, chat } = fixture();
  const original = { id: 'msg', at: 1, kind: 'message', by: 'claude', text: 'old words' } as const;
  saveItem(db, 'a', original);
  saveItem(db, 'a', { ...original, text: 'new words' });
  saveItem(db, 'a', { ...original, id: 'child', parent: 'card' });
  saveItem(db, 'a', { id: 'notice', at: 3, kind: 'notice', text: 'old' });
  chat('a', 4, 'old');
  db.update(chats).set({ text: 'new' }).run();
  expect(search('old')).toEqual([]);
  expect(search('new').map((hit) => hit.snippet)).toEqual(['new', 'new words']);
  db.delete(events).run();
  db.delete(chats).run();
  db.delete(threads).run();
  expect(db.$client.prepare('select count(*) from message_search').pluck().get()).toBe(0);
});

test('handles code, quotes and operators literally, and shows the matching part of a long answer', () => {
  const { db, search } = fixture();
  const text = 'intro '.repeat(500) + 'Café: src/server.ts OR sushi ' + 'more '.repeat(500);
  saveItem(db, 'b', { id: 'ans', at: 1, kind: 'message', by: 'codex', text });
  const [hit] = search('"src/server.ts" (CAFE or sus');
  expect(hit.snippet).toContain('Café: src/server.ts OR sushi');
  expect(hit.snippet.length).toBeLessThan(200);
  expect(search('cafe OR missing')).toEqual([]);
  expect(search('    **:+"')).toEqual([]);
});

test('keeps the preview short even when a pasted log contains thousands of matches', () => {
  const { db, search } = fixture();
  const text = 'timeout '.repeat(10_000);
  saveItem(db, 'a', { id: 'log', at: 1, kind: 'message', by: 'user', text });
  const [hit] = search('tim');
  expect(hit.snippet).toMatch(/^timeout .*…$/);
  expect(hit.snippet.length).toBeLessThan(200);
});

test('limits the combined streams after checking visibility, newest first', () => {
  const { db, search, chat } = fixture();
  db.update(threads).set({ visibility: 'public' }).where(eq(threads.id, 'a')).run();
  for (const thread of ['a', 'b']) {
    for (let at = 1; at <= 100; at += 2) {
      saveItem(db, thread, { id: String(at), at, kind: 'message', by: 'user', text: 'visible' });
      chat(thread, at + 1, 'visible');
    }
  }
  expect(search('visible', 'reader').map((hit) => hit.at)).toEqual(Array.from({ length: 40 }, (_, i) => 100 - i));
});

test('migration picks up existing chats and the final version of each saved message', () => {
  const migrationsFolder = new URL('../drizzle', import.meta.url).pathname;
  const migrations = readMigrationFiles({ migrationsFolder });
  const legacy = new Database(':memory:');
  for (const migration of migrations.slice(0, 17)) {
    for (const sql of migration.sql) legacy.exec(sql);
  }
  const { db, search, chat } = fixture(drizzle(legacy));
  saveItem(db, 'a', { id: 'q', at: 1, kind: 'message', by: 'user', text: 'old question' });
  saveItem(db, 'a', { id: 'q', at: 1, kind: 'message', by: 'user', text: 'new question' });
  chat('b', 2, 'new chat');
  for (const migration of migrations.slice(17, 19)) {
    for (const sql of migration.sql) legacy.exec(sql);
  }
  expect(search('old')).toEqual([]);
  expect(search('new').map((hit) => hit.snippet)).toEqual(['new chat', 'new question']);
});
