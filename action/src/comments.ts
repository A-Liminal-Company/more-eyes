/**
 * PR comments: one sticky summary comment, updated in place, and line comments
 * on the exact changed line for findings enough models agree on.
 *
 * Pure apart from the injected GitHub client calls in postComments, so the
 * mapping and rendering are fixture-testable.
 *
 * Every string a model wrote is untrusted. It can contain markdown or HTML that
 * would restructure the comment ("No findings.", a fake heading, </details>),
 * so it goes through inlineEscape before it reaches any comment body.
 */
import type { FindingGroup } from "../../src/lib/consensus";
import type { DiffFile } from "./diff";

export const STICKY_MARKER = "<!-- more-eyes:summary -->";
/** Marks line comments so a later push can skip ones already posted. */
export const LINE_COMMENT_MARKER = "<!-- more-eyes:line -->";

/**
 * Drops line comments where More Eyes already commented on the same path and
 * line, so each push adds only new places instead of repeating itself. Keyed on
 * the place, not the body: the body changes whenever the agreement count does,
 * and that would post a near-duplicate next to the old comment.
 */
export function dedupeLineComments(
  comments: LineComment[],
  existing: { path: string; line?: number | null; body: string }[]
): LineComment[] {
  const key = (path: string, line: number | null | undefined) => `${path}\u0000${line ?? ""}`;
  const seen = new Set(
    existing.filter((comment) => comment.body.includes(LINE_COMMENT_MARKER)).map((c) => key(c.path, c.line))
  );
  return comments.filter((comment) => !seen.has(key(comment.path, comment.line)));
}
/** GitHub's comment limit is 65,536 characters; leave room for the footer. */
export const MAX_COMMENT_CHARS = 60000;
/** Line comments per run. More than this is noise nobody reads. */
export const MAX_LINE_COMMENTS = 20;

/**
 * Makes model-authored text inert inside markdown: one line, no HTML, no
 * markdown syntax. Escapes rather than fences because titles and descriptions
 * sit inline in sentences and headings, where a code fence would be wrong.
 */
export function inlineEscape(text: string): string {
  return text
    .replace(/\r?\n+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    // Only the characters that can start structure inline: emphasis, code,
    // links and images, tables, strikethrough, and the escape itself.
    .replace(/([\\`*_[\]|~])/g, "\\$1")
    .replace(/@/g, "@\u200b")
    // No autolinks, issue cross-references or emoji shortcodes either.
    .replace(/:\/\//g, ":\u200b//")
    .replace(/\bwww\./gi, "www\u200b.")
    .replace(/#(\d)/g, "#\u200b$1")
    .replace(/:([a-z0-9_+-]+):/gi, ":\u200b$1:")
    .trim();
}

/**
 * New-file line numbers a review comment may sit on: added and unchanged
 * context lines inside the hunks. GitHub rejects a comment anywhere else.
 */
export function commentableLines(hunkText: string): Set<number> {
  const lines = new Set<number>();
  let newLine = 0;
  let inHunk = false;
  for (const raw of hunkText.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      newLine = Number(header[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("+")) {
      lines.add(newLine);
      newLine += 1;
    } else if (raw.startsWith(" ")) {
      lines.add(newLine);
      newLine += 1;
    } else if (raw.startsWith("-") || raw.startsWith("\\")) {
      continue;
    }
  }
  return lines;
}

export type LineComment = { path: string; line: number; side: "RIGHT"; body: string };

/**
 * One comment per qualifying group, placed on the first member finding whose
 * file and line land inside the diff. Groups below minAgreement stay in the
 * summary only: a line comment from a single model is the noise people learn
 * to ignore.
 */
export function buildLineComments(
  groups: FindingGroup[],
  files: DiffFile[],
  totalModels: number,
  minAgreement: number
): LineComment[] {
  const allowed = new Map(files.map((file) => [file.path, commentableLines(file.hunkText)]));
  const comments: LineComment[] = [];
  const singleFile = files.length === 1 ? files[0].path : null;
  for (const group of groups) {
    if (group.models.length < minAgreement) continue;
    const anchor = group.findings.find((finding) => {
      const path = finding.file ?? singleFile;
      return path && finding.line != null && allowed.get(path)?.has(finding.line);
    });
    if (!anchor) continue;
    const path = (anchor.file ?? singleFile) as string;
    const descriptions = group.findings.map(
      (finding) => `- **${inlineEscape(finding.model)}**: ${inlineEscape(finding.description)}`
    );
    comments.push({
      path,
      line: anchor.line as number,
      side: "RIGHT",
      body: [
        `**More Eyes · ${inlineEscape(group.severity.toUpperCase())} · ${inlineEscape(group.category)}** · ${group.models.length}/${totalModels} models agree`,
        LINE_COMMENT_MARKER,
        "",
        `**${inlineEscape(group.title)}**`,
        "",
        ...descriptions,
      ].join("\n"),
    });
    if (comments.length >= MAX_LINE_COMMENTS) break;
  }
  return comments;
}

/** The sticky comment body: marker, the summary, and a size guard. */
export function buildStickyBody(summaryMarkdown: string, runUrl: string, trailer = ""): string {
  // The trailer (the reviewed-through marker) sits in the footer so the cut
  // below can never drop it.
  const footer = `\n\n<sub>Updated by More Eyes on each push. [Full run](${runUrl})</sub>${trailer ? `\n${trailer}` : ""}`;
  let body = `${STICKY_MARKER}\n${summaryMarkdown}`;
  if (body.length + footer.length > MAX_COMMENT_CHARS) {
    body = `${body.slice(0, MAX_COMMENT_CHARS - footer.length - 80)}\n\n…(cut to fit; the full report is in the run summary)`;
  }
  return body + footer;
}
