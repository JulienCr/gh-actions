import { describe, expect, it } from 'vitest';

import {
  changedExports,
  changedLines,
  declarations,
  importBlockEnd,
  mentions,
  usedDeclarations,
} from '../src/symbols';

const SOURCE = `import { a } from './a';

/** Dit bonjour. */
export function hello(
  name: string,
): string {
  return \`bonjour \${name}\`;
}

export const LIMIT = 12;

const secret = 1;

export type Mode =
  | 'on'
  | 'off';

export { secret as shared };
`;

const find = (name: string) => declarations(SOURCE).find((entry) => entry.name === name)!;

describe('declarations', () => {
  it('rend chaque déclaration avec ses bornes, commentaire compris', () => {
    expect(find('hello')).toEqual({ name: 'hello', exported: true, start: 3, line: 4, end: 8 });
  });

  /** `): string {` commence en colonne un : ce n'est pas la fin de la fonction. */
  it('ne prend pas la fin des paramètres pour la fin du corps', () => {
    expect(find('hello').end).toBe(8);
  });

  it('arrête une ligne seule à son point-virgule', () => {
    expect(find('LIMIT')).toMatchObject({ line: 10, end: 10 });
  });

  it('suit un type sur plusieurs lignes jusqu’à la déclaration suivante', () => {
    expect(find('Mode')).toMatchObject({ line: 14, end: 16 });
  });

  it('tient pour exporté ce qu’une liste « export { } » nomme', () => {
    expect(find('secret').exported).toBe(true);
    expect(declarations('const x = 1;\n')[0]!.exported).toBe(false);
  });

  it('ne confond pas un barrel avec des exports locaux', () => {
    expect(declarations("const x = 1;\nexport { x } from './autre';\n")[0]!.exported).toBe(false);
  });
});

describe('changedLines', () => {
  /** Les en-têtes @@ portent trois lignes de contexte : de quoi accuser la voisine. */
  it('ne rend que les lignes vraiment changées, pas leur contexte', () => {
    const body = ['@@ -10,7 +10,7 @@', ' a', ' b', ' c', '-old', '+new', ' d', ' e', ' f'].join('\n');
    expect(changedLines(body)).toEqual([13]);
  });

  it('ancre une suppression à la ligne qui prend sa place', () => {
    expect(changedLines(['@@ -5,3 +5,2 @@', ' a', '-parti', ' b'].join('\n'))).toEqual([6]);
  });

  it('ne prend pas les en-têtes +++ et --- pour du code', () => {
    expect(changedLines('--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b')).toEqual([1]);
  });
});

describe('changedExports', () => {
  it('nomme l’export dont le corps change, et pas son voisin', () => {
    expect(changedExports(SOURCE, '@@ -7,1 +7,1 @@\n-  return name;\n+  return `bonjour ${name}`;')).toEqual([
      'hello',
    ]);
  });

  /** C'est l'export disparu qui casse le plus sûrement ses appelants. */
  it('nomme un export que le diff a retiré', () => {
    expect(changedExports(SOURCE, '@@ -20,1 +19,0 @@\n-export function gone() {')).toEqual(['gone']);
  });

  it('tait un export seulement déplacé', () => {
    expect(changedExports(SOURCE, '@@ -40,1 +39,0 @@\n-export const LIMIT = 12;')).toEqual([]);
  });

  it('tait une déclaration que personne d’autre ne peut appeler', () => {
    expect(changedExports('const x = 1;\n', '@@ -1 +1 @@\n-const x = 0;\n+const x = 1;')).toEqual([]);
  });
});

describe('usedDeclarations', () => {
  it('ne garde que ce que le diff nomme', () => {
    expect(usedDeclarations('src/a.ts', SOURCE, '+  const max = LIMIT;')).toEqual([{ start: 10, end: 10 }]);
  });

  it('rend une liste vide quand le fichier est compris et que rien n’y est nommé', () => {
    expect(usedDeclarations('src/a.ts', SOURCE, '+  autre();')).toEqual([]);
  });

  /** `null` veut dire « je ne sais pas lire » : l'appelant garde alors tout. */
  it('renonce sur ce qu’elle ne sait pas lire, au lieu de le vider', () => {
    expect(usedDeclarations('data.json', '{ "a": 1 }', 'a')).toBeNull();
    expect(usedDeclarations('index.ts', "export * from './a';", 'a')).toBeNull();
    expect(usedDeclarations('old.js', 'module.exports = { a: 1 };', 'a')).toBeNull();
  });

  it('ne prend que la tête d’une déclaration interminable', () => {
    const long = `export const TABLE = {\n${'  x: 1,\n'.repeat(300)}};\n`;
    expect(usedDeclarations('t.ts', long, 'TABLE')).toEqual([{ start: 1, end: 80 }]);
  });
});

describe('mentions', () => {
  it('cherche un mot entier', () => {
    expect(mentions('runSync()', 'run')).toBe(false);
    expect(mentions('await run(x)', 'run')).toBe(true);
    expect(mentions('runSync(); run();', 'run')).toBe(true);
  });
});

describe('importBlockEnd', () => {
  /**
   * gh-actions#17 : la seule trouvaille du rapport était un import peut-être
   * oublié. Il était ligne 82, la fenêtre s'arrêtait à la 40.
   */
  it('va jusqu’au dernier import, même loin et sur plusieurs lignes', () => {
    const lines = [...Array(60).fill('// en-tête'), 'import {', '  describeCall,', "} from './stats';", '', 'x();'];
    expect(importBlockEnd(lines)).toBe(63);
  });

  it('vaut zéro sans import', () => {
    expect(importBlockEnd(['const a = 1;'])).toBe(0);
  });

  it('lit aussi Python et require', () => {
    expect(importBlockEnd(['from a import b', 'import os', 'x = 1'])).toBe(2);
    expect(importBlockEnd(["const a = require('a');", 'a();'])).toBe(1);
  });
});
