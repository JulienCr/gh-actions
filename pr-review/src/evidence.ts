/**
 * What the repository says about the findings. **Pure** module: reading and
 * searching are injected.
 *
 * The merge used to sort findings without the code. Out of the 58 bullets it
 * published on eight reports, 30 were doubts, and 13 of those were disproved by
 * opening a file that sat on the runner's disk. It could neither confirm nor
 * drop them, so it published the question.
 *
 * Here, a script opens the file. Each finding gets a number, and the lines
 * around what it cites travel with it to the merge, which tries to DISPROVE it.
 * No call is added: only the merge's input grows.
 */

import type { SearchWords, UsageSite } from './callers';
import { mergeRanges, renderRanges, splitLines, type LineRange } from './excerpts';

export interface Finding {
  /** `F1`, `F2`… across all passes, so that a verdict names one finding. */
  id: string;
  /** « bloquant », « corriger », « suggestion », « doute », or '' when absent. */
  label: string;
  /** The bullet and its continuation lines, « voir » line included. */
  text: string;
}

const BULLET = /^[-*]\s+(?:\*\*)?\[([^\]\n]+)\](?:\*\*)?/;
const SEE = /^\s+(?:[-*]\s+)?voir\s*:/i;

/**
 * Numbers the findings of a pass, continuing from `offset`.
 *
 * A « [rien] » bullet is not a finding: it says what was checked, and the merge
 * needs it as is. A pass that ignored the format yields no finding, and its
 * text goes through untouched.
 */
