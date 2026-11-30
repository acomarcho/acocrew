import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { ATTACHED, openFiles } from './files.ts';

const notes = readFileSync(new URL('./fixtures/notes.zip', import.meta.url));

function fixture() {
  const root = mkdtempSync(join(homedir(), '.acocrew-files-test-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'checkout');
  mkdirSync(cwd);
  const files = openFiles(join(root, 'uploads'));
  const id = files.save('stock report.zip', notes);
  const stage = join(cwd, ATTACHED);
  return {
    root,
    id,
    stage,
    save: files.save,
    copy: (ids = [id]) => files.copyTo(cwd, ids),
    git: (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }),
  };
}

test('stages an uploaded file and reuses it on resend without overwriting regular checkout files', () => {
  const { id, stage, copy } = fixture();
  const destination = join(stage, id);
  const ignore = join(stage, '.gitignore');

  expect(copy()).toEqual([`${ATTACHED}/${id}`]);
  expect(readFileSync(destination)).toEqual(notes);
  expect(readFileSync(ignore, 'utf8')).toBe('*\n');

  writeFileSync(destination, 'edited working copy');
  writeFileSync(ignore, '*\n# custom rule\n');
  expect(copy()).toEqual([`${ATTACHED}/${id}`]);
  expect(readFileSync(destination, 'utf8')).toBe('edited working copy');
  expect(readFileSync(ignore, 'utf8')).toBe('*\n# custom rule\n');
});

test('refuses a batch with an unignored attachment without changing the existing ignore file', () => {
  const { id, stage, save, copy, git } = fixture();
  git('init', '-q');
  mkdirSync(stage);
  const ignore = join(stage, '.gitignore');
  const visible = save('visible.zip', notes);
  const rules = '*\n!*visible.zip\n';
  writeFileSync(ignore, rules);

  expect(() => copy([id, visible])).toThrow('not ignored by Git');
  expect(readdirSync(stage)).toEqual(['.gitignore']);
  expect(readFileSync(ignore, 'utf8')).toBe(rules);
  expect(copy()).toEqual([`${ATTACHED}/${id}`]);
  expect(readFileSync(join(stage, id))).toEqual(notes);
  expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');
});

test('refuses to copy private bytes to an already tracked path even under a wildcard rule', () => {
  const { id, stage, copy, git } = fixture();
  git('init', '-q');
  mkdirSync(stage);
  const ignore = join(stage, '.gitignore');
  const destination = join(stage, id);
  writeFileSync(ignore, '*\n');
  writeFileSync(destination, 'indexed content');
  git('add', '-f', '--', `${ATTACHED}/${id}`);
  rmSync(destination);

  expect(copy).toThrow('not ignored by Git');
  expect(existsSync(destination)).toBe(false);
  expect(readFileSync(ignore, 'utf8')).toBe('*\n');
});

test.each(['existing', 'missing'])('refuses an attachment directory linked to a %s folder', (state) => {
  const { root, stage, copy } = fixture();
  const outside = join(root, 'outside');
  if (state === 'existing') mkdirSync(outside);
  symlinkSync(outside, stage, 'dir');

  expect(copy).toThrow('unsafe folder');
  if (state === 'existing') expect(readdirSync(outside)).toEqual([]);
  else expect(existsSync(outside)).toBe(false);
});

test.each([
  ['.gitignore', 'symlink'],
  ['attachment', 'symlink'],
  ['.gitignore', 'dangling symlink'],
  ['attachment', 'dangling symlink'],
  ['.gitignore', 'hard link'],
  ['attachment', 'hard link'],
])('refuses a %s that is a %s', (name, kind) => {
  const { root, id, stage, copy } = fixture();
  const outside = join(root, 'outside.txt');
  const path = join(stage, name === 'attachment' ? id : name);
  mkdirSync(stage);
  if (kind !== 'dangling symlink') writeFileSync(outside, 'must stay untouched');
  if (kind === 'hard link') linkSync(outside, path);
  else symlinkSync(outside, path);

  expect(copy).toThrow('unsafe file');
  if (kind === 'dangling symlink') expect(existsSync(outside)).toBe(false);
  else expect(readFileSync(outside, 'utf8')).toBe('must stay untouched');
});
