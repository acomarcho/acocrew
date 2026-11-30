import type { Model } from '@acocrew/shared';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { CODEX_DEFAULT_MODEL, checkCodexConfig, spawnCodex } from './codex-process.ts';

type Json = Record<string, unknown>;
type Skill = { name: string; path: string; description: string };
type Request = (method: string, params: Json) => Promise<Json>;
const obj = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function defaultModel(config: unknown, response: unknown): string | undefined {
  const configured = str(obj(config).model);
  if (configured) return configured;
  const listed = arr(obj(response).data)
    .map(obj)
    .find((model) => model.isDefault === true && str(model.model));
  return str(listed?.model) || undefined;
}

export function enabledSkills(response: unknown, cwd: string): Skill[] {
  const entry = arr(obj(response).data)
    .map(obj)
    .find((entry) => entry.cwd === cwd);
  const skills = new Map<string, Skill>();
  for (const { enabled, name, path, description } of arr(entry?.skills).map(obj)) {
    if (enabled !== true || typeof name !== 'string' || !name.trim() || typeof path !== 'string' || !isAbsolute(path))
      continue;
    if (!skills.has(path)) skills.set(path, { name, path, description: str(description) });
  }
  return [...skills.values()];
}

function defaultAlias(model?: Model, configuredEffort?: string): Model {
  const efforts = model?.efforts ?? [];
  return {
    id: CODEX_DEFAULT_MODEL,
    name: 'Codex default',
    hint: model ? `Uses ${model.name}` : 'Uses the model configured in Codex',
    bigContext: false,
    fast: model?.fast ?? false,
    imageInput: model?.imageInput,
    efforts,
    defaultEffort: configuredEffort && efforts.includes(configuredEffort) ? configuredEffort : model?.defaultEffort,
    window: null,
  };
}

// turn/start compares the requested tier to the exact modern catalog ID, not the legacy speed label.
function readModels(config: Json, data: unknown[]): Model[] {
  const models = new Map<string, Model>();
  for (const model of data.map(obj)) {
    // The App Server model selector uses `model`; `id` is an internal picker ID.
    const id = str(model.model);
    if (!id || id === CODEX_DEFAULT_MODEL || model.hidden === true || models.has(id)) continue;
    const efforts = [
      ...new Set(arr(model.supportedReasoningEfforts).map((option) => str(obj(option).reasoningEffort))),
    ].filter(Boolean);
    const effort = str(model.defaultReasoningEffort);
    models.set(id, {
      id,
      name: str(model.displayName) || id,
      hint: str(model.description),
      bigContext: false,
      fast:
        arr(model.serviceTiers).some((tier) => obj(tier).id === 'priority') &&
        config.model_provider !== 'amazon-bedrock' &&
        obj(config.features).fast_mode !== false,
      imageInput: Array.isArray(model.inputModalities) ? model.inputModalities.includes('image') : undefined,
      efforts,
      defaultEffort: efforts.includes(effort) ? effort : undefined,
      window: null,
    });
  }
  const slug = defaultModel(config, { data });
  return [defaultAlias(slug ? models.get(slug) : undefined, str(config.model_reasoning_effort)), ...models.values()];
}

export async function modelPages(request: Request) {
  const data: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 32; page++) {
    const result = await request('model/list', { includeHidden: false, limit: 100, cursor });
    if (!Array.isArray(result.data)) throw new Error('Codex returned an invalid model list.');
    data.push(...result.data);
    cursor = str(result.nextCursor) || undefined;
    if (!cursor) return data;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw new Error('Codex did not finish listing models.');
}

