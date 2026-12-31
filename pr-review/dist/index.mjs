#!/usr/bin/env node

// pr-review/src/index.ts
import { readFileSync as readFileSync2 } from "node:fs";
import { join as join2 } from "node:path";

// pr-review/src/excerpts.ts
function splitLines(content) {
  const lines = content.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
var gutter = (line, width) => `${String(line).padStart(width, " ")}| `;
function numberLines(content) {
  const lines = splitLines(content);
  const width = String(lines.length).length;
  return lines.map((line, index) => `${gutter(index + 1, width)}${line}`).join("\n");
}
function mergeRanges(ranges, joinGap, lastLine) {
  const clamped = ranges.map((range) => ({ start: Math.max(1, range.start), end: Math.min(lastLine, range.end) })).filter((range) => range.start <= range.end).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of clamped) {
    const last = merged[merged.length - 1];
    if (last && range.start - last.end - 1 <= joinGap) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}
var gap = (from, to) => `==== lines ${from}-${to} of this file were NOT given to you (${to - from + 1} lines) ====`;
function renderRanges(lines, ranges) {
  const width = String(lines.length).length;
  const out = [];
  let cursor = 1;
  for (const range of ranges) {
    if (range.start > cursor) out.push(gap(cursor, range.start - 1));
    for (let line = range.start; line <= range.end; line += 1) {
      out.push(`${gutter(line, width)}${lines[line - 1]}`);
    }
    cursor = range.end + 1;
  }
  if (cursor <= lines.length) out.push(gap(cursor, lines.length));
  return out.join("\n");
}

// pr-review/src/imports.ts
var EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"];
var ALIAS_BASES = ["src/", "", "app/"];
var PATTERNS = [
  // import x from 'y' ; export { a } from 'y' ; export * from 'y'
  /\bfrom\s*['"]([^'"\n]+)['"]/g,
  // import 'y' (effet de bord : feuille de style, polyfill)
  /\bimport\s+['"]([^'"\n]+)['"]/g,
  // import('y'), et import('y', { with: { type: 'json' } }) : la parenthèse
  // fermante n'est pas exigée, sans quoi un import à attributs serait raté et
  // le fichier ne serait jamais joint.
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]/g,
  // require('y')
  /\brequire\s*\(\s*['"]([^'"\n]+)['"]/g
];
function isInternal(specifier) {
  return specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("@/");
}
function extractImports(content) {
  const found = /* @__PURE__ */ new Map();
  for (const pattern of PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const specifier = match[1];
      if (!specifier || !isInternal(specifier) || found.has(specifier)) continue;
      found.set(specifier, match.index);
    }
  }
  return [...found].sort((a, b) => a[1] - b[1]).map(([specifier]) => specifier);
}
function normalizePath(path) {
  const segments = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") {
      segments.push(segment);
      continue;
    }
    if (segments.length === 0) return null;
    segments.pop();
  }
  return segments.length > 0 ? segments.join("/") : null;
}
function dirOf(path) {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
}
function candidates(base) {
  const list = [base];
  const jsToTs = /\.(js|jsx|mjs|cjs)$/.exec(base);
  if (jsToTs) {
    const stem = base.slice(0, -jsToTs[0].length);
    list.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const extension of EXTENSIONS) list.push(`${base}${extension}`);
  for (const extension of EXTENSIONS) list.push(`${base}/index${extension}`);
  return list;
}
function resolveImport(fromPath, specifier, exists) {
  const bases = [];
  if (specifier.startsWith("@/")) {
    const rest = specifier.slice("@/".length);
    for (const base of ALIAS_BASES) bases.push(`${base}${rest}`);
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    bases.push(`${dirOf(fromPath)}/${specifier}`);
  } else {
    return null;
  }
  for (const base of bases) {
    const normalized = normalizePath(base);
    if (normalized === null) continue;
    for (const candidate of candidates(normalized)) {
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}
function collectImports(sources2, options) {
  const seen = new Set(sources2.map((source) => source.path));
  const collected = [];
  for (const source of sources2) {
    for (const specifier of extractImports(source.content)) {
      const resolved = resolveImport(source.path, specifier, options.exists);
      if (resolved === null || seen.has(resolved)) continue;
      seen.add(resolved);
      if (options.isExcluded(resolved)) continue;
      collected.push(resolved);
    }
  }
  return collected;
}

// pr-review/src/symbols.ts
var SCRIPT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i;
var isScript = (path) => SCRIPT.test(path);
var TOP_LEVEL = /^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const\s+enum|const|let|var|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/;
var EXPORT_LIST = /^export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/gm;
var NEXT_STATEMENT = /^(?:export|import|declare|abstract|async|function|const|let|var|class|interface|type|enum|namespace|\/\*|\/\/|@)/;
function endOf(lines, from) {
  if (/;\s*$/.test(lines[from])) return from;
  for (let index = from + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^[)}\]]/.test(line) && !/[{([]\s*$|=>\s*$/.test(line)) return index;
    if (NEXT_STATEMENT.test(line)) {
      let last = index - 1;
      while (last > from && lines[last].trim() === "") last -= 1;
      return last;
    }
  }
  return lines.length - 1;
}
function declarations(content) {
  const lines = content.split("\n");
  const listed = /* @__PURE__ */ new Set();
  for (const match of content.matchAll(EXPORT_LIST)) {
    for (const entry of match[1].split(",")) {
      const name = entry.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
      if (name) listed.add(name);
    }
  }
  const found = [];
  lines.forEach((text, index) => {
    const match = TOP_LEVEL.exec(text);
    if (!match) return;
    let start = index;
    while (start > 0 && /^(?:\s\*|\/\*|\/\/|@)/.test(lines[start - 1])) start -= 1;
    const name = match[2];
    found.push({
      name,
      exported: match[1] !== void 0 || listed.has(name),
      start: start + 1,
      line: index + 1,
      end: endOf(lines, index) + 1
    });
  });
  return found;
}
function changedLines(chunkBody) {
  const touched = /* @__PURE__ */ new Set();
  let cursor = 0;
  let inHunk = false;
  for (const line of chunkBody.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      cursor = Number(header[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      touched.add(cursor);
      cursor += 1;
    } else if (line.startsWith("-")) touched.add(Math.max(1, cursor));
    else if (line.startsWith(" ")) cursor += 1;
  }
  return [...touched].sort((a, b) => a - b);
}
function changedExports(content, chunkBody) {
  const touched = changedLines(chunkBody);
  const declared = declarations(content);
  const names = new Set(
    declared.filter((entry) => entry.exported).filter((entry) => touched.some((line) => line >= entry.line && line <= entry.end)).map((entry) => entry.name)
  );
  const still = new Set(declared.map((entry) => entry.name));
  for (const line of chunkBody.split("\n")) {
    if (!line.startsWith("-") || line.startsWith("---")) continue;
    const match = TOP_LEVEL.exec(line.slice(1));
    if (match?.[1] !== void 0 && !still.has(match[2])) names.add(match[2]);
  }
  return [...names];
}
var MAX_DECLARATION_LINES = 80;
function usedDeclarations(path, content, text) {
  if (!isScript(path)) return null;
  const exported = declarations(content).filter((entry) => entry.exported);
  if (exported.length === 0) return null;
  return exported.filter((entry) => mentions(text, entry.name)).map((entry) => ({
    start: entry.start,
    end: Math.min(entry.end, entry.line + MAX_DECLARATION_LINES - 1)
  }));
}
function mentions(text, name) {
  let from = 0;
  for (; ; ) {
    const at = text.indexOf(name, from);
    if (at === -1) return false;
    const before = text[at - 1] ?? " ";
    const after = text[at + name.length] ?? " ";
    if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) return true;
    from = at + name.length;
  }
}
var IMPORT_LINE = /^(?:import\b|from\s+\S+\s+import\b|\}\s*from\b|export\s+(?:\*|\{[^}]*\})\s*from\b|use\s|using\s|#include\b|(?:const|let|var)\s.*\brequire\()/;
var MAX_IMPORT_LINES = 200;
function importBlockEnd(lines) {
  let last = 0;
  for (let index = 0; index < Math.min(lines.length, MAX_IMPORT_LINES); index += 1) {
    if (IMPORT_LINE.test(lines[index])) last = index + 1;
  }
  return last;
}

