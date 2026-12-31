/**
 * Ce que le modèle reçoit d'une PR, et ce qu'on lui épargne.
 *
 * Module **pur** : aucune E/S, la lecture des fichiers est injectée. C'est ce
 * qui le rend testable sans dépôt de fixtures.
 *
 * Trois partis pris :
 *
 * 1. On envoie le diff **et** le contenu intégral des fichiers touchés. Un diff
 *    seul ne montre pas le voisinage, et c'est le voisinage qui dit si une
 *    chaîne française est de l'éditorial en dur ou un libellé technique, ou si
 *    une requête franchit une frontière de rôle. Avec les contextes longs des
 *    modèles visés et des PR à ~2500 lignes, ça tient très largement.
 * 2. On y joint, en second rang, ce qui permet de trancher : les déclarations
 *    importées que le diff nomme, et les endroits qui utilisent ce que la PR
 *    change. Les imports partaient en entier et les appelants jamais : mesuré
 *    sur sept PR de ce dépôt, 25 000 tokens d'imports par passe dont 1 600
 *    portaient les déclarations nommées, et 39 % des usages hors de vue. Le
 *    cran `full` garde les imports entiers.
 * 3. Toute troncature est déclarée dans le commentaire final. Une review
 *    silencieusement partielle se lit exactement comme une review complète,
 *    c'est le pire des deux mondes.
 */

import { collectCallSites, NO_CALL_SITES, type CallSites, type SearchWords } from './callers';
import {
  mergeRanges,
  numberLines,
  renderRanges,
  splitLines,
  type FileContent,
  type LineRange,
} from './excerpts';
import type { PrFile } from './gh';
import { collectImports, type ExistsPredicate } from './imports';
import { changedExports, importBlockEnd, isScript, usedDeclarations } from './symbols';

export { mergeRanges, numberLines, type FileContent, type LineRange } from './excerpts';

/** Prédicat « ce chemin est-il hors review ». Vient de `compileMatcher`. */
export type SkipPredicate = (path: string) => boolean;

/** Fichiers dont on peut lire le contenu après changement : ni ignoré, ni supprimé. */
export function hasContent(file: PrFile, isSkipped: SkipPredicate): boolean {
  return !isSkipped(file.path) && file.status !== 'removed';
}

/**
 * Ce fichier a-t-il une ligne de changée ?
 *
 * Un renommage pur ou un changement de mode arrive avec `+0 / -0` : son contenu
 * intégral est du code que la PR n'a pas touché, et il partait une fois par
 * passe. Sur un refactor qui déplace trente fichiers, c'était trente fichiers
 * entiers payés trois fois pour un diff qui ne dit que `rename from/to`.
 *
 * Rien à déclarer au lecteur : le diff porte déjà le renommage, et la liste des
 * fichiers modifiés annonce le `+0 / -0`. Un fichier neuf mais vide reste
 * fourni, parce que « vide » est justement ce qu'il faut pouvoir constater.
 */
export function touchesLines(file: PrFile): boolean {
  return file.additions + file.deletions > 0 || file.status === 'added';
}

export interface DiffChunk {
  path: string;
  body: string;
}

/**
 * Découpe un diff unifié par fichier.
 *
 * Le chemin est lu sur `+++ b/…`, et sur `--- a/…` quand la cible est
 * `/dev/null` (suppression) : l'en-tête `diff --git a/x b/y` est ambigu dès
 * qu'un chemin contient une espace, les lignes `---`/`+++` ne le sont pas.
 */
export function splitDiffByFile(diff: string): DiffChunk[] {
  const chunks: DiffChunk[] = [];
  const lines = diff.split('\n');
  let current: string[] | null = null;

  const flush = () => {
    if (!current) return;
    const body = current.join('\n');
    chunks.push({ path: pathOfChunk(current), body });
    current = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      current = [line];
      continue;
    }
    if (current) current.push(line);
  }
  flush();
  return chunks;
}

