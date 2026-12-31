/**
 * Mise en forme du commentaire posté sur la PR. Module **pur**.
 */

import { formatCost, type TriageCounts } from './stats';

/** Permet de retrouver le commentaire de la review parmi les autres. */
export const MARKER = '<!-- aristarque -->';

/**
 * Tags one run's comment among the several Aristarque now posts on a PR.
 *
 * Appended at the END of the body, never on the first line: `detectHouseReviewer`
 * (check-reviews skill) matches the first line against `/^<!--\s*(.+?)\s*-->$/`,
 * so a second HTML comment there would break that external consumer.
 */
export function runTag(key: string): string {
  return `<!-- aristarque-run: ${key} -->`;
}

export function withRunTag(body: string, key: string): string {
  return `${body}\n\n${runTag(key)}`;
}

/**
 * Le titre que porte tout commentaire posté, review réussie ou non.
 *
 * Écrit une fois : les trois rendus ci-dessous en portaient chacun leur copie
 * littérale, et trois copies d'un titre finissent par en faire trois. Le nom
 * d'abord, la fonction ensuite, parce qu'« Aristarque » seul ne dit rien à qui
 * croise le bot pour la première fois.
 */
const HEADING = '## Aristarque — review automatique';

/** Première rubrique du gabarit : c'est elle qui sépare la réflexion de la review. */
const FIRST_HEADING = '## Verdict';

/**
 * Plafond de sécurité, en caractères. Un commentaire GitHub plafonne à 65 536 ;
 * bien avant cela, personne ne lit. On garde la FIN, parce que la réflexion
 * précède toujours la conclusion.
 */
const MAX_LENGTH = 12_000;

/**
 * Extrait la review de la réponse brute.
 *
 * Mesuré en production : `glm-5.2:cloud` a rendu 27 490 caractères dont ~2 500
 * de review, le reste étant cinquante étapes de raisonnement numérotées écrites
 * **directement dans `content`**, sans aucune balise. Retirer les
 * `<think>…</think>` ne suffisait donc pas : le seul repère fiable est le
 * gabarit qu'on impose.
 *
 * On coupe à la DERNIÈRE occurrence du titre, pas à la première : le
 * raisonnement cite volontiers le gabarit avant de le remplir. Et la recherche
 * n'est pas ancrée en début de ligne, parce que le modèle a écrit
 * « OK, final review:## Verdict » d'un seul tenant.
 *
 * `heading` est paramétrable parce qu'une passe de review rend `## Trouvailles`
 * et non `## Verdict` : c'est le même raisonnement à couper au même endroit, il
 * n'y avait pas de raison d'en écrire une seconde version.
 */
export function extractReview(content: string, heading: string = FIRST_HEADING): string {
  const withoutTags = content.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '').trim();

  const start = withoutTags.lastIndexOf(heading);
  if (start !== -1) return withoutTags.slice(start).trim();

  // Sans repère, on ne peut pas distinguer la review du reste. Plutôt que de
  // tout poster, on garde la fin en le disant : mieux vaut un extrait annoncé
  // qu'un pavé qui se fait passer pour une review.
  if (withoutTags.length > MAX_LENGTH) {
    return `_Le modèle n'a pas suivi le gabarit. Fin de sa réponse, tronquée :_\n\n${withoutTags.slice(-MAX_LENGTH)}`;
  }
  return withoutTags;
}

export interface LinkifyOptions {
  /** `https://github.com/owner/repo` */
  repoUrl: string;
  headSha: string;
  /** Chemins réellement touchés par la PR. Tout le reste n'est pas lié. */
  knownPaths: Set<string>;
}

/**
 * Transforme les `chemin:ligne` en liens vers le code.
 *
 * Seuls les chemins réellement présents dans la PR sont liés : un modèle qui
 * invente un chemin ne doit pas hériter d'un lien d'apparence valide, qui lui
 * donnerait une crédibilité qu'il n'a pas. Le texte reste, seul le lien manque.
 *
 * Les blocs de code clôturés sont laissés intacts : y injecter du markdown
 * casserait un extrait que la review propose peut-être de copier.
 */
