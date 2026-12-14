import { describe, expect, it } from "vitest";
import { batchPaths, buildFileContext, buildRules, isSafeRepoPath } from "./context";

const files: Record<string, string> = {
  "src/a.ts": "line one\nline two",
  "src/b.ts": "x".repeat(5000),
  "CLAUDE.md": "Always check org ownership.",
};
const reader = (p: string) => files[p] ?? null;

describe("batchPaths", () => {
  it("reads paths from the synthetic diff headers", () => {
    expect(batchPaths(["diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@", "diff --git a/x b/y/z.py\n@@"])).toEqual(["src/a.ts", "y/z.py"]);
  });
});

describe("isSafeRepoPath", () => {
  it("refuses absolute paths and parent-directory hops", () => {
    expect(isSafeRepoPath("/etc/passwd")).toBe(false);
    expect(isSafeRepoPath("../secrets")).toBe(false);
    expect(isSafeRepoPath("a/../../b")).toBe(false);
    expect(isSafeRepoPath("src/ok.ts")).toBe(true);
  });
});

describe("buildFileContext", () => {
  it("line-numbers each changed file", () => {
    const out = buildFileContext(["src/a.ts"], reader, 10000);
    expect(out).toContain("=== src/a.ts (current version, line-numbered) ===");
    expect(out).toContain("    2  line two");
  });
  it("skips missing, deleted and unsafe paths", () => {
    expect(buildFileContext(["gone.ts", "../x"], reader, 10000)).toBe("");
  });
  it("respects the budget and marks truncation", () => {
    const out = buildFileContext(["src/b.ts"], reader, 1000);
    expect(out).toContain("[truncated]");
    expect(out.length).toBeLessThan(1000 * 2);
  });
  it("is off with a zero budget", () => {
    expect(buildFileContext(["src/a.ts"], reader, 0)).toBe("");
  });
});

describe("buildRules", () => {
  it("includes the first rule files found", () => {
    expect(buildRules(reader, 6000)).toBe("=== CLAUDE.md ===\nAlways check org ownership.");
  });
  it("is off with a zero budget", () => {
    expect(buildRules(reader, 0)).toBe("");
  });
});

describe("budget counts the rendered text", () => {
  it("stays near the budget even for many short lines", () => {
    const short = (p: string) => (p === "s.ts" ? "x\n".repeat(5000) : null);
    const out = buildFileContext(["s.ts"], short, 2000);
    expect(out.length).toBeLessThan(2000 + 200);
  });
});