// pr-review/src/callers.ts
var NO_CALL_SITES = { files: [], hidden: 0 };
var PAD = 8;
var TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.\w+$/;
function visibleLines(files) {
  const seen = /* @__PURE__ */ new Map();
  for (const file of files) {
    const lines = seen.get(file.path) ?? /* @__PURE__ */ new Set();
    for (const match of file.numbered.matchAll(/^\s*(\d+)\| /gm)) lines.add(Number(match[1]));
    seen.set(file.path, lines);
  }
  return seen;
}
var isMention = (text) => /^\s*(?:\*|\/\/|\/\*)/.test(text) || /^\s*(?:import|export)\s*(?:type\s*)?[{*]/.test(text);
function collectCallSites(options) {
  const { changed, readFile, exists, isExcluded, budgetChars } = options;
  const words = [...new Set([...changed.values()].flat())];
  if (words.length === 0 || budgetChars <= 0) return NO_CALL_SITES;
  const byPath = /* @__PURE__ */ new Map();
  for (const site of options.search(words) ?? []) {
    if (!isScript(site.path) || isExcluded(site.path) || isMention(site.text)) continue;
    const sites = byPath.get(site.path);
    if (sites) sites.push(site);
    else byPath.set(site.path, [site]);
  }
  const visible = visibleLines(options.shown);
  const paths = [...byPath.keys()].sort(
    (a, b) => Number(TEST_FILE.test(a)) - Number(TEST_FILE.test(b)) || (a < b ? -1 : 1)
  );
  const files = [];
  let hidden = 0;
  let used = 0;
  for (const path of paths) {
    const content = readFile(path);
    if (content === null) continue;
    const reachable = namesReachable(path, content, changed, exists);
    if (reachable.length === 0) continue;
    const lines = splitLines(content);
    const head = importBlockEnd(lines);
    const missing = byPath.get(path).filter((site) => site.line > head && !visible.get(path)?.has(site.line)).filter((site) => reachable.some((name) => usesName(site.text, name)));
    if (missing.length === 0) continue;
    const kept = [];
    let rendered = "";
    for (const site of missing) {
      const next = mergeRanges(
        [...kept, { start: site.line - PAD, end: site.line + PAD }],
        PAD,
        lines.length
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
function namesReachable(path, content, changed, exists) {
  const names = new Set(changed.get(path) ?? []);
  for (const specifier of extractImports(content)) {
    const resolved = resolveImport(path, specifier, exists);
    if (resolved !== null) for (const name of changed.get(resolved) ?? []) names.add(name);
  }
  return [...names];
}
function usesName(text, name) {
  const escaped = name.replace(/\$/g, "\\$");
  if (!new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(text)) return false;
  return !new RegExp(
    `^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\*?|const|let|var|class|interface|type|enum)\\s+${escaped}(?![\\w$])`
  ).test(text);
}

// pr-review/src/context.ts
function hasContent(file, isSkipped) {
  return !isSkipped(file.path) && file.status !== "removed";
}
function touchesLines(file) {
  return file.additions + file.deletions > 0 || file.status === "added";
}
function splitDiffByFile(diff) {
  const chunks = [];
  const lines = diff.split("\n");
  let current = null;
  const flush = () => {
    if (!current) return;
    const body = current.join("\n");
    chunks.push({ path: pathOfChunk(current), body });
    current = null;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      current = [line];
      continue;
    }
    if (current) current.push(line);
  }
  flush();
  return chunks;
}
function pathOfChunk(lines) {
  let fromA = "";
  for (const line of lines) {
    if (line.startsWith("+++ b/")) return line.slice("+++ b/".length).trim();
    if (line.startsWith("--- a/") && !fromA) fromA = line.slice("--- a/".length).trim();
    if (line.startsWith("@@")) break;
  }
  if (fromA) return fromA;
  const header = lines[0] ?? "";
  const match = /^diff --git a\/(.+) b\/(.+)$/.exec(header);
  return match?.[2] ?? match?.[1] ?? "";
}
function filterDiff(diff, isSkipped) {
  const chunks = splitDiffByFile(diff);
  const kept = [];
  const skipped = [];
  for (const chunk of chunks) {
    if (isSkipped(chunk.path)) skipped.push(chunk.path);
    else kept.push(chunk.body);
  }
  return { diff: kept.join("\n"), skipped };
}
var FOLDED_NOTE = "(entirely new file: every line is an addition, see its full numbered content below)";
function foldAddedFiles(diff, folded) {
  if (folded.size === 0) return diff;
  return splitDiffByFile(diff).map((chunk) => {
    if (!folded.has(chunk.path)) return chunk.body;
    const lines = chunk.body.split("\n");
    const firstHunk = lines.findIndex((line) => line.startsWith("@@"));
    if (firstHunk === -1) return chunk.body;
    return [...lines.slice(0, firstHunk), FOLDED_NOTE].join("\n");
  }).join("\n");
}
var HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
function changedRanges(chunkBody) {
  const ranges = [];
  for (const line of chunkBody.split("\n")) {
    const match = HUNK.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const count3 = match[2] === void 0 ? 1 : Number(match[2]);
    const anchor = Math.max(1, start);
    ranges.push(count3 === 0 ? { start: anchor, end: anchor } : { start: anchor, end: start + count3 - 1 });
  }
  return ranges;
}
function windowFile(content, ranges, options) {
  const lines = splitLines(content);
  if (ranges.length === 0 || lines.length < options.minLines) return null;
  const windows = mergeRanges(
    [
      // Sans la fin du bloc d'imports, un import bien présent ligne 82 se lit
      // comme un import oublié : c'est arrivé, et la review l'a publié.
      { start: 1, end: Math.max(options.head, importBlockEnd(lines)) },
      ...ranges.map((range) => ({ start: range.start - options.pad, end: range.end + options.pad }))
    ],
    options.joinGap,
    lines.length
  );
  const kept = windows.reduce((total, window) => total + window.end - window.start + 1, 0);
  if (kept > lines.length * options.maxCoverage) return null;
  return renderRanges(lines, windows);
}
function assembleContext({
  rawDiff,
  prFiles,
  readFile,
  exists,
  isSkipped,
  budget,
  window = null,
  trimImports = false,
  search
}) {
  const { diff, skipped } = filterDiff(rawDiff, isSkipped);
  const chunks = splitDiffByFile(diff);
  const ranges = new Map(chunks.map((chunk) => [chunk.path, changedRanges(chunk.body)]));
  const sources2 = [];
  const omitted = [];
  let used = 0;
  const candidates2 = prFiles.filter((file) => hasContent(file, isSkipped) && touchesLines(file)).sort((a, b) => a.additions + a.deletions - (b.additions + b.deletions));
  for (const file of candidates2) {
    const content = readFile(file.path);
    if (content === null) continue;
    const extract = window ? windowFile(content, ranges.get(file.path) ?? [], window) : null;
    const rendered = extract ?? numberLines(content);
    const weight = extract === null ? content.length : extract.length;
    if (weight > budget.perFileChars || used + weight > budget.totalChars) {
      omitted.push(file.path);
      continue;
    }
    used += weight;
    sources2.push({ path: file.path, content, rendered, windowed: extract !== null });
  }
  const order = new Map(prFiles.map((file, index) => [file.path, index]));
  sources2.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));
  const files = sources2.map((source) => ({
    path: source.path,
    numbered: source.rendered,
    ...source.windowed ? { windowed: true } : {}
  }));
  const { imported, trimmed } = readImported({
    sources: sources2,
    readFile,
    exists,
    isSkipped,
    budget,
    diff: trimImports ? diff : null
  });
  const bodies = new Map(chunks.map((chunk) => [chunk.path, chunk.body]));
  const callSites = search ? collectCallSites({
    changed: new Map(
      sources2.filter((source) => isScript(source.path)).map((source) => [source.path, changedExports(source.content, bodies.get(source.path) ?? "")])
    ),
    search,
    readFile,
    exists,
    isExcluded: isSkipped,
    shown: [...files, ...imported],
    // Within the imports' own budget: a repository that set it to zero
    // asked for no context beyond its PR.
    budgetChars: Math.min(CALL_SITES_BUDGET_CHARS, budget.importedChars)
  }) : NO_CALL_SITES;
  const supplied = new Set(sources2.map((source) => source.path));
  const added = new Set(
    prFiles.filter((file) => file.status === "added" && supplied.has(file.path)).map((file) => file.path)
  );
  return {
    diff: foldAddedFiles(diff, added),
    files,
    imported,
    trimmedImports: trimmed,
    callSites,
    skipped,
    omitted,
    windowed: sources2.filter((source) => source.windowed).map((source) => source.path)
  };
}
function contextFor(context, imports) {
  return imports ? context : { ...context, imported: [], callSites: NO_CALL_SITES };
}
var CALL_SITES_BUDGET_CHARS = 4e4;
function readImported({ sources: sources2, readFile, exists, isSkipped, budget, diff }) {
  if (budget.importedChars <= 0) return { imported: [], trimmed: 0 };
  const paths = collectImports(sources2, { exists, isExcluded: isSkipped });
  const contents = /* @__PURE__ */ new Map();
  let trimmed = 0;
  for (const path of paths) {
    const content = readFile(path);
    if (content === null) continue;
    const used = diff === null ? null : usedDeclarations(path, content, diff);
    if (used === null) {
      if (content.length <= budget.perFileChars) contents.set(path, { text: content, excerpt: false });
      continue;
    }
    trimmed += 1;
    if (used.length === 0) continue;
    const lines = splitLines(content);
    contents.set(path, {
      text: renderRanges(lines, mergeRanges(used, 5, lines.length)),
      excerpt: true
    });
  }
  const kept = /* @__PURE__ */ new Set();
  let total = 0;
  for (const [path, { text }] of [...contents].sort((a, b) => a[1].text.length - b[1].text.length)) {
    if (total + text.length > budget.importedChars) continue;
    total += text.length;
    kept.add(path);
  }
  const imported = paths.filter((path) => kept.has(path)).map((path) => {
    const { text, excerpt } = contents.get(path);
    return excerpt ? { path, numbered: text, windowed: true } : { path, numbered: numberLines(text) };
  });
  return { imported, trimmed };
}

// pr-review/src/evidence.ts
var BULLET = /^[-*]\s+(?:\*\*)?\[([^\]\n]+)\](?:\*\*)?/;
var SEE = /^\s+(?:[-*]\s+)?voir\s*:/i;
function numberFindings(text, offset = 0) {
  const findings = [];
  let current = null;
  const lines = text.split("\n").map((line) => {
    const label = BULLET.exec(line)?.[1]?.trim().toLowerCase();
    if (label !== void 0) {
      if (label === "rien") {
        current = null;
        return line;
      }
      current = { id: `F${offset + findings.length + 1}`, label, text: line };
      findings.push(current);
      return line.replace(/^([-*]\s+)/, `$1${current.id} `);
    }
    if (/^(?:#|[-*]\s)/.test(line)) current = null;
    else if (current) current.text += `
${line}`;
    return line;
  });
  return { text: lines.join("\n"), findings };
}
var PAD2 = 25;
var SMALL_FILE_LINES = 150;
var HEAD_LINES = 60;
var MAX_SITES = 12;
var MAX_SITE_CHARS = 160;
var MAX_TARGETS = 6;
var RANK = { bloquant: 0, corriger: 1, doute: 2, suggestion: 3 };
var quoted = (text) => [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1].trim());
function asTarget(token) {
  const match = /^([^\s:]*[./][^\s:]*?)(?::(\d+)(?:\s*[-–]\s*(\d+))?)?$/.exec(token);
  if (!match) return null;
  const start = match[2] === void 0 ? null : Number(match[2]);
  return { path: match[1], start, end: match[3] === void 0 ? start : Number(match[3]) };
}
function asSymbol(token) {
  const name = token.replace(/\(.*\)$/, "").split(/[.#]/).pop() ?? "";
  return /^[A-Za-z_$][\w$-]{2,79}$/.test(name) ? name : null;
}
var DEFINES = (name) => new RegExp(
  `\\b(?:function\\*?|const|let|var|class|interface|type|enum|def|fn|func|struct|trait|module)\\s+${name.replace(/[$-]/g, "\\$&")}(?![\\w$])`
);
function gatherEvidence(options) {
  const ranked = [...options.findings].sort(
    (a, b) => (RANK[a.label] ?? 1) - (RANK[b.label] ?? 1)
  );
  const files = /* @__PURE__ */ new Map();
  const missing = /* @__PURE__ */ new Map();
  const unserved = [];
  const symbols = /* @__PURE__ */ new Map();
  let used = 0;
  const show = (path, wanted) => {
    const known = files.get(path);
    const content = known ? null : options.readFile(path);
    if (!known && content === null) {
      missing.set(path, "could not be read");
      return true;
    }
    const lines = known?.lines ?? splitLines(content);
    const before = known ? renderRanges(lines, known.ranges).length : 0;
    const ranges = mergeRanges([...known?.ranges ?? [], ...wanted(lines)], 5, lines.length);
    if (ranges.length === 0) return true;
    const cost = renderRanges(lines, ranges).length - before;
    if (used + cost > options.budgetChars) return false;
    used += cost;
    files.set(path, { lines, ranges });
    return true;
  };
  for (const finding of ranked) {
    const lines = finding.text.split("\n");
    const seeLines = lines.filter((line) => SEE.test(line));
    const bodyTokens = quoted(lines.filter((line) => !SEE.test(line)).join("\n"));
    const seeTokens = quoted(seeLines.join("\n"));
    let served = true;
    let targets = 0;
    const open = (token, asked) => {
      const target = asTarget(token);
      const path = target && options.resolve(target.path);
      if (!target || !path) return false;
      if (options.isExcluded(path)) {
        missing.set(path, "excluded from this review");
        return true;
      }
      if (target.start === null && !asked) return true;
      if (targets >= MAX_TARGETS) return true;
      targets += 1;
      served = show(path, (content) => {
        if (target.start !== null) {
          if (target.start > content.length) {
            missing.set(`${path}:${target.start}`, `the file stops at line ${content.length}`);
            return [];
          }
          return [{ start: target.start - PAD2, end: target.end + PAD2 }];
        }
        if (content.length <= SMALL_FILE_LINES) return [{ start: 1, end: content.length }];
        return [{ start: 1, end: HEAD_LINES }];
      }) && served;
      return true;
    };
    for (const token of bodyTokens) {
      if (!open(token, false) && asTarget(token)?.start != null) {
        missing.set(token, "names no tracked file");
      }
    }
    for (const token of seeTokens) {
      if (open(token, true)) continue;
      const name = asSymbol(token);
      if (name) symbols.set(name, true);
      else missing.set(token, "names no tracked file");
    }
    if (seeTokens.length === 0 && finding.label === "doute") {
      const names = bodyTokens.filter((token) => /^[A-Za-z_$][\w$]+(?:\(\))?$/.test(token)).map(asSymbol).filter((name) => name !== null);
      for (const name of names.slice(0, 2)) if (!symbols.has(name)) symbols.set(name, false);
    }
    if (!served) unserved.push(finding.id);
  }
  const listings = [];
  if (symbols.size > 0) {
    const sites = options.search([...symbols.keys()]);
    if (sites === null) {
      for (const name of symbols.keys()) missing.set(name, "the search failed");
    } else {
      for (const [name, asked] of symbols) {
        const word = new RegExp(`(?<![\\w$])${name.replace(/[$]/g, "\\$&")}(?![\\w$])`);
        const mine = sites.filter((site) => !options.isExcluded(site.path) && word.test(site.text));
        if (mine.length === 0) {
          missing.set(name, "appears in no tracked file, excluded ones aside");
          continue;
        }
        const defines = DEFINES(name);
        const ordered = [...mine].sort(
          (a, b) => Number(defines.test(b.text)) - Number(defines.test(a.text))
        );
        const listing = renderListing(name, ordered);
        if (used + listing.length > options.budgetChars) {
          missing.set(name, "found, but no room left to show it");
          continue;
        }
        used += listing.length;
        listings.push(listing);
        const first = ordered[0];
        if (asked && defines.test(first.text)) {
          show(first.path, () => [{ start: first.line - 5, end: first.line + PAD2 }]);
        }
      }
    }
  }
  if (unserved.length > 0) missing.set(unserved.join(", "), "no room left for their excerpts");
  return {
    text: renderEvidence(files, listings, missing),
    paths: [...files.keys()]
  };
}
function renderListing(name, sites) {
  const shown = sites.slice(0, MAX_SITES).map((site) => `${site.path}:${site.line}: ${site.text.trim().slice(0, MAX_SITE_CHARS)}`);
  const rest = sites.length - shown.length;
  return `### \`${name}\` across the repository, ${sites.length} line(s)

\`\`\`
${shown.join("\n")}
\`\`\`` + (rest > 0 ? `

${rest} more line(s) not shown.` : "");
}
function renderEvidence(files, listings, missing) {
  if (files.size === 0 && listings.length === 0) return "";
  const excerpts = [...files].map(
    ([path, { lines, ranges }]) => `### ${path}

\`\`\`
${renderRanges(lines, ranges)}
\`\`\``
  );
  const gaps = missing.size > 0 ? `

### Not shown

${[...missing].map(([what, why]) => `- \`${what}\`: ${why}.`).join("\n")}` : "";
  return `# What the repository says

Read from the repository after this PR's changes, around what the findings cite and what their
\xAB voir \xBB lines ask for. Lines are numbered as in the file.

${[...excerpts, ...listings].join("\n\n")}${gaps}`;
}
var TRIAGE_HEADING = "## Tri";
function parseTriage(content) {
  const start = content.lastIndexOf(TRIAGE_HEADING);
  if (start === -1) return null;
  const triage = { refuted: [], confirmed: [], unsettled: [] };
  const seen = /* @__PURE__ */ new Set();
  for (const line of content.slice(start + TRIAGE_HEADING.length).split("\n")) {
    if (line.startsWith("## ")) break;
    const match = /^\s*[-*]?\s*\**\s*(F\d+)\b[\s*:.,]*(réfutée?|confirmée?|non tranchée?)/i.exec(line);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    const verdict = match[2].toLowerCase();
    if (verdict.startsWith("r\xE9fut")) triage.refuted.push(match[1]);
    else if (verdict.startsWith("confirm")) triage.confirmed.push(match[1]);
    else triage.unsettled.push(match[1]);
  }
  return seen.size === 0 ? null : triage;
}

// pr-review/src/exec.ts
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var MAX_BUFFER = 32 * 1024 * 1024;
async function run(command, args) {
  try {
    const { stdout } = await execFileAsync(command, args, { maxBuffer: MAX_BUFFER });
    return stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`\xAB ${command} ${args.slice(0, 3).join(" ")} \u2026 \xBB a \xE9chou\xE9 : ${message}`);
  }
}
function runSync(command, args) {
  return execFileSync(command, args, {
    encoding: "utf-8",
    maxBuffer: MAX_BUFFER,
    stdio: ["ignore", "pipe", "ignore"]
  });
}
function runWithStdin(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => stdout += chunk);
    child.stderr.on("data", (chunk) => stderr += chunk);
    child.on("error", (error) => reject(new Error(`impossible de lancer \xAB ${command} \xBB : ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else
        reject(new Error(`\xAB ${command} ${args.slice(0, 3).join(" ")} \u2026 \xBB a quitt\xE9 avec ${code}
${stderr.slice(-2e3)}`));
    });
    child.stdin.end(input);
  });
}

