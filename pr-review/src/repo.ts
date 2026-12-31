/**
 * The checkout, read and searched. The only module that opens a path chosen by
 * someone else.
 *
 * Two kinds of path reach it: those of the PR and its imports, and those a
 * model writes in a finding. Neither is trusted. A symbolic link committed in
 * the PR, or a « voir : `.git/config` » the author's text talked the model into,
 * would otherwise send the job's token to a provider and then to a comment.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import type { SearchWords, UsageSite } from './callers';
import { runSync } from './exec';
import { normalizePath } from './imports';

export interface Repo {
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
  /** Every tracked file, or an empty list outside a git repository. */
  tracked: readonly string[];
  /** The tracked file a written path designates. See `resolveTracked`. */
  resolve: (path: string) => string | null;
  search: SearchWords;
}

/**
 * Finds the tracked file a model means.
 *
 * Exact first, then by unique suffix: a finding often says `http.ts:205` for a
 * file it was given as `pr-review/src/llm/http.ts`. Two candidates is no
 * answer: showing the wrong file would disprove a finding that is right.
 */
export function resolveTracked(path: string, tracked: readonly string[]): string | null {
  const normalized = normalizePath(path);
  if (normalized === null) return null;
  if (tracked.includes(normalized)) return normalized;
  const matches = tracked.filter((candidate) => candidate.endsWith(`/${normalized}`));
  return matches.length === 1 ? matches[0]! : null;
}

/** Parses `git grep -n -z`: `path NUL line NUL text`. */
export function parseGrep(stdout: string): UsageSite[] {
  const sites: UsageSite[] = [];
  for (const row of stdout.split('\n')) {
    const [path, line, ...text] = row.split('\0');
    if (!path || !line || text.length === 0) continue;
    sites.push({ path, line: Number(line), text: text.join('\0') });
  }
  return sites;
}

export function openRepo(root: string): Repo {
  let base = root;
  try {
    base = realpathSync(root);
  } catch {
    // Every read below will fail the same way, and be reported as absent.
  }

  const inside = (path: string): string | null => {
    try {
      const real = realpathSync(join(root, path));
      if (!real.startsWith(base + sep) || real.startsWith(join(base, '.git') + sep)) return null;
      return real;
    } catch {
      return null;
    }
  };

  let tracked: string[] = [];
  try {
    tracked = runSync('git', ['-C', root, 'ls-files', '-z']).split('\0').filter(Boolean);
  } catch {
    // Not a git checkout: findings go to the merge without excerpts, as before.
  }

  return {
    readFile: (path) => {
      const real = inside(path);
      if (real === null) return null;
      try {
        return readFileSync(real, 'utf-8');
      } catch {
        return null;
      }
    },
    // A directory is not a file: without this, `./components` would resolve to
    // the directory itself and miss its `index.ts`.
    exists: (path) => {
      const real = inside(path);
      return real !== null && (statSync(real, { throwIfNoEntry: false })?.isFile() ?? false);
    },
    tracked,
    resolve: (path) => resolveTracked(path, tracked),
    search: (words) => {
      if (words.length === 0) return [];
      if (tracked.length === 0) return null;
      try {
        const patterns = words.flatMap((word) => ['-e', word]);
        return parseGrep(
          runSync('git', ['-C', root, 'grep', '-n', '-z', '-I', '-w', '-F', '--no-color', ...patterns, '--']),
        );
      } catch (error) {
        // Status 1 is git's way of saying « no match ».
        return (error as { status?: number }).status === 1 ? [] : null;
      }
    },
  };
}
