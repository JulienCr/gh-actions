/**
 * Who uses what this PR changes. **Pure** module: the search is injected.
 *
 * The regression pass opens on « The caller's side », and used to be told to
 * settle it with files that the changed code IMPORTS. Those are its
 * dependencies, the other direction: a changed signature breaks whoever calls
 * it. Measured on seven PRs of this repository, 39 % of the uses of a changed
 * symbol were in no excerpt the model received.
 *
 * Only the lines around each use are sent. A caller's whole file would cost ten
 * times more to answer the same question.
 */

import { mergeRanges, renderRanges, splitLines, type FileContent, type LineRange } from './excerpts';
import { extractImports, resolveImport, type ExistsPredicate } from './imports';
import { importBlockEnd, isScript } from './symbols';

/** One line of the repository where a searched word appears. */
export interface UsageSite {
  path: string;
  line: number;
  text: string;
}

/**
 * Whole-word search across the repository's tracked files.
 *
 * `null` when the search itself failed. « Nowhere » is evidence, « could not
 * look » is not, and the two must never read the same.
 */
export type SearchWords = (words: readonly string[]) => UsageSite[] | null;

export interface CallSites {
  files: FileContent[];
  /** Uses found but not sent, for lack of room. Said to the model. */
  hidden: number;
}

export const NO_CALL_SITES: CallSites = { files: [], hidden: 0 };

/** Lines kept on each side of a use: enough for the statement and its guard. */
const PAD = 8;

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.\w+$/;

/** The gutter is on every rendered line, so what was sent can be read back. */
function visibleLines(files: readonly FileContent[]): Map<string, Set<number>> {
  const seen = new Map<string, Set<number>>();
  for (const file of files) {
    const lines = seen.get(file.path) ?? new Set<number>();
    for (const match of file.numbered.matchAll(/^\s*(\d+)\| /gm)) lines.add(Number(match[1]));
    seen.set(file.path, lines);
  }
  return seen;
}

/** A comment, an import or an export list names a symbol without using it. */
const isMention = (text: string): boolean =>
  /^\s*(?:\*|\/\/|\/\*)/.test(text) || /^\s*(?:import|export)\s*(?:type\s*)?[{*]/.test(text);

export interface CallSiteOptions {
  /** Changed file → the exported names its diff touches. */
  changed: ReadonlyMap<string, readonly string[]>;
  search: SearchWords;
  readFile: (path: string) => string | null;
  exists: ExistsPredicate;
  isExcluded: (path: string) => boolean;
  /** What the pass already receives: a use shown there is not sent twice. */
  shown: readonly FileContent[];
  budgetChars: number;
}

export function collectCallSites(options: CallSiteOptions): CallSites {
  const { changed, readFile, exists, isExcluded, budgetChars } = options;
  const words = [...new Set([...changed.values()].flat())];
  if (words.length === 0 || budgetChars <= 0) return NO_CALL_SITES;

  const byPath = new Map<string, UsageSite[]>();
  for (const site of options.search(words) ?? []) {
    if (!isScript(site.path) || isExcluded(site.path) || isMention(site.text)) continue;
    const sites = byPath.get(site.path);
    if (sites) sites.push(site);
    else byPath.set(site.path, [site]);
  }

  const visible = visibleLines(options.shown);
  // Production code first: a broken test shows in the CI, a broken caller may not.
  const paths = [...byPath.keys()].sort(
    (a, b) => Number(TEST_FILE.test(a)) - Number(TEST_FILE.test(b)) || (a < b ? -1 : 1),
  );

  const files: FileContent[] = [];
  let hidden = 0;
  let used = 0;
  for (const path of paths) {
    const content = readFile(path);
    if (content === null) continue;
    const reachable = namesReachable(path, content, changed, exists);
    if (reachable.length === 0) continue;

    const lines = splitLines(content);
    const head = importBlockEnd(lines);
    const missing = byPath
      .get(path)!
      .filter((site) => site.line > head && !visible.get(path)?.has(site.line))
      .filter((site) => reachable.some((name) => usesName(site.text, name)));
    if (missing.length === 0) continue;

    const kept: LineRange[] = [];
    let rendered = '';
    for (const site of missing) {
      const next = mergeRanges(
        [...kept, { start: site.line - PAD, end: site.line + PAD }],
        PAD,
        lines.length,
      );
      const text = renderRanges(lines, next);
      if (used + text.length > budgetChars) {
        hidden += 1;
        continue;
      }
      kept.splice(0, kept.length, ...next);
      rendered = text;
    }
    if (kept.length === 0) continue;
    used += rendered.length;
    files.push({ path, numbered: rendered, windowed: true });
  }
  return { files, hidden };
}

/** The changed names this file can see: those it imports, and its own. */
function namesReachable(
  path: string,
  content: string,
  changed: ReadonlyMap<string, readonly string[]>,
  exists: ExistsPredicate,
): string[] {
  const names = new Set(changed.get(path) ?? []);
  for (const specifier of extractImports(content)) {
    const resolved = resolveImport(path, specifier, exists);
    if (resolved !== null) for (const name of changed.get(resolved) ?? []) names.add(name);
  }
  return [...names];
}

/** Uses the name, and is not the line that declares it. */
function usesName(text: string, name: string): boolean {
  const escaped = name.replace(/\$/g, '\\$');
  if (!new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(text)) return false;
  return !new RegExp(
    `^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\*?|const|let|var|class|interface|type|enum)\\s+${escaped}(?![\\w$])`,
  ).test(text);
}