function pathOfChunk(lines: string[]): string {
  let fromA = '';
  for (const line of lines) {
    if (line.startsWith('+++ b/')) return line.slice('+++ b/'.length).trim();
    if (line.startsWith('--- a/') && !fromA) fromA = line.slice('--- a/'.length).trim();
    // Les en-têtes se lisent en tête de bloc ; inutile de balayer tout le corps.
    if (line.startsWith('@@')) break;
  }
  if (fromA) return fromA;
  // Repli : `diff --git a/x b/x` sur un fichier sans hunk (mode, binaire…).
  const header = lines[0] ?? '';
  const match = /^diff --git a\/(.+) b\/(.+)$/.exec(header);
  return match?.[2] ?? match?.[1] ?? '';
}

/** Retire du diff les blocs correspondant à des fichiers hors review. */
export function filterDiff(diff: string, isSkipped: SkipPredicate): { diff: string; skipped: string[] } {
  const chunks = splitDiffByFile(diff);
  const kept: string[] = [];
  const skipped: string[] = [];
  for (const chunk of chunks) {
    if (isSkipped(chunk.path)) skipped.push(chunk.path);
    else kept.push(chunk.body);
  }
  return { diff: kept.join('\n'), skipped };
}

/**
 * Le renvoi qui remplace le corps du diff d'un fichier neuf.
 *
 * En anglais, comme le reste des consignes : un prompt bilingue force le modèle
 * à changer de registre au milieu du contexte.
 */
const FOLDED_NOTE = '(entirely new file: every line is an addition, see its full numbered content below)';

/**
 * Remplace le corps du diff des fichiers neufs par un renvoi.
 *
 * Pour un fichier ajouté, le diff redonne chaque ligne préfixée `+` quand la
 * section suivante rend les mêmes lignes en mieux : numérotées, donc citables,
 * et sans le bruit du préfixe. C'est un doublon exact, payé une fois par passe.
 *
 * Ne s'applique qu'aux fichiers dont le contenu intégral part réellement. Un
 * fichier neuf trop gros pour le budget garde son diff entier, sans quoi la PR
 * l'aurait ajouté sans que personne ne puisse le lire.
 */
export function foldAddedFiles(diff: string, folded: Set<string>): string {
  if (folded.size === 0) return diff;

  return splitDiffByFile(diff)
    .map((chunk) => {
      if (!folded.has(chunk.path)) return chunk.body;
      const lines = chunk.body.split('\n');
      const firstHunk = lines.findIndex((line) => line.startsWith('@@'));
      // Sans hunk, il n'y a rien à replier : on ne touche pas à ce qu'on ne
      // reconnaît pas.
      if (firstHunk === -1) return chunk.body;
      return [...lines.slice(0, firstHunk), FOLDED_NOTE].join('\n');
    })
    .join('\n');
}

/**
 * Les lignes touchées, lues sur les en-têtes `@@` d'un bloc de diff.
 *
 * Seul le côté droit compte : c'est le seul numéro que le modèle puisse citer,
 * et c'est celui que porte le fichier lu sur le disque.
 *
 * L'ancrage en début de ligne n'est pas décoratif. Dans un diff unifié, toute
 * ligne de contenu porte un préfixe (` `, `+` ou `-`) : un `@@` écrit dans le
 * code relu ne peut donc pas être pris pour un en-tête.
 */
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export function changedRanges(chunkBody: string): LineRange[] {
  const ranges: LineRange[] = [];
  for (const line of chunkBody.split('\n')) {
    const match = HUNK.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    // Compte omis : le format unifié le sous-entend à 1.
    const count = match[2] === undefined ? 1 : Number(match[2]);
    // Compte nul : suppression pure. Rien de neuf à montrer, mais il faut
    // quand même montrer OÙ ça a été retiré, sinon la fenêtre rate le trou.
    const anchor = Math.max(1, start);
    ranges.push(count === 0 ? { start: anchor, end: anchor } : { start: anchor, end: start + count - 1 });
  }
  return ranges;
}