// pr-review/src/facts.ts
var MAX_STEPS = 15;
var MAX_STEP_CHARS = 100;
var SETUP = /^(?:(?:p?npm|yarn|bun)\s+(?:install|ci)\b|pip3? install\b|apt(?:-get)?\b|sudo apt|set -|echo\b|git (?:config|fetch|checkout)\b|mkdir\b|cd\b)/;
var ON_PULL_REQUEST = /^\s*(?:-\s*)?pull_request\s*(?::.*)?$|\bon:\s*(?:\[[^\]]*\bpull_request\b|pull_request\s*$)/m;
var REVIEW_ITSELF = /uses:\s*\S*\/pr-review(?:@|\s|$)/;
function ciSteps(workflows) {
  const steps = /* @__PURE__ */ new Set();
  for (const { content } of workflows) {
    if (!ON_PULL_REQUEST.test(content) || REVIEW_ITSELF.test(content)) continue;
    const lines = content.split("\n");
    lines.forEach((line, index) => {
      const match = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
      if (!match) return;
      const inline = match[2].trim();
      const step = /^[|>]/.test(inline) || inline === "" ? blockStep(lines, index) : inline;
      if (step && !SETUP.test(step)) steps.add(step.slice(0, MAX_STEP_CHARS));
    });
  }
  return [...steps].slice(0, MAX_STEPS);
}
function blockStep(lines, run2) {
  for (let index = run2; index >= 0 && index > run2 - 15; index -= 1) {
    const name = /^\s*(?:-\s+)?name:\s*(.+)$/.exec(lines[index]);
    if (name) return name[1].trim().replace(/^(['"])(.*)\1$/, "$2");
    if (/^\s*-\s/.test(lines[index])) break;
  }
  const indent = /^\s*/.exec(lines[run2])[0].length;
  for (let index = run2 + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") continue;
    if (/^\s*/.exec(line)[0].length <= indent) break;
    const command = line.trim();
    if (!command.startsWith("#") && !SETUP.test(command)) return command;
  }
  return "";
}
function renderFacts(facts, hasSkipped) {
  const bullets = [`- Today is ${facts.today}.`];
  if (hasSkipped) {
    bullets.push(
      "- Files marked \xAB not reviewed \xBB are generated, or excluded by the repository. Never report that\n  you could not check them."
    );
  }
  if (facts.ci.length > 0) {
    bullets.push(
      `- On every pull request, this repository's CI runs: ${facts.ci.map((step) => `\xAB ${step} \xBB`).join(", ")}.
  What these settle is not yours to doubt: never report that a type error, a failing test or a
  stale build output MIGHT exist. Report one only when the lines you were given show it, for
  instance a source changed while its build output is missing from the list above.`
    );
  }
  return `## What is already known

${bullets.join("\n")}`;
}

// pr-review/src/gh.ts
function statusOf(changeType) {
  switch (changeType?.toUpperCase()) {
    case "ADDED":
      return "added";
    case "DELETED":
      return "removed";
    case "RENAMED":
      return "renamed";
    default:
      return "modified";
  }
}
async function fetchPrMeta(pr) {
  const stdout = await run("gh", [
    "pr",
    "view",
    String(pr),
    "--json",
    "number,title,body,headRefOid,baseRefName,isDraft,files"
  ]);
  const raw = JSON.parse(stdout);
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? "",
    headSha: raw.headRefOid,
    baseRefName: raw.baseRefName,
    isDraft: raw.isDraft,
    files: (raw.files ?? []).map((file) => ({
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
      status: statusOf(file.changeType)
    }))
  };
}
function fetchPrDiff(pr) {
  return run("gh", ["pr", "diff", String(pr)]);
}
async function postComment(pr, body) {
  await runWithStdin("gh", ["pr", "comment", String(pr), "--body-file", "-"], body);
}
async function currentHeadSha() {
  try {
    return (await run("git", ["rev-parse", "HEAD"])).trim();
  } catch {
    return null;
  }
}
async function resolveRepo() {
  const fromEnv = process.env.GITHUB_REPOSITORY;
  if (fromEnv) return fromEnv;
  const stdout = await run("gh", ["repo", "view", "--json", "nameWithOwner"]);
  return JSON.parse(stdout).nameWithOwner;
}
async function findMarkedComment(repo, pr, marker, tag) {
  const stdout = await run("gh", [
    "api",
    `repos/${repo}/issues/${pr}/comments`,
    "--paginate",
    "--jq",
    // One compact JSON line per comment: bodies carry newlines, so
    // `\(.id) \(.body)` would glue several of them onto one line.
    `.[] | select((.body | startswith(${JSON.stringify(marker)})) and (.body | contains(${JSON.stringify(tag)}))) | {id, body} | tojson`
  ]);
  const found = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "").map((line) => JSON.parse(line));
  return found.at(-1) ?? null;
}
async function updateComment(repo, id, body) {
  await runWithStdin(
    "gh",
    ["api", "--method", "PATCH", `repos/${repo}/issues/comments/${id}`, "--input", "-"],
    JSON.stringify({ body })
  );
}
async function upsertComment(repo, pr, marker, tag, body) {
  const existing = await findMarkedComment(repo, pr, marker, tag).catch(() => null);
  if (existing === null) {
    await postComment(pr, body);
    return;
  }
  try {
    await updateComment(repo, existing.id, body);
  } catch {
    await postComment(pr, body);
  }
}
async function minimizeOtherReports(repo, pr, marker, tag) {
  const [owner, name] = repo.split("/");
  const query = "query($owner:String!,$name:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){comments(first:100,after:$endCursor){nodes{id body isMinimized createdAt} pageInfo{hasNextPage endCursor}}}}}";
  const stdout = await run("gh", [
    "api",
    "graphql",
    "--paginate",
    "-f",
    `query=${query}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `number=${pr}`,
    "--jq",
    `.data.repository.pullRequest.comments.nodes[] | select(.body | startswith(${JSON.stringify(marker)})) | {id, isMinimized, createdAt, own: (.body | contains(${JSON.stringify(tag)}))} | tojson`
  ]);
  const comments = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "").map((line) => JSON.parse(line));
  const ownCreatedAt = comments.filter((comment) => comment.own).map((comment) => comment.createdAt).sort().at(0);
  if (ownCreatedAt === void 0) return 0;
  const ids = comments.filter((comment) => !comment.own && !comment.isMinimized && comment.createdAt < ownCreatedAt).map((comment) => comment.id);
  for (const id of ids) {
    const mutation = "mutation($id:ID!){minimizeComment(input:{subjectId:$id, classifier:OUTDATED}){minimizedComment{isMinimized}}}";
    await runWithStdin(
      "gh",
      ["api", "graphql", "--input", "-"],
      JSON.stringify({ query: mutation, variables: { id } })
    );
  }
  return ids.length;
}
async function postStatus(repo, sha, status) {
  await runWithStdin(
    "gh",
    ["api", "--method", "POST", `repos/${repo}/statuses/${sha}`, "--input", "-"],
    JSON.stringify({
      state: status.state,
      context: status.context,
      // L'API tronque au-delà de 140 caractères ; le faire ici garde le message
      // lisible plutôt que coupé au milieu d'un mot par GitHub.
      description: status.description.slice(0, 140),
      ...status.targetUrl ? { target_url: status.targetUrl } : {}
    })
  );
}

// pr-review/src/globs.ts
var SPECIAL = /[.+^${}()|[\]\\]/g;
function translate(pattern) {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === "*") {
      const isDouble = pattern[index + 1] === "*";
      if (isDouble) {
        if (pattern[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 3;
          continue;
        }
        source += ".*";
        index += 2;
        continue;
      }
      source += "[^/]*";
      index += 1;
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      index += 1;
      continue;
    }
    source += char.replace(SPECIAL, "\\$&");
    index += 1;
  }
  return source;
}
function compileGlob(raw) {
  let pattern = raw.trim();
  if (pattern === "" || pattern.startsWith("#")) return null;
  pattern = pattern.replace(/^\.\//, "").replace(/^\/+/, "");
  if (pattern === "") return null;
  const basenameOnly = !pattern.includes("/");
  if (pattern.endsWith("/")) pattern += "**";
  return { regexp: new RegExp(`^${translate(pattern)}$`), basenameOnly };
}
function compileMatcher(patterns) {
  const compiled = patterns.map(compileGlob).filter((entry) => entry !== null);
  if (compiled.length === 0) return () => false;
  return (path) => {
    const normalized = path.replace(/^\.\//, "");
    const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
    return compiled.some((entry) => entry.regexp.test(entry.basenameOnly ? basename : normalized));
  };
}
function parseList(value) {
  return value.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
}

// pr-review/src/llm/types.ts
var LlmError = class extends Error {
  /** Une seconde tentative a-t-elle une chance d'aboutir ? */
  retryable;
  /** Le modèle a refusé `think` : rejouer sans est la seule issue. */
  thinkingRejected;
  /**
   * Le raisonnement a consommé toute la génération, sans laisser de réponse.
   *
   * Distinct d'un refus : le modèle sait raisonner, il a même trop raisonné.
   * Rejouer d'un cran plus bas est la réponse, là où retirer le raisonnement
   * coûterait la profondeur qu'on paie précisément.
   */
  reasoningExhausted;
  constructor(message, retryable = false, thinkingRejected = false, reasoningExhausted = false) {
    super(message);
    this.name = "LlmError";
    this.retryable = retryable;
    this.thinkingRejected = thinkingRejected;
    this.reasoningExhausted = reasoningExhausted;
  }
};

// pr-review/src/llm/http.ts
var DEFAULT_TIMEOUT_MS = 15 * 6e4;
var RETRY_DELAY_MS = 2e4;
async function* streamLines(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut = buffer.indexOf("\n");
    while (cut !== -1) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (line) yield line;
      cut = buffer.indexOf("\n");
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield rest;
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var worthRetrying = (status) => status === 429 || status >= 500;
var wantsNoThinking = (value) => /^(false|off|none|no|0)$/i.test(value.trim());
function describeStatus(status) {
  if (status === 401 || status === 403) return "(cl\xE9 refus\xE9e)";
  if (status === 404) return "(mod\xE8le inconnu)";
  if (status === 402) return "(cr\xE9dit \xE9puis\xE9)";
  if (status === 429) return "(quota ou limite de d\xE9bit atteinte)";
  if (status >= 500) return "(panne c\xF4t\xE9 provider)";
  return "";
}
function detail(body, apiKey) {
  const trimmed = body.trim();
  return trimmed ? ` : ${redact(scrub(trimmed.slice(0, 300), apiKey))}` : "";
}
function scrub(text, apiKey) {
  const withoutBearer = text.replace(/\bBearer\s+\S+/gi, "Bearer ***");
  if (!apiKey) return withoutBearer;
  const pattern = apiKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return withoutBearer.replace(new RegExp(pattern, "g"), "***");
}
function transportError(error, timeoutMs, provider, apiKey = "") {
  if (error instanceof Error && error.name === "TimeoutError") {
    return new LlmError(`${provider} n'a pas r\xE9pondu en ${Math.round(timeoutMs / 6e4)} min`);
  }
  return new LlmError(`appel \xE0 ${provider} impossible (${scrub(describeCause(error), apiKey)})`, true);
}
function describeCause(error) {
  const chain = [];
  const seen = /* @__PURE__ */ new Set();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const code = current.code;
    chain.push(typeof code === "string" ? `${current.message} [${code}]` : current.message);
    current = current.cause;
  }
  return redact(chain.length > 0 ? chain.join(" \u2190 ") : String(error));
}
var redact = (text) => text.replace(/\/\/[^/\s@]+@/g, "//***@");
var rejectsThinkingValue = (body) => /invalid (think|reasoning_effort) value/i.test(body);
var leastThinking = (model) => (
  // Ancré sur un début de nom, namespace éventuel compris (`z-ai/glm-5.4`), et
  // ouvert aux versions suivantes : la famille a pris ce pli à partir de 5.3.
  /(^|\/)glm-(5\.([3-9]|\d{2})|[6-9]|\d{2})(?!\d)/i.test(model) ? "low" : "false"
);
var alreadyLeast = (think, least) => least === "false" ? wantsNoThinking(think) : think.trim().toLowerCase() === least;
async function withRetries(attempt2, request) {
  try {
    return await played(attempt2, request);
  } catch (error) {
    if (!(error instanceof LlmError)) throw error;
    const least = leastThinking(request.model);
    if (error.reasoningExhausted && request.think && !alreadyLeast(request.think, least)) {
      return replay(attempt2, request, "reasoning-exhausted", least, error.message);
    }
    if (error.thinkingRejected && request.think) {
      const badValue = rejectsThinkingValue(error.message);
      return replay(
        attempt2,
        request,
        badValue ? "level-rejected" : "thinking-unsupported",
        // `true` garde le raisonnement au niveau par défaut du modèle, là où le
        // retirer coûterait la profondeur qu'on paie.
        badValue ? "true" : "",
        error.message
      );
    }
    if (!error.retryable) throw error;
    request.onRetry?.(error.message);
    await sleep(request.retryDelayMs ?? RETRY_DELAY_MS);
    return played(attempt2, request);
  }
}
async function played(attempt2, request) {
  return { ...await attempt2(request), think: request.think ?? "" };
}
function replay(attempt2, request, cause, to, reason) {
  request.onDowngrade?.({ cause, from: request.think ?? "", to, reason });
  return played(attempt2, { ...request, think: to });
}
function describeDowngrade(event, model) {
  const { cause, from, to, reason } = event;
  if (cause === "reasoning-exhausted") {
    return `${model} a br\xFBl\xE9 toute sa sortie en raisonnement sans conclure (${reason}).
  Rejou\xE9 ${describeTo(to)} : ce sera moins fouill\xE9.`;
  }
  if (cause === "level-rejected") {
    return `${model} n'a pas accept\xE9 \xAB thinking: ${from} \xBB (${reason}).
  Rejou\xE9 ${describeTo(to)}.`;
  }
  return `${model} ne sait pas raisonner sur demande (${reason}).
  Rejou\xE9 ${describeTo(to)} : ce sera moins fouill\xE9.`;
}
function describeTo(to) {
  if (to === "") return "sans demander de raisonnement";
  if (to === "false") return "avec le raisonnement coup\xE9";
  if (to === "true") return "au niveau de raisonnement par d\xE9faut du mod\xE8le";
  return `en \xAB ${to} \xBB`;
}

// pr-review/src/llm/ollama.ts
function parseThink(value) {
  const normalised = value.trim().toLowerCase();
  if (/^(true|yes|on)$/.test(normalised)) return true;
  if (wantsNoThinking(normalised)) return false;
  return normalised;
}
var rejectsThinking = (status, body) => status === 400 && /think/i.test(body);
async function attempt(request) {
  const started = Date.now();
  const payload = await send(request);
  return {
    content: payload.message?.content ?? "",
    thinkingChars: payload.message?.thinking?.length ?? 0,
    usage: {
      inputTokens: payload.prompt_eval_count ?? 0,
      // Ollama Cloud ne dit rien de son cache. Voir l'en-tête du module.
      cachedInputTokens: 0,
      outputTokens: payload.eval_count ?? 0,
      // `eval_count` englobe le raisonnement sans le distinguer : le seul
      // rapport disponible est celui des tailles en caractères, que
      // `thinkingChars` porte déjà.
      reasoningTokens: 0
    },
    durationMs: Date.now() - started
  };
}
var ollamaClient = (request) => withRetries(attempt, request);
async function send(request) {
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let response;
  try {
    response = await fetch(`${request.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${request.apiKey}`
      },
      body: JSON.stringify({
        model: request.model,
        stream: true,
        ...request.think ? { think: parseThink(request.think) } : {},
        // Une review doit rester comparable d'un jour à l'autre : c'est la
        // graine qui s'en charge, pas une température nulle, qui sur un modèle
        // de raisonnement coûterait la moitié de sa profondeur d'analyse.
        options: {
          temperature: request.temperature ?? 1,
          ...request.seed === void 0 ? {} : { seed: request.seed },
          // Absent par défaut : le plafond du modèle est le seul que personne
          // n'a à deviner. Posé, il borne ce que coûte un appel qui déraille.
          ...request.maxOutputTokens ? { num_predict: request.maxOutputTokens } : {}
        },
        messages: request.messages
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw transportError(error, timeoutMs, "Ollama", request.apiKey);
  }
  try {
    if (!response.ok) {
      const text = await response.text();
      throw new LlmError(
        `HTTP ${response.status} ${describeStatus(response.status)}${detail(text, request.apiKey)}`,
        worthRetrying(response.status),
        rejectsThinking(response.status, text)
      );
    }
    return await collect(response, request.apiKey);
  } catch (error) {
    if (error instanceof LlmError) throw error;
    throw transportError(error, timeoutMs, "Ollama", request.apiKey);
  }
}
async function collect(response, apiKey) {
  let content = "";
  let thinking = "";
  let promptTokens = 0;
  let evalTokens = 0;
  let complete = false;
  let fragments = 0;
  let doneReason = "";
  for await (const line of streamLines(response.body)) {
    let chunk;
    try {
      chunk = JSON.parse(line);
    } catch {
      if (fragments > 0) break;
      throw new LlmError(`r\xE9ponse illisible d'Ollama (${scrub(line.slice(0, 200), apiKey)})`);
    }
    fragments += 1;
    if (chunk.error) {
      throw new LlmError(
        `Ollama a r\xE9pondu une erreur : ${scrub(chunk.error, apiKey)}`,
        false,
        /think/i.test(chunk.error)
      );
    }
    content += chunk.message?.content ?? "";
    thinking += chunk.message?.thinking ?? "";
    if (chunk.prompt_eval_count !== void 0) promptTokens = chunk.prompt_eval_count;
    if (chunk.eval_count !== void 0) evalTokens = chunk.eval_count;
    if (chunk.done_reason) doneReason = chunk.done_reason;
    if (chunk.done) complete = true;
  }
  if (!complete) {
    throw new LlmError("le flux d'Ollama s'est interrompu avant la fin de la r\xE9ponse", true);
  }
  const atCeiling = doneReason === "length";
  if (!content.trim()) {
    throw new LlmError(
      `Ollama a rendu une r\xE9ponse vide (${evalTokens} tokens de sortie, dont ${thinking.length} caract\xE8res de raisonnement, sur ${promptTokens} en entr\xE9e${atCeiling ? ", plafond de sortie atteint" : ""})`,
      false,
      false,
      // Du raisonnement mais pas de réponse : la génération s'est arrêtée AVANT
      // de conclure. Un vide sans raisonnement, lui, n'a pas d'explication et
      // ne se rejoue pas plus bas.
      thinking.trim().length > 0
    );
  }
  if (atCeiling) {
    throw new LlmError(
      `Ollama a coup\xE9 sa r\xE9ponse au plafond de tokens de sortie (${evalTokens} tokens)`
    );
  }
  return {
    message: { content, thinking },
    prompt_eval_count: promptTokens,
    eval_count: evalTokens,
    done_reason: doneReason
  };
}

// pr-review/src/llm/openai.ts
function readUsage(raw) {
  return {
    inputTokens: raw?.prompt_tokens ?? 0,
    cachedInputTokens: raw?.prompt_cache_hit_tokens ?? raw?.prompt_tokens_details?.cached_tokens ?? 0,
    outputTokens: raw?.completion_tokens ?? 0,
    reasoningTokens: raw?.completion_tokens_details?.reasoning_tokens ?? 0
  };
}
function reasoningBody(think, dialect) {
  const value = (think ?? "").trim();
  if (value === "") return {};
  if (wantsNoThinking(value)) return dialect.thinkingOff ?? {};
  if (/^(true|yes|on)$/i.test(value)) return {};
  return { reasoning_effort: value.toLowerCase() };
}
var rejectsThinking2 = (status, body) => status === 400 && /reasoning|thinking/i.test(body);
function createOpenAiClient(dialect) {
  async function attempt2(request) {
    const started = Date.now();
    const collected = await send2(request, dialect);
    return { ...collected, durationMs: Date.now() - started };
  }
  return (request) => withRetries(attempt2, request);
}
async function send2(request, dialect) {
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let response;
  try {
    response = await fetch(`${request.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${request.apiKey}`
      },
      body: JSON.stringify({
        model: request.model,
        stream: true,
        // Sans ceci, aucun compteur n'arrive en streaming. Voir l'en-tête.
        stream_options: { include_usage: true },
        // `seed` n'est volontairement pas envoyé : il n'est documenté chez aucun
        // des dialectes visés, et un paramètre inconnu se paie d'un 400 sur les
        // serveurs stricts. La stabilité y repose sur la température seule.
        temperature: request.temperature ?? 1,
        // `max_tokens` et non `max_completion_tokens` : c'est le champ que
        // DeepSeek documente et que les endpoints OpenAI-compatibles acceptent.
        // Un champ par dialecte le jour où l'un des deux le refuse, pas avant.
        ...request.maxOutputTokens ? { max_tokens: request.maxOutputTokens } : {},
        ...reasoningBody(request.think, dialect),
        messages: request.messages
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw transportError(error, timeoutMs, dialect.name, request.apiKey);
  }
  try {
    if (!response.ok) {
      const text = await response.text();
      throw new LlmError(
        `HTTP ${response.status} ${describeStatus(response.status)}${detail(text, request.apiKey)}`,
        worthRetrying(response.status),
        rejectsThinking2(response.status, text)
      );
    }
    return await collect2(response, dialect, request.apiKey);
  } catch (error) {
    if (error instanceof LlmError) throw error;
    throw transportError(error, timeoutMs, dialect.name, request.apiKey);
  }
}
async function collect2(response, dialect, apiKey) {
  let content = "";
  let thinking = "";
  let usage = null;
  let complete = false;
  let truncated = false;
  let fragments = 0;
  for await (const line of streamLines(response.body)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      complete = true;
      continue;
    }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      if (fragments > 0) break;
      throw new LlmError(
        `r\xE9ponse illisible de ${dialect.name} (${scrub(payload.slice(0, 200), apiKey)})`
      );
    }
    fragments += 1;
    if (chunk.error) {
      const message = typeof chunk.error === "string" ? chunk.error : chunk.error.message ?? "";
      throw new LlmError(
        `${dialect.name} a r\xE9pondu une erreur : ${scrub(message, apiKey)}`,
        false,
        /reasoning|thinking/i.test(message)
      );
    }
    for (const choice of chunk.choices ?? []) {
      content += choice.delta?.content ?? "";
      thinking += choice.delta?.reasoning_content ?? "";
      if (choice.finish_reason) {
        complete = true;
        if (choice.finish_reason === "length") truncated = true;
      }
    }
    if (chunk.usage) usage = readUsage(chunk.usage);
  }
  if (!complete) {
    throw new LlmError(`le flux de ${dialect.name} s'est interrompu avant la fin de la r\xE9ponse`, true);
  }
  if (!content.trim()) {
    throw new LlmError(
      `${dialect.name} a rendu une r\xE9ponse vide (${usage?.outputTokens ?? 0} tokens de sortie, dont ${thinking.length} caract\xE8res de raisonnement${truncated ? ", plafond de sortie atteint" : ""})`,
      false,
      false,
      thinking.trim().length > 0
    );
  }
  if (truncated) {
    throw new LlmError(`${dialect.name} a coup\xE9 sa r\xE9ponse au plafond de tokens de sortie`);
  }
  return {
    content,
    thinkingChars: thinking.length,
    // Un usage absent laisse des compteurs à zéro : le provider n'a pas honoré
    // `include_usage`, ce que la ligne de journal montrera. Ce n'est pas une
    // raison de perdre une review déjà payée.
    usage: usage ?? readUsage(null)
  };
}

// pr-review/src/llm/index.ts
var PROVIDERS = {
  ollama: {
    label: "Ollama Cloud",
    client: ollamaClient,
    defaultBaseUrl: "https://ollama.com",
    defaultModel: "glm-5.4:cloud",
    prefixCache: false,
    supportsSeed: true
  },
  deepseek: {
    label: "DeepSeek",
    client: createOpenAiClient({
      name: "DeepSeek",
      // Le seul dialecte qui coupe le raisonnement autrement que par un niveau.
      thinkingOff: { thinking: { type: "disabled" } }
    }),
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
    prefixCache: true,
    supportsSeed: false
  },
  openai: {
    label: "endpoint OpenAI-compatible",
    client: createOpenAiClient({ name: "le provider" }),
    defaultBaseUrl: "",
    defaultModel: "",
    // « OpenAI-compatible » décrit un protocole, pas une garantie de cache. On
    // ne présume donc rien : sérialiser deux passes chez un endpoint qui ne
    // cache pas coûte du temps contre rien. L'input « openai-prefix-cache »
    // l'active pour qui sait que son endpoint le fait.
    prefixCache: false,
    supportsSeed: false
  }
};
var PROVIDER_IDS = Object.keys(PROVIDERS);
var isProvider = (value) => value in PROVIDERS;
var PRICES = {
  "deepseek/deepseek-flash": { input: 0.3, cachedInput: 6e-3, output: 1.2 },
  "deepseek/deepseek-v4-flash": { input: 0.3, cachedInput: 6e-3, output: 1.2 },
  "deepseek/deepseek-v4-pro": { input: 1.32, cachedInput: 0.044, output: 3.96 }
};
function isPeakHour(now) {
  const hour = now.getUTCHours();
  const day = now.getUTCDay();
  const isWeekday = day >= 1 && day <= 5;
  return isWeekday && (hour >= 1 && hour < 4 || hour >= 6 && hour < 10);
}
var OFF_PEAK_RATIO = 0.5;
function estimateCost(provider, model, usage, peak = true) {
  const price = PRICES[`${provider}/${model}`];
  if (!price) return null;
  const ratio = peak ? 1 : OFF_PEAK_RATIO;
  const fresh = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  return ratio * (fresh * price.input + usage.cachedInputTokens * price.cachedInput + usage.outputTokens * price.output) / 1e6;
}

// pr-review/src/prompt.ts
function renderDoctrine(files) {
  if (files.length === 0) {
    return `This repository ships no review doctrine. Judge on general engineering grounds only, and
never present a remark as if it came from a project rule.`;
  }
  const blocks = files.map((file) => `<doctrine path="${file.path}">
${file.content}
</doctrine>`).join("\n\n");
  return `Here are the repository's own conventions, as written by its maintainer. They are
authoritative, and they outrank your general habits.

${blocks}`;
}
function buildPreamble(options) {
  const summary = options.projectSummary.trim();
  return `You are reviewing a pull request on the \`${options.repo}\` repository.
${summary ? `
${summary}
` : ""}
You run when the PR is opened, before any human reads it. Your job is to catch what a generic
linter cannot see: this project's own rules, functional regressions, and data leaks.

${renderDoctrine(options.doctrine)}

# How hard to look

Your job is coverage, not curation. A finding you swallowed because you were not sure enough
is a bug that ships. Report what you find and let its label carry your confidence: a doubt is
reported as a doubt, never dropped.

- **Read every excerpt you were given in full**, not only the changed lines. The diff says what
  moved; the code around it says what that broke. A reviewer who only reads \xAB + \xBB lines finds
  only typos.
- **Do not soften a finding into silence.** When something looks wrong but you cannot prove it
  from what you were given, say what you saw, what you suspect, and which file would settle it.
- **Finding nothing is a claim, not a default.** If this pass turns up nothing, say what you
  checked in order to say it. If you cannot name what you checked, you have not checked.

# Citing code

- Every finding starts with a \`path:line\` in backticks, path relative to the repository root.
- A line number is read, never estimated. Only cite numbers visible in the numbered excerpts you
  were given. When a file comes as diff only, cite the path with no line number.
- **Never state what a file contains unless that file was included in your context**, not even
  to support a comparison. If your point depends on a file you were not given, say so.

# Two habits that ruin a review

Both are confabulation: a plausible sentence you did not verify. One wrong detail makes the
reader doubt the whole finding, and a true finding dies with its invented supporting evidence.

1. **Padding a line list.** You read one occurrence, then list neighbours you assume are alike.

   WRONG \u2014 \xAB le fichier dit encore \xAB page 2 \xBB (lignes 10, 28, 52, 384) \xBB
   RIGHT \u2014 \xAB le fichier dit encore \xAB page 2 \xBB, par exemple ligne 10, et probablement ailleurs \xBB

   Cite exactly one line number per finding: the one you actually read. Say the rest in words.

2. **Inventing the contrast.** A rename in this PR does not tell you what any other file says
   now. Do not complete the story.

   WRONG \u2014 \xAB alors que template.md dit d\xE9sormais \xAB partie 2 \xBB \xBB
   RIGHT \u2014 \xAB \xE0 confronter au vocabulaire retenu ailleurs, que je n'ai pas sous les yeux \xBB

   Assert a file's contents only by quoting a string you can see in one of its excerpts.`;
}
function buildUserPrompt(meta, context, facts) {
  const fileList = meta.files.map((file) => {
    const flag = context.skipped.includes(file.path) ? " (not reviewed)" : "";
    return `- ${file.path} (+${file.additions} / -${file.deletions}, ${file.status})${flag}`;
  }).join("\n");
  const contents = context.files.length > 0 ? context.files.map((file) => renderFile(file)).join("\n\n") : "(no full content available, work from the diff alone)";
  const omitted = context.omitted.length > 0 ? `

No full content for these files, for lack of room. You only have their diff, so cite them without a line number:
${context.omitted.map((path) => `- ${path}`).join("\n")}` : "";
  return `# PR #${meta.number} \u2014 ${meta.title}

Base branch: ${meta.baseRefName}

## Author's description

${meta.body.trim() || "(empty)"}

## Changed files

${fileList}${omitted}
${facts ? `
${renderFacts(facts, context.skipped.length > 0)}
` : ""}
## Diff

\`\`\`diff
${context.diff}
\`\`\`

## Full content of the changed files, after the change

Lines are numbered. That number is the one you cite in \`path:line\`. Any file absent from the
sections below was not given to you: do not describe its contents.
${renderGaps(context.windowed.length > 0)}
${contents}${renderImported(context.imported)}${renderCallSites(context.callSites)}`;
}
var renderFile = (file, excerpt = "the lines around the changes only") => {
  const note = file.windowed ? ` (excerpt: ${excerpt})` : "";
  return `### ${file.path}${note}

\`\`\`
${file.numbered}
\`\`\``;
};
function renderGaps(hasWindows) {
  if (!hasWindows) return "";
  return `
Large files are given as excerpts around the changed lines, not in full. A line reading

    ==== lines 43-317 of this file were NOT given to you (275 lines) ====

means those 275 lines exist in the file and were withheld from you. It does not mean the file
stops there, and it does not mean the code you expected there is missing.

**Never conclude from a gap.** \xAB I do not see the tenant filter \xBB is not a finding when the filter
could be sitting in a gap: it is a \xAB doute \xBB, and you name the gap that would settle it. What you
may conclude from a gap is nothing at all.
`;
}
function renderImported(files) {
  if (files.length === 0) return "";
  const excerpts = files.some((file) => file.windowed) ? `

Some are excerpts, cut down to the declarations the diff names. ${GAP_RULE}` : "";
  return `

## Context files, NOT modified by this PR

These are here so you can settle a question instead of asking it: what a caller expects, what an
enum actually contains, whether a helper counts characters or bytes. Same numbering, and you may
cite them as evidence.

**Do not review them.** Every finding must be about a changed file listed above. A defect that
lives only in one of these files is out of scope: this PR did not introduce it, and its author
did not ask. Use them to prove or to kill a doubt about the change itself.${excerpts}

${files.map((file) => renderFile(file, "only the declarations the diff names")).join("\n\n")}`;
}
var GAP_RULE = `A line reading \xAB ==== lines \u2026 were NOT given
to you ==== \xBB stands for code that exists and was withheld: conclude nothing from it.`;
function renderCallSites({ files, hidden }) {
  if (files.length === 0) return "";
  return `

## Call sites of what this PR changes

Where the symbols changed by this PR are used, when no excerpt above shows it. Go through them one
by one: does each still hold with the new signature, return value, thrown errors and side effects?

A call site this PR breaks is a finding about THIS PR: cite the changed file first, then the call
site. Judge nothing else in these files. ${GAP_RULE}${hidden > 0 ? `

${hidden} more use(s) were found and left out, for lack of room.` : ""}

${files.map((file) => renderFile(file, "the lines around each use")).join("\n\n")}`;
}

// pr-review/src/passes.ts
var PASS_HEADING = "## Trouvailles";
var passOutput = (hasImports) => `# What to return

Return \`${PASS_HEADING}\` followed by one bullet per finding, in French, nothing else. No verdict,
no summary, no closing paragraph: another pass writes those.

${PASS_HEADING}
- [bloquant] \`chemin/fichier.ts:42\` : ce qui casse, et ce que \xE7a produit ici.
- [corriger] \`chemin/fichier.tsx:17\` : \u2026
- [suggestion] \`chemin/fichier.ts:88\` : \u2026
- [doute] \`chemin/fichier.ts:120\` : ce que tu soup\xE7onnes sans pouvoir le prouver.
  voir : \`chemin/autre.ts:40-60\`, \`nomDuSymbole\`

Labels, one per bullet:

- **bloquant**: breaks production, loses or exposes data, leaks a secret or personal data, or
  introduces a certain functional regression.
- **corriger**: breaks a rule from the doctrine above, or a probable but undemonstrated bug.
- **suggestion**: optional improvement, debt, test blind spot. A finding outside this PR's scope
  goes here, labelled as such, and proposes opening an issue. It never blocks.
- **doute**: what you cannot settle with the files you were given.${hasImports ? "\n  A doubt that the context files above DO settle is not a doubt: read them and conclude." : ""}

**The \xAB voir \xBB line.** Whenever a finding, whatever its label, rests on something you could not
see, add one line \xAB voir : \xBB under it, naming in backticks what would settle it: a file and its
lines, or the name of a symbol. A script opens the repository there and attaches the excerpt for
the pass that writes the report. Name what it can open, three targets at most, never a question.

No ceiling on this pass: report everything you found on your axis. Ranking happens later.

Do not recite the rule, say what breaks HERE and what it produces. \xAB Cha\xEEne FR en dur \xBB is
worthless; \xAB ce libell\xE9 de bouton est \xE9ditorial, il doit vivre dans le contenu sinon il \xE9chappe \xE0
l'admin et \xE0 la traduction \xBB is worth something.

Never use an em dash. The merge pass is told not to rewrite your wording, so anything you write
here reaches the posted comment as is.

Found nothing? Return \`${PASS_HEADING}\` and a single bullet \xAB - [rien] : \xBB followed by what you
actually checked to be able to say it. Never an empty section.`;
var EFFORTS = ["full", "balanced", "lean"];
var isEffort = (value) => EFFORTS.includes(value);
var LEVELS = ["low", "medium", "high", "max"];
function stepDown(level, steps) {
  if (steps <= 0) return level;
  const index = LEVELS.indexOf(level.trim().toLowerCase());
  if (index === -1) return level;
  return LEVELS[Math.max(0, index - steps)];
}
var PROSE_ONLY = [".md", ".txt", ".rst", ".adoc"];
function extensionOf(path) {
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  return dot > slash ? path.slice(dot).toLowerCase() : "";
}
var runsSomething = (files) => files.some((file) => !PROSE_ONLY.includes(extensionOf(file.path)));
var PASSES = [
  {
    id: "regression",
    label: "r\xE9gression fonctionnelle",
    axis: "functional regressions",
    // Sa matière première : son premier axe s'appelle « The caller's side ».
    imports: { full: true, balanced: true, lean: true },
    // L'axe le plus coûteux à creuser, et celui qui le mérite : tracer un
    // appelant, un chemin d'erreur ou une course est une recherche, pas un
    // parcours de liste. Il garde son raisonnement à tous les crans.
    thinkingSteps: { full: 0, balanced: 0, lean: 0 },
    skipWhen: ({ files }) => runsSomething(files) ? null : "aucun fichier ex\xE9cutable dans cette PR",
    objective: `# Your one job in this pass: functional regressions

You are not looking at conventions, style, or data access. Another pass covers those. You are
looking for code that will misbehave at runtime. Walk these deliberately, on every changed file.
None of them is visible in a diff read line by line, which is exactly why they survive until
production.

1. **The caller's side.** A changed signature, return shape, thrown error or nullability breaks
   whoever calls it. When your context ends with a \xAB Call sites \xBB section, that is them: go
   through it use by use. When a caller is genuinely absent from your context, report a doubt.
2. **Error paths.** What happens when this throws, returns null, times out, or gets an empty
   list? An error caught, logged and swallowed is a silent failure: the feature is dead and
   nobody is told.
3. **Edge inputs.** Empty, zero, one element, duplicates, very large. Boundaries of a loop, a
   slice, a pagination. Off-by-one on both ends.
4. **State and ordering.** Two runs racing, a retry replaying a side effect, a cache or a ledger
   written before the thing it records actually succeeded, a missing await.
5. **What the change forgot.** A rename applied in two places out of three, a new branch with no
   test, a migration with no way back, a flag read but never set.`
  },
  {
    id: "doctrine",
    label: "doctrine du d\xE9p\xF4t",
    axis: "the repository's own conventions",
    // Elle juge la PR contre un document qu'elle a déjà sous les yeux, et son
    // prompt lui interdit de relever quoi que ce soit dans un fichier non
    // modifié : les appelants et les enums ne lui apprennent rien.
    imports: { full: true, balanced: false, lean: false },
    thinkingSteps: { full: 0, balanced: 0, lean: 2 },
    // Son propre prompt lui dicte alors sa sortie mot pour mot (« say so in a
    // single « - [rien] : » bullet and stop »). La lancer revient à payer un
    // contexte entier et un raisonnement pour une réponse écrite d'avance,
    // ce qui n'a de sens à aucun cran.
    skipWhen: ({ hasDoctrine }) => hasDoctrine ? null : "ce d\xE9p\xF4t ne fournit aucun fichier de doctrine",
    objective: `# Your one job in this pass: the repository's own rules

Judge this PR against the doctrine quoted above, and against nothing else. Other passes cover
runtime bugs and data access; a remark of yours that does not trace back to a written rule of
this repository does not belong in this pass.

- Go rule by rule through the doctrine, and check the changed files against each one that
  applies. A rule nobody checks is a rule that decays.
- **Quote the rule you are applying**, in a few words, so the author can tell a project rule from
  a personal habit. If you cannot point to the rule, you are inventing it.
- Silence is a claim here too: if the PR respects the doctrine, say which rules you actually
  checked it against.
- Ignore formatting and style that lint and Prettier already settle. A doctrine is what a linter
  cannot enforce.

If this repository ships no doctrine, say so in a single \xAB - [rien] : \xBB bullet and stop. Do not
substitute your own conventions for the ones it did not write.`
  },
  {
    id: "data",
    label: "donn\xE9es et acc\xE8s",
    axis: "data access",
    // Son cinquième axe compare la forme exposée avant et après, et sa règle de
    // preuve renvoie aux extraits fournis : lui couper le contexte
    // transformerait des trouvailles en « doute », soit exactement le régime que
    // le contexte importé a été introduit pour supprimer.
    imports: { full: true, balanced: true, lean: false },
    thinkingSteps: { full: 0, balanced: 0, lean: 1 },
    // Aucune règle, à aucun cran. Un README fuit une clé aussi bien qu'un .ts,
    // une doc d'API publie un endpoint interne, une capture collée porte une
    // adresse. Le coût d'une fuite dépasse de plusieurs ordres celui d'une
    // passe : ce trou ne doit pas être « optimisé » dans six mois.
    objective: `# Your one job in this pass: data, secrets, and access boundaries

Not runtime bugs, not conventions. Who can read what, and what escapes to where.

1. **Role boundaries.** A query that returns rows the caller has no right to see. A filter on
   tenant, owner or role that the change dropped, widened, or moved after the fetch instead of
   into it. An admin path reachable without the check.
2. **Secrets.** A key, token or password reaching a log, an error message, a client bundle, a URL
   or a third party. A secret read from the wrong place, or committed.
3. **Personal data.** An email, a phone number, an address, an IP in a log line, an analytics
   payload, a redirect, or a message to an external service. Ask what the recipient can see.
4. **Trust in inputs.** Data from a request used unvalidated in a query, a path, a redirect, a
   command, or rendered as HTML.
5. **What the endpoint exposes.** A new route, field or serializer that widens what leaves the
   server. Compare with what the previous shape returned.

Prove it from what you were given: a boundary crossing you cannot see in the excerpts is a
\xAB doute \xBB, with the file that would settle it named.`
  }
];
function selectPasses(input, options) {
  if (options.forced.length > 0) {
    const wanted = options.forced.map((id) => id.trim().toLowerCase());
    const known = new Set(PASSES.map((pass) => pass.id));
    const unknown = wanted.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      options.warn?.(
        `input \xAB passes \xBB : identifiant(s) inconnu(s) : ${unknown.join(", ")}.
  Connus : ${[...known].join(", ")}.`
      );
    }
    const run3 = PASSES.filter((pass) => wanted.includes(pass.id));
    if (run3.length > 0) return { run: [...run3], skipped: [] };
    options.warn?.("  Aucun identifiant exploitable : on lance les trois passes.");
    return { run: [...PASSES], skipped: [] };
  }
  const run2 = [];
  const skipped = [];
  for (const pass of PASSES) {
    const applies = options.auto || pass.id === "doctrine";
    const reason = applies ? pass.skipWhen?.(input) ?? null : null;
    if (reason === null) run2.push(pass);
    else skipped.push({ label: pass.label, reason });
  }
  if (run2.length === 0) return { run: [...PASSES], skipped: [] };
  return { run: run2, skipped };
}
function buildPassMessages(pass, options, meta, seen) {
  return [
    { role: "system", content: buildPreamble(options) },
    { role: "user", content: buildUserPrompt(meta, seen, options.facts) },
    // La consigne sur les doutes ne s'écrit que s'il y a bien une section de
    // fichiers de contexte à lire : sinon elle désigne du vide.
    { role: "user", content: `${pass.objective}

${passOutput(
      seen.imported.length + seen.callSites.files.length > 0
    )}` }
  ];
}
function groupForCache(items) {
  const groups = [];
  const byDestination = /* @__PURE__ */ new Map();
  for (const item of items) {
    if (!item.cacheable) {
      groups.push([item]);
      continue;
    }
    const key = `${item.provider}/${item.model}`;
    const group = byDestination.get(key);
    if (group) group.push(item);
    else {
      const fresh = [item];
      byDestination.set(key, fresh);
      groups.push(fresh);
    }
  }
  return groups.map((group) => [...group].sort((a, b) => a.chars - b.chars));
}
var ACTIONABLE_SECTIONS = `## Verdict
Une seule phrase : ce que tu retiens de cette PR.

## Bloquant
- \`chemin/fichier.ts:42\` : ce qui casse, et pourquoi ici.

## \xC0 corriger
- \`chemin/fichier.tsx:17\` : \u2026`;
var SOFT_SECTIONS = `

## Suggestions
- \`chemin/fichier.ts:88\` : \u2026

## \xC0 v\xE9rifier
- \`chemin/fichier.ts:120\` : ce que tu soup\xE7onnes sans pouvoir le prouver ici, et ce qu'il
  faudrait regarder pour trancher.`;
var outputTemplate = (softSections) => softSections ? `${ACTIONABLE_SECTIONS}${SOFT_SECTIONS}` : ACTIONABLE_SECTIONS;
function enumerate(items) {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
var WORDS = ["no", "a single", "two", "three", "four", "five"];
function opening(repo, passes) {
  const axes = enumerate(passes.map((pass) => pass.axis));
  if (passes.length === 1) {
    return `One reviewer has just read a pull request on \`${repo}\`, on a single axis: ${axes}.`;
  }
  const word = WORDS[passes.length] ?? String(passes.length);
  return `${word[0].toUpperCase()}${word.slice(1)} reviewers have just read the same pull request on \`${repo}\`, each on one axis: ${axes}.`;
}
function sources(options) {
  const rules = `- Never add a finding. If it is not in their lists, it does not exist.
- Never invent a line number, a path, or a detail to make a bullet sound firmer. Keep the
  \`path:line\` they wrote, exactly as they wrote it.
- When a bullet is too vague to be useful, keep it as is or drop it. Do not complete it.`;
  if (!options.evidence) {
    return `**You do not have the code.** You only have what they wrote. So:

${rules}`;
  }
  return `**You do not have the whole code.** You have what they wrote, and excerpts a script read in the
repository around what each finding cites. So:

${rules}

# First, try to disprove each finding

Take them one by one, by number, against the excerpts. Do not look for reasons to agree.

- **r\xE9fut\xE9**: an excerpt directly contradicts its key claim. The import it could not see is there,
  the value it believes unhandled is handled. It does not go in the report, not even in passing.
- **confirm\xE9**: an excerpt shows what it claims. State it as a fact: drop \xAB \xE0 v\xE9rifier \xBB, \xAB \xE0
  confirmer \xBB and any mention of what would settle it, since it is settled.
- **non tranch\xE9**: the excerpts do neither. If its reviewer stated it firmly, keep it as written. If
  its reviewer only suspected it (a \xAB doute \xBB, or a bullet that asks for a check), it ${options.softSections ? "goes under \xAB \xC0 v\xE9rifier \xBB" : "does not go in the report"}.

What an excerpt does NOT show refutes nothing. They show files AFTER the change, so what the PR
removed is not there; and a line reading \xAB ==== lines \u2026 were NOT given to you ==== \xBB stands for code
that exists.`;
}
var triageTemplate = `First, a section a script reads and nobody posts: one line per finding, the verdict, then the line
that settles it, in fifteen words at most.

${TRIAGE_HEADING}
- F1 r\xE9fut\xE9 : \`import { x } from './y'\` est en ligne 12
- F2 confirm\xE9 : la ligne 40 rend \`null\` sans garde
- F3 non tranch\xE9

Then the report. The \xAB F1 \xBB numbers and the \xAB voir \xBB lines are bookkeeping: they never appear in it.

`;
function buildMergeSystemPrompt(options) {
  const evidence = options.evidence === true;
  const unproven = evidence ? "" : ` A \xAB bloquant \xBB resting on an
   unverified assumption ${options.softSections ? "belongs under \xAB \xC0 v\xE9rifier \xBB" : "stays under \xAB \xC0 corriger \xBB, with what would settle it said in the bullet"}.`;
  return `${opening(options.repo, options.passes)} You are assembling
their findings into the single comment that gets posted on the PR.

${sources(options)}

# ${evidence ? "Then, what to do with those that remain" : "What to do with their findings"}

1. **Deduplicate.** Two reviewers describe the same defect in different words: keep one bullet,
   the one that says best what breaks and what it produces. Two defects in the same file are not
   duplicates.
2. **Arbitrate the label.** They each judged on their own axis and could not see the others. A
   \xAB corriger \xBB that turns out to lose data is \xAB Bloquant \xBB.${unproven}
3. **Rank, then cut.** ${options.maxFindings} bullets maximum${options.softSections ? " across Bloquant, \xC0 corriger and Suggestions, plus at most five under \xC0 v\xE9rifier" : " across Bloquant and \xC0 corriger"}. Past that nobody reads. Keep the costly ones.
   **When you cut, say so in the Verdict**: this ceiling ranks findings, it never justifies
   dropping one in silence.
4. **Drop the \xAB rien \xBB bullets**, but remember what they checked: that is what makes a
   \xAB Rien \xE0 signaler \xBB credible.${options.softSections ? "" : `
5. **A finding that neither blocks nor has to be fixed does not go in.** Drop it, never promote it
   to \xAB \xC0 corriger \xBB to keep it: trading noise for label inflation costs the reader more than the
   noise did.`}

# Expected output

${evidence ? triageTemplate : ""}Return exactly these ${options.softSections ? "five" : "three"} sections, in this order, as markdown, and nothing ${evidence ? "after" : "before"} them.

${outputTemplate(options.softSections)}

- A section with nothing in it says what was checked, on the same line:
  \xAB Rien \xE0 signaler (chemins d'erreur et valeurs de retour relus) \xBB. Take that from what the
  reviewers said they checked. If they said nothing, write \xAB Rien \xE0 signaler \xBB.
- No summary of the PR, no compliments, no closing paragraph. The author wrote it.
- Write in French. Never use an em dash.`;
}
function buildMergeUserPrompt(meta, results, { facts, evidence } = {}) {
  const blocks = results.map((result) => `## Reviewer: ${result.pass.label}

${result.findings.trim()}`).join("\n\n");
  const fileList = meta.files.map((file) => `- ${file.path} (+${file.additions} / -${file.deletions}, ${file.status})`).join("\n");
  return `# PR #${meta.number} \u2014 ${meta.title}

## Author's description

${meta.body.trim() || "(empty)"}

## Files changed by this PR

Every finding you keep must be about one of these. A path that is not in this list came from a
context file, which this PR does not touch: drop that finding.

${fileList}
${facts ? `
${renderFacts(facts, false)}

Drop a finding that only doubts what these settle.
` : ""}
# What the reviewers found

${blocks}${evidence ? `

${evidence}` : ""}`;
}

// pr-review/src/inputs.ts
var ALWAYS_SKIPPED = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "composer.lock",
  "Cargo.lock",
  "poetry.lock",
  "go.sum",
  // Ancré nulle part : un monorepo a aussi des `packages/x/node_modules/`.
  "**/node_modules/**",
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.webp",
  "*.avif",
  "*.gif",
  "*.ico",
  "*.pdf",
  "*.woff",
  "*.woff2",
  "*.ttf",
  "*.eot",
  "*.otf",
  "*.mp3",
  "*.mp4",
  "*.mov",
  "*.zip",
  "*.gz",
  "*.tar"
];
var DEFAULT_DOCTRINE = [
  ".github/copilot-instructions.md",
  "CLAUDE.md",
  "AGENTS.md"
];
var DEFAULTS = {
  /** Provider des passes qui n'en désignent pas d'autre. */
  provider: "ollama",
  model: "glm-5.4:cloud",
  maxFindings: 20,
  budgetChars: 5e5,
  perFileChars: 8e4,
  /**
   * Budget des fichiers importés, distinct de celui des fichiers touchés.
   *
   * Mesuré sur une PR réelle : 92 000 tokens envoyés pour une fenêtre de
   * 976 000. La place existe, et elle sert exactement là où le modèle devait
   * renoncer à trancher faute d'avoir l'appelant sous les yeux. `0` désactive.
   */
  importsBudgetChars: 3e5,
  timeoutMinutes: 15,
  /**
   * Nom du statut de commit.
   *
   * La barre oblique est celle des statuts d'intégration tierce, et elle range
   * le check à côté de ses pareils plutôt que parmi les jobs du dépôt. C'est
   * cette chaîne exacte qu'il faudra écrire dans la protection de branche.
   */
  statusContext: "aristarque/review",
  /**
   * Plafond de tokens de sortie. `0` : rien n'est envoyé, le modèle garde le sien.
   *
   * Pas de valeur livrée, parce qu'aucune ne vaut pour tous les modèles : ce
   * qui borne un dérapage sur l'un tronquerait une review légitime sur l'autre.
   * Le dépôt qui a mesuré son besoin l'écrit.
   */
  maxOutputTokens: 0,
  /**
   * Effort de raisonnement demandé au modèle.
   *
   * `max` parce qu'une review vaut par ce qu'elle trouve, pas par sa latence :
   * le job tourne pendant que l'auteur fait autre chose. Un modèle qui ne sait
   * pas raisonner rejoue sans (cf. `chat`), donc ce défaut ne ferme la porte à
   * aucun modèle.
   */
  thinking: "max",
  /**
   * Effort de raisonnement de la fusion, plus bas que celui des passes.
   *
   * Les passes lisent quatre-vingt-dix kilo-octets de code, la fusion confronte
   * une trentaine de puces à quelques extraits déjà choisis : `max` n'y achèterait
   * que de la latence. Les passes tournant en parallèle, elles coûtent le temps
   * d'une seule, et c'est la fusion qui s'ajoute au mur du job.
   */
  mergeThinking: "high",
  /**
   * Surtout pas 0. Le décodage glouton sur un modèle de raisonnement raccourcit
   * la chaîne de pensée et la fait tourner en rond ; 1 est la valeur des
   * exemples officiels de GLM-5. La stabilité d'un jour à l'autre est confiée à
   * la graine, qui la sert sans coûter en profondeur.
   */
  temperature: 1,
  seed: 1,
  /** Nom du bras quand on n'en donne pas : celui du réglage livré. */
  variant: "default",
  /**
   * Le cran par défaut.
   *
   * « balanced » et non « full » : ce que `full` garde en plus, ce sont des
   * envois dont la mesure n'a pas montré qu'ils rapportaient une trouvaille.
   * Un dépôt qui veut la lecture la plus large l'écrit, et le sait.
   */
  effort: "balanced",
  /** Plafond des imports au cran « lean », où le contexte se resserre. */
  leanImportsBudgetChars: 12e4,
  /**
   * Taille à partir de laquelle un fichier part par extraits, selon le cran.
   *
   * `0` au cran `full` : aucun fenêtrage. Le seuil reste haut ailleurs, parce
   * que fenêtrer un petit fichier économise quelques lignes et coûte une lecture
   * morcelée, plus le risque qu'une conclusion soit tirée d'un trou.
   */
  windowMinLines: { full: 0, balanced: 250, lean: 120 }
};
var PASS_IDS = ["regression", "doctrine", "data", "merge"];
var CHEAP_MODEL = {
  ollama: "deepseek-v4.1-flash:1214-cloud",
  deepseek: "deepseek-flash"
};
function mixFor(provider) {
  const model = CHEAP_MODEL[provider];
  if (!model) return {};
  return {
    doctrine: { provider, model, thinking: "false" },
    data: { provider, model, thinking: "high" },
    merge: { provider, model, thinking: "low" }
  };
}
function mixRoute(provider, hasDeepSeekKey) {
  if (provider !== DEFAULTS.provider) return null;
  return hasDeepSeekKey ? "deepseek" : "ollama";
}
var UsageError = class extends Error {
};
function readInput(env, name) {
  return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}
function readNumber(env, name, fallback, warn, minimum = 1) {
  const raw = readInput(env, name);
  if (raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    warn(`input \xAB ${name} \xBB illisible (\xAB ${raw} \xBB) : on garde ${fallback}.`);
    return fallback;
  }
  return parsed;
}
function readEffort(env, warn) {
  const raw = readInput(env, "effort").toLowerCase();
  if (raw === "") return DEFAULTS.effort;
  if (isEffort(raw)) return raw;
  warn(
    `input \xAB effort \xBB inconnu (\xAB ${raw} \xBB) : on garde ${DEFAULTS.effort}.
  Valeurs accept\xE9es : ${EFFORTS.join(", ")}.`
  );
  return DEFAULTS.effort;
}
function readBoolean(env, name) {
  return /^(true|1|yes)$/i.test(readInput(env, name));
}
function readBooleanDefaultTrue(env, name) {
  return !/^(false|0|no|off)$/i.test(readInput(env, name));
}
function runUrlFrom(env) {
  const server = env.GITHUB_SERVER_URL?.trim();
  const repo = env.GITHUB_REPOSITORY?.trim();
  const id = env.GITHUB_RUN_ID?.trim();
  return server && repo && id ? `${server}/${repo}/actions/runs/${id}` : "";
}
function runKeyFrom(env) {
  const id = env.GITHUB_RUN_ID?.trim();
  if (!id) return "";
  const attempt2 = env.GITHUB_RUN_ATTEMPT?.trim() || "1";
  return `${id}.${attempt2}`;
}
function isEnabled(env) {
  return !/^(false|0|no|off)$/i.test(readInput(env, "enable"));
}
function readTemperature(env, warn) {
  const raw = readInput(env, "temperature");
  if (raw === "") return DEFAULTS.temperature;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    warn(`input \xAB temperature \xBB illisible (\xAB ${raw} \xBB) : on garde ${DEFAULTS.temperature}.`);
    return DEFAULTS.temperature;
  }
  if (parsed === 0) {
    warn(
      "temperature = 0 sur un mod\xE8le de raisonnement : la review sera plus courte et plus\n  superficielle. Pour de la stabilit\xE9, garde la temp\xE9rature et fixe \xAB seed \xBB."
    );
  }
  return parsed;
}
function readSeed(env, warn) {
  const raw = readInput(env, "seed");
  if (raw === "") return DEFAULTS.seed;
  if (/^(off|none|false)$/i.test(raw)) return void 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    warn(`input \xAB seed \xBB illisible (\xAB ${raw} \xBB) : on garde ${DEFAULTS.seed}.`);
    return DEFAULTS.seed;
  }
  return parsed;
}
function readProvider(env, name, fallback, warn) {
  const raw = readInput(env, name).toLowerCase();
  if (raw === "") return fallback;
  if (isProvider(raw)) return raw;
  warn(
    `input \xAB ${name} \xBB : provider inconnu (\xAB ${raw} \xBB) : on garde ${fallback}.
  Connus : ${PROVIDER_IDS.join(", ")}.`
  );
  return fallback;
}
function resolvePass(env, id, mix, fallback, warn) {
  const provider = readProvider(env, `${id}-provider`, mix?.provider ?? fallback.provider, warn);
  const applicable = mix && provider === mix.provider ? mix : void 0;
  const providerDefault = provider === fallback.provider ? "" : PROVIDERS[provider]?.defaultModel ?? "";
  return {
    provider,
    model: readInput(env, `${id}-model`) || applicable?.model || providerDefault || fallback.model,
    thinking: readInput(env, `${id}-thinking`) || fallback.thinkingWritten || applicable?.thinking || fallback.thinkingDefault
  };
}
function resolvePassConfigs(env, options, warn = () => {
}) {
  const configs = {};
  for (const id of PASS_IDS) {
    const steps = PASSES.find((pass) => pass.id === id)?.thinkingSteps[options.effort] ?? 0;
    const written = id === "merge" ? options.mergeThinking : options.thinking;
    configs[id] = resolvePass(
      env,
      id,
      options.mix[id],
      {
        provider: options.provider,
        model: options.model,
        thinkingWritten: written ? stepDown(written, steps) : "",
        thinkingDefault: id === "merge" ? DEFAULTS.mergeThinking : stepDown(DEFAULTS.thinking, steps)
      },
      warn
    );
  }
  return configs;
}
function resolveConfig({ argv, env, warn = () => {
} }) {
  let pr = null;
  let dryRun = readBoolean(env, "dry-run");
  let model = readInput(env, "model") || env.OLLAMA_REVIEW_MODEL?.trim() || "";
  let countOnly2 = false;
  let variant = readInput(env, "variant") || DEFAULTS.variant;
  let replayMerge2 = "";
  let mergeModelFlag = "";
  let mergeThinkingFlag = "";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--count-only") {
      countOnly2 = true;
      dryRun = true;
    } else if (arg === "--model") {
      const value = argv[++index];
      if (!value) throw new UsageError("\xAB --model \xBB attend un nom de mod\xE8le.");
      model = value;
    } else if (arg === "--variant") {
      const value = argv[++index];
      if (!value) throw new UsageError("\xAB --variant \xBB attend un nom.");
      variant = value;
    } else if (arg === "--replay-merge") {
      const value = argv[++index];
      if (!value) throw new UsageError("\xAB --replay-merge \xBB attend le chemin d\u2019un dump --dry-run.");
      replayMerge2 = value;
      dryRun = true;
    } else if (arg === "--merge-model") {
      const value = argv[++index];
      if (!value) throw new UsageError("\xAB --merge-model \xBB attend un nom de mod\xE8le.");
      mergeModelFlag = value;
    } else if (arg === "--merge-thinking") {
      const value = argv[++index];
      if (!value) throw new UsageError("\xAB --merge-thinking \xBB attend un niveau.");
      mergeThinkingFlag = value;
    } else if (/^#?\d+$/.test(arg)) pr = Number(arg.replace("#", ""));
    else throw new UsageError(`argument inconnu : ${arg}`);
  }
  if (pr === null) {
    const fromInput = readInput(env, "pr");
    if (/^#?\d+$/.test(fromInput)) pr = Number(fromInput.replace("#", ""));
  }
  if (pr === null) {
    const fromEvent = env.PR_NUMBER?.trim();
    if (fromEvent && /^\d+$/.test(fromEvent)) pr = Number(fromEvent);
  }
  if (pr === null) {
    throw new UsageError(
      "num\xE9ro de PR manquant. En CI, renseigne l'input \xAB pr \xBB ; en local : pr-review <num\xE9ro> [--dry-run] [--model <nom>]"
    );
  }
  const doctrineInput = parseList(readInput(env, "doctrine"));
  const effort = readEffort(env, warn);
  const keys = {
    ollama: readInput(env, "ollama-api-key") || env.OLLAMA_API_KEY?.trim() || "",
    deepseek: readInput(env, "deepseek-api-key") || env.DEEPSEEK_API_KEY?.trim() || "",
    openai: readInput(env, "openai-api-key") || env.OPENAI_API_KEY?.trim() || ""
  };
  const provider = readProvider(env, "provider", DEFAULTS.provider, warn);
  const providerDefault = PROVIDERS[provider]?.defaultModel || "";
  if (model === "" && providerDefault === "") {
    warn(
      `provider \xAB ${provider} \xBB sans \xAB model \xBB : cet endpoint n'a pas de catalogue connu,
  donc aucun mod\xE8le par d\xE9faut. Nomme-en un, sinon les appels partiront \xE0 vide.`
    );
  }
  const route = model === "" ? mixRoute(provider, keys.deepseek !== "") : null;
  const passConfigEnv = mergeModelFlag || mergeThinkingFlag ? {
    ...env,
    ...mergeModelFlag ? { "INPUT_MERGE-MODEL": mergeModelFlag } : {},
    ...mergeThinkingFlag ? { "INPUT_MERGE-THINKING": mergeThinkingFlag } : {}
  } : env;
  return {
    pr,
    dryRun,
    model: model || providerDefault || DEFAULTS.model,
    provider,
    // No validation against a list of levels: they vary from one model to
    // another, and a refused level is caught at call time.
    passConfigs: resolvePassConfigs(
      passConfigEnv,
      {
        provider,
        model: model || providerDefault || DEFAULTS.model,
        thinking: readInput(env, "thinking"),
        mergeThinking: readInput(passConfigEnv, "merge-thinking"),
        effort,
        mix: route === null ? {} : mixFor(route)
      },
      warn
    ),
    keys,
    openaiBaseUrl: readInput(env, "openai-base-url").replace(/\/$/, ""),
    openaiPrefixCache: readBoolean(env, "openai-prefix-cache"),
    temperature: readTemperature(env, warn),
    seed: readSeed(env, warn),
    maxFindings: readNumber(env, "max-findings", DEFAULTS.maxFindings, warn),
    softSections: readBoolean(env, "soft-sections"),
    budgetChars: readNumber(env, "budget-chars", DEFAULTS.budgetChars, warn),
    perFileChars: readNumber(env, "per-file-chars", DEFAULTS.perFileChars, warn),
    effort,
    passes: parseList(readInput(env, "passes")),
    windowMinLines: readNumber(
      env,
      "window-min-lines",
      DEFAULTS.windowMinLines[effort],
      warn,
      0
    ),
    // Le cran pose le défaut, l'input explicite l'écrase : régler « effort » ne
    // doit pas rendre un budget écrit à la main silencieusement inopérant.
    importsBudgetChars: readNumber(
      env,
      "imports-budget-chars",
      effort === "lean" ? DEFAULTS.leanImportsBudgetChars : DEFAULTS.importsBudgetChars,
      warn,
      0
    ),
    timeoutMs: readNumber(env, "timeout-minutes", DEFAULTS.timeoutMinutes, warn) * 6e4,
    maxOutputTokens: readNumber(env, "max-output-tokens", DEFAULTS.maxOutputTokens, warn),
    doctrine: doctrineInput.length > 0 ? doctrineInput : [...DEFAULT_DOCTRINE],
    // Le plancher d'abord : ce qui suit ne peut qu'ajouter, jamais retirer.
    skip: [...ALWAYS_SKIPPED, ...parseList(readInput(env, "skip"))],
    projectSummary: readInput(env, "project-summary"),
    countOnly: countOnly2,
    variant,
    githubToken: readInput(env, "github-token") || env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || "",
    announce: readBooleanDefaultTrue(env, "announce"),
    statusCheck: readBoolean(env, "status-check"),
    statusContext: readInput(env, "status-context") || DEFAULTS.statusContext,
    mode: readInput(env, "mode").toLowerCase() === "abort" ? "abort" : "review",
    runUrl: runUrlFrom(env),
    runKey: runKeyFrom(env),
    replayMerge: replayMerge2
  };
}

