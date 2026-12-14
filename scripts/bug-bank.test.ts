import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import path from "node:path";
import type { Finding } from "../src/lib/validation";
import {
  hitsBug,
  panelCaught,
  renderScoreboard,
  scoreCase,
  tally,
  validateCase,
  type BenchCase,
  type CaseOutcome,
} from "./bug-bank-lib";
import { loadCases } from "./bug-bank";

const bug = { file: "src/db.ts", lines: [12, 13] as [number, number], keywords: ["sql injection", "concaten"], category: "security" as const };
const buggy: BenchCase = {
  id: "sql",
  title: "Add search",
  description: "Adds search.",
  diff: "diff --git a/src/db.ts b/src/db.ts\n--- a/src/db.ts\n+++ b/src/db.ts\n@@ -1 +1 @@\n-a\n+b\n",
  bug,
};
const clean: BenchCase = { ...buggy, id: "clean", bug: null };
const finding = (over: Partial<Finding> = {}): Finding =>
  ({ severity: "high", category: "security", title: "Problem", description: "Something", line: null, ...over }) as Finding;

describe("hitsBug", () => {
  it("counts a finding on a nearby line in the right file", () => {
    expect(hitsBug(finding({ file: "src/db.ts", line: 15 }), bug)).toBe(true);
  });
  it("does not count a finding far from the bug with no matching words", () => {
    expect(hitsBug(finding({ file: "src/db.ts", line: 40 }), bug)).toBe(false);
  });
  it("counts a finding that names the problem even with a wrong line", () => {
    expect(hitsBug(finding({ line: 99, title: "SQL injection in search" }), bug)).toBe(true);
  });
  it("does not count a finding about another file", () => {
    expect(hitsBug(finding({ file: "src/other.ts", line: 12, title: "SQL injection" }), bug)).toBe(false);
  });
});

describe("scoreCase and tally", () => {
  it("scores catches, misses, false alarms and failures", () => {
    expect(scoreCase(buggy, [finding({ title: "SQL injection" })]).kind).toBe("caught");
    expect(scoreCase(buggy, []).kind).toBe("missed");
    expect(scoreCase(clean, [finding({ severity: "low" })]).kind).toBe("clean-pass");
    expect(scoreCase(clean, [finding({ severity: "medium" })])).toEqual({ kind: "false-alarm", count: 1 });
    const outcomes: CaseOutcome[] = [{ kind: "caught" }, { kind: "false-alarm", count: 2 }, { kind: "failed", error: "x" }];
    expect(tally("m", [buggy, clean, buggy], outcomes)).toEqual({
      modelId: "m", caught: 1, buggy: 1, falseAlarms: 1, clean: 1, failed: 1,
    });
  });
  it("needs two models to agree for a panel catch", () => {
    const per: CaseOutcome[][] = [[{ kind: "caught" }], [{ kind: "missed" }], [{ kind: "caught" }]];
    expect(panelCaught(per, 0, 2)).toBe(true);
    expect(panelCaught(per, 0, 3)).toBe(false);
  });
  it("renders a scoreboard with a machine-readable last line", () => {
    const out = renderScoreboard([buggy, clean], [tally("m", [buggy, clean], [{ kind: "caught" }, { kind: "clean-pass" }])],
      [[{ kind: "caught" }, { kind: "clean-pass" }]], 1, "2026-12-14T00:00:00Z");
    expect(out).toContain("| m | 1/1 | 100% | 0/1 | 0 |");
    expect(out.trim().split("\n").pop()).toBe("BUG_BANK: panel=1/1");
  });
});

describe("validateCase", () => {
  it("accepts a good case and flags a bad one", () => {
    expect(validateCase(buggy, "sql.json")).toEqual([]);
    expect(validateCase({ ...buggy, bug: { ...bug, file: "nope.ts" } }, "sql.json")).toContain("sql.json: bug.file not in diff");
    expect(validateCase(buggy, "other.json").length).toBeGreaterThan(0);
  });
});

describe("the bug bank itself", () => {
  const dir = path.join(__dirname, "..", "bench", "cases");
  it("every case file is valid, and there is a mix of buggy and clean", () => {
    if (readdirSync(dir).filter((f) => f.endsWith(".json")).length === 0) return;
    const cases = loadCases(dir);
    expect(cases.filter((c) => c.bug).length).toBeGreaterThanOrEqual(10);
    expect(cases.filter((c) => !c.bug).length).toBeGreaterThanOrEqual(4);
  });
});

describe("hitsBug strictness", () => {
  it("needs a path boundary for suffix matches", () => {
    expect(hitsBug(finding({ file: "b.ts", line: 12 }), bug)).toBe(false);
    expect(hitsBug(finding({ file: "db.ts", line: 12 }), { ...bug, file: "src/db.ts" })).toBe(true);
  });
  it("does not credit a file-less finding on a multi-file diff", () => {
    expect(hitsBug(finding({ title: "SQL injection" }), bug, true)).toBe(false);
  });
});
