/**
 * Review only what is new since the last complete review.
 *
 * A PR that gets ten fix-up pushes used to pay for ten full reviews of the
 * same code. Now the sticky summary comment records the last commit that was
 * reviewed in full ("reviewed through"), and a later push reviews only the
 * diff from that commit to the new head.
 *
 * Safety rests on three rules:
 * - The marker is trusted only in the comment the action itself wrote
 *   (author github-actions[bot]); anyone else can type the same text.
 * - It moves forward only when a review was complete (every batch had enough
 *   models and nothing was truncated). A failed or partial review keeps the old
 *   marker, so the next push re-covers everything after the last good review.
 * - The delta is used only when the old commit is an ancestor of the new head
 *   (GitHub's compare says "ahead"). A force-push or rebase means the old
 *   review no longer describes this history, so the run falls back to a full
 *   review.
 */

export const REVIEWED_MARKER_PREFIX = "<!-- more-eyes:reviewed-through ";

const SHA = /^[0-9a-f]{40}$/;

/** The reviewed-through commit recorded in a sticky body, or null. */
export function readReviewedThrough(body: string | null | undefined): string | null {
  if (!body) return null;
  const start = body.indexOf(REVIEWED_MARKER_PREFIX);
  if (start < 0) return null;
  const rest = body.slice(start + REVIEWED_MARKER_PREFIX.length);
  const sha = rest.slice(0, 40);
  return SHA.test(sha) && rest.slice(40, 44) === " -->" ? sha : null;
}

export function reviewedThroughMarker(sha: string): string {
  if (!SHA.test(sha)) throw new Error(`Not a commit sha: ${sha}`);
  return `${REVIEWED_MARKER_PREFIX}${sha} -->`;
}

export type IncrementalPlan =
  | { kind: "full"; reason: string }
  | { kind: "delta"; base: string }
  | { kind: "unchanged"; base: string };

/**
 * Decides between a full review and a delta from what the event and the
 * sticky comment say. `compareStatus` is GitHub's compare status for
 * `base...head` (only asked for when there is a base to compare).
 */
export function planIncremental(input: {
  enabled: boolean;
  eventAction: string | undefined;
  reviewedThrough: string | null;
  head: string;
  compareStatus?: string;
}): IncrementalPlan {
  if (!input.enabled) return { kind: "full", reason: "incremental reviews are off" };
  // Opened, reopened, ready for review: always the whole PR.
  if (input.eventAction !== "synchronize") return { kind: "full", reason: "first review of this PR" };
  if (!input.reviewedThrough) return { kind: "full", reason: "no earlier complete review" };
  if (input.reviewedThrough === input.head) return { kind: "unchanged", base: input.head };
  if (input.compareStatus === "identical") return { kind: "unchanged", base: input.reviewedThrough };
  if (input.compareStatus === "ahead") return { kind: "delta", base: input.reviewedThrough };
  return { kind: "full", reason: "history was rewritten since the last review" };
}

/**
 * The marker to write after this run: the new head when this run's review
 * was complete, otherwise the earlier one carried forward (or none).
 */
export function nextReviewedThrough(complete: boolean, head: string, previous: string | null): string | null {
  return complete ? head : previous;
}