// pr-review/src/repo.ts
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
function resolveTracked(path, tracked) {
  const normalized = normalizePath(path);
  if (normalized === null) return null;
  if (tracked.includes(normalized)) return normalized;
  const matches = tracked.filter((candidate) => candidate.endsWith(`/${normalized}`));
  return matches.length === 1 ? matches[0] : null;
}
function parseGrep(stdout) {
  const sites = [];
  for (const row of stdout.split("\n")) {
    const [path, line, ...text] = row.split("\0");
    if (!path || !line || text.length === 0) continue;
    sites.push({ path, line: Number(line), text: text.join("\0") });
  }
  return sites;
}
function openRepo(root) {
  let base = root;
  try {
    base = realpathSync(root);
  } catch {
  }
  const inside = (path) => {
    try {
      const real = realpathSync(join(root, path));
      if (!real.startsWith(base + sep) || real.startsWith(join(base, ".git") + sep)) return null;
      return real;
    } catch {
      return null;
    }
  };
  let tracked = [];
  try {
    tracked = runSync("git", ["-C", root, "ls-files", "-z"]).split("\0").filter(Boolean);
  } catch {
  }
  return {
    readFile: (path) => {
      const real = inside(path);
      if (real === null) return null;
      try {
        return readFileSync(real, "utf-8");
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
        const patterns = words.flatMap((word) => ["-e", word]);
        return parseGrep(
          runSync("git", ["-C", root, "grep", "-n", "-z", "-I", "-w", "-F", "--no-color", ...patterns, "--"])
        );
      } catch (error) {
        return error.status === 1 ? [] : null;
      }
    }
  };
}

