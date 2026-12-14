import type { SearchHit } from '@acocrew/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vite-plus/test';
import { highlight, visibleHits } from './search';

test('search keeps the newest messages in order, dropping threads no longer visible or in another repository', () => {
  const threads = [
    { id: 'a', channelId: 'repo', title: 'New title' },
    { id: 'b', channelId: 'repo', title: 'Build' },
    { id: 'c', channelId: 'elsewhere', title: 'Do not show' },
  ];
  const hits: SearchHit[] = [
    { threadId: 'a', id: '1', at: 4, by: 'claude', snippet: 'Newest' },
    { threadId: 'c', id: '2', at: 3, by: 'user', snippet: 'In another repository' },
    { threadId: 'b', id: '3', at: 2, by: 'codex', snippet: 'Older' },
    { threadId: 'a', id: '4', at: 1, by: 'chat', snippet: 'Oldest' },
  ];
  expect(visibleHits(hits, threads, 'repo')).toEqual([
    { ...hits[0], title: 'New title' },
    { ...hits[2], title: 'Build' },
    { ...hits[3], title: 'New title' },
  ]);
  expect(visibleHits(hits, threads.slice(1), 'repo')).toEqual([{ ...hits[2], title: 'Build' }]);
});

test('snippets mark whole words and the last prefix, preserving accents, code and escaped HTML', () => {
  const mark = highlight('CAFE: foo_ba');
  const html = renderToStaticMarkup(<>{mark('…cafeteria Café foo_BAR <script>…')}</>);
  expect(html.replaceAll(/<mark [^>]*>/g, '<mark>')).toBe(
    '…cafeteria <mark>Café</mark> <mark>foo</mark>_<mark>BAR</mark> &lt;script&gt;…',
  );
});
