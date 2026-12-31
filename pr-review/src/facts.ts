/**
 * What the runner already knows, said to the model. **Pure** module.
 *
 * Four reports out of twelve wondered whether the committed bundle was up to
 * date, on a repository whose CI rebuilds it on every PR. The model could not
 * know that, and nothing told it: a doubt that a workflow file settles is not a
 * finding.
 *
 * Read from the workflow files rather than from the checks API: the CI runs at
 * the same time as the review, so its result is not there yet, and reading it
 * would ask every consumer for one more permission.
 */

export interface ReviewFacts {
  /** `YYYY-MM-DD`. A model dates the present from its training data. */
  today: string;
  /** What the CI runs on a pull request, as step names or commands. */
  ci: string[];
}

export interface WorkflowFile {
  path: string;
  content: string;
}

const MAX_STEPS = 15;
const MAX_STEP_CHARS = 100;

/** Installing or checking out proves nothing about the code. */
const SETUP = /^(?:(?:p?npm|yarn|bun)\s+(?:install|ci)\b|pip3? install\b|apt(?:-get)?\b|sudo apt|set -|echo\b|git (?:config|fetch|checkout)\b|mkdir\b|cd\b)/;

const ON_PULL_REQUEST =
  /^\s*(?:-\s*)?pull_request\s*(?::.*)?$|\bon:\s*(?:\[[^\]]*\bpull_request\b|pull_request\s*$)/m;

/** The workflow that runs this very review checks nothing about the code. */
const REVIEW_ITSELF = /uses:\s*\S*\/pr-review(?:@|\s|$)/;

/**
 * The steps that run on a pull request.
 *
 * A regex on `run:` lines, for the reason `imports.ts` gives: a YAML parser
 * would be a dependency. A block script is named by its step when it has a
 * name, by its first meaningful command otherwise.
 */
export function ciSteps(workflows: readonly WorkflowFile[]): string[] {
  const steps = new Set<string>();
  for (const { content } of workflows) {
    if (!ON_PULL_REQUEST.test(content) || REVIEW_ITSELF.test(content)) continue;
    const lines = content.split('\n');
    lines.forEach((line, index) => {
      const match = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
      if (!match) return;
      const inline = match[2]!.trim();
      const step = /^[|>]/.test(inline) || inline === '' ? blockStep(lines, index) : inline;
      if (step && !SETUP.test(step)) steps.add(step.slice(0, MAX_STEP_CHARS));
    });
  }
  return [...steps].slice(0, MAX_STEPS);
}

function blockStep(lines: readonly string[], run: number): string {
  // The step's own `name:`, looked for between its dash and its `run:`.
  for (let index = run; index >= 0 && index > run - 15; index -= 1) {
    const name = /^\s*(?:-\s+)?name:\s*(.+)$/.exec(lines[index]!);
    if (name) return name[1]!.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (/^\s*-\s/.test(lines[index]!)) break;
  }
  const indent = /^\s*/.exec(lines[run]!)![0].length;
  for (let index = run + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === '') continue;
    if (/^\s*/.exec(line)![0].length <= indent) break;
    const command = line.trim();
    if (!command.startsWith('#') && !SETUP.test(command)) return command;
  }
  return '';
}

/**
 * The section every pass receives, ahead of the diff.
 *
 * Identical for all passes, like everything in the shared prefix: see
 * `buildUserPrompt`.
 */
export function renderFacts(facts: ReviewFacts, hasSkipped: boolean): string {
  const bullets = [`- Today is ${facts.today}.`];
  if (hasSkipped) {
    bullets.push(
      '- Files marked « not reviewed » are generated, or excluded by the repository. Never report that\n' +
        '  you could not check them.',
    );
  }
  if (facts.ci.length > 0) {
    bullets.push(
      `- On every pull request, this repository's CI runs: ${facts.ci.map((step) => `« ${step} »`).join(', ')}.\n` +
        '  What these settle is not yours to doubt: never report that a type error, a failing test or a\n' +
        '  stale build output MIGHT exist. Report one only when the lines you were given show it, for\n' +
        '  instance a source changed while its build output is missing from the list above.',
    );
  }
  return `## What is already known\n\n${bullets.join('\n')}`;
}