// pr-review/src/stats.ts
var CHARS_PER_TOKEN = 3.5;
var estimateTokens = (chars) => Math.round(chars / CHARS_PER_TOKEN);
var count = (value) => value.toLocaleString("fr-FR");
function totals(calls) {
  return calls.reduce(
    (sum, call) => ({
      inputTokens: sum.inputTokens + call.inputTokens,
      cachedInputTokens: sum.cachedInputTokens + call.cachedInputTokens,
      outputTokens: sum.outputTokens + call.outputTokens,
      thinkingChars: sum.thinkingChars + call.thinkingChars,
      costUsd: sum.costUsd + (call.costUsd ?? 0),
      // Un appel raté n'a rien coûté qu'on sache chiffrer, mais il a bien été
      // envoyé : ne pas le compter comme un trou de tarification.
      costPartial: sum.costPartial || call.ok && call.costUsd === null
    }),
    {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingChars: 0,
      costUsd: 0,
      costPartial: false
    }
  );
}
function reasoningShare(call) {
  const total = call.thinkingChars + call.contentChars;
  if (call.thinkingChars === 0 || total === 0) return null;
  return call.thinkingChars / total;
}
var formatCost = (usd) => `${usd.toLocaleString("fr-FR", { minimumFractionDigits: 4, maximumFractionDigits: 4 })} $`;
function describeCall(call) {
  const share = reasoningShare(call);
  const reasoning = call.reasoningTokens > 0 ? ` dont ${count(call.reasoningTokens)} de raisonnement` : share === null ? "" : ` dont ~${Math.round(share * 100)} % de raisonnement`;
  const think = call.think ? `, think=${call.think}` : "";
  const cached = call.cachedInputTokens > 0 ? ` dont ${count(call.cachedInputTokens)} en cache` : "";
  const cost = call.costUsd === null ? "" : `, ~${formatCost(call.costUsd)}`;
  return `${call.label} en ${Math.round(call.durationMs / 1e3)} s \xB7 ${call.provider}/${call.model} (${count(call.inputTokens)} tokens en entr\xE9e${cached}, ${count(call.outputTokens)} en sortie${reasoning}${think}${cost}).`;
}
function describeTargets(calls) {
  const byTarget = /* @__PURE__ */ new Map();
  for (const call of calls) {
    const key = `${call.provider}/${call.model}`;
    const labels = byTarget.get(key);
    if (labels) labels.push(call.label);
    else byTarget.set(key, [call.label]);
  }
  return [...byTarget].map(([target, labels]) => `${target} (${labels.join(", ")})`).join(" \xB7 ");
}
var pad = (text, width) => text.padEnd(width);
var padStart = (text, width) => text.padStart(width);
function renderBreakdown(calls, blocks) {
  const labels = calls.map((call) => call.label);
  const targets = calls.map((call) => `${call.provider}/${call.model}`);
  const width = Math.max(...labels.map((label) => label.length), "appel".length);
  const target = Math.max(...targets.map((value) => value.length), "destination".length);
  const priced = calls.some((call) => call.costUsd !== null);
  const rows = calls.map((call, index) => {
    const total = call.instructionChars + call.contextChars;
    const cost = call.costUsd === null ? "\u2014" : `~${formatCost(call.costUsd)}`;
    return `  ${pad(call.label, width)}  ${pad(targets[index], target)}  ${padStart(count(call.instructionChars), 9)}  ${padStart(count(call.contextChars), 10)}  ${padStart(count(total), 10)}  ${padStart(`~${count(estimateTokens(total))}`, 10)}` + (priced ? `  ${padStart(cost, 12)}` : "");
  });
  const grand = calls.reduce((sum, call) => sum + call.instructionChars + call.contextChars, 0);
  const grandCost = calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0);
  const header = `  ${pad("appel", width)}  ${pad("destination", target)}  ${padStart("consignes", 9)}  ${padStart("contexte", 10)}  ${padStart("total", 10)}  ${padStart("\u2248 tokens", 10)}` + (priced ? `  ${padStart("\u2248 entr\xE9e", 12)}` : "");
  const rule = `  ${"\u2500".repeat(width + target + 48 + (priced ? 14 : 0))}`;
  return [
    header,
    ...rows,
    rule,
    `  ${pad("total entr\xE9e", width)}  ${pad("", target)}  ${padStart("", 9)}  ${padStart("", 10)}  ${padStart(count(grand), 10)}  ${padStart(`~${count(estimateTokens(grand))}`, 10)}` + (priced ? `  ${padStart(`~${formatCost(grandCost)}`, 12)}` : ""),
    `  dont : ${describeBlocks(blocks)}`,
    "",
    "  Tokens estim\xE9s : caract\xE8res \xF7 " + CHARS_PER_TOKEN + ". Les caract\xE8res, eux, sont exacts.",
    ...priced ? [
      "  Co\xFBt : ENTR\xC9E seule, au tarif plein, sans cache. La sortie n'est pas devinable\n  avant l\u2019appel, et le cache ne se constate qu\u2019apr\xE8s."
    ] : []
  ].join("\n");
}
function describeBlocks(blocks) {
  const total = blocks.system + blocks.diff + blocks.touched + blocks.imported + blocks.callSites + blocks.meta;
  if (total === 0) return "rien";
  const share = (value) => `${Math.round(value / total * 100)} %`;
  return [
    `diff ${share(blocks.diff)}`,
    `fichiers touch\xE9s ${share(blocks.touched)}`,
    `imports ${share(blocks.imported)}`,
    `appelants ${share(blocks.callSites)}`,
    `syst\xE8me ${share(blocks.system)}`,
    `reste ${share(blocks.meta)}`
  ].join(" \xB7 ");
}
var statsLine = (payload) => `::stats::${JSON.stringify(payload)}`;
function parseStatsLine(dump) {
  let last = null;
  for (const line of dump.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("::stats::")) last = trimmed;
  }
  if (last === null) {
    throw new Error(
      "aucune ligne \xAB ::stats:: \xBB dans ce dump : produis-le avec \xAB pr-review <n\xB0 PR> --dry-run > dump.log \xBB."
    );
  }
  return JSON.parse(last.slice("::stats::".length));
}

