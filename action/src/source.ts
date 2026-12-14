/**
 * Where the diff under review comes from, and how much of it gets reviewed.
 *
 * Pure and fixture-testable, like diff.ts. The default is the pull request's own
 * diff. `diff_path` switches to a unified diff file the workflow produced itself —
 * the release-vetting case, where a version-bump PR's own diff (one line in a pin
 * file) says nothing about what changed upstream, so the workflow generates the
 * upstream diff between the two versions and hands it over as a file.
 */

export type DiffSource =
  | { kind: "file"; path: string }
  | { kind: "pr" }
  | { kind: "skip"; reason: string };

export function resolveDiffSource(opts: {
  diffPath: string;
  eventName: string;
  hasPullRequest: boolean;
}): DiffSource {
  const diffPath = opts.diffPath.trim();
  if (diffPath) return { kind: "file", path: diffPath };
  if (opts.eventName !== "pull_request" || !opts.hasPullRequest) {
    return { kind: "skip", reason: `event "${opts.eventName}" is not a pull_request` };
  }
  return { kind: "pr" };
}

/**
 * Caps the number of batches reviewed. 0 (or less) means no cap, which is the
 * default and keeps existing behaviour. An upstream release can be far larger than
 * a pull request, and each batch costs one call per model, so release vetting sets
 * a cap — and the caller must report what was dropped, never drop it silently.
 */
export function capBatches<T>(
  batches: T[],
  maxBatches: number
): { kept: T[]; dropped: number } {
  if (!Number.isFinite(maxBatches) || maxBatches <= 0 || batches.length <= maxBatches) {
    return { kept: batches, dropped: 0 };
  }
  return { kept: batches.slice(0, maxBatches), dropped: batches.length - maxBatches };
}

/**
 * What to do when no OpenRouter key reached the run.
 *
 * A missing key used to be a green skip in every case, which made a dead or
 * forgotten secret indistinguishable from a review that found nothing. Now only
 * the cases where the key is absent by GitHub's design stay a skip: a fork PR
 * (secrets are never forwarded to fork code) and anything when `require_review`
 * is off. A same-repo PR or a diff file without a key fails, so the check says
 * "not reviewed" instead of looking like a pass.
 *
 * Dependabot PRs are same-repo but read Dependabot secrets, not Actions
 * secrets, so a missing key there also fails, with a message naming the fix.
 */
export function missingKeyVerdict(opts: {
  requireReview: boolean;
  isFork: boolean;
  isDependabot: boolean;
}): { kind: "skip" | "fail"; reason: string } {
  if (opts.isFork) {
    return { kind: "skip", reason: "no key available on a fork PR (GitHub never passes secrets to forks)" };
  }
  if (!opts.requireReview) {
    return { kind: "skip", reason: "no key available and require_review is off" };
  }
  if (opts.isDependabot) {
    return {
      kind: "fail",
      reason:
        "Not reviewed: no OpenRouter key on a Dependabot PR. Dependabot reads its own secret store: " +
        "add the key under Settings > Secrets and variables > Dependabot, or set require_review: false.",
    };
  }
  return {
    kind: "fail",
    reason:
      "Not reviewed: no OpenRouter key reached this run. Check the secret passed as openrouter_api_key.",
  };
}