export function linkifyPaths(markdown: string, options: LinkifyOptions): string {
  return mapOutsideFences(markdown, (segment) =>
    segment.replace(/`([^`\n]+)`/g, (match, inner: string) => {
      const parsed = /^(.+?)(?::(\d+))?$/.exec(inner.trim());
      const path = parsed?.[1];
      const line = parsed?.[2];
      if (!path || !options.knownPaths.has(path)) return match;
      const anchor = line ? `#L${line}` : '';
      return `[${match}](${options.repoUrl}/blob/${options.headSha}/${path}${anchor})`;
    }),
  );
}

/** Applique une transformation hors des blocs ``` … ```. */
function mapOutsideFences(markdown: string, transform: (segment: string) => string): string {
  // La fermeture tolère une espace de fin : sans cela un bloc mal clos n'est pas
  // reconnu, et on injecterait des liens markdown au milieu d'un extrait de code.
  const parts = markdown.split(/(^```[\s\S]*?^```[ \t]*$)/gm);
  return parts.map((part) => (part.startsWith('```') ? part : transform(part))).join('');
}

export interface Footer {
  /** Une ligne déjà formatée par appel LLM abouti, repliée sous le total. */
  calls: string[];
  /**
   * Ce qui a tourné et où, une entrée par destination.
   *
   * Un nom de modèle unique serait faux depuis que les quatre appels peuvent
   * viser des providers différents : le lecteur ne saurait plus quel modèle a
   * produit la trouvaille qu'il lit. Voir `describeTargets` dans `stats.ts`.
   */
  models: string;
  durationMs: number;
  inputTokens: number;
  /**
   * Part de l'entrée servie depuis le cache de préfixe du provider.
   *
   * Affiché parce que c'est la mesure du levier : deux passes qui partagent
   * quatre-vingt-dix kilo-octets de contexte ne doivent les payer qu'une fois.
   * À zéro alors qu'on l'attendait plein, le préfixe a divergé, et la PR le
   * montre sans qu'il faille ouvrir un journal de CI.
   */
  cachedInputTokens: number;
  outputTokens: number;
  /** Coût estimé de la review, en dollars. `0` quand rien n'est chiffrable. */
  costUsd: number;
  /** Une part du total n'a pas de tarif connu (Ollama, vendu au quota). */
  costPartial: boolean;
  /**
   * Taille du raisonnement, en caractères.
   *
   * Affiché parce que c'est la seule façon, depuis la PR, de voir si le modèle a
   * creusé ou expédié : une review courte après 40 Ko de raisonnement et la même
   * review après 2 Ko ne se corrigent pas de la même manière. Vaut 0 quand le
   * modèle mêle son raisonnement à sa réponse, et la ligne disparaît alors.
   */
  thinkingChars: number;
  /** Fichiers écartés d'office (générés, binaires, lockfiles). */
  skipped: string[];
  /** Fichiers dont seul le diff a été envoyé, faute de place. */
  omitted: string[];
  /** Fichiers fournis par extraits autour de leurs hunks, pas en entier. */
  windowed: string[];
  /** Le cran qui a réglé l'ampleur des coupes : full, balanced ou lean. */
  effort: string;
  /**
   * Passes qui n'ont PAS reçu les fichiers importés.
   *
   * Déclaré parce que le cran promet de dire ce qu'il retire. Sans cette ligne,
   * trois passes paraissent avoir jugé sur le même contexte alors que l'une
   * d'elles n'avait pas les appelants sous les yeux.
   */
  importsWithheld: string[];
  /**
   * Nombre de fichiers joints parce qu'un fichier touché les importe.
   *
   * Annoncé au même titre qu'une troncature : une review qui a vu plus que la PR
   * doit le dire, sans quoi le lecteur ne comprend pas d'où sort une affirmation
   * sur un fichier absent du diff.
   */
  imported: number;
  /** Imported files cut down to what the diff names, or left out. A cut is said. */
  trimmedImports: number;
  /** Files whose uses of a changed symbol were shown. */
  callSites: number;
  /**
   * How the findings fared against the repository. `null`: not checked, which
   * is said too, or an unchecked report would read like a checked one.
   */
  triage: TriageCounts | null;
  /** Passes qui n'ont pas abouti. Une review partielle doit se déclarer. */
  failedPasses: string[];
  /**
   * Passes délibérément non lancées, avec leur raison.
   *
   * Champ distinct de `failedPasses`, et rendu sans avertissement : une passe
   * qui échoue est un incident, une passe qu'on ne lance pas est une décision.
   * Les confondre ferait lire un choix comme une panne, et l'inverse.
   */
  skippedPasses: { label: string; reason: string }[];
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
}

