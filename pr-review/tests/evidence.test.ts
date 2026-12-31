import { describe, expect, it } from 'vitest';

import type { UsageSite } from '../src/callers';
import {
  gatherEvidence,
  numberFindings,
  parseTriage,
  type EvidenceOptions,
  type Finding,
} from '../src/evidence';

const RAW = `## Trouvailles
- [corriger] \`src/a.ts:12\` : l'import manque peut-être.
  voir : \`describeCall\`
- [rien] : secrets relus.
- [doute] \`src/b.ts:3\` : \`scrub()\` est-il appelé ?
  suite de la phrase.`;

describe('numberFindings', () => {
  it('numérote les trouvailles, et laisse « rien » tel quel', () => {
    const { text, findings } = numberFindings(RAW);
    expect(findings.map((entry) => [entry.id, entry.label])).toEqual([
      ['F1', 'corriger'],
      ['F2', 'doute'],
    ]);
    expect(text).toContain("- F1 [corriger] `src/a.ts:12` : l'import manque peut-être.");
    expect(text).toContain('- [rien] : secrets relus.');
  });

  it('rattache à une trouvaille ses lignes de suite', () => {
    const { findings } = numberFindings(RAW);
    expect(findings[0]!.text).toContain('voir : `describeCall`');
    expect(findings[1]!.text).toContain('suite de la phrase.');
    expect(findings[1]!.text).not.toContain('secrets relus');
  });

  it('continue la numérotation d’une passe à l’autre', () => {
    expect(numberFindings('- [doute] x', 7).findings[0]!.id).toBe('F8');
  });

  it('ne touche pas au texte d’une passe qui a ignoré le format', () => {
    const free = 'Rien de spécial, tout va bien.\n- une puce sans étiquette';
    expect(numberFindings(free)).toEqual({ text: free, findings: [] });
  });
});

const file = (count: number, lines: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, index) => lines[index + 1] ?? `ligne ${index + 1}`).join('\n');

const FILES: Record<string, string> = {
  'src/a.ts': file(400, { 82: '  describeCall,', 300: 'describeCall(x);' }),
  'src/b.ts': file(40, { 3: 'return scrub(message);' }),
  'src/stats.ts': file(200, { 143: 'export function describeCall(call) {' }),
  'dist/index.mjs': file(10),
};

const SITES: UsageSite[] = [
  { path: 'src/a.ts', line: 82, text: '  describeCall,' },
  { path: 'src/a.ts', line: 300, text: 'describeCall(x);' },
  { path: 'src/stats.ts', line: 143, text: 'export function describeCall(call) {' },
  { path: 'src/b.ts', line: 3, text: 'return scrub(message);' },
];

const finding = (label: string, text: string, id = 'F1'): Finding => ({ id, label, text });

const gather = (findings: Finding[], over: Partial<EvidenceOptions> = {}) =>
  gatherEvidence({
    findings,
    resolve: (path) => (path in FILES ? path : null),
    readFile: (path) => FILES[path] ?? null,
    search: (words) => SITES.filter((site) => words.some((word) => site.text.includes(word))),
    isExcluded: (path) => path.startsWith('dist/'),
    budgetChars: 50_000,
    ...over,
  });