export function numberFindings(text: string, offset = 0): { text: string; findings: Finding[] } {
  const findings: Finding[] = [];
  let current: Finding | null = null;
  const lines = text.split('\n').map((line) => {
    const label = BULLET.exec(line)?.[1]?.trim().toLowerCase();
    if (label !== undefined) {
      if (label === 'rien') {
        current = null;
        return line;
      }
      current = { id: `F${offset + findings.length + 1}`, label, text: line };
      findings.push(current);
      return line.replace(/^([-*]\s+)/, `$1${current.id} `);
    }
    if (/^(?:#|[-*]\s)/.test(line)) current = null;
    else if (current) current.text += `\n${line}`;
    return line;
  });
  return { text: lines.join('\n'), findings };
}

export interface EvidenceSource {
  /**
   * The tracked file a written path designates, or `null`.
   *
   * Tracked, and nothing else: these paths are written by a model that has just
   * read the PR author's text. `.git/config` holds the job's token.
   */
  resolve: (path: string) => string | null;
  readFile: (path: string) => string | null;
  search: SearchWords;
  isExcluded: (path: string) => boolean;
}

export interface EvidenceOptions extends EvidenceSource {
  findings: readonly Finding[];
  budgetChars: number;
}

export interface Evidence {
  /** The section appended to the merge prompt. Empty: nothing to show. */
  text: string;
  /** Files quoted, so that the comment can link them. */
  paths: string[];
}

/** Lines kept on each side of a citation. */
const PAD = 25;
/** A file cited without a line goes whole under this size. */
const SMALL_FILE_LINES = 150;
const HEAD_LINES = 60;
const MAX_SITES = 12;
const MAX_SITE_CHARS = 160;
const MAX_TARGETS = 6;

/** The costly labels first: they are the ones that must not run out of room. */
const RANK: Record<string, number> = { bloquant: 0, corriger: 1, doute: 2, suggestion: 3 };

interface Target {
  path: string;
  start: number | null;
  end: number | null;
}

const quoted = (text: string): string[] =>
  [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!.trim());

/** `path`, `.dotfile`, `path:12` or `path:12-40`. A space means code, not a path. */
function asTarget(token: string): Target | null {
  const match = /^([^\s:]*[./][^\s:]*?)(?::(\d+)(?:\s*[-–]\s*(\d+))?)?$/.exec(token);
  if (!match) return null;
  const start = match[2] === undefined ? null : Number(match[2]);
  return { path: match[1]!, start, end: match[3] === undefined ? start : Number(match[3]) };
}

/** `config.keys` and `run()` are searched by their last name. */
function asSymbol(token: string): string | null {
  const name = token.replace(/\(.*\)$/, '').split(/[.#]/).pop() ?? '';
  return /^[A-Za-z_$][\w$-]{2,79}$/.test(name) ? name : null;
}

const DEFINES = (name: string) =>
  new RegExp(
    `\\b(?:function\\*?|const|let|var|class|interface|type|enum|def|fn|func|struct|trait|module)\\s+${name.replace(/[$-]/g, '\\$&')}(?![\\w$])`,
  );

/**
 * Reads what each finding cites, and what its « voir » line asks for.
 *
 * Everything that could not be read is listed: a merge that does not know an
 * excerpt is missing takes its absence for an answer.
 */
export function gatherEvidence(options: EvidenceOptions): Evidence {
  const ranked = [...options.findings].sort(
    (a, b) => (RANK[a.label] ?? 1) - (RANK[b.label] ?? 1),
  );

  const files = new Map<string, { lines: string[]; ranges: LineRange[] }>();
  const missing = new Map<string, string>();
  const unserved: string[] = [];
  const symbols = new Map<string, boolean>();
  let used = 0;

  /** Adds a window if it fits. `false`: no room left. */
  const show = (path: string, wanted: (lines: string[]) => LineRange[]): boolean => {
    const known = files.get(path);
    const content = known ? null : options.readFile(path);
    if (!known && content === null) {
      missing.set(path, 'could not be read');
      return true;
    }
    const lines = known?.lines ?? splitLines(content!);
    const before = known ? renderRanges(lines, known.ranges).length : 0;
    const ranges = mergeRanges([...(known?.ranges ?? []), ...wanted(lines)], 5, lines.length);
    if (ranges.length === 0) return true;
    const cost = renderRanges(lines, ranges).length - before;
    if (used + cost > options.budgetChars) return false;
    used += cost;
    files.set(path, { lines, ranges });
    return true;
  };

  for (const finding of ranked) {
    const lines = finding.text.split('\n');
    const seeLines = lines.filter((line) => SEE.test(line));
    const bodyTokens = quoted(lines.filter((line) => !SEE.test(line)).join('\n'));
    const seeTokens = quoted(seeLines.join('\n'));
    let served = true;
    let targets = 0;

    const open = (token: string, asked: boolean): boolean => {
      const target = asTarget(token);
      const path = target && options.resolve(target.path);
      if (!target || !path) return false;
      if (options.isExcluded(path)) {
        missing.set(path, 'excluded from this review');
        return true;
      }
      // A bare path in the body is a mention; only « voir » asks to open it.
      if (target.start === null && !asked) return true;
      if (targets >= MAX_TARGETS) return true;
      targets += 1;
      served =
        show(path, (content) => {
          if (target.start !== null) {
            if (target.start > content.length) {
              missing.set(`${path}:${target.start}`, `the file stops at line ${content.length}`);
              return [];
            }
            return [{ start: target.start - PAD, end: target.end! + PAD }];
          }
          if (content.length <= SMALL_FILE_LINES) return [{ start: 1, end: content.length }];
          return [{ start: 1, end: HEAD_LINES }];
        }) && served;
      return true;
    };

    for (const token of bodyTokens) {
      if (!open(token, false) && asTarget(token)?.start != null) {
        missing.set(token, 'names no tracked file');
      }
    }
    for (const token of seeTokens) {
      if (open(token, true)) continue;
      const name = asSymbol(token);
      if (name) symbols.set(name, true);
      else missing.set(token, 'names no tracked file');
    }
    // A doubt that forgot to say what would settle it: its own words are the
    // best guess, as a listing only, which is cheap.
    if (seeTokens.length === 0 && finding.label === 'doute') {
      const names = bodyTokens
        .filter((token) => /^[A-Za-z_$][\w$]+(?:\(\))?$/.test(token))
        .map(asSymbol)
        .filter((name): name is string => name !== null);
      for (const name of names.slice(0, 2)) if (!symbols.has(name)) symbols.set(name, false);
    }
    if (!served) unserved.push(finding.id);
  }

  const listings: string[] = [];
  if (symbols.size > 0) {
    const sites = options.search([...symbols.keys()]);
    if (sites === null) {
      for (const name of symbols.keys()) missing.set(name, 'the search failed');
    } else {
      for (const [name, asked] of symbols) {
        const word = new RegExp(`(?<![\\w$])${name.replace(/[$]/g, '\\$&')}(?![\\w$])`);
        const mine = sites.filter((site) => !options.isExcluded(site.path) && word.test(site.text));
        if (mine.length === 0) {
          missing.set(name, 'appears in no tracked file, excluded ones aside');
          continue;
        }
        const defines = DEFINES(name);
        const ordered = [...mine].sort(
          (a, b) => Number(defines.test(b.text)) - Number(defines.test(a.text)),
        );
        const listing = renderListing(name, ordered);
        if (used + listing.length > options.budgetChars) {
          missing.set(name, 'found, but no room left to show it');
          continue;
        }
        used += listing.length;
        listings.push(listing);
        const first = ordered[0]!;
        if (asked && defines.test(first.text)) {
          show(first.path, () => [{ start: first.line - 5, end: first.line + PAD }]);
        }
      }
    }
  }
  if (unserved.length > 0) missing.set(unserved.join(', '), 'no room left for their excerpts');

  return {
    text: renderEvidence(files, listings, missing),
    paths: [...files.keys()],
  };
}

function renderListing(name: string, sites: readonly UsageSite[]): string {
  const shown = sites
    .slice(0, MAX_SITES)
    .map((site) => `${site.path}:${site.line}: ${site.text.trim().slice(0, MAX_SITE_CHARS)}`);
  const rest = sites.length - shown.length;
  return (
    `### \`${name}\` across the repository, ${sites.length} line(s)\n\n\`\`\`\n${shown.join('\n')}\n\`\`\`` +
    (rest > 0 ? `\n\n${rest} more line(s) not shown.` : '')
  );
}

function renderEvidence(
  files: ReadonlyMap<string, { lines: string[]; ranges: LineRange[] }>,
  listings: readonly string[],
  missing: ReadonlyMap<string, string>,
): string {
  if (files.size === 0 && listings.length === 0) return '';
  const excerpts = [...files].map(
    ([path, { lines, ranges }]) => `### ${path}\n\n\`\`\`\n${renderRanges(lines, ranges)}\n\`\`\``,
  );
  const gaps =
    missing.size > 0
      ? `\n\n### Not shown\n\n${[...missing].map(([what, why]) => `- \`${what}\`: ${why}.`).join('\n')}`
      : '';
  return `# What the repository says

Read from the repository after this PR's changes, around what the findings cite and what their
« voir » lines ask for. Lines are numbered as in the file.

${[...excerpts, ...listings].join('\n\n')}${gaps}`;
}

/** What the merge concluded, by finding number. */
export interface Triage {
  refuted: string[];
  confirmed: string[];
  unsettled: string[];
}

/** The heading of the section a script reads and nobody posts. */
export const TRIAGE_HEADING = '## Tri';

/**
 * Reads the verdicts the merge writes ahead of its report.
 *
 * Counted rather than trusted: they tell the footer and the stats line how the
 * findings fared, and never decide what gets posted. A merge that skipped the
 * section yields `null`, which must not read as « nothing was refuted ».
 */
export function parseTriage(content: string): Triage | null {
  const start = content.lastIndexOf(TRIAGE_HEADING);
  if (start === -1) return null;
  const triage: Triage = { refuted: [], confirmed: [], unsettled: [] };
  const seen = new Set<string>();
  for (const line of content.slice(start + TRIAGE_HEADING.length).split('\n')) {
    if (line.startsWith('## ')) break;
    const match = /^\s*[-*]?\s*\**\s*(F\d+)\b[\s*:.,]*(réfutée?|confirmée?|non tranchée?)/i.exec(line);
    if (!match || seen.has(match[1]!)) continue;
    seen.add(match[1]!);
    const verdict = match[2]!.toLowerCase();
    if (verdict.startsWith('réfut')) triage.refuted.push(match[1]!);
    else if (verdict.startsWith('confirm')) triage.confirmed.push(match[1]!);
    else triage.unsettled.push(match[1]!);
  }
  return seen.size === 0 ? null : triage;
}
