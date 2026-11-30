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
      for (const id of ids) {
        const destination = join(target, id);
        keepExistingFile(destination, () => copyFileSync(join(dir, id), destination, constants.COPYFILE_EXCL));
      }
      return ids.map((id) => `${ATTACHED}/${id}`);
    },
  };
}

export type Files = ReturnType<typeof openFiles>;
