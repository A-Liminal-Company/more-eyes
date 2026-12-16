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
    const body = buildStickyBody("x".repeat(MAX_COMMENT_CHARS + 500), "https://run", reviewedThroughMarker(A, "main"));
    expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS + 200);
    expect(readReviewedThrough(body)).toEqual({ sha: A, base: "main" });
  });

  it("takes the last marker, so text earlier in the body can't stand in for it", () => {
    const body = `${reviewedThroughMarker(B, "main")}\nsummary\n${reviewedThroughMarker(A, "release/1.x")}`;
    expect(readReviewedThrough(body)).toEqual({ sha: A, base: "release/1.x" });
  });

  it("rejects anything that is not a full sha and a plain branch name", () => {
    expect(readReviewedThrough(undefined)).toBeNull();
    expect(readReviewedThrough("no marker")).toBeNull();
    expect(readReviewedThrough("<!-- more-eyes:reviewed-through abc on main -->")).toBeNull();
    expect(readReviewedThrough(`<!-- more-eyes:reviewed-through ${"g".repeat(40)} on main -->`)).toBeNull();
    expect(readReviewedThrough(`<!-- more-eyes:reviewed-through ${A} -->`)).toBeNull();
    expect(readReviewedThrough(`<!-- more-eyes:reviewed-through ${A} on ma in -->`)).toBeNull();
    expect(() => reviewedThroughMarker("HEAD", "main")).toThrow();
    expect(reviewedThroughMarker(A, "bad ref -->")).toBe("");
  });
});

describe("planIncremental", () => {
  const base = {
    enabled: true,
    eventAction: "synchronize",
    reviewed: { sha: A, base: "main" },
    head: B,
    baseRef: "main",
  };

  it("reviews only the delta when the last reviewed commit is an ancestor", () => {
    expect(planIncremental({ ...base, compareStatus: "ahead" })).toEqual({ kind: "delta", base: A });
  });

  it("reviews everything after a force-push or rebase", () => {
    expect(planIncremental({ ...base, compareStatus: "diverged" }).kind).toBe("full");
    expect(planIncremental({ ...base, compareStatus: "behind" }).kind).toBe("full");
    expect(planIncremental({ ...base, compareStatus: undefined }).kind).toBe("full");
  });

  it("reviews everything when the PR was retargeted to another base", () => {
    expect(planIncremental({ ...base, baseRef: "release", compareStatus: "ahead" })).toEqual({
      kind: "full",
      reason: "the PR's base branch changed",
    });
    expect(planIncremental({ ...base, baseRef: "release", head: A }).kind).toBe("full");
  });

  it("reviews everything on open, reopen and ready-for-review", () => {
    for (const eventAction of ["opened", "reopened", "ready_for_review", undefined]) {
      expect(planIncremental({ ...base, eventAction, compareStatus: "ahead" }).kind).toBe("full");
    }
  });

  it("reviews everything with no earlier complete review, or when turned off", () => {
    expect(planIncremental({ ...base, reviewed: null }).kind).toBe("full");
    expect(planIncremental({ ...base, enabled: false, compareStatus: "ahead" }).kind).toBe("full");
  });

  it("does nothing when the head was already reviewed", () => {
    expect(planIncremental({ ...base, head: A }).kind).toBe("unchanged");
    expect(planIncremental({ ...base, compareStatus: "identical" }).kind).toBe("unchanged");
  });
});

describe("nextReviewedThrough", () => {
  const prev = { sha: A, base: "main" };
  it("moves forward only after a complete review", () => {
    expect(nextReviewedThrough(true, B, "main", prev)).toEqual({ sha: B, base: "main" });
    expect(nextReviewedThrough(false, B, "main", prev)).toEqual(prev);
    expect(nextReviewedThrough(false, B, "main", null)).toBeNull();
  });

  it("drops an old marker made against a different base", () => {
    expect(nextReviewedThrough(false, B, "release", prev)).toBeNull();
  });
});