const count = (value: number) => value.toLocaleString('fr-FR');

function renderFooter(footer: Footer): string {
  const cached =
    footer.cachedInputTokens > 0 ? ` (dont ${count(footer.cachedInputTokens)} en cache)` : '';
  const bits = [
    footer.models,
    `effort ${footer.effort}`,
    formatDuration(footer.durationMs),
    `${count(footer.inputTokens)} tokens en entrée${cached}, ${count(footer.outputTokens)} en sortie`,
  ];
  if (footer.costUsd > 0) {
    // « au moins » et non « environ » quand une part n'est pas chiffrable : un
    // quota Ollama consommé n'est pas un appel gratuit, et un total qui le
    // passerait sous silence sous-estimerait la review de tout son gros appel.
    bits.push(`${footer.costPartial ? 'au moins ' : '~'}${formatCost(footer.costUsd)}`);
  }
  // Au kilo-octet près, et pas en deçà : « 0 Ko de raisonnement » se lit comme
  // une mesure alors que c'est un arrondi, et vaut moins que le silence.
  if (footer.thinkingChars >= 1024) {
    bits.push(`${count(Math.round(footer.thinkingChars / 1024))} Ko de raisonnement`);
  }
  if (footer.imported > 0) {
    const withheld =
      footer.importsWithheld.length > 0
        ? ` (hors ${footer.importsWithheld.map((label) => `« ${label} »`).join(', ')})`
        : '';
    bits.push(`${footer.imported} fichier(s) importés joints en contexte${withheld}`);
  }
  if (footer.trimmedImports > 0) {
    bits.push(`${footer.trimmedImports} import(s) réduits aux déclarations que le diff nomme`);
  }
  if (footer.callSites > 0) {
    bits.push(`usages des symboles modifiés montrés dans ${footer.callSites} fichier(s)`);
  }
  if (footer.triage === null) bits.push('trouvailles non confrontées au dépôt');
  else if (footer.triage.findings > 0) {
    const { findings, refuted, confirmed, unsettled } = footer.triage;
    bits.push(
      `${findings} trouvaille(s) confrontées au dépôt : ${refuted} démentie(s), ` +
        `${confirmed} confirmée(s), ${unsettled} non tranchée(s)`,
    );
  }
  if (footer.skipped.length > 0) {
    bits.push(`${footer.skipped.length} fichier(s) générés ignorés`);
  }
  if (footer.omitted.length > 0) {
    // Dit explicitement : une review partielle ne doit pas se lire comme une review complète.
    bits.push(`diff seul (sans contexte complet) pour ${footer.omitted.join(', ')}`);
  }
  if (footer.windowed.length > 0) {
    // Au-delà de quatre noms la liste noie le pied de page, là où « omitted »
    // reste rare et court.
    bits.push(
      footer.windowed.length > 4
        ? `${footer.windowed.length} fichier(s) fournis par extraits autour des changements`
        : `extraits autour des changements pour ${footer.windowed.join(', ')}`,
    );
  }
  for (const { label, reason } of footer.skippedPasses) {
    bits.push(`passe « ${label} » non lancée (${reason})`);
  }
  if (footer.failedPasses.length > 0) {
    const quoted = footer.failedPasses.map((pass) => `« ${pass} »`);
    const plural = quoted.length > 1 ? 's' : '';
    bits.push(`⚠ passe${plural} ${enumerate(quoted)} non aboutie${plural}`);
  }
  const line = `<sub>${bits.join(' · ')}</sub>`;
  if (footer.calls.length === 0) return line;
  const items = footer.calls.map((call) => `- ${call}`).join('\n');
  return `${line}\n\n<details><summary><sub>Détail par appel</sub></summary>\n\n${items}\n\n</details>`;
}