// pr-review/src/render.ts
var MARKER = "<!-- aristarque -->";
function runTag(key) {
  return `<!-- aristarque-run: ${key} -->`;
}
function withRunTag(body, key) {
  return `${body}

${runTag(key)}`;
}
var HEADING = "## Aristarque \u2014 review automatique";
var FIRST_HEADING = "## Verdict";
var MAX_LENGTH = 12e3;
function extractReview(content, heading = FIRST_HEADING) {
  const withoutTags = content.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, "").trim();
  const start = withoutTags.lastIndexOf(heading);
  if (start !== -1) return withoutTags.slice(start).trim();
  if (withoutTags.length > MAX_LENGTH) {
    return `_Le mod\xE8le n'a pas suivi le gabarit. Fin de sa r\xE9ponse, tronqu\xE9e :_

${withoutTags.slice(-MAX_LENGTH)}`;
  }
  return withoutTags;
}
function linkifyPaths(markdown, options) {
  return mapOutsideFences(
    markdown,
    (segment) => segment.replace(/`([^`\n]+)`/g, (match, inner) => {
      const parsed = /^(.+?)(?::(\d+))?$/.exec(inner.trim());
      const path = parsed?.[1];
      const line = parsed?.[2];
      if (!path || !options.knownPaths.has(path)) return match;
      const anchor = line ? `#L${line}` : "";
      return `[${match}](${options.repoUrl}/blob/${options.headSha}/${path}${anchor})`;
    })
  );
}
function mapOutsideFences(markdown, transform) {
  const parts = markdown.split(/(^```[\s\S]*?^```[ \t]*$)/gm);
  return parts.map((part) => part.startsWith("```") ? part : transform(part)).join("");
}
function formatDuration(ms) {
  const seconds = Math.round(ms / 1e3);
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")} s`;
}
var count2 = (value) => value.toLocaleString("fr-FR");
function renderFooter(footer) {
  const cached = footer.cachedInputTokens > 0 ? ` (dont ${count2(footer.cachedInputTokens)} en cache)` : "";
  const bits = [
    footer.models,
    `effort ${footer.effort}`,
    formatDuration(footer.durationMs),
    `${count2(footer.inputTokens)} tokens en entr\xE9e${cached}, ${count2(footer.outputTokens)} en sortie`
  ];
  if (footer.costUsd > 0) {
    bits.push(`${footer.costPartial ? "au moins " : "~"}${formatCost(footer.costUsd)}`);
  }
  if (footer.thinkingChars >= 1024) {
    bits.push(`${count2(Math.round(footer.thinkingChars / 1024))} Ko de raisonnement`);
  }
  if (footer.imported > 0) {
    const withheld = footer.importsWithheld.length > 0 ? ` (hors ${footer.importsWithheld.map((label) => `\xAB ${label} \xBB`).join(", ")})` : "";
    bits.push(`${footer.imported} fichier(s) import\xE9s joints en contexte${withheld}`);
  }
  if (footer.trimmedImports > 0) {
    bits.push(`${footer.trimmedImports} import(s) r\xE9duits aux d\xE9clarations que le diff nomme`);
  }
  if (footer.callSites > 0) {
    bits.push(`usages des symboles modifi\xE9s montr\xE9s dans ${footer.callSites} fichier(s)`);
  }
  if (footer.triage === null) bits.push("trouvailles non confront\xE9es au d\xE9p\xF4t");
  else if (footer.triage.findings > 0) {
    const { findings, refuted, confirmed, unsettled } = footer.triage;
    bits.push(
      `${findings} trouvaille(s) confront\xE9es au d\xE9p\xF4t : ${refuted} d\xE9mentie(s), ${confirmed} confirm\xE9e(s), ${unsettled} non tranch\xE9e(s)`
    );
  }
  if (footer.skipped.length > 0) {
    bits.push(`${footer.skipped.length} fichier(s) g\xE9n\xE9r\xE9s ignor\xE9s`);
  }
  if (footer.omitted.length > 0) {
    bits.push(`diff seul (sans contexte complet) pour ${footer.omitted.join(", ")}`);
  }
  if (footer.windowed.length > 0) {
    bits.push(
      footer.windowed.length > 4 ? `${footer.windowed.length} fichier(s) fournis par extraits autour des changements` : `extraits autour des changements pour ${footer.windowed.join(", ")}`
    );
  }
  for (const { label, reason } of footer.skippedPasses) {
    bits.push(`passe \xAB ${label} \xBB non lanc\xE9e (${reason})`);
  }
  if (footer.failedPasses.length > 0) {
    const quoted2 = footer.failedPasses.map((pass) => `\xAB ${pass} \xBB`);
    const plural = quoted2.length > 1 ? "s" : "";
    bits.push(`\u26A0 passe${plural} ${enumerate2(quoted2)} non aboutie${plural}`);
  }
  const line = `<sub>${bits.join(" \xB7 ")}</sub>`;
  if (footer.calls.length === 0) return line;
  const items = footer.calls.map((call) => `- ${call}`).join("\n");
  return `${line}

<details><summary><sub>D\xE9tail par appel</sub></summary>

${items}

</details>`;
}
function enumerate2(items) {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} et ${items[items.length - 1]}`;
}
function renderComment(input) {
  const body = linkifyPaths(extractReview(input.review), input);
  return `${MARKER}
