import { describe, expect, it } from 'vitest';

import { ciSteps, renderFacts } from '../src/facts';

const CI = `name: CI
on:
  push:
    branches: [main]
  pull_request:
jobs:
  checks:
    steps:
      - uses: actions/checkout@v7
      - run: pnpm install --frozen-lockfile
      - run: pnpm typecheck
      - run: pnpm test
      - name: Le bundle correspond-il aux sources
        run: |
          set -euo pipefail
          pnpm build
      - run: |
          set -e
          pnpm lint
`;

const steps = (content: string) => ciSteps([{ path: '.github/workflows/x.yml', content }]);

describe('ciSteps', () => {
  it('nomme ce que la CI vérifie sur une PR, sans l’installation', () => {
    expect(steps(CI)).toEqual([
      'pnpm typecheck',
      'pnpm test',
      'Le bundle correspond-il aux sources',
      'pnpm lint',
    ]);
  });

  it('ignore un workflow qui ne tourne pas sur les PR', () => {
    expect(steps(CI.replace('  pull_request:\n', ''))).toEqual([]);
  });

  /** Son accusé de réception a un « run: », et ne vérifie rien du code. */
  it('ne prend pas le workflow de la review pour un contrôle', () => {
    expect(steps(`${CI}      - uses: JulienCr/gh-actions/pr-review@main\n`)).toEqual([]);
  });

  it('lit un déclencheur écrit sur une ligne', () => {
    expect(steps(CI.replace('  pull_request:\n', '  pull_request: { types: [opened] }\n'))).toHaveLength(4);
  });

  it('lit aussi la forme courte du déclencheur', () => {
    expect(steps('on: [push, pull_request]\njobs:\n  a:\n    steps:\n      - run: make test\n')).toEqual([
      'make test',
    ]);
  });

  it('ne garde ni doublon ni liste interminable', () => {
    const many = Array.from({ length: 40 }, (_, index) => `      - run: check ${index}`).join('\n');
    expect(steps(`on: pull_request\njobs:\n${many}\n${many}`)).toHaveLength(15);
  });
});

describe('renderFacts', () => {
  it('dit la date, et ce que la CI tranche déjà', () => {
    const text = renderFacts({ today: '2026-12-31', ci: ['pnpm test'] }, false);
    expect(text).toContain('Today is 2026-12-31');
    expect(text).toContain('« pnpm test »');
    expect(text).toContain('MIGHT exist');
  });

  it('ne promet aucune CI à un dépôt qui n’en a pas', () => {
    expect(renderFacts({ today: '2026-12-31', ci: [] }, false)).not.toContain('CI');
  });

  it('ne parle de fichiers exclus que s’il y en a', () => {
    expect(renderFacts({ today: '2026-12-31', ci: [] }, true)).toContain('not reviewed');
    expect(renderFacts({ today: '2026-12-31', ci: [] }, false)).not.toContain('not reviewed');
  });
});
