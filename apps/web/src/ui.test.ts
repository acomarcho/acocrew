import { createMemoryHistory } from '@tanstack/react-router';
import { draftOf, editDraft } from './drafts';
import { START, useApp } from './store';
import { MODELS, type Model } from '@acocrew/shared';
import { expect, test, vi } from 'vite-plus/test';
import { agentName, fitSettings, nearestEffort, NEW_THREAD, newThreadSettings, sends, startFromDraft } from './ui';

// A key press in a message box, as the browser reports it.
const press = (key: string, held: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {}) => ({
  key,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  ...held,
});

test('Enter and Shift+Enter start a new line, so a phone keyboard never sends by itself', () => {
  expect(sends(press('Enter'))).toBe(false);
  expect(sends(press('Enter', { shiftKey: true }))).toBe(false);
});

test('Cmd+Enter on a Mac and Ctrl+Enter elsewhere send', () => {
  expect(sends(press('Enter', { metaKey: true }))).toBe(true);
  expect(sends(press('Enter', { ctrlKey: true }))).toBe(true);
});

test('other keys never send, held keys or not', () => {
  for (const key of ['a', 'Tab', 'Escape', ' ']) {
    expect(sends(press(key)), key).toBe(false);
    expect(sends(press(key, { metaKey: true, ctrlKey: true })), key).toBe(false);
  }
});

// The levels some real OpenCode Go models have, as the model proxy lists them.
const DEEPSEEK_PRO = ['high', 'max'];
const KIMI_K3 = ['max'];
const QWEN_MAX = ['low', 'medium', 'xhigh'];

test('switching models keeps the level when the new model has it, and otherwise takes the closest one', () => {
  expect(nearestEffort(DEEPSEEK_PRO, 'max')).toBe('max');
  expect(nearestEffort(DEEPSEEK_PRO, 'low')).toBe('high');
  expect(nearestEffort(DEEPSEEK_PRO, 'medium')).toBe('high');
  expect(nearestEffort(KIMI_K3, 'low')).toBe('max');
  // Between medium and xhigh, high is as far from both. The higher one wins, as in the proxy.
  expect(nearestEffort(QWEN_MAX, 'high')).toBe('xhigh');
  expect(nearestEffort(QWEN_MAX, 'max')).toBe('xhigh');
});

test('a model whose thinking cannot be set keeps whatever level was picked', () => {
  expect(nearestEffort([], 'medium')).toBe('medium');
});

// Two of the models a real Codex listed (see the server's fixtures), its default first.
const CODEX: Model[] = [
  {
    id: 'gpt-6.3-astra',
    name: 'GPT 6.3 Astra',
    hint: 'Default. GPT-6.3 Astra for complex coding and professional work.',
    bigContext: false,
    fast: false,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'medium',
    speeds: [{ id: 'priority', name: 'Fast', hint: '2x speed, increased usage' }],
    window: null,
  },
  {
    id: 'gpt-6.2-sol',
    name: 'GPT 6.2 Sol',
    hint: '',
    bigContext: false,
    fast: false,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'low',
    speeds: [
      { id: 'priority', name: 'Fast', hint: '' },
      { id: 'ultrafast', name: 'Ultrafast', hint: '' },
    ],
    window: null,
  },
];

test('a new Codex thread starts on Codex’s default model and its effort, apart from what Claude had picked', () => {
  const draft = {
    text: 'hello',
    images: ['cat.png'],
    files: ['notes.txt'],
    settings: { fast: true, model: 'proxy-gpt', effort: 'max' },
  };
  const codex = { ...draft, agent: 'codex' as const };
  expect(newThreadSettings(draft, CODEX)).toEqual({ ...NEW_THREAD, ...draft.settings });
  expect(newThreadSettings(codex, CODEX)).toEqual({
    model: 'gpt-6.3-astra',
    effort: 'medium',
    serviceTier: null,
    access: 'full',
    context: '200k',
    fast: false,
  });
  const picked = { model: 'gpt-6.2-sol', effort: 'ultra', serviceTier: 'ultrafast', access: 'ask' } as const;
  expect(newThreadSettings({ ...codex, codexSettings: picked }, CODEX)).toMatchObject(picked);
  // Only the model picked: the thread starts at that model's own effort.
  expect(newThreadSettings({ ...codex, codexSettings: { model: 'gpt-6.2-sol' } }, CODEX).effort).toBe('low');
  // A model Codex no longer lists falls back to the default.
  expect(newThreadSettings({ ...codex, codexSettings: { model: 'retired' } }, CODEX).model).toBe('gpt-6.3-astra');
  expect(agentName('codex')).toBe('Codex');
  expect(agentName('claude')).toBe('Claude');
});

test('what is sent fits the model: a speed it lacks runs at standard, a level it lacks as the closest one', () => {
  // Picked on GPT 6.2 Sol; then the thread moved to GPT 6.3 Astra, which has no Ultrafast.
  const picked = {
    model: 'gpt-6.3-astra',
    effort: 'ultra',
    serviceTier: 'ultrafast',
    access: 'ask',
    context: '200k',
    fast: false,
  } as const;
  expect(fitSettings(picked, CODEX[0])).toMatchObject({ effort: 'ultra', serviceTier: null });
  expect(fitSettings({ ...picked, serviceTier: 'priority' }, CODEX[0]).serviceTier).toBe('priority');
  // GPT-5.5 stops at Extra high.
  const legacy = { ...CODEX[0], id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] };
  expect(fitSettings({ ...picked, model: 'gpt-5.5' }, legacy).effort).toBe('xhigh');
  // Claude's models have no speeds, so none is sent for one.
  expect(fitSettings({ ...NEW_THREAD, serviceTier: 'priority' }, MODELS[0]).serviceTier).toBeNull();
  // A model the browser has not heard of keeps what the thread had: the server knows better.
  expect(fitSettings({ ...picked, serviceTier: 'priority' }, undefined)).toMatchObject({ serviceTier: 'priority' });
});

test.each(['stay', 'switch threads', 'switch tabs', 'failure'])('slow thread setup when I %s', async (action) => {
  const history = createMemoryHistory({ initialEntries: ['/c/shop/new/notes'] });
  const page = new EventTarget();
  let finish!: (response: Response) => void;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('document', page);
  const body = {
    ...NEW_THREAD,
    channelId: 'shop',
    visibility: 'private' as const,
    text: 'make notes',
    images: [],
    files: [],
    from: 'origin/main',
  };
  try {
    editDraft('notes', body);
    const start = startFromDraft(history, 'notes', body);
    expect(useApp.getState().setups.notes).toHaveProperty('startedAt');
    if (action === 'switch threads') {
      history.push('/c/shop/t/old');
      history.back();
      await startFromDraft(history, 'notes', body);
    }
    if (action === 'switch tabs') page.dispatchEvent(new Event('visibilitychange'));
    if (action === 'failure') {
      finish(Response.json({ error: 'Git failed' }, { status: 500 }));
      expect(await start).toBeUndefined();
      expect(useApp.getState().setups.notes).toEqual({ error: 'Git failed' });
      expect(draftOf('notes').text).toBe(body.text);
    } else {
      finish(Response.json({ ...body, id: 'new' }));
      expect((await start)?.id).toBe(action === 'stay' ? 'new' : undefined);
      expect(useApp.getState().threads.map((thread) => thread.id)).toContain('new');
      expect(useApp.getState().setups.notes).toBeUndefined();
      expect(draftOf('notes').text).toBe('');
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    useApp.setState(START);
    vi.unstubAllGlobals();
  }
});