/** Une énumération française : virgules, puis « et » devant le dernier terme. */
function enumerate(items: string[]): string {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} et ${items[items.length - 1]}`;
}

export interface CommentInput extends LinkifyOptions {
  review: string;
  footer: Footer;
}

export function renderComment(input: CommentInput): string {
  const body = linkifyPaths(extractReview(input.review), input);
  return `${MARKER}
${HEADING}

${body}

---

${renderFooter(input.footer)}`;
}

export interface PartialCommentInput extends LinkifyOptions {
  /** Les trouvailles brutes, une entrée par passe qui a abouti. */
  passes: { label: string; findings: string }[];
  reason: string;
  footer: Footer;
}

/**
 * Commentaire posté quand les passes ont abouti mais pas leur fusion.
 *
 * Trois lectures déjà payées ne sont pas jetées parce que le tri a échoué : on
 * les rend telles quelles, en disant qu'elles n'ont été ni dédupliquées ni
 * classées. C'est moins lisible qu'une review, et c'est très au-dessus du
 * silence, que ce programme refuse (cf. l'en-tête de `index.ts`).
 */
export function renderPartialComment(input: PartialCommentInput): string {
  const blocks = input.passes
    .map((pass) => `### ${pass.label}\n\n${linkifyPaths(pass.findings.trim(), input)}`)
    .join('\n\n');

  return `${MARKER}
${HEADING}

_La synthèse n'a pas pu être produite (${input.reason}). Voici les trouvailles brutes des passes qui
ont abouti : ni triées, ni dédupliquées, ni plafonnées._

${blocks}

---

${renderFooter(input.footer)}`;
}

/**
 * Commentaire posté quand la review n'a pas pu tourner.
 *
 * On préfère un échec visible à un silence : sans ce commentaire, une PR sans
 * review est indiscernable d'une PR jugée irréprochable.
 */
export function renderFailureComment(reason: string, model: string): string {
  return `${MARKER}
${HEADING}

La review n'a pas pu être produite : ${reason}

<sub>Modèle visé : ${model}. Le check reste vert, cette review n'est pas bloquante.</sub>`;
}

/**
 * Comment posted BEFORE the model calls.
 *
 * It answers an ambiguity that cost two unreviewed PRs: "no comment" did not
 * distinguish *never triggered*, *still running*, *missing key* and *nothing
 * to say*. This same run's final report replaces it in place, keyed on this
 * run's tag (`upsertComment` in `gh.ts`); older runs get collapsed instead
 * (`minimizeOtherReports`). It also states what to expect: an eight-minute
 * review believed instant gets overtaken by an armed auto-merge.
 */
const PENDING_HEADING = '⏳ **Review en cours.**';

/**
 * Ce commentaire est-il une annonce, et non un rapport ?
 *
 * Sert au nettoyage d'un run tué (`mode: abort`) : un job annulé dans les
 * secondes qui suivent la pose du rapport ferait tourner ce nettoyage sur une
 * review qui a abouti, et l'écraserait par un « interrompue » faux.
 */
export function isPendingComment(body: string): boolean {
  return body.includes(PENDING_HEADING);
}

export function renderPendingComment(input: {
  passes: string[];
  runUrl?: string;
}): string {
  const lines = input.passes.map((label) => `- ${label}`).join('\n');
  return `${MARKER}
${HEADING}

${PENDING_HEADING} ${input.passes.length} passe(s) partent maintenant, puis leur fusion ;
comptez plusieurs minutes. Ce commentaire sera remplacé par le rapport.

${lines}
${input.runUrl ? `\n<sub>[Suivre le run](${input.runUrl})</sub>` : ''}`;
}

/**
 * Commentaire posté quand le run a été tué sans repasser par sa fin.
 *
 * Un run annulé par `cancel-in-progress` ou tranché par `timeout-minutes` ne
 * réécrit rien : sans ceci, l'annonce ci-dessus resterait « en cours » pour
 * toujours, ce qui est exactement le silence trompeur qu'elle devait supprimer.
 */
export function renderAbortedComment(runUrl?: string): string {
  return `${MARKER}
${HEADING}

⚠️ **Review interrompue** avant d'avoir rendu quoi que ce soit — run annulé, ou délai dépassé.
Cette PR n'a pas été relue. Commenter « @aristarque review » pour la relancer.
${runUrl ? `\n<sub>[Voir le run](${runUrl})</sub>` : ''}`;
}
