import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

// Where agents can read attached files. When we make the folder, we tell Git to ignore its contents.
export const ATTACHED = '.attachments';

function keepExistingFile(path: string, create: () => void) {
  try {
    create();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error(`Cannot stage attachments: unsafe file at ${path}`);
  }
}

function requireIgnoredPaths(folder: string, paths: string[]) {
  if (!paths.length) return;
  // Keep Git's index check enabled: a tracked file is not ignored, even under a wildcard rule.
  const result = spawnSync('git', ['-C', folder, 'check-ignore', '-z', '--stdin'], {
    input: `${paths.join('\0')}\0`,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) throw result.error;
  // Plain folders are supported too. Other Git errors must not let private files through.
  if (result.status === 128 && result.stderr.startsWith('fatal: not a git repository (or ')) return;
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`Cannot verify Git ignores attachments: ${result.stderr.trim() || result.signal}`);
  }
  const ignored = new Set(result.stdout.split('\0'));
  const exposed = paths.find((path) => !ignored.has(path));
  if (exposed) throw new Error(`Cannot stage attachments: ${exposed} is not ignored by Git`);
}

// Files people attach to messages (anything that is not an image), kept in one folder. The id is the file name:
// a random UUID, a dash, and the name the file had, with anything that could point at another folder replaced.
export function openFiles(dir: string) {
  mkdirSync(dir, { recursive: true });
  return {
    save(name: string, bytes: Uint8Array) {
      // A file name can be 255 bytes. 50 characters of up to 4 bytes each leave room for the UUID.
      const kept = [...name.replace(/[/\\\p{Cc}]/gu, '_')].slice(-50).join('');
      const id = `${randomUUID()}-${kept || 'file'}`;
      writeFileSync(join(dir, id), bytes);
      return id;
    },
    // Whether the id is a file in the folder.
    has(id: unknown) {
      return (
        typeof id === 'string' && basename(id) === id && existsSync(join(dir, id)) && statSync(join(dir, id)).isFile()
      );
    },
    // Copies files into `folder`, where the agent can open them, and gives back paths relative to `folder`.
    copyTo(folder: string, ids: string[]) {
      const target = join(folder, ATTACHED);
      try {
        mkdirSync(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (!lstatSync(target).isDirectory()) throw new Error(`Cannot stage attachments: unsafe folder at ${target}`);
      }
      // Exclusive creation leaves existing checkout files alone, and a resend can reuse a regular copy.
      const ignore = join(target, '.gitignore');
      keepExistingFile(ignore, () => writeFileSync(ignore, '*\n', { flag: 'wx' }));
      const paths = ids.map((id) => `${ATTACHED}/${id}`);
      requireIgnoredPaths(folder, paths);
      for (const id of ids) {
        const destination = join(target, id);
        keepExistingFile(destination, () => copyFileSync(join(dir, id), destination, constants.COPYFILE_EXCL));
      }
      return paths;
    },
  };
}

export type Files = ReturnType<typeof openFiles>;
