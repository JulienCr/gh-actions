import { describe, expect, it } from 'vitest';

import { collectCallSites, type CallSiteOptions, type UsageSite } from '../src/callers';
import { numberLines } from '../src/excerpts';

const FILES: Record<string, string> = {
  'src/lib.ts': 'export function price(n: number) {\n  return n * 2;\n}\n',
  'src/cart.ts': `import { price } from './lib';\n${'\n'.repeat(30)}export const total = price(3);\n`,
  'tests/lib.test.ts': "import { price } from '../src/lib';\n\nexpect(price(1)).toBe(2);\n",
  // Same word, another module: a homonym is not a caller.
  'src/other.ts': "import { price } from './tarifs';\n\nprice(1);\n",
  'src/tarifs.ts': 'export const price = (n: number) => n;\n',
  'src/generated/x.ts': "import { price } from '../lib';\n\nprice(9);\n",
};

/** The same contract as `git grep -n -w`, on the files above. */
const search = (words: readonly string[]): UsageSite[] =>
  Object.entries(FILES).flatMap(([path, content]) =>
    content
      .split('\n')
      .map((text, index) => ({ path, line: index + 1, text }))
      .filter(({ text }) => words.some((word) => new RegExp(`\\b${word}\\b`).test(text))),
  );

const collect = (over: Partial<CallSiteOptions> = {}) =>
  collectCallSites({
    changed: new Map([['src/lib.ts', ['price']]]),
    search,
    readFile: (path) => FILES[path] ?? null,
    exists: (path) => path in FILES,
    isExcluded: (path) => path.startsWith('src/generated/'),
    shown: [{ path: 'src/lib.ts', numbered: numberLines(FILES['src/lib.ts']!) }],
    budgetChars: 40_000,
    ...over,
  });

const paths = (over?: Partial<CallSiteOptions>) => collect(over).files.map((file) => file.path);

describe('collectCallSites', () => {
  it('trouve ceux qui appellent, code de production d’abord', () => {
    expect(paths()).toEqual(['src/cart.ts', 'tests/lib.test.ts']);
  });

  it('écarte l’homonyme importé d’un autre module', () => {
    expect(paths()).not.toContain('src/other.ts');
  });

  it('respecte les exclusions du dépôt', () => {
    expect(paths()).not.toContain('src/generated/x.ts');
  });

  it('montre les lignes autour de l’usage, avec leurs vrais numéros', () => {
    const [cart] = collect().files;
    expect(cart!.numbered).toContain('32| export const total = price(3);');
    expect(cart!.numbered).toContain('were NOT given to you');
  });

  it('ne renvoie pas un usage que la passe a déjà sous les yeux', () => {
    const shown = [{ path: 'src/cart.ts', numbered: numberLines(FILES['src/cart.ts']!) }];
    expect(paths({ shown })).toEqual(['tests/lib.test.ts']);
  });

  /** Un usage coupé en silence ferait conclure que tout a été relu. */
  it('compte ce que le budget a laissé dehors', () => {
    const { files, hidden } = collect({ budgetChars: 10 });
    expect(files).toEqual([]);
    expect(hidden).toBe(2);
  });

  it('ne cherche rien quand rien d’exporté n’a changé, ou sans budget', () => {
    const never = () => {
      throw new Error('ne devait pas chercher');
    };
    expect(collect({ changed: new Map([['src/lib.ts', []]]), search: never }).files).toEqual([]);
    expect(collect({ budgetChars: 0, search: never }).files).toEqual([]);
  });

  it('se passe d’une recherche en panne', () => {
    expect(collect({ search: () => null }).files).toEqual([]);
  });

  it('voit aussi les usages internes au fichier modifié, hors de son extrait', () => {
    const own = `export function price() {}\n${'\n'.repeat(20)}price();\n`;
    const { files } = collect({
      search: () => [
        { path: 'src/lib.ts', line: 1, text: 'export function price() {}' },
        { path: 'src/lib.ts', line: 22, text: 'price();' },
      ],
      readFile: () => own,
      shown: [{ path: 'src/lib.ts', numbered: ' 1| export function price() {}' }],
    });
    expect(files).toHaveLength(1);
    expect(files[0]!.numbered).toContain('22| price();');
  });
});
