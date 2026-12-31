/**
 * Numbered excerpts of a file, and the gaps between them. **Pure** module.
 *
 * Every excerpt that reaches a model goes through here, whatever chose its
 * lines: the window around a hunk, the declarations of an import, the call
 * sites of a changed symbol, the proof attached to a finding. One convention
 * for numbers and one for gaps, or the model would meet two in the same prompt.
 */

/**
 * Découpe en lignes réelles.
 *
 * Un fichier qui finit par un saut de ligne produit un dernier élément vide qui
 * n'est pas une ligne : le garder décalerait le compte d'une unité, et avec lui
 * tous les `chemin:ligne` cités.
 */
export function splitLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const gutter = (line: number, width: number) => `${String(line).padStart(width, ' ')}| `;

/** Numérote les lignes, pour que le modèle puisse citer un `chemin:ligne` juste. */
export function numberLines(content: string): string {
  const lines = splitLines(content);
  const width = String(lines.length).length;
  return lines.map((line, index) => `${gutter(index + 1, width)}${line}`).join('\n');
}

/** Un intervalle de lignes du fichier APRÈS changement, bornes incluses. */
export interface LineRange {
  start: number;
  end: number;
}

/** Fusionne, borne et ordonne des intervalles. */
export function mergeRanges(ranges: LineRange[], joinGap: number, lastLine: number): LineRange[] {
  const clamped = ranges
    .map((range) => ({ start: Math.max(1, range.start), end: Math.min(lastLine, range.end) }))
    .filter((range) => range.start <= range.end)
    .sort((a, b) => a.start - b.start);

  const merged: LineRange[] = [];
  for (const range of clamped) {
    const last = merged[merged.length - 1];
    // Un trou plus court que sa propre bannière ne vaut pas d'être ouvert.
    if (last && range.start - last.end - 1 <= joinGap) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/**
 * La bannière qui déclare un trou.
 *
 * En anglais comme le reste des consignes, et volontairement illisible comme du
 * code : le modèle doit pouvoir la distinguer d'un commentaire au premier coup
 * d'œil. Elle dit ce qui manque ET combien, parce qu'« il n'y a rien ici » et
 * « on ne vous a pas montré 275 lignes » ne mènent pas aux mêmes conclusions.
 */
const gap = (from: number, to: number) =>
  `==== lines ${from}-${to} of this file were NOT given to you (${to - from + 1} lines) ====`;

/**
 * Renders the given ranges, each gap announced.
 *
 * The gutter is as wide as the WHOLE file asks for, not the kept lines: an
 * excerpt would otherwise line up differently from a complete file.
 */
export function renderRanges(lines: readonly string[], ranges: readonly LineRange[]): string {
  const width = String(lines.length).length;
  const out: string[] = [];
  let cursor = 1;
  for (const range of ranges) {
    if (range.start > cursor) out.push(gap(cursor, range.start - 1));
    for (let line = range.start; line <= range.end; line += 1) {
      out.push(`${gutter(line, width)}${lines[line - 1]}`);
    }
    cursor = range.end + 1;
  }
  if (cursor <= lines.length) out.push(gap(cursor, lines.length));
  return out.join('\n');
}

export interface FileContent {
  path: string;
  numbered: string;
  /** Fourni par extraits, pas en entier. */
  windowed?: boolean;
}
