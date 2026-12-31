import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { openRepo, parseGrep, resolveTracked, type Repo } from '../src/repo';

describe('resolveTracked', () => {
  const tracked = ['README.md', 'src/llm/http.ts', 'src/a/index.ts', 'src/b/index.ts'];

  it('prend le chemin exact, sinon l’unique fichier qui finit ainsi', () => {
    expect(resolveTracked('src/llm/http.ts', tracked)).toBe('src/llm/http.ts');
    expect(resolveTracked('http.ts', tracked)).toBe('src/llm/http.ts');
    expect(resolveTracked('./README.md', tracked)).toBe('README.md');
  });

  /** Montrer le mauvais fichier démentirait une trouvaille juste. */
  it('ne choisit pas entre deux candidats', () => {
    expect(resolveTracked('index.ts', tracked)).toBeNull();
  });

  it('refuse ce qui n’est pas suivi, et ce qui sort du dépôt', () => {
    expect(resolveTracked('.git/config', tracked)).toBeNull();
    expect(resolveTracked('../../etc/passwd', tracked)).toBeNull();
  });
});

describe('parseGrep', () => {
  it('lit la forme « chemin NUL ligne NUL texte »', () => {
    expect(parseGrep('src/a b.ts\0' + '12\0x: y\n')).toEqual([{ path: 'src/a b.ts', line: 12, text: 'x: y' }]);
    expect(parseGrep('')).toEqual([]);
  });
});

/** Un vrai dépôt : c'est la seule façon d'éprouver git et les liens. */
describe('openRepo', () => {
  let root: string;
  let outside: string;
  let repo: Repo;

  beforeAll(() => {
    outside = mkdtempSync(join(tmpdir(), 'pr-review-dehors-'));
    writeFileSync(join(outside, 'secret.txt'), 'SECRET');
    root = mkdtempSync(join(tmpdir(), 'pr-review-repo-'));
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    git('init', '-q');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/a.ts'), 'export const alpha = 1;\nalphabet();\n');
    writeFileSync(join(root, 'non-suivi.ts'), 'alpha();\n');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'lien.txt'));
    symlinkSync('.git/config', join(root, 'conf.txt'));
    git('add', 'src/a.ts', 'lien.txt', 'conf.txt');
    repo = openRepo(root);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('lit un fichier suivi, et ne prend pas un dossier pour un fichier', () => {
    expect(repo.readFile('src/a.ts')).toContain('alpha');
    expect(repo.exists('src/a.ts')).toBe(true);
    expect(repo.exists('src')).toBe(false);
  });

  /**
   * Le jeton du job est dans `.git/config`, et les chemins viennent d'un modèle
   * qui a lu le texte de l'auteur : un lien committé suffirait à le publier.
   */
  it('ne suit pas un lien vers le dehors, ni vers .git', () => {
    expect(repo.readFile('lien.txt')).toBeNull();
    expect(repo.readFile('conf.txt')).toBeNull();
    expect(repo.readFile('.git/config')).toBeNull();
    expect(repo.exists('lien.txt')).toBe(false);
  });

  it('cherche un mot entier dans les seuls fichiers suivis', () => {
    expect(repo.search(['alpha'])).toEqual([{ path: 'src/a.ts', line: 1, text: 'export const alpha = 1;' }]);
  });

  it('rend une liste vide quand le mot n’est nulle part, et null hors d’un dépôt', () => {
    expect(repo.search(['introuvable'])).toEqual([]);
    expect(openRepo(outside).search(['SECRET'])).toBeNull();
  });
});
