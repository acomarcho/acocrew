import type { Command } from '@acocrew/shared';

export const codexCommandSuggestions: Command[] = [
  {
    name: 'compact',
    description: 'Summarize the conversation to free up context',
    hint: '',
    skill: false,
    trigger: '/',
  },
  {
    name: 'review',
    description: 'Review uncommitted changes or compare against a base branch',
    hint: '[base branch]',
    skill: false,
    trigger: '/',
  },
];

export type CodexCommand =
  | { kind: 'compact' }
  | { kind: 'review'; target: { type: 'uncommittedChanges' } | { type: 'baseBranch'; branch: string } };

export function parseCodexCommand(text: string): CodexCommand | null {
  const [command, ...args] = text.trim().split(/\s+/u);
  if (command.toLowerCase() === '/compact') {
    if (args.length) throw new Error('Use /compact with no arguments.');
    return { kind: 'compact' };
  }
  if (command.toLowerCase() !== '/review') return null;
  const [branch] = args;
  // This is a branch name, not a git option or an arbitrary review prompt.
  if (args.length > 1 || (branch && !/^[a-z0-9_][a-z0-9._/-]*$/iu.test(branch))) {
    throw new Error('Use /review for uncommitted changes, or /review <base-branch>.');
  }
  return { kind: 'review', target: branch ? { type: 'baseBranch', branch } : { type: 'uncommittedChanges' } };
}
