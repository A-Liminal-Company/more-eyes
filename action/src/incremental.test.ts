import { describe, expect, it } from "vitest";
import { buildStickyBody, MAX_COMMENT_CHARS } from "./comments";
import {
  nextReviewedThrough,
  planIncremental,
  readReviewedThrough,
  reviewedThroughMarker,
} from "./incremental";

const A = "a".repeat(40);
const B = "b".repeat(40);

describe("reviewed-through marker", () => {
  it("round-trips through a sticky body, even one cut to fit", () => {
    const body = buildStickyBody("x".repeat(MAX_COMMENT_CHARS + 500), "https://run", reviewedThroughMarker(A));
    expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS + 200);
    expect(readReviewedThrough(body)).toBe(A);
  });

  it("rejects anything that is not a full sha in a well-formed marker", () => {
    expect(readReviewedThrough(undefined)).toBeNull();
    expect(readReviewedThrough("no marker")).toBeNull();
    expect(readReviewedThrough("<!-- more-eyes:reviewed-through abc -->")).toBeNull();
    expect(readReviewedThrough(`<!-- more-eyes:reviewed-through ${"g".repeat(40)} -->`)).toBeNull();
    expect(readReviewedThrough(`<!-- more-eyes:reviewed-through ${A}0 -->`)).toBeNull();
    expect(() => reviewedThroughMarker("HEAD")).toThrow();
  });
});

describe("planIncremental", () => {
  const base = { enabled: true, eventAction: "synchronize", reviewedThrough: A, head: B };

  it("reviews only the delta when the last reviewed commit is an ancestor", () => {
    expect(planIncremental({ ...base, compareStatus: "ahead" })).toEqual({ kind: "delta", base: A });
  });

  it("reviews everything after a force-push or rebase", () => {
    expect(planIncremental({ ...base, compareStatus: "diverged" }).kind).toBe("full");
    expect(planIncremental({ ...base, compareStatus: "behind" }).kind).toBe("full");
    expect(planIncremental({ ...base, compareStatus: undefined }).kind).toBe("full");
  });

  it("reviews everything on open, reopen and ready-for-review", () => {
    for (const eventAction of ["opened", "reopened", "ready_for_review", undefined]) {
      expect(planIncremental({ ...base, eventAction, compareStatus: "ahead" }).kind).toBe("full");
    }
  });

  it("reviews everything with no earlier complete review, or when turned off", () => {
    expect(planIncremental({ ...base, reviewedThrough: null }).kind).toBe("full");
    expect(planIncremental({ ...base, enabled: false, compareStatus: "ahead" }).kind).toBe("full");
  });

  it("does nothing when the head was already reviewed", () => {
    expect(planIncremental({ ...base, head: A }).kind).toBe("unchanged");
    expect(planIncremental({ ...base, compareStatus: "identical" }).kind).toBe("unchanged");
  });
});

describe("nextReviewedThrough", () => {
  it("moves forward only after a complete review", () => {
    expect(nextReviewedThrough(true, B, A)).toBe(B);
    expect(nextReviewedThrough(false, B, A)).toBe(A);
    expect(nextReviewedThrough(false, B, null)).toBeNull();
  });
});
