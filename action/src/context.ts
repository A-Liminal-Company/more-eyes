/**
 * Repo-aware context for a review batch: the full current text of each file
 * the batch changes, plus the repository's own review rules.
 *
 * A diff shows only changed lines and a few around them. Many real bugs need
 * the rest of the file to see: the function a new call bypasses, the check
 * that already exists two screens up, the type a value really has. Handing the
 * models the whole file closes most of that gap for the price of more input
 * tokens.
 *
 * Everything here comes from the pull request's own checkout, so it is exactly
 * as untrusted as the diff: it is embedded inside <me-submission> and escaped
 * by buildUserPrompt like everything else.
 *
 * Pure apart from the injected `readFile`, so it is testable without a checkout.
 */

/** Files read, in order, for the repository's review rules. First hits win. */
export const RULE_FILES = ["REVIEW.md", ".github/REVIEW.md", "CLAUDE.md", "AGENTS.md"];

export type ReadFile = (repoPath: string) => string | null;

/** The repo-relative paths a batch covers, from its synthetic diff headers. */
export function batchPaths(batch: string[]): string[] {
  const paths: string[] = [];
  for (const rendered of batch) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/m.exec(rendered);
    if (match) paths.push(match[2]);
  }
  return paths;
}

/**
 * Rejects anything that could read outside the checkout. Paths come from the
 * diff, which the PR author controls.
 */
export function isSafeRepoPath(repoPath: string): boolean {
  if (!repoPath || repoPath.startsWith("/") || repoPath.includes("\0")) return false;
  return !repoPath.split("/").some((part) => part === ".." || part === "");
}

/**
 * Full text of each changed file, each capped at `perFileMax` and all of them
 * at `totalMax`. Deleted or unreadable files are skipped. Returns "" when there
 * is nothing to add, so callers can leave the block out entirely.
 */
export function buildFileContext(
  paths: string[],
  readFile: ReadFile,
  totalMax: number,
  perFileMax = Math.max(1, Math.floor(totalMax / 2))
): string {
  if (totalMax <= 0) return "";
  const parts: string[] = [];
  let used = 0;
  for (const repoPath of paths) {
    if (!isSafeRepoPath(repoPath)) continue;
    const text = readFile(repoPath);
    if (text === null || text.includes("\0")) continue;
    const room = Math.min(perFileMax, totalMax - used);
    if (room <= 200) break;
    const body = text.length > room ? `${text.slice(0, room)}\n[truncated]` : text;
    const full = body
      .split("\n")
      .map((line, i) => `${String(i + 1).padStart(5)}  ${line}`)
      .join("\n");
    // Line-number prefixes add ~7 characters a line, so cap the rendered text
    // too: many short lines must not blow past the budget.
    const numbered = full.length > room ? `${full.slice(0, room)}\n[truncated]` : full;
    parts.push(`=== ${repoPath} (current version, line-numbered) ===\n${numbered}`);
    // Count what is actually sent, line-number prefixes included.
    used += numbered.length;
  }
  return parts.join("\n\n");
}

/** The first rule files found, capped at `max` characters in total. */
export function buildRules(readFile: ReadFile, max: number): string {
  if (max <= 0) return "";
  const parts: string[] = [];
  let used = 0;
  for (const repoPath of RULE_FILES) {
    const text = readFile(repoPath);
    if (!text || !text.trim()) continue;
    const room = max - used;
    if (room <= 200) break;
    const body = text.length > room ? `${text.slice(0, room)}\n[truncated]` : text;
    parts.push(`=== ${repoPath} ===\n${body}`);
    used += body.length;
  }
  return parts.join("\n\n");
}