export interface WindowOptions {
  /** Lignes gardées de part et d'autre de chaque hunk. */
  pad: number;
  /** Lignes de tête toujours fournies, étendues à la fin du bloc d'imports. */
  head: number;
  /** En dessous de cette taille, le fichier part entier. */
  minLines: number;
  /** Deux fenêtres séparées par moins que ça n'en font qu'une. */
  joinGap: number;
  /** Au-delà de cette couverture, autant tout envoyer. */
  maxCoverage: number;
}

/**
 * Le contenu numéroté d'un fichier, réduit aux fenêtres autour de ses hunks.
 *
 * Rend `null` quand fenêtrer n'achète rien, et l'appelant retombe alors sur
 * `numberLines` : fichier trop court, aucune plage connue, ou fenêtres couvrant
 * déjà l'essentiel. Un fenêtrage qui économise quelques lignes coûte une lecture
 * morcelée et un risque de conclusion tirée d'un trou, pour rien.
 *
 * La largeur de la gouttière se calcule sur le fichier ENTIER, pas sur les
 * lignes retenues : sinon un extrait s'alignerait autrement qu'un fichier
 * complet, et le modèle verrait deux conventions dans le même prompt.
 */
export function windowFile(
  content: string,
  ranges: LineRange[],
  options: WindowOptions,
): string | null {
  const lines = splitLines(content);
  if (ranges.length === 0 || lines.length < options.minLines) return null;

  const windows = mergeRanges(
    [
      // Sans la fin du bloc d'imports, un import bien présent ligne 82 se lit
      // comme un import oublié : c'est arrivé, et la review l'a publié.
      { start: 1, end: Math.max(options.head, importBlockEnd(lines)) },
      ...ranges.map((range) => ({ start: range.start - options.pad, end: range.end + options.pad })),
    ],
    options.joinGap,
    lines.length,
  );

  const kept = windows.reduce((total, window) => total + window.end - window.start + 1, 0);
  if (kept > lines.length * options.maxCoverage) return null;
  return renderRanges(lines, windows);
}

export interface ContextBudget {
  /** Plafond global du contenu intégral, en caractères (pas en octets : c'est
   *  `String.length` qui est comparé, et un accent y compte pour un). */
  totalChars: number;
  /** Plafond par fichier. Un gros fichier ne doit pas manger tout le budget. */
  perFileChars: number;
  /**
   * Plafond des fichiers importés, distinct du précédent.
   *
   * Séparé plutôt que partagé pour que les fichiers touchés, qui sont l'objet de
   * la review, gardent leur budget quoi qu'il arrive : une grosse PR ne doit pas
   * se retrouver privée de son propre contenu parce qu'un module partagé aurait
   * été lu avant. `0` désactive le contexte importé.
   */
  importedChars: number;
}

export interface AssembledContext {
  diff: string;
  files: FileContent[];
  /**
   * Fichiers non touchés par la PR, joints parce qu'un fichier touché les
   * importe. Ils servent à juger le changement, pas à être jugés.
   */
  imported: FileContent[];
  /** Imported files cut down to the declarations the diff names, or left out. */
  trimmedImports: number;
  /** Where the changed symbols are used, outside every excerpt above. */
  callSites: CallSites;
  /** Fichiers écartés du diff comme du contenu (générés, binaires, lockfiles). */
  skipped: string[];
  /** Fichiers relus dans le diff mais dont le contenu intégral n'a pas tenu. */
  omitted: string[];
  /** Fichiers fournis par extraits. Déclaré au même titre qu'une troncature. */
  windowed: string[];
}

export interface AssembleOptions {
  rawDiff: string;
  prFiles: PrFile[];
  readFile: (path: string) => string | null;
  /**
   * `readFile` rendrait le même service, mais la résolution d'un import essaie
   * jusqu'à vingt candidats : les tester par une lecture ferait vingt lectures
   * jetées par import. Un test d'existence est une syscall, pas un fichier.
   */
  exists: ExistsPredicate;
  isSkipped: SkipPredicate;
  budget: ContextBudget;
  /** `null` : aucun fenêtrage, tout fichier retenu part entier. */
  window?: WindowOptions | null;
  /**
   * Keep only the imported declarations the diff names. Off: whole files, which
   * is what `full` promises.
   */
  trimImports?: boolean;
  /** Absent: no call site is looked for. */
  search?: SearchWords;
}

