/**
 * What a file declares, and which of it a diff touches. **Pure** module.
 *
 * Regexes on Prettier-shaped JavaScript and TypeScript, not a parser: a parser
 * would be the first runtime dependency of a bundle that promises none. The
 * contract that makes it acceptable is the same as in `imports.ts`: **what is
 * not recognised degrades to the previous behaviour**, it never hides code
 * without saying so.
 */

import type { LineRange } from './excerpts';

/** Files these regexes can read. Anything else is left whole. */
const SCRIPT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i;

export const isScript = (path: string): boolean => SCRIPT.test(path);

const TOP_LEVEL =
  /^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const\s+enum|const|let|var|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/;

/** `export { a, b as c }`, without a `from`: the names are declared right here. */
const EXPORT_LIST = /^export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/gm;

/** A line that opens a new top-level statement, hence closes the previous one. */
const NEXT_STATEMENT =
  /^(?:export|import|declare|abstract|async|function|const|let|var|class|interface|type|enum|namespace|\/\*|\/\/|@)/;

export interface Declaration {
  name: string;
  exported: boolean;
  /** First line, leading comment included. 1-indexed, like every range here. */
  start: number;
  /** The line that carries the name. */
  line: number;
  end: number;
}

/**
 * Where a top-level statement ends.
 *
 * A closing bracket in column one ends it, unless the line opens something
 * again: `): string {` closes a parameter list and starts a body.
 */
function endOf(lines: readonly string[], from: number): number {
  if (/;\s*$/.test(lines[from]!)) return from;
  for (let index = from + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^[)}\]]/.test(line) && !/[{([]\s*$|=>\s*$/.test(line)) return index;
    if (NEXT_STATEMENT.test(line)) {
      let last = index - 1;
      while (last > from && lines[last]!.trim() === '') last -= 1;
      return last;
    }
  }
  return lines.length - 1;
}

/** The top-level declarations of a script, in file order. */
export function declarations(content: string): Declaration[] {
  const lines = content.split('\n');
  const listed = new Set<string>();
  for (const match of content.matchAll(EXPORT_LIST)) {
    for (const entry of match[1]!.split(',')) {
      const name = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim();
      if (name) listed.add(name);
    }
  }

  const found: Declaration[] = [];
  lines.forEach((text, index) => {
    const match = TOP_LEVEL.exec(text);
    if (!match) return;
    let start = index;
    while (start > 0 && /^(?:\s\*|\/\*|\/\/|@)/.test(lines[start - 1]!)) start -= 1;
    const name = match[2]!;
    found.push({
      name,
      exported: match[1] !== undefined || listed.has(name),
      start: start + 1,
      line: index + 1,
      end: endOf(lines, index) + 1,
    });
  });
  return found;
}

/**
 * The lines a diff really changed, on the new side.
 *
 * Not `changedRanges`, which reads the `@@` headers: those carry three lines of
 * context on each side, enough to blame a neighbouring function for a change it
 * did not get. A deletion is anchored to the line that took its place.
 */
export function changedLines(chunkBody: string): number[] {
  const touched = new Set<number>();
  let cursor = 0;
  let inHunk = false;
  for (const line of chunkBody.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      cursor = Number(header[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      touched.add(cursor);
      cursor += 1;
    } else if (line.startsWith('-')) touched.add(Math.max(1, cursor));
    else if (line.startsWith(' ')) cursor += 1;
  }
  return [...touched].sort((a, b) => a - b);
}

/**
 * The exported names this diff changes, removed ones included.
 *
 * A body-only change counts: a caller survives a new signature or fails to
 * compile, but it silently inherits a new return value.
 */
export function changedExports(content: string, chunkBody: string): string[] {
  const touched = changedLines(chunkBody);
  const declared = declarations(content);
  const names = new Set(
    declared
      .filter((entry) => entry.exported)
      .filter((entry) => touched.some((line) => line >= entry.line && line <= entry.end))
      .map((entry) => entry.name),
  );

  const still = new Set(declared.map((entry) => entry.name));
  for (const line of chunkBody.split('\n')) {
    if (!line.startsWith('-') || line.startsWith('---')) continue;
    const match = TOP_LEVEL.exec(line.slice(1));
    if (match?.[1] !== undefined && !still.has(match[2]!)) names.add(match[2]!);
  }
  return [...names];
}

/** Past this, a declaration is a module of its own: its head says what it is. */
const MAX_DECLARATION_LINES = 80;

/**
 * The exported declarations of an imported file that `text` names.
 *
 * `null` when the file cannot be read this way (not a script, a barrel, a
 * CommonJS module): the caller then keeps it whole rather than guess. An empty
 * list means the opposite, that the file is understood and nothing in it is
 * named by the diff.
 */
export function usedDeclarations(path: string, content: string, text: string): LineRange[] | null {
  if (!isScript(path)) return null;
  const exported = declarations(content).filter((entry) => entry.exported);
  if (exported.length === 0) return null;
  return exported
    .filter((entry) => mentions(text, entry.name))
    .map((entry) => ({
      start: entry.start,
      end: Math.min(entry.end, entry.line + MAX_DECLARATION_LINES - 1),
    }));
}

/** Whole-word search that accepts `$` in a name, which `\b` does not. */
export function mentions(text: string, name: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(name, from);
    if (at === -1) return false;
    const before = text[at - 1] ?? ' ';
    const after = text[at + name.length] ?? ' ';
    if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) return true;
    from = at + name.length;
  }
}

const IMPORT_LINE =
  /^(?:import\b|from\s+\S+\s+import\b|\}\s*from\b|export\s+(?:\*|\{[^}]*\})\s*from\b|use\s|using\s|#include\b|(?:const|let|var)\s.*\brequire\()/;

/** An import block longer than this is not a head any more. */
const MAX_IMPORT_LINES = 200;

/**
 * The last line of the import block, or 0 when there is none.
 *
 * A fixed head cut `describeCall` out of a forty-line window while its import
 * sat on line 82, and the review reported a possible missing import.
 */
export function importBlockEnd(lines: readonly string[]): number {
  let last = 0;
  for (let index = 0; index < Math.min(lines.length, MAX_IMPORT_LINES); index += 1) {
    if (IMPORT_LINE.test(lines[index]!)) last = index + 1;
  }
  return last;
}
