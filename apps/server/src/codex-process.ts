import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const CODEX_DEFAULT_MODEL = 'codex-default';

// Relative and empty PATH entries would resolve inside a thread's checkout.
const codexPath = () => (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);

export async function findCodex() {
  for (const dir of codexPath()) {
    const binary = join(dir, 'codex');
    const entry = await stat(binary).catch(() => null);
    if (
      entry?.isFile() &&
      (await access(binary, constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      return binary;
  }
}

// Provider credentials belong to App Server, not to model-run shells. Local hooks and MCP tools
// bypass acocrew's approval flow, so keep them off without overriding login, model, or routing.
const shellVars = ['PATH', 'SHELL', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE'];
const toolSettings = {
  web_search: 'disabled',
  'features.apps': false,
  'features.plugins': false,
  'features.hooks': false,
  'features.default_mode_request_user_input': true,
  'features.remote_plugin': false,
  'shell_environment_policy.include_only': shellVars,
};
const toolArgs = Object.entries(toolSettings).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);

export function checkCodexConfig(config: Record<string, unknown>) {
  for (const [key, expected] of Object.entries(toolSettings)) {
    const value = key
      .split('.')
      .reduce<unknown>(
        (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
        config,
      );
    if (JSON.stringify(value) !== JSON.stringify(expected)) {
      throw new Error(`Codex did not apply the required tool setting ${key}; no prompt was sent.`);
    }
  }
}

export function spawnCodex(binary: string, folder: string) {
  // Full access must not cause App Server to trust and load settings from the checkout.
  const trust = `projects={${JSON.stringify(folder)}={trust_level="untrusted"}}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: codexPath().join(delimiter) };
  if (env.CODEX_HOME) env.CODEX_HOME = resolve(env.CODEX_HOME);
  return spawn(binary, ['app-server', '--stdio', '-c', trust, ...toolArgs], {
    cwd: folder,
    env,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
