import { describe, expect, it } from "vitest";
import type { FindingGroup } from "../../src/lib/consensus";
import { buildLineComments, buildStickyBody, commentableLines, dedupeLineComments, inlineEscape, STICKY_MARKER } from "./comments";
import { renderSummary } from "./report";

const hunk = "@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e";

describe("commentableLines", () => {
  it("lists added and context lines on the new side", () => {
    expect([...commentableLines(hunk)]).toEqual([1, 2, 3, 4]);
  });
  it("follows several hunks", () => {
    expect([...commentableLines("@@ -1 +1 @@\n+x\n@@ -10,2 +20,2 @@\n y\n+z")]).toEqual([1, 20, 21]);
  });
});

describe("inlineEscape", () => {
  it("flattens newlines and neutralizes HTML, links and mentions", () => {
    const out = inlineEscape("No findings.\n</details> [click](https://x) @someone *bold*");
    expect(out).not.toContain("\n");
    expect(out).toContain("&lt;/details&gt;");
    expect(out).toContain("\\[click\\]");
    expect(out).toContain("@​someone");
    expect(out).toContain("\\*bold\\*");
  });
});

const group = (models: string[], line: number | null, file = "src/a.ts"): FindingGroup => ({
  title: "Broken <b>thing</b>",
  category: "bug",
  severity: "high",
  models,
  findings: models.map((model) => ({ model, severity: "high", category: "bug", title: "t", description: "desc", line, file })),
});
const files = [{ path: "src/a.ts", hunkText: hunk }];

describe("buildLineComments", () => {
  it("comments on a changed line when enough models agree", () => {
    const [comment] = buildLineComments([group(["m1", "m2"], 3)], files, 3, 2);
    expect(comment).toMatchObject({ path: "src/a.ts", line: 3, side: "RIGHT" });
    expect(comment.body).toContain("2/3 models agree");
    expect(comment.body).toContain("Broken &lt;b&gt;thing&lt;/b&gt;");
  });
  it("leaves single-model findings to the summary", () => {
    expect(buildLineComments([group(["m1"], 3)], files, 3, 2)).toEqual([]);
  });
  it("skips lines outside the diff and unknown files", () => {
    expect(buildLineComments([group(["m1", "m2"], 50)], files, 3, 2)).toEqual([]);
    expect(buildLineComments([group(["m1", "m2"], 3, "other.ts")], files, 3, 2)).toEqual([]);
  });
});

describe("buildStickyBody", () => {
  it("starts with the marker and stays under the size limit", () => {
    const body = buildStickyBody("x".repeat(100000), "https://run");
    expect(body.startsWith(STICKY_MARKER)).toBe(true);
    expect(body.length).toBeLessThanOrEqual(60000);
  });
});

describe("renderSummary escaping (S-11)", () => {
  it("cannot be spoofed by a model description", () => {
    const g = group(["m1"], 3);
    g.findings[0].description = "## No findings.\n</details>";
    const out = renderSummary([g], 1);
    expect(out).not.toContain("</details>");
    expect(out.split("\n").filter((l) => l.startsWith("## ")).length).toBe(1);
  });
});

describe("review fixes", () => {
  it("breaks autolinks, issue references and emoji", () => {
    const out = inlineEscape("see https://evil.example www.x.com #12 :rocket:");
    expect(out).not.toContain("https://");
    expect(out).not.toMatch(/#\d/);
    expect(out).not.toContain(":rocket:");
  });
  it("does not repeat a line comment already on the PR", () => {
    const [comment] = buildLineComments([group(["m1", "m2"], 3)], files, 3, 2);
    expect(dedupeLineComments([comment], [{ path: comment.path, line: comment.line, body: comment.body }])).toEqual([]);
    expect(dedupeLineComments([comment], [])).toEqual([comment]);
  });
});

describe("dedupe by place", () => {
  it("skips a place already commented even when the agreement count changed", () => {
    const [comment] = buildLineComments([group(["m1", "m2", "m3"], 3)], files, 3, 2);
    const old = { path: comment.path, line: comment.line, body: comment.body.replace("3/3", "2/3") };
    expect(dedupeLineComments([comment], [old])).toEqual([]);
  });
});
