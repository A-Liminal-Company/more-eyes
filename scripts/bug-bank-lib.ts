/**
 * Bug bank scoring. Pure, so it is testable without calling any model.
 *
 * The bug bank is a fixed set of small diffs, each with one planted bug or none
 * at all. Running every reviewer over it turns "the reviews seem better" into a
 * catch rate and a false-alarm count, so a change to prompts, context or the
 * roster can be judged by numbers instead of impressions.
 */
import type { Finding } from "../src/lib/validation";

export type PlantedBug = {
  /** Repo-relative path from the diff header. */
  file: string;
  /** New-file line range the bug sits on, inclusive. */
  lines: [number, number];
  /** Lower-case words; a finding mentioning any of them counts as on target. */
  keywords: string[];
  category: Finding["category"];
};

export type BenchCase = {
  id: string;
  title: string;
  description: string;
  diff: string;
  /** null for a clean case: there is nothing to find. */
  bug: PlantedBug | null;
  /**
   * Optional: the full new version of files the diff touches, keyed by path.
   * Lets the bank measure repo-aware context: with --context the runner sends
   * these the way the GitHub Action sends the checkout's files.
   */
  files?: Record<string, string>;
};

/** How far from the planted lines a finding's line may be and still count. */
export const LINE_SLACK = 3;

/**
 * A finding hits the planted bug when it points at the right place (same file,
 * when it names one, and a line near the planted range) or when it names the
 * problem (a keyword appears in its title or description). Either is enough:
 * models often get the line slightly wrong but the diagnosis right, or the
 * other way round.
 */
export function hitsBug(finding: Finding, bug: PlantedBug, multiFile = false): boolean {
  // A finding with no file only counts on a single-file diff, where there is
  // nothing else it could be about. A suffix match needs a path boundary, so
  // "ta.ts" never matches "data.ts".
  const fileOk = finding.file
    ? finding.file === bug.file || bug.file.endsWith(`/${finding.file}`)
    : !multiFile;
  const line = finding.line ?? null;
  const lineOk =
    line !== null && line >= bug.lines[0] - LINE_SLACK && line <= bug.lines[1] + LINE_SLACK;
  if (fileOk && lineOk) return true;
  const text = `${finding.title} ${finding.description}`.toLowerCase();
  return fileOk && bug.keywords.some((word) => text.includes(word.toLowerCase()));
}

/** Findings serious enough to count as a false alarm on a clean case. */
export function isAlarm(finding: Finding): boolean {
  return finding.severity === "high" || finding.severity === "medium";
}

export type CaseOutcome =
  | { kind: "caught" }
  | { kind: "missed" }
  | { kind: "false-alarm"; count: number }
  | { kind: "clean-pass" }
  | { kind: "failed"; error: string };

export function scoreCase(bench: BenchCase, findings: Finding[]): CaseOutcome {
  if (bench.bug) {
    const bug = bench.bug;
    const multiFile = (bench.diff.match(/^diff --git /gm) ?? []).length > 1;
    return findings.some((finding) => hitsBug(finding, bug, multiFile)) ? { kind: "caught" } : { kind: "missed" };
  }
  const alarms = findings.filter(isAlarm).length;
  return alarms > 0 ? { kind: "false-alarm", count: alarms } : { kind: "clean-pass" };
}

export type ModelScore = {
  modelId: string;
  caught: number;
  buggy: number;
  falseAlarms: number;
  clean: number;
  failed: number;
};

export function tally(
  modelId: string,
  cases: BenchCase[],
  outcomes: CaseOutcome[]
): ModelScore {
  const score: ModelScore = { modelId, caught: 0, buggy: 0, falseAlarms: 0, clean: 0, failed: 0 };
  cases.forEach((bench, i) => {
    const outcome = outcomes[i];
    if (outcome.kind === "failed") {
      score.failed += 1;
      return;
    }
    if (bench.bug) {
      score.buggy += 1;
      if (outcome.kind === "caught") score.caught += 1;
    } else {
      score.clean += 1;
      if (outcome.kind === "false-alarm") score.falseAlarms += 1;
    }
  });
  return score;
}