const TIMEOUT_MS = 5_000;
async function discover<T>(binary: string, cwd: string, load: (request: Request, config: Json) => Promise<T>) {
  const child = spawnCodex(binary, cwd);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let serial = 0;
  let pending: { id: number; resolve: (value: Json) => void; reject: (error: Error) => void } | undefined;
  let failure: Error | undefined;
  let closed = false;
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => {
      closed = true;
      resolve();
    }),
  );
  function fail(error: Error) {
    failure ??= error;
    pending?.reject(failure);
    pending = undefined;
  }
  const send = (message: Json) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request: Request = (method, params) =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const id = ++serial;
      pending = { id, resolve, reject };
      send({ id, method, params });
    });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stderr.on('error', fail).resume();
  lines.on('close', () => fail(new Error('Codex closed its metadata stream.')));
  lines.on('line', (line) => {
    if (failure || !line.trim()) return;
    try {
      const message = obj(JSON.parse(line));
      if (typeof message.method === 'string') {
        // This client only reads metadata and does not accept reverse requests.
        if (message.id != null) send({ id: message.id, error: { code: -32601, message: 'Method not supported.' } });
        return;
      }
      if (!pending || message.id !== pending.id) return;
      const waiter = pending;
      pending = undefined;
      if (message.error != null || !message.result || message.result !== obj(message.result))
        waiter.reject(new Error('Codex could not read metadata.'));
      else waiter.resolve(obj(message.result));
    } catch {
      fail(new Error('Codex returned invalid metadata.'));
    }
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    fail(new Error('Codex timed out reading metadata.'));
  }, TIMEOUT_MS);
  try {
    await request('initialize', {
      clientInfo: { name: 'acocrew', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    send({ method: 'initialized' });
    const config = obj((await request('config/read', { cwd, includeLayers: false })).config);
    checkCodexConfig(config);
    return await load(request, config);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, ms);
        void exited.then(() => {
          clearTimeout(timeout);
          resolve();
        });
      });
    const kill = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    try {
      if (!timedOut) await wait(100);
      if (!closed) {
        kill();
        await wait(500);
      }
    } finally {
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }
}

const CACHE_MS = 30_000;
const RETRY_MS = 2_000;
const SKILL_FOLDERS = 32;
function cache<T>(size: number, fallback: () => T) {
  const entries = new Map<string, { expires: number; result: Promise<T> }>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const existing = entries.get(key);
    if (existing && existing.expires > Date.now()) {
      // Keep recently used entries at the end of the map. In-flight entries cannot be evicted.
      entries.delete(key);
      entries.set(key, existing);
      return existing.result;
    }
    entries.delete(key);
    if (entries.size >= size) {
      const oldest = [...entries].find(([, entry]) => entry.expires !== Infinity);
      if (!oldest) return Promise.resolve(fallback());
      entries.delete(oldest[0]);
    }
    const entry = { expires: Infinity, result: Promise.resolve().then(load) };
    entry.result = entry.result.then(
      (value) => {
        entry.expires = Date.now() + CACHE_MS;
        return value;
      },
      () => {
        entry.expires = Date.now() + RETRY_MS;
        return fallback();
      },
    );
    entries.set(key, entry);
    return entry.result;
  };
}

export function createCodexCatalog(binary: string, home: string) {
  const models = cache<Model[]>(1, () => [defaultAlias()]);
  const skills = cache<Skill[]>(SKILL_FOLDERS, () => []);
  // First startup can create Codex's local database and install bundled skills. Don't race those writes.
  let booted = false;
  let startup: Promise<boolean> | undefined;
  async function load<T>(cwd: string, read: (request: Request, config: Json) => Promise<T>): Promise<T> {
    if (!booted && startup && !(await startup)) throw new Error('Codex could not initialize metadata.');
    if (booted) return discover(binary, cwd, read);
    let ready!: (success: boolean) => void;
    startup = new Promise((resolve) => {
      ready = resolve;
    });
    try {
      return await discover(binary, cwd, (request, config) => {
        booted = true;
        ready(true);
        return read(request, config);
      });
    } finally {
      startup = undefined;
      ready(false);
    }
  }
  return {
    models: () =>
      models(home, async () => {
        const cwd = await realpath(home);
        return load(cwd, async (request, config) => readModels(config, await modelPages(request)));
      }),
    skills: async (path: string) => {
      const cwd = await realpath(path).catch(() => undefined);
      if (!cwd) return [];
      return skills(cwd, () =>
        load(cwd, async (request) => {
          const response = await request('skills/list', { cwds: [cwd], forceReload: true });
          if (!Array.isArray(response.data)) throw new Error('Codex returned an invalid skill list.');
          return enabledSkills(response, cwd);
        }),
      );
    },
  };
}