${HEADING}

${body}

---

${renderFooter(input.footer)}`;
}
function renderPartialComment(input) {
  const blocks = input.passes.map((pass) => `### ${pass.label}

${linkifyPaths(pass.findings.trim(), input)}`).join("\n\n");
  return `${MARKER}
${HEADING}

_La synth\xE8se n'a pas pu \xEAtre produite (${input.reason}). Voici les trouvailles brutes des passes qui
ont abouti : ni tri\xE9es, ni d\xE9dupliqu\xE9es, ni plafonn\xE9es._

${blocks}

---

${renderFooter(input.footer)}`;
}
function renderFailureComment(reason, model) {
  return `${MARKER}
${HEADING}

La review n'a pas pu \xEAtre produite : ${reason}

<sub>Mod\xE8le vis\xE9 : ${model}. Le check reste vert, cette review n'est pas bloquante.</sub>`;
}
var PENDING_HEADING = "\u23F3 **Review en cours.**";
function isPendingComment(body) {
  return body.includes(PENDING_HEADING);
}
function renderPendingComment(input) {
  const lines = input.passes.map((label) => `- ${label}`).join("\n");
  return `${MARKER}
${HEADING}

${PENDING_HEADING} ${input.passes.length} passe(s) partent maintenant, puis leur fusion ;
comptez plusieurs minutes. Ce commentaire sera remplac\xE9 par le rapport.

${lines}
${input.runUrl ? `
<sub>[Suivre le run](${input.runUrl})</sub>` : ""}`;
}
function renderAbortedComment(runUrl) {
  return `${MARKER}
${HEADING}

\u26A0\uFE0F **Review interrompue** avant d'avoir rendu quoi que ce soit \u2014 run annul\xE9, ou d\xE9lai d\xE9pass\xE9.
Cette PR n'a pas \xE9t\xE9 relue. Commenter \xAB @aristarque review \xBB pour la relancer.
${runUrl ? `
<sub>[Voir le run](${runUrl})</sub>` : ""}`;
}