/**
 * Assemble le contexte à partir du diff brut et d'un lecteur de fichiers.
 *
 * `readFile` rend `null` pour un fichier absent du checkout (supprimé, ou
 * binaire illisible) : l'absence de contenu n'est pas une erreur, le diff seul
 * fait alors foi.
 */
export function assembleContext({
  rawDiff,
  prFiles,
  readFile,
  exists,
  isSkipped,
  budget,
  window = null,
  trimImports = false,
  search,
}: AssembleOptions): AssembledContext {
  const { diff, skipped } = filterDiff(rawDiff, isSkipped);

  // Les plages touchées, lues une fois sur le diff déjà filtré.
  const chunks = splitDiffByFile(diff);
  const ranges = new Map(chunks.map((chunk) => [chunk.path, changedRanges(chunk.body)]));

  const sources: { path: string; content: string; rendered: string; windowed: boolean }[] = [];
  const omitted: string[] = [];
  let used = 0;

  // Les plus petits d'abord : à budget égal, mieux vaut le contexte complet de
  // huit fichiers que celui d'un seul gros.
  const candidates = prFiles
    .filter((file) => hasContent(file, isSkipped) && touchesLines(file))
    .sort((a, b) => a.additions + a.deletions - (b.additions + b.deletions));

  for (const file of candidates) {
    const content = readFile(file.path);
    if (content === null) continue;

    const extract = window ? windowFile(content, ranges.get(file.path) ?? [], window) : null;
    const rendered = extract ?? numberLines(content);

    // Un vrai extrait est budgété sur sa taille réduite : c'est tout l'intérêt,
    // et un gros fichier qui tombait en « omitted », donc réduit au diff sans
    // numéro citable, tient désormais sous cette forme.
    //
    // Un fichier entier, lui, reste pesé sur sa matière BRUTE. La gouttière de
    // numérotation ajoute environ six caractères par ligne : la compter ferait
    // basculer en « omitted » un fichier de 75 000 caractères sous un plafond
    // de 80 000, alors qu'il passait avant ce commit. Le cran « full » promet
    // le comportement d'avant, et un plafond qui se resserre tout seul le
    // trahirait sans que personne ne l'ait demandé.
    const weight = extract === null ? content.length : extract.length;
    if (weight > budget.perFileChars || used + weight > budget.totalChars) {
      omitted.push(file.path);
      continue;
    }
    used += weight;
    sources.push({ path: file.path, content, rendered, windowed: extract !== null });
  }

  // Rendre les fichiers dans l'ordre de la PR, pas dans l'ordre de sélection :
  // le modèle lit mieux une PR présentée comme elle a été écrite.
  const order = new Map(prFiles.map((file, index) => [file.path, index]));
  sources.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));

  const files: FileContent[] = sources.map((source) => ({
    path: source.path,
    numbered: source.rendered,
    ...(source.windowed ? { windowed: true } : {}),
  }));

  const { imported, trimmed } = readImported({
    sources,
    readFile,
    exists,
    isSkipped,
    budget,
    diff: trimImports ? diff : null,
  });

  const bodies = new Map(chunks.map((chunk) => [chunk.path, chunk.body]));
  const callSites = search
    ? collectCallSites({
        changed: new Map(
          sources
            .filter((source) => isScript(source.path))
            .map((source) => [source.path, changedExports(source.content, bodies.get(source.path) ?? '')]),
        ),
        search,
        readFile,
        exists,
        isExcluded: isSkipped,
        shown: [...files, ...imported],
        // Within the imports' own budget: a repository that set it to zero
        // asked for no context beyond its PR.
        budgetChars: Math.min(CALL_SITES_BUDGET_CHARS, budget.importedChars),
      })
    : NO_CALL_SITES;

  // Le repli du diff se décide APRÈS la sélection des contenus : seul un fichier
  // neuf dont le contenu part vraiment a un diff redondant.
  const supplied = new Set(sources.map((source) => source.path));
  const added = new Set(
    prFiles.filter((file) => file.status === 'added' && supplied.has(file.path)).map((file) => file.path),
  );

  return {
    diff: foldAddedFiles(diff, added),
    files,
    imported,
    trimmedImports: trimmed,
    callSites,
    skipped,
    omitted,
    windowed: sources.filter((source) => source.windowed).map((source) => source.path),
  };
}

