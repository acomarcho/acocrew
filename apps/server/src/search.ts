import { SEARCH_WORD, searchTerms, type SearchHit } from '@acocrew/shared';
import { sql } from 'drizzle-orm';
import type { Db } from './db.ts';

// FTS5's snippet() scores every occurrence and can stall the server on repetitive messages.
// Stop at the first match and return enough context to recognize the message.
function excerpt(text: string, matches: (part: string) => boolean) {
  const size = 180;
  if (text.length <= size) return text;
  let start = 0;
  for (const word of text.matchAll(SEARCH_WORD)) {
    if (!matches(word[0])) continue;
    start = Math.max(0, Math.min(word.index - 60, text.length - size));
    break;
  }
  return (start ? '…' : '') + text.slice(start, start + size) + (start + size < text.length ? '…' : '');
}

export function searchMessages(db: Db, channelId: string, userId: string, query: string): SearchHit[] {
  // Match all the words, allowing the one still being typed to be incomplete. Keep operators and
  // punctuation out of the full-text query, so pasted code and unfinished quotes work too.
  const { words, matches } = searchTerms(query);
  if (!words.length) return [];
  const match = words.map((word) => `"${word}"`).join(' ') + '*';

  // Read each stream newest first directly from the index, stopping after 40 visible matches.
  // Sorting all matches by time before limiting can take 100ms for common words.
  const hits = sql`
    SELECT thread_id AS threadId, id, at, speaker AS "by", body AS snippet
      FROM message_search
     WHERE repo MATCH hex(${channelId}) AND body MATCH ${match}
       AND thread_id IN (SELECT id FROM visible)`;

  // Apply the same access rules as canSee at read time, before limiting the number of results.
  const results = db.all<SearchHit>(sql`
    WITH visible AS (
      SELECT id FROM threads
       WHERE channel_id = ${channelId} AND (
         visibility = 'public' OR created_by = ${userId}
         OR EXISTS (SELECT 1 FROM shares WHERE thread_id = threads.id AND user_id = ${userId})
       )
    ),
    messages AS (${hits} AND rowid > 0 ORDER BY rowid DESC LIMIT 40),
    chat AS (${hits} AND rowid < 0 ORDER BY rowid ASC LIMIT 40)
    SELECT * FROM messages UNION ALL SELECT * FROM chat ORDER BY at DESC LIMIT 40`);
  return results.map((hit) => ({ ...hit, snippet: excerpt(hit.snippet, matches) }));
}