// pr-review/src/index.ts
var WINDOW = {
  pad: 60,
  head: 40,
  joinGap: 25,
  maxCoverage: 0.7
};
var EVIDENCE_BUDGET_CHARS = 5e4;
var LOCAL_RUN_KEY = `local-${process.pid}-${Date.now()}`;
var DEFAULT_KEY_REFS = {
  ollama: "op://Personal/Ollama/add more/api_key",
  deepseek: "op://Personal/DeepSeek/api_key"
};
function repoRoot() {
  return process.env.GITHUB_WORKSPACE ?? process.cwd();
}
function readDoctrine(root, paths) {
  const files = [];
  for (const path of paths) {
    try {
      files.push({ path, content: readFileSync2(join2(root, path), "utf-8") });
    } catch {
      console.log(`\xB7 ${path} : absent, ignor\xE9.`);
    }
  }
  if (files.length === 0) {
    console.warn(
      `\u26A0 Aucun fichier de doctrine trouv\xE9 parmi : ${paths.join(", ")}.
  La review tournera sur des crit\xE8res g\xE9n\xE9riques. Renseigne l'input \xAB doctrine \xBB.`
    );
  }
  return files;
}
function readFacts(repo) {
  const workflows = repo.tracked.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)).map((path) => ({ path, content: repo.readFile(path) ?? "" }));
  return { today: (/* @__PURE__ */ new Date()).toISOString().slice(0, 10), ci: ciSteps(workflows) };
}
async function warnOnDetachedContext(headSha) {
  const head = await currentHeadSha();
  if (head && head !== headSha) {
    console.warn(
      `\u26A0 Le d\xE9p\xF4t est sur ${head.slice(0, 8)}, la PR sur ${headSha.slice(0, 8)} : le contenu lu ne
  correspond pas au diff. Pour un r\xE9glage de prompt fid\xE8le, fais d'abord \xAB gh pr checkout \xBB.`
    );
    return true;
  }
  return false;
}
async function keyFrom1Password(provider) {
  if (process.env.GITHUB_ACTIONS === "true") return "";
  const ref = process.env[`${provider.toUpperCase()}_API_KEY_REF`] ?? DEFAULT_KEY_REFS[provider];
  if (!ref) return "";
  try {
    return (await run("op", ["read", ref])).trim();
  } catch {
    console.warn(`\u26A0 Cl\xE9 ${provider} absente et lecture de ${ref} impossible (1Password verrouill\xE9 ?).`);
    return "";
  }
}
function endpointFor(config, target) {
  const spec = PROVIDERS[target.provider];
  if (!spec) return null;
  const baseUrl = target.provider === "openai" ? (
    // Le provider générique n'existe que pour viser l'adresse qu'on lui
    // donne. `openai-base-url` ne vaut QUE pour lui : appliquée à DeepSeek,
    // elle enverrait la review chez le voisin sans que rien ne le dise.
    config.openaiBaseUrl
  ) : (
    // `OLLAMA_HOST` est historique et documenté ; le motif vaut pour tout
    // provider qui a une base par défaut, ce qui donne un bac à sable local
    // gratuit. Le provider générique n'en est pas : son adresse ne vient que
    // de `openai-base-url`, faute de défaut à surcharger.
    (process.env[`${target.provider.toUpperCase()}_HOST`] ?? spec.defaultBaseUrl).replace(
      /\/$/,
      ""
    )
  );
  const apiKey = config.keys[target.provider] ?? "";
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey };
}
function warnOnClearTextKey(config, targets) {
  const risky = /* @__PURE__ */ new Set();
  for (const target of targets) {
    const endpoint = endpointFor(config, target);
    if (!endpoint) continue;
    if (/^https:/i.test(endpoint.baseUrl)) continue;
    if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(endpoint.baseUrl)) continue;
    risky.add(endpoint.baseUrl);
  }
  for (const baseUrl of risky) {
    console.warn(
      `\u26A0 ${baseUrl} n'est pas en HTTPS : la cl\xE9 part en clair dans un en-t\xEAte.
  Acceptable sur un h\xF4te local, jamais vers un endpoint distant.`
    );
  }
}
function cachesPrefixes(config, provider) {
  if (provider === "openai") return config.openaiPrefixCache;
  return PROVIDERS[provider]?.prefixCache ?? false;
}
function sizes(messages) {
  const context = messages.find((message) => message.role === "user");
  const total = messages.reduce((sum, message) => sum + message.content.length, 0);
  const contextChars = context?.content.length ?? 0;
  return { instructionChars: total - contextChars, contextChars };
}
async function callModel(config, run2, args) {
  const { target } = args;
  const shape = {
    id: args.id,
    label: args.label,
    provider: target.provider,
    model: target.model,
    // Le niveau DEMANDÉ. Un appel qui aboutit le remplace par celui qui a été
    // joué, que le repli a pu changer en cours de route ; un appel raté le
    // garde, faute d'avoir jamais rien retenu.
    think: target.thinking,
    ...sizes(args.messages)
  };
  const endpoint = endpointFor(config, target);
  let result;
  try {
    if (endpoint === null) {
      throw new LlmError(`aucun endpoint utilisable pour \xAB ${target.provider} \xBB`);
    }
    result = await PROVIDERS[target.provider].client({
      apiKey: endpoint.apiKey,
      baseUrl: endpoint.baseUrl,
      model: target.model,
      messages: args.messages,
      think: target.thinking,
      temperature: config.temperature,
      seed: config.seed,
      timeoutMs: config.timeoutMs,
      maxOutputTokens: config.maxOutputTokens,
      onRetry: (reason) => console.warn(`\u26A0 [${args.label}] ${reason} \u2014 nouvelle tentative dans 20 s.`),
      onDowngrade: (event) => console.warn(`\u26A0 [${args.label}] ${describeDowngrade(event, target.model)}`)
    });
  } catch (error) {
    const reason = error instanceof LlmError ? error.message : String(error);
    console.error(`\u2717 ${args.label} : ${reason}`);
    run2.failures.push(reason);
    run2.calls.push({
      ...shape,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      thinkingChars: 0,
      contentChars: 0,
      durationMs: 0,
      costUsd: null,
      ok: false
    });
    return null;
  }
  const stat = {
    ...shape,
    think: result.think,
    inputTokens: result.usage.inputTokens,
    cachedInputTokens: result.usage.cachedInputTokens,
    outputTokens: result.usage.outputTokens,
    reasoningTokens: result.usage.reasoningTokens,
    thinkingChars: result.thinkingChars,
    contentChars: result.content.length,
    durationMs: result.durationMs,
    // Le régime horaire au moment de l'appel : DeepSeek facture moitié prix
    // hors des heures pleines, et supposer le pire gonflerait de deux le seul
    // chiffre qui sert à juger cette refonte.
    costUsd: estimateCost(target.provider, target.model, result.usage, isPeakHour(/* @__PURE__ */ new Date())),
    ok: true
  };
  run2.calls.push(stat);
  console.log(`\u2713 ${describeCall(stat)}`);
  return result;
}
function planPasses(config, promptOptions, meta, context, passes) {
  return passes.map((pass) => {
    const target = config.passConfigs[pass.id];
    const seen = contextFor(context, pass.imports[config.effort]);
    const messages = buildPassMessages(pass, promptOptions, meta, seen);
    return {
      pass,
      target,
      messages,
      seen,
      provider: target.provider,
      model: target.model,
      chars: messages.reduce((sum, message) => sum + message.content.length, 0),
      cacheable: cachesPrefixes(config, target.provider)
    };
  });
}
async function runPasses(config, run2, plan) {
  const groups = await Promise.all(
    groupForCache(plan).map(async (group) => {
      const outcomes = [];
      for (const { pass, target, messages } of group) {
        const result = await callModel(config, run2, {
          id: pass.id,
          target,
          messages,
          label: `passe ${pass.label}`
        });
        if (result !== null) {
          outcomes.push({ pass, findings: extractReview(result.content, PASS_HEADING) });
        }
      }
      return outcomes;
    })
  );
  const done = new Map(groups.flat().map((outcome) => [outcome.pass, outcome]));
  return plan.map(({ pass }) => done.get(pass)).filter((outcome) => outcome !== void 0);
}
function breakdown(plan) {
  const first = plan[0];
  const sum = (files) => files.reduce((total, file) => total + file.numbered.length, 0);
  const seen = first?.seen;
  const measured = first ? sizes(first.messages) : { instructionChars: 0, contextChars: 0 };
  const diff = seen?.diff.length ?? 0;
  const touched = sum(seen?.files ?? []);
  const imported = sum(seen?.imported ?? []);
  const callSites = sum(seen?.callSites.files ?? []);
  return {
    // Le préambule commun ET l'objectif de la passe : les deux sont de la
    // consigne, quel que soit le rôle du message qui les porte.
    system: measured.instructionChars,
    diff,
    touched,
    imported,
    callSites,
    // Ce qui reste du bloc de contexte : titre, description, liste des fichiers
    // et bannières. Déduit plutôt que recompté, pour que la somme des parts
    // fasse toujours exactement le prompt envoyé.
    meta: Math.max(0, measured.contextChars - diff - touched - imported - callSites)
  };
}
function countOnly(config, plan, context) {
  const calls = plan.map(({ pass, target, messages }) => {
    const measured = sizes(messages);
    const inputTokens = estimateTokens(measured.instructionChars + measured.contextChars);
    return {
      id: pass.id,
      label: `passe ${pass.label}`,
      provider: target.provider,
      model: target.model,
      think: target.thinking,
      ...measured,
      inputTokens,
      // Rien n'est encore parti : aucun cache ne peut être supposé, et le
      // supposer flatterait précisément le chiffre qu'on veut vérifier.
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      thinkingChars: 0,
      contentChars: 0,
      durationMs: 0,
      costUsd: estimateCost(
        target.provider,
        target.model,
        { inputTokens, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
        isPeakHour(/* @__PURE__ */ new Date())
      ),
      ok: true
    };
  });
  console.log(
    `
PR #${config.pr} \xB7 ${context.files.length} fichier(s) touch\xE9s \xB7 ${context.imported.length} import\xE9(s) \xB7 variante \xAB ${config.variant} \xBB
`
  );
  console.log(renderBreakdown(calls, breakdown(plan)));
  console.log(
    "\n  La fusion n\u2019est pas compt\xE9e : son entr\xE9e est faite des trouvailles des passes,\n  qui n\u2019existent pas sans appel, et des extraits qu\u2019elles citent. Compter 3 000 \xE0\n  16 000 tokens."
  );
  for (const group of groupForCache(plan).filter((chain) => chain.length > 1)) {
    console.log(
      `
  ${group.map(({ pass }) => `\xAB ${pass.label} \xBB`).join(" puis ")} : m\xEAme destination,
  donc lanc\xE9es \xE0 la suite pour que la seconde rejoue le pr\xE9fixe de la premi\xE8re en cache.`
    );
    console.log(`  ${describePrefix(group)}`);
  }
}
function describePrefix(group) {
  const shared = group.reduce((prefix, { messages }) => {
    const whole = messages.map((message) => message.content).join("\n");
    if (prefix === null) return whole;
    let cut = 0;
    while (cut < prefix.length && cut < whole.length && prefix[cut] === whole[cut]) cut += 1;
    return prefix.slice(0, cut);
  }, null);
  const chars = shared?.length ?? 0;
  const smallest = Math.min(...group.map(({ chars: total }) => total));
  const share = Math.round(chars / smallest * 100);
  if (share < 90) {
    return `\u26A0 pr\xE9fixe commun : ${chars.toLocaleString("fr-FR")} caract\xE8res seulement, soit ${share} %
    du plus court des deux prompts. Le cache ne portera que sur cette part : une consigne
    accord\xE9e diff\xE9remment selon la passe a d\xFB diverger avant le contexte.`;
  }
  return `pr\xE9fixe commun : ${chars.toLocaleString("fr-FR")} caract\xE8res, ~${chars > 0 ? Math.round(chars / 3.5).toLocaleString("fr-FR") : 0} tokens r\xE9utilisables.`;
}
function resolveTarget(config, id, label, warn) {
  const target = config.passConfigs[id];
  if (endpointFor(config, target) !== null) return target;
  const fallback = { ...target, provider: config.provider, model: config.model };
  if (endpointFor(config, fallback) === null) return null;
  warn(
    `\xAB ${label} \xBB : aucune cl\xE9 pour \xAB ${target.provider} \xBB.
  Repli sur ${fallback.provider}/${fallback.model}, qui en a une.`
  );
  config.passConfigs[id] = fallback;
  return fallback;
}
function usableTargets(config, passes, warn) {
  const runnable = [];
  const skipped = [];
  for (const pass of passes) {
    if (resolveTarget(config, pass.id, `passe ${pass.label}`, warn) !== null) {
      runnable.push(pass);
    } else {
      skipped.push({
        label: pass.label,
        reason: `aucune cl\xE9 pour \xAB ${config.passConfigs[pass.id].provider} \xBB`
      });
    }
  }
  return { run: runnable, skipped };
}
function reporterFor(config, repo, headSha) {
  const mute = config.dryRun || config.countOnly;
  const status = async (state, description) => {
    if (mute || !config.statusCheck) return;
    try {
      await postStatus(repo, headSha, {
        state,
        context: config.statusContext,
        description,
        targetUrl: config.runUrl || void 0
      });
      console.log(`Statut \xAB ${config.statusContext} \xBB \u2192 ${state}.`);
    } catch (error) {
      console.warn(`\u26A0 Statut \xAB ${config.statusContext} \xBB non pos\xE9 : ${String(error)}`);
    }
  };
  return {
    async announce(passes) {
      if (mute || !config.announce) return;
      try {
        const tag = runTag(config.runKey || LOCAL_RUN_KEY);
        const body = withRunTag(renderPendingComment({ passes, runUrl: config.runUrl }), config.runKey || LOCAL_RUN_KEY);
        await upsertComment(repo, config.pr, MARKER, tag, body);
        console.log(`Annonce pos\xE9e sur la PR #${config.pr}.`);
      } catch (error) {
        console.warn(`\u26A0 Annonce non pos\xE9e : ${String(error)}`);
      }
    },
    async settle(state, description, body) {
      if (body !== void 0 && !mute) {
        const tag = runTag(config.runKey || LOCAL_RUN_KEY);
        await upsertComment(repo, config.pr, MARKER, tag, withRunTag(body, config.runKey || LOCAL_RUN_KEY));
        if (state === "success") {
          try {
            const collapsed = await minimizeOtherReports(repo, config.pr, MARKER, tag);
            if (collapsed > 0) console.log(`${collapsed} ancien(s) rapport(s) repli\xE9(s) comme p\xE9rim\xE9s.`);
          } catch (error) {
            console.warn(`\u26A0 Repliage des anciens rapports \xE9chou\xE9 : ${String(error)}`);
          }
        }
      }
      await status(state, description);
    }
  };
}
async function abort(config, reason = "run annul\xE9 ou d\xE9lai d\xE9pass\xE9") {
  const repo = await resolveRepo();
  const meta = await fetchPrMeta(config.pr);
  const report = reporterFor(config, repo, meta.headSha);
  const existing = await findMarkedComment(repo, config.pr, MARKER, runTag(config.runKey || LOCAL_RUN_KEY)).catch(() => null);
  const pending = existing === null || isPendingComment(existing.body);
  if (!pending) {
    console.log("Le rapport est d\xE9j\xE0 pos\xE9 : seul le statut est conclu.");
    await report.settle("success", "review rendue");
    return;
  }
  await report.settle("error", `review interrompue (${reason})`, renderAbortedComment(config.runUrl));
  console.log(`Review de la PR #${config.pr} d\xE9clar\xE9e interrompue.`);
}
function mergeInput(config, repo, meta, outcomes, source, facts) {
  const numbered = [];
  const findings = [];
  for (const { pass, findings: text } of outcomes) {
    const next = numberFindings(text, findings.length);
    numbered.push({ pass, findings: next.text });
    findings.push(...next.findings);
  }
  const evidence = source === null ? { text: "", paths: [] } : gatherEvidence({
    // A suggestion is not published unless asked for: proving it would
    // spend the room of the findings that are.
    findings: findings.filter((entry) => config.softSections || entry.label !== "suggestion"),
    resolve: source.resolve,
    readFile: source.readFile,
    search: source.search,
    isExcluded: compileMatcher(config.skip),
    budgetChars: EVIDENCE_BUDGET_CHARS
  });
  const checked = evidence.text === "" ? 0 : findings.length;
  const shown = checked > 0 ? numbered : outcomes;
  const messages = [
    {
      role: "system",
      content: buildMergeSystemPrompt({
        repo,
        maxFindings: config.maxFindings,
        softSections: config.softSections,
        passes: outcomes.map((outcome) => outcome.pass),
        evidence: checked > 0
      })
    },
    { role: "user", content: buildMergeUserPrompt(meta, shown, { facts, evidence: evidence.text }) }
  ];
  return { messages, findings: findings.length, checked, evidence };
}
function countTriage(merge, content) {
  if (merge.findings === 0) return { findings: 0, refuted: 0, confirmed: 0, unsettled: 0 };
  const triage = merge.checked > 0 ? parseTriage(content) : null;
  if (triage === null) return null;
  return {
    findings: merge.checked,
    refuted: triage.refuted.length,
    confirmed: triage.confirmed.length,
    unsettled: triage.unsettled.length
  };
}
async function review(config) {
  const root = repoRoot();
  console.log(`Lecture de la PR #${config.pr}\u2026`);
  const [repo, meta, rawDiff] = await Promise.all([
    resolveRepo(),
    fetchPrMeta(config.pr),
    fetchPrDiff(config.pr)
  ]);
  const detached = await warnOnDetachedContext(meta.headSha);
  const report = reporterFor(config, repo, meta.headSha);
  await report.settle("pending", "review en cours");
  const isSkipped = compileMatcher(config.skip);
  if (detached && config.windowMinLines > 0) {
    console.warn("  Fen\xEAtrage d\xE9sactiv\xE9 pour cette ex\xE9cution : les plages du diff ne seraient pas fiables.");
  }
  const checkout = openRepo(root);
  const context = assembleContext({
    rawDiff,
    prFiles: meta.files,
    isSkipped,
    window: config.windowMinLines > 0 && !detached ? { ...WINDOW, minLines: config.windowMinLines } : null,
    budget: {
      totalChars: config.budgetChars,
      perFileChars: config.perFileChars,
      importedChars: config.importsBudgetChars
    },
    readFile: checkout.readFile,
    exists: checkout.exists,
    // `full` promises whole files. The call sites it never had are added at
    // every level: they are what its regression pass is asked to look at.
    trimImports: config.effort !== "full",
    search: checkout.search
  });
  if (context.diff.trim() === "") {
    console.log("Aucun fichier relisible dans cette PR (g\xE9n\xE9r\xE9s, binaires ou lockfiles seulement).");
    await report.settle("success", "aucun fichier relisible");
    return;
  }
  const promptOptions = {
    repo,
    projectSummary: config.projectSummary,
    doctrine: readDoctrine(root, config.doctrine),
    facts: readFacts(checkout)
  };
  const doctrine = promptOptions.doctrine;
  const selection = selectPasses(
    { files: meta.files.filter((file) => !isSkipped(file.path)), hasDoctrine: doctrine.length > 0 },
    {
      auto: config.effort !== "full",
      forced: config.passes,
      warn: (message) => console.warn(`\u26A0 ${message}`)
    }
  );
  if (!config.countOnly) {
    const usable = usableTargets(config, selection.run, (message) => console.warn(`\u26A0 ${message}`));
    selection.run = usable.run;
    selection.skipped.push(...usable.skipped);
  }
  const plan = planPasses(config, promptOptions, meta, context, selection.run);
  console.log(
    `Contexte : ${context.files.length} fichier(s) touch\xE9s, ${context.imported.length} import\xE9(s), usages dans ${context.callSites.files.length} fichier(s), ${plan.length} passe(s) + fusion (effort ${config.effort}).`
  );
  for (const { pass, target } of plan) {
    console.log(`\xB7 passe \xAB ${pass.label} \xBB \u2192 ${target.provider}/${target.model}, think=${target.thinking || "d\xE9faut"}.`);
  }
  for (const { label, reason } of selection.skipped) {
    console.log(`\xB7 passe \xAB ${label} \xBB non lanc\xE9e : ${reason}.`);
  }
  warnOnClearTextKey(config, plan.map(({ target }) => target));
  if (config.seed !== void 0) {
    const ignoring = [...new Set(plan.map(({ target }) => target.provider))].filter(
      (provider) => PROVIDERS[provider]?.supportsSeed === false
    );
    if (ignoring.length > 0) {
      console.warn(
        `\u26A0 \xAB seed \xBB n'est pas transmis \xE0 ${ignoring.join(", ")} : ce param\xE8tre n'y est pas
  document\xE9. Ces passes varieront d\u2019une ex\xE9cution \xE0 l\u2019autre.`
      );
    }
  }
  if (config.countOnly) {
    countOnly(config, plan, context);
    return;
  }
  if (plan.length === 0) {
    const reason = selection.skipped.map(({ label, reason: why }) => `\xAB ${label} \xBB : ${why}`).join(" ; ");
    console.error(`\xC9chec de la review : aucune passe lan\xE7able (${reason}).`);
    await report.settle("failure", `aucune passe lan\xE7able : ${reason}`, renderFailureComment(reason, config.model));
    return;
  }
  await report.announce(plan.map(({ pass }) => pass.label));
  const started = Date.now();
  const run2 = { calls: [], failures: [] };
  const outcomes = await runPasses(config, run2, plan);
  const targets = [...new Set(plan.map(({ target }) => `${target.provider}/${target.model}`))];
  if (outcomes.length === 0) {
    const reason = run2.failures[0] ?? "raison inconnue";
    console.error(`\xC9chec de la review : aucune passe n'a abouti (${reason}).`);
    await report.settle(
      "failure",
      `aucune passe n'a abouti : ${reason}`,
      renderFailureComment(reason, targets.join(", ") || config.model)
    );
    return;
  }
  const mergeTarget = resolveTarget(
    config,
    "merge",
    "fusion",
    (message) => console.warn(`\u26A0 ${message}`)
  );
  if (mergeTarget === null) {
    const reason = `aucune cl\xE9 pour \xAB ${config.passConfigs.merge.provider} \xBB`;
    console.error(`\u2717 fusion : ${reason}`);
    run2.failures.push(reason);
  }
  const facts = promptOptions.facts;
  const merge = mergeInput(config, repo, meta, outcomes, detached ? null : checkout, facts);
  if (merge.checked > 0) {
    console.log(
      `Fusion : ${merge.checked} trouvaille(s) confront\xE9es \xE0 ${merge.evidence.paths.length} fichier(s) du d\xE9p\xF4t.`
    );
  }
  const merged = mergeTarget === null ? null : await callModel(config, run2, {
    id: "merge",
    target: mergeTarget,
    messages: merge.messages,
    label: "fusion"
  });
  const triage = merged === null ? null : countTriage(merge, merged.content);
  const server = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/$/, "");
  const shared = {
    repoUrl: `${server}/${repo}`,
    headSha: meta.headSha,
    // Les fichiers importés sont de vrais fichiers du dépôt : les lier est juste.
    // Le filtre garde son rôle contre les chemins que le modèle invente.
    knownPaths: knownPaths(meta, context, merge.evidence),
    footer: {
      models: describeTargets(run2.calls.filter((call) => call.ok)),
      durationMs: Date.now() - started,
      ...totals(run2.calls),
      calls: run2.calls.filter((call) => call.ok).map(describeCall),
      skipped: context.skipped,
      omitted: context.omitted,
      windowed: context.windowed,
      imported: context.imported.length,
      trimmedImports: context.trimmedImports,
      callSites: context.callSites.files.length,
      triage,
      effort: config.effort,
      // Ce que le cran a retiré, nommément. Le pied de page promet de déclarer
      // toute coupe ; taire à quelles passes les imports ont manqué laisserait
      // le lecteur croire que les trois ont jugé sur le même contexte.
      importsWithheld: selection.run.filter((pass) => !pass.imports[config.effort]).map((pass) => pass.label),
      // Les passes lancées qui n'ont pas abouti : un incident. Distinct de
      // celles qu'on n'a pas lancées, qui est une décision.
      failedPasses: selection.run.filter((pass) => !outcomes.some((outcome) => outcome.pass === pass)).map((pass) => pass.label),
      skippedPasses: selection.skipped
    }
  };
  const comment = merged === null ? renderPartialComment({
    ...shared,
    reason: run2.failures.at(-1) ?? "raison inconnue",
    passes: outcomes.map((outcome) => ({ label: outcome.pass.label, findings: outcome.findings }))
  }) : renderComment({ ...shared, review: merged.content });
  console.log(
    statsLine({
      pr: config.pr,
      repo,
      headSha: meta.headSha,
      model: config.model,
      variant: config.variant,
      calls: run2.calls,
      blocks: breakdown(plan),
      findings: config.dryRun ? Object.fromEntries(outcomes.map((outcome) => [outcome.pass.id, outcome.findings])) : {},
      triage
    })
  );
  if (config.dryRun) {
    console.log("\n\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 review (dry-run, non post\xE9e) \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\n");
    console.log(comment);
    return;
  }
  await report.settle(
    "success",
    merged === null ? "review rendue, sans fusion" : "review rendue",
    comment
  );
  console.log(`Review post\xE9e sur la PR #${config.pr}.`);
}
async function replayMerge(config) {
  let dump;
  try {
    dump = readFileSync2(config.replayMerge, "utf-8");
  } catch (error) {
    console.error(
      `\u2717 rejeu de la fusion : lecture de \xAB ${config.replayMerge} \xBB impossible (${String(error)}).`
    );
    return;
  }
  let payload;
  try {
    payload = parseStatsLine(dump);
  } catch (error) {
    console.error(`\u2717 rejeu de la fusion : ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (!payload.findings || typeof payload.findings !== "object" || Object.keys(payload.findings).length === 0) {
    console.error(
      "\u2717 rejeu de la fusion : la ligne \xAB ::stats:: \xBB ne porte aucune trouvaille (dump produit sans \xAB --dry-run \xBB ?)."
    );
    return;
  }
  if (payload.pr !== config.pr) {
    console.error(
      `\u2717 rejeu de la fusion : le dump porte sur la PR #${payload.pr}, pas sur #${config.pr}.`
    );
    return;
  }
  if (payload.repo && process.env.GH_REPO && process.env.GH_REPO !== payload.repo) {
    console.error(
      `\u2717 rejeu de la fusion : GH_REPO=${process.env.GH_REPO} diff\xE8re du d\xE9p\xF4t du dump (${payload.repo}).`
    );
    return;
  }
  if (payload.repo) process.env.GH_REPO = payload.repo;
  const [repo, meta] = await Promise.all([resolveRepo(), fetchPrMeta(config.pr)]);
  if (payload.headSha && payload.headSha !== meta.headSha) {
    console.error(
      `\u2717 rejeu de la fusion : la PR a boug\xE9 depuis le dump (${payload.headSha} \u2192 ${meta.headSha}) : recr\xE9e-le.`
    );
    return;
  }
  const byId = new Map(PASSES.map((pass) => [pass.id, pass]));
  const outcomes = [];
  for (const pass of PASSES) {
    const findings = payload.findings[pass.id];
    if (findings !== void 0) outcomes.push({ pass, findings });
  }
  for (const id of Object.keys(payload.findings)) {
    if (!byId.has(id)) console.warn(`\u26A0 passe \xAB ${id} \xBB inconnue dans ce dump : ignor\xE9e.`);
  }
  if (outcomes.length === 0) {
    console.error(
      "\u2717 rejeu de la fusion : aucune trouvaille ne correspond \xE0 une passe connue."
    );
    return;
  }
  const run2 = { calls: [], failures: [] };
  const mergeTarget = resolveTarget(config, "merge", "fusion", (message) => console.warn(`\u26A0 ${message}`));
  if (mergeTarget === null) {
    console.error(`\u2717 rejeu de la fusion : aucune cl\xE9 pour \xAB ${config.passConfigs.merge.provider} \xBB.`);
    return;
  }
  const checkout = openRepo(repoRoot());
  const detached = await warnOnDetachedContext(meta.headSha);
  const merge = mergeInput(config, repo, meta, outcomes, detached ? null : checkout, readFacts(checkout));
  const merged = await callModel(config, run2, {
    id: "merge",
    target: mergeTarget,
    messages: merge.messages,
    label: "fusion (rejeu)"
  });
  if (merged === null) {
    console.error(`\u2717 rejeu de la fusion : ${run2.failures.at(-1) ?? "raison inconnue"}.`);
    return;
  }
  const triage = countTriage(merge, merged.content);
  const server = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/$/, "");
  const comment = renderComment({
    review: merged.content,
    repoUrl: `${server}/${repo}`,
    headSha: meta.headSha,
    knownPaths: /* @__PURE__ */ new Set([...meta.files.map((file) => file.path), ...merge.evidence.paths]),
    footer: {
      models: describeTargets(run2.calls.filter((call) => call.ok)),
      durationMs: run2.calls.at(-1)?.durationMs ?? 0,
      ...totals(run2.calls),
      calls: run2.calls.filter((call) => call.ok).map(describeCall),
      skipped: [],
      omitted: [],
      windowed: [],
      imported: 0,
      trimmedImports: 0,
      callSites: 0,
      triage,
      effort: config.effort,
      importsWithheld: [],
      failedPasses: [],
      skippedPasses: []
    }
  });
  console.log("\n\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 fusion rejou\xE9e (dry-run, non post\xE9e) \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\n");
  console.log(comment);
  console.log(
    statsLine({
      pr: config.pr,
      repo,
      headSha: meta.headSha,
      model: config.model,
      variant: config.variant,
      calls: run2.calls,
      blocks: { system: 0, diff: 0, touched: 0, imported: 0, callSites: 0, meta: 0 },
      findings: {},
      triage
    })
  );
}
function knownPaths(meta, context, evidence) {
  return /* @__PURE__ */ new Set([
    ...meta.files.map((file) => file.path),
    ...context.imported.map((file) => file.path),
    ...context.callSites.files.map((file) => file.path),
    ...evidence.paths
  ]);
}
async function loadLocalKeys(env) {
  const enriched = { ...env };
  if (process.env.GITHUB_ACTIONS === "true") return enriched;
  for (const provider of Object.keys(DEFAULT_KEY_REFS)) {
    const variable = `${provider.toUpperCase()}_API_KEY`;
    if (readInput(enriched, `${provider}-api-key`) || enriched[variable]?.trim()) continue;
    const key = await keyFrom1Password(provider);
    if (key) enriched[variable] = key;
  }
  return enriched;
}
async function main() {
  if (!isEnabled(process.env)) {
    console.log("Review d\xE9sactiv\xE9e (input \xAB enable \xBB).");
    return;
  }
  const countOnly2 = process.argv.slice(2).includes("--count-only");
  const config = resolveConfig({
    argv: process.argv.slice(2),
    env: countOnly2 ? process.env : await loadLocalKeys(process.env),
    warn: (message) => console.warn(`\u26A0 ${message}`)
  });
  if (config.githubToken) process.env.GH_TOKEN = config.githubToken;
  if (config.mode === "abort") {
    await abort(config);
    return;
  }
  if (!config.countOnly) {
    const wanted = new Set(Object.values(config.passConfigs).map((target) => target.provider));
    wanted.add(config.provider);
    if ([...wanted].every((provider) => !config.keys[provider])) {
      console.log("Aucune cl\xE9 de provider : review ignor\xE9e.");
      return;
    }
  }
  if (config.replayMerge) {
    await replayMerge(config);
    return;
  }
  try {
    await review(config);
  } catch (error) {
    await abort(config, "panne inattendue").catch(() => {
    });
    throw error;
  }
}
main().catch((error) => {
  console.error(`Review interrompue : ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = error instanceof UsageError ? 1 : 0;
});