/**
 * The panel's result: a bug counts as caught by the panel when at least
 * `minAgreement` models caught it, matching how the PR check gates findings.
 */
export function panelCaught(perModel: CaseOutcome[][], caseIndex: number, minAgreement: number): boolean {
  return perModel.filter((outcomes) => outcomes[caseIndex]?.kind === "caught").length >= minAgreement;
}

/** Checks a parsed case file. Returns a list of problems, empty when valid. */
export function validateCase(value: unknown, fileName: string): string[] {
  const problems: string[] = [];
  const c = value as Partial<BenchCase>;
  if (!c || typeof c !== "object") return [`${fileName}: not an object`];
  if (typeof c.id !== "string" || `${c.id}.json` !== fileName) problems.push(`${fileName}: id must match the file name`);
  if (typeof c.title !== "string" || !c.title) problems.push(`${fileName}: title missing`);
  if (typeof c.description !== "string") problems.push(`${fileName}: description missing`);
  if (typeof c.diff !== "string" || !c.diff.startsWith("diff --git ")) problems.push(`${fileName}: diff must be a unified diff`);
  if (c.files !== undefined) {
    if (!c.files || typeof c.files !== "object") problems.push(`${fileName}: files must be an object`);
    else for (const [p, text] of Object.entries(c.files)) {
      if (typeof text !== "string") problems.push(`${fileName}: files[${p}] must be a string`);
      else if (typeof c.diff === "string" && !c.diff.includes(`+++ b/${p}`)) problems.push(`${fileName}: files[${p}] not in diff`);
    }
  }
  if (c.bug !== null) {
    const bug = c.bug as Partial<PlantedBug> | undefined;
    if (!bug || typeof bug.file !== "string") problems.push(`${fileName}: bug.file missing`);
    else if (typeof c.diff === "string" && !c.diff.includes(`+++ b/${bug.file}`)) problems.push(`${fileName}: bug.file not in diff`);
    if (!bug || !Array.isArray(bug.lines) || bug.lines.length !== 2 || bug.lines[0] > bug.lines[1]) problems.push(`${fileName}: bug.lines must be [start, end]`);
    if (!bug || !Array.isArray(bug.keywords) || bug.keywords.length === 0) problems.push(`${fileName}: bug.keywords missing`);
  }
  return problems;
}

const pct = (n: number, d: number) => (d === 0 ? "-" : `${Math.round((100 * n) / d)}%`);

export function renderScoreboard(
  cases: BenchCase[],
  scores: ModelScore[],
  perModel: CaseOutcome[][],
  minAgreement: number,
  generatedAt: string
): string {
  const buggy = cases.map((c, i) => ({ c, i })).filter(({ c }) => c.bug);
  const panel = buggy.filter(({ i }) => panelCaught(perModel, i, minAgreement)).length;
  const lines = [
    `# Bug bank ${generatedAt.slice(0, 10)}`,
    "",
    `${cases.length} cases: ${buggy.length} with one planted bug, ${cases.length - buggy.length} clean.`,
    "",
    `**Panel (${minAgreement}+ models agree): caught ${panel} of ${buggy.length} (${pct(panel, buggy.length)}).**`,
    "",
    "| Model | Caught | Catch rate | False alarms on clean | Failed runs |",
    "| --- | --- | --- | --- | --- |",
    ...scores.map(
      (s) =>
        `| ${s.modelId} | ${s.caught}/${s.buggy} | ${pct(s.caught, s.buggy)} | ${s.falseAlarms}/${s.clean} | ${s.failed} |`
    ),
    "",
    "## Missed by the panel",
    "",
    ...(buggy.filter(({ i }) => !panelCaught(perModel, i, minAgreement)).map(({ c }) => `- ${c.id}: ${c.title}`) || []),
    "",
    `BUG_BANK: panel=${panel}/${buggy.length}`,
  ];
  return lines.join("\n");
}
