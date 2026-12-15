/**
 * Review only what is new since the last complete review.
 *
 * A PR that gets ten fix-up pushes used to pay for ten full reviews of the
 * same code. Now the sticky summary comment records the last commit that was
 * reviewed in full, and the base branch it was reviewed against. A later push
 * reviews only the diff from that commit to the new head.
 *
 * Safety rests on four rules:
 * - The marker is trusted only in the comment the action itself wrote
 *   (author github-actions[bot]); anyone else can type the same text.
 * - It moves forward only when a review was complete (every batch had enough
 *   models and nothing was truncated). A failed or partial review keeps the old
 *   marker, so the next push re-covers everything after the last good review.
 * - The delta is used only when the old commit is an ancestor of the new head
 *   (GitHub's compare says "ahead"). A force-push or rebase means the old
 *   review no longer describes this history, so the run reviews everything.
 * - A PR retargeted to another base branch reviews everything: its diff now
 *   holds code the old review was never shown.
 */

const MARKER = /<!-- more-eyes:reviewed-through ([0-9a-f]{40}) on ([A-Za-z0-9._/-]{1,200}) -->/g;
const SHA = /^[0-9a-f]{40}$/;
const REF = /^[A-Za-z0-9._/-]{1,200}$/;

export type ReviewedThrough = { sha: string; base: string };

/**
 * The reviewed-through commit and base recorded in a sticky body, or null.
 * The last marker wins: the real one sits at the very end of the footer.
 */
export function readReviewedThrough(body: string | null | undefined): ReviewedThrough | null {
  if (!body) return null;
  let last: ReviewedThrough | null = null;
  for (const match of body.matchAll(MARKER)) last = { sha: match[1], base: match[2] };
  return last;
}

/** The marker text, or "" when the base ref has characters it can't carry. */
export function reviewedThroughMarker(sha: string, base: string): string {
  if (!SHA.test(sha)) throw new Error(`Not a commit sha: ${sha}`);
  if (!REF.test(base)) return "";
  return `<!-- more-eyes:reviewed-through ${sha} on ${base} -->`;
}

export type IncrementalPlan =
  | { kind: "full"; reason: string }
  | { kind: "delta"; base: string }
  | { kind: "unchanged"; base: string };

/**
 * Decides between a full review and a delta from what the event and the
 * sticky comment say. `compareStatus` is GitHub's compare status for
 * `reviewed...head` (only asked for when there is something to compare).
 */
export function planIncremental(input: {
  enabled: boolean;
  eventAction: string | undefined;
  reviewed: ReviewedThrough | null;
  head: string;
  baseRef: string;
  compareStatus?: string;
}): IncrementalPlan {
  if (!input.enabled) return { kind: "full", reason: "incremental reviews are off" };
  // Opened, reopened, ready for review: always the whole PR.
  if (input.eventAction !== "synchronize") return { kind: "full", reason: "first review of this PR" };
  if (!input.reviewed) return { kind: "full", reason: "no earlier complete review" };
  if (input.reviewed.base !== input.baseRef) return { kind: "full", reason: "the PR's base branch changed" };
  if (input.reviewed.sha === input.head) return { kind: "unchanged", base: input.head };
  if (input.compareStatus === "identical") return { kind: "unchanged", base: input.reviewed.sha };
  if (input.compareStatus === "ahead") return { kind: "delta", base: input.reviewed.sha };
  return { kind: "full", reason: "history was rewritten since the last review" };
}

/**
 * The marker to write after this run: the new head when this run's review
 * was complete, otherwise the earlier one carried forward, but only if it was
 * made against the same base branch.
 */
export function nextReviewedThrough(
  complete: boolean,
  head: string,
  baseRef: string,
  previous: ReviewedThrough | null
): ReviewedThrough | null {
  if (complete) return { sha: head, base: baseRef };
  return previous && previous.base === baseRef ? previous : null;
}