describe('gatherEvidence', () => {
  it('montre les lignes autour de la citation, avec leurs vrais numéros', () => {
    const { text, paths } = gather([finding('corriger', '- [corriger] `src/a.ts:300` : casse.')]);
    expect(paths).toEqual(['src/a.ts']);
    expect(text).toContain('300| describeCall(x);');
    expect(text).toContain('275| ligne 275');
    expect(text).not.toContain('274| ligne 274');
  });

  /** gh-actions#17 : le doute sur `describeCall`, tranché par une recherche. */
  it('va chercher un symbole demandé par « voir », et montre sa définition', () => {
    const { text } = gather([
      finding('corriger', '- [corriger] `src/a.ts:300` : importée ?\n  voir : `describeCall`'),
    ]);
    expect(text).toContain('src/a.ts:82: describeCall,');
    expect(text).toContain('143| export function describeCall(call) {');
    // La définition d'abord : c'est elle qui tranche le plus souvent.
    expect(text.indexOf('src/stats.ts:143:')).toBeLessThan(text.indexOf('src/a.ts:82:'));
  });

  it('devine quoi chercher quand un doute a oublié sa ligne « voir »', () => {
    const { text } = gather([finding('doute', '- [doute] `src/a.ts:12` : `scrub()` est-il appelé ?')]);
    expect(text).toContain('src/b.ts:3: return scrub(message);');
  });

  it('ouvre un petit fichier entier, un gros par sa tête', () => {
    const { text } = gather([
      finding('doute', '- [doute] x\n  voir : `src/b.ts`'),
      finding('doute', '- [doute] y\n  voir : `src/a.ts`', 'F2'),
    ]);
    expect(text).toContain('40| ligne 40');
    expect(text).toContain(' 60| ligne 60');
    expect(text).not.toContain(' 61| ligne 61');
  });

  /** Une preuve absente ne doit jamais se lire comme une réponse. */
  it('dit tout ce qu’elle n’a pas pu montrer, et pourquoi', () => {
    const { text } = gather([
      finding(
        'doute',
        '- [doute] `src/b.ts:3` : ?\n  voir : `dist/index.mjs`, `introuvable`, `src/b.ts:900`',
      ),
      finding('corriger', '- [corriger] `src/invente.ts:4` : ?', 'F2'),
    ]);
    expect(text).toContain('`dist/index.mjs`: excluded from this review');
    expect(text).toContain('`introuvable`: appears in no tracked file');
    expect(text).toContain('`src/b.ts:900`: the file stops at line 40');
    expect(text).toContain('`src/invente.ts:4`: names no tracked file');
  });

  it('distingue « nulle part » d’une recherche en panne', () => {
    const { text } = gather([finding('doute', '- [doute] `src/b.ts:3` : ?\n  voir : `scrub`')], {
      search: () => null,
    });
    expect(text).toContain('`scrub`: the search failed');
    expect(text).not.toContain('appears in no tracked file');
  });

  it('sert les bloquants d’abord quand la place manque, et nomme les autres', () => {
    const { text, paths } = gather(
      [
        finding('doute', '- [doute] `src/a.ts:300` : ?', 'F1'),
        finding('bloquant', '- [bloquant] `src/b.ts:3` : fuite.', 'F2'),
      ],
      { budgetChars: 700 },
    );
    expect(paths).toEqual(['src/b.ts']);
    expect(text).toContain('`F1`: no room left');
  });

  it('rend une section vide quand il n’y a rien à montrer', () => {
    expect(gather([]).text).toBe('');
    expect(gather([finding('corriger', '- [corriger] sans citation')]).text).toBe('');
  });

  /** Next.js met des crochets et des parenthèses dans ses dossiers. */
  it('lit les chemins à crochets', () => {
    const path = 'src/app/(shop)/[slug]/page.tsx';
    const { paths } = gather([finding('corriger', `- [corriger] \`${path}:2\` : casse.`)], {
      resolve: (asked) => (asked === path ? path : null),
      readFile: () => file(5),
    });
    expect(paths).toEqual([path]);
  });
});

describe('la ligne « voir » nomme un fichier sans nom avant le point', () => {
  it('ouvre un .gitignore', () => {
    const { paths } = gather([finding('doute', '- [doute] x\n  voir : `.gitignore`')], {
      resolve: (path) => (path === '.gitignore' ? path : null),
      readFile: () => 'node_modules/\n',
    });
    expect(paths).toEqual(['.gitignore']);
  });
});

describe('parseTriage', () => {
  const content = `## Tri
- F1 réfuté : importé ligne 82
- **F2** confirmé : ligne 40
- F3 non tranché
- F3 réfuté : répété, donc ignoré

## Verdict
F9 réfuté dans le rapport, qui ne compte pas.`;

  it('compte les verdicts, une fois par trouvaille, et s’arrête au rapport', () => {
    expect(parseTriage(content)).toEqual({ refuted: ['F1'], confirmed: ['F2'], unsettled: ['F3'] });
  });

  /** « Pas de tri » n'est pas « rien de démenti ». */
  it('rend null quand la fusion a sauté la section', () => {
    expect(parseTriage('## Verdict\nTout va bien.')).toBeNull();
    expect(parseTriage('## Tri\n\n## Verdict\nTout va bien.')).toBeNull();
  });
});