/**
 * Le contexte tel qu'une passe doit le voir.
 *
 * Ne relit rien et ne recopie rien : c'est une projection. Le budget a déjà été
 * dépensé à l'assemblage ; ce qui se décide ici est seulement ce qui part, et à
 * qui. Une passe qui n'a rien à tirer des fichiers importés les payait une fois
 * par appel, sans avoir le droit d'y relever quoi que ce soit.
 */
export function contextFor(context: AssembledContext, imports: boolean): AssembledContext {
  return imports ? context : { ...context, imported: [], callSites: NO_CALL_SITES };
}

interface ImportedOptions {
  sources: { path: string; content: string }[];
  readFile: (path: string) => string | null;
  exists: ExistsPredicate;
  isSkipped: SkipPredicate;
  budget: ContextBudget;
  /** The diff whose names pick the declarations to keep. `null`: keep it all. */
  diff: string | null;
}

/**
 * Room for the call sites, ~11 000 tokens. Seven measured PRs ask for 4 100 on
 * average and 7 100 at most.
 */
const CALL_SITES_BUDGET_CHARS = 40_000;

/**
 * Lit les fichiers importés par ceux de la PR, dans la limite de leur budget.
 *
 * Ne sont candidats que les imports des fichiers **effectivement fournis** : un
 * fichier trop gros pour tenir n'a pas été montré au modèle, joindre ses
 * dépendances reviendrait à commenter un voisinage sans le voisin.
 *
 * Un fichier qui ne tient pas n'est pas déclaré au lecteur, à la différence des
 * fichiers touchés : le contexte importé est un bonus, on n'a jamais promis de
 * l'avoir lu en entier.
 */
function readImported({ sources, readFile, exists, isSkipped, budget, diff }: ImportedOptions): {
  imported: FileContent[];
  trimmed: number;
} {
  if (budget.importedChars <= 0) return { imported: [], trimmed: 0 };

  const paths = collectImports(sources, { exists, isExcluded: isSkipped });
  const contents = new Map<string, { text: string; excerpt: boolean }>();
  let trimmed = 0;
  for (const path of paths) {
    const content = readFile(path);
    if (content === null) continue;
    const used = diff === null ? null : usedDeclarations(path, content, diff);
    if (used === null) {
      // Pesé sur sa matière brute, comme un fichier touché entier.
      if (content.length <= budget.perFileChars) contents.set(path, { text: content, excerpt: false });
      continue;
    }
    trimmed += 1;
    if (used.length === 0) continue;
    const lines = splitLines(content);
    contents.set(path, {
      text: renderRanges(lines, mergeRanges(used, 5, lines.length)),
      excerpt: true,
    });
  }

  // Mêmes plus-petits-d'abord que pour les fichiers touchés, et pour la même
  // raison : huit dépendances lues valent mieux qu'une seule énorme.
  const kept = new Set<string>();
  let total = 0;
  for (const [path, { text }] of [...contents].sort((a, b) => a[1].text.length - b[1].text.length)) {
    if (total + text.length > budget.importedChars) continue;
    total += text.length;
    kept.add(path);
  }

  const imported = paths
    .filter((path) => kept.has(path))
    .map((path): FileContent => {
      const { text, excerpt } = contents.get(path)!;
      return excerpt ? { path, numbered: text, windowed: true } : { path, numbered: numberLines(text) };
    });
  return { imported, trimmed };
}
