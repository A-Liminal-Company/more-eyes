import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import * as core from "@actions/core";
import * as github from "@actions/github";
import { groupFindings, type FindingGroup, type ModelFinding } from "../../src/lib/consensus";
import {
  groupKey,
  keyMapFor,
  redTeamGroups,
  redTeamMaxFindings,
  selectForRedTeam,
  type RedTeamResult,
} from "../../src/lib/redteam";
import { reviewWithModels } from "../../src/lib/review";
import { buildLineComments, buildStickyBody, dedupeLineComments, STICKY_MARKER } from "./comments";
import { batchPaths, buildFileContext, buildRules, RULE_FILES, type ReadFile } from "./context";
import { chunkFiles, filterFiles, highRiskFiles, parseDiffFiles } from "./diff";
import {
  buildReport,
  evaluateCoverage,
  evaluateGate,
  renderSummary,
  type FailOnSeverity,
  type ModelRuns,
} from "./report";
import { capBatches, missingKeyVerdict, resolveDiffSource } from "./source";

function parseList(input: string): string[] {
  return input
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function writeSkipSummary(reason: string): Promise<void> {
  core.info(`Review skipped: ${reason}`);
  await core.summary
    .addHeading("More Eyes")
    .addRaw(`Review skipped: ${reason}.`)
    .write();
  core.setOutput("skipped", "true");
  core.setOutput("findings_count", "0");
}

/**
 * Reads a repo file from the checkout, or null. Refuses symlinks and anything
 * that resolves outside the workspace: the PR author controls these paths, and
 * a symlink to a runner file would otherwise ship it to the model providers.
 */
function checkoutReader(workspace: string): ReadFile {
  const root = realpathSync(workspace);
  return (repoPath) => {
    try {
      const full = join(root, repoPath);
      if (lstatSync(full).isSymbolicLink()) return null;
      const real = realpathSync(full);
      if (real !== root && !real.startsWith(root + sep)) return null;
      return readFileSync(real, "utf8");
    } catch {
      return null;
    }
  };
}

export async function run(): Promise<void> {
  const apiKey = core.getInput("openrouter_api_key");
  const requireReview = core.getInput("require_review").trim().toLowerCase() !== "false";
  const context = github.context;
  const pullRequest = context.payload.pull_request;

  // Secrets are absent on fork PRs by GitHub's design: that stays a skip. Any
  // other missing key is a broken setup and fails, so it cannot pass for a
  // clean review (see missingKeyVerdict).
  if (!apiKey) {
    const headRepo = pullRequest?.head?.repo?.full_name as string | undefined;
    const baseRepo = `${context.repo.owner}/${context.repo.repo}`;
    const author = (pullRequest?.user?.login as string | undefined) ?? context.actor;
    const verdict = missingKeyVerdict({
      requireReview,
      isFork: Boolean(pullRequest) && Boolean(headRepo) && headRepo !== baseRepo,
      isDependabot: author === "dependabot[bot]" || context.actor === "dependabot[bot]",
    });
    if (verdict.kind === "skip") {
      await writeSkipSummary(verdict.reason);
      return;
    }
    await core.summary.addHeading("More Eyes").addRaw(`**${verdict.reason}**`).write();
    core.setOutput("skipped", "false");
    core.setOutput("reviewed", "false");
    core.setOutput("findings_count", "0");
    core.setFailed(verdict.reason);
    return;
  }

  const source = resolveDiffSource({
    diffPath: core.getInput("diff_path"),
    eventName: context.eventName,
    hasPullRequest: Boolean(pullRequest),
  });
  if (source.kind === "skip") {
    await writeSkipSummary(source.reason);
    return;
  }

  const token = process.env.GITHUB_TOKEN;
  if (source.kind === "pr" && !token) {
    if (!requireReview) {
      await writeSkipSummary("GITHUB_TOKEN is not available");
      return;
    }
    const reason = "Not reviewed: GITHUB_TOKEN is not available, so the PR diff could not be fetched.";
    await core.summary.addHeading("More Eyes").addRaw(`**${reason}**`).write();
    core.setOutput("skipped", "false");
    core.setOutput("reviewed", "false");
    core.setFailed(reason);
    return;
  }

  // BYOK: the consumer's own key, read into the environment the shared
  // provider clients already expect (same contract as the MCP server).
  process.env.OPENROUTER_API_KEY = apiKey;

  let modelIds = parseList(core.getInput("models"));
  const maxChars = Number(core.getInput("max_chars")) || 30000;
  const include = parseList(core.getInput("include"));
  const exclude = parseList(core.getInput("exclude"));
  const failOnSeverity = (core.getInput("fail_on_severity") || "none") as FailOnSeverity;
  const minAgreement = Number(core.getInput("min_agreement")) || 2;
  const minModels = Number(core.getInput("min_models")) || 2;
  const contextMode = (core.getInput("context") || "files").trim().toLowerCase();
  const contextMax = Number(core.getInput("context_max_chars") || "40000");
  const rulesMax = Number(core.getInput("rules_max_chars") || "6000");
  const maxBatches = Number(core.getInput("max_batches")) || 0;
  const failOnTruncation = core.getInput("fail_on_truncation").trim() === "true";

  // Read by the shared library from the environment, same contract as the key.
  // Set after the risk tier is known, below.
  let redteamModel = core.getInput("redteam_model").trim();
  const redteamCategories = core.getInput("redteam_categories").trim();
  if (redteamCategories) process.env.REDTEAM_CATEGORIES = redteamCategories;
  const redteamMax = core.getInput("redteam_max_findings").trim();
  if (redteamMax) process.env.REDTEAM_MAX_FINDINGS = redteamMax;

  let rawDiff: string;
  let title: string;
  let description: string;
  if (source.kind === "file") {
    try {
      rawDiff = await readFile(source.path, "utf8");
    } catch (err) {
      core.setFailed(
        `Failed to read diff_path ${source.path}: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }
    // An empty file is a broken release-vetting step, not a clean release.
    if (!rawDiff.trim() && requireReview) {
      const reason = `Not reviewed: diff_path ${source.path} is empty.`;
      core.setOutput("skipped", "false");
      core.setOutput("reviewed", "false");
      core.setFailed(reason);
      return;
    }
    title = core.getInput("review_title") || `Diff file ${source.path}`;
    description = core.getInput("review_description") || "Unified diff review";
  } else {
    const octokit = github.getOctokit(token as string);
    const { owner, repo } = context.repo;
    const pull_number = pullRequest!.number;
    try {
      const response = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number,
        mediaType: { format: "diff" },
      });
      // Requesting the diff media type makes `data` a raw diff string, not the
      // typed pull-request object the client's types otherwise assume.
      rawDiff = response.data as unknown as string;
    } catch (err) {
      core.setFailed(`Failed to fetch PR diff: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    title = core.getInput("review_title") || `PR #${pull_number}`;
    description = core.getInput("review_description") || pullRequest!.title || "Pull request review";
  }

  const allFiles = parseDiffFiles(rawDiff);
  const files = filterFiles(allFiles, include, exclude);

  // Risk tiers: a change touching a high-risk path gets the bigger roster and
  // the red-team pass; everything else gets the cheaper default. Spend follows
  // risk instead of every typo fix paying for six models.
  // Judged on every changed file, before exclude: a lockfile or build-output
  // change is exactly the kind that should raise the tier.
  const risky = highRiskFiles(allFiles, parseList(core.getInput("high_risk_paths")));
  if (risky.length > 0) {
    const highModels = parseList(core.getInput("high_risk_models"));
    const highRedteam = core.getInput("high_risk_redteam_model").trim();
    if (highModels.length > 0) modelIds = highModels;
    if (highRedteam) redteamModel = highRedteam;
    core.info(`High-risk change (${risky.slice(0, 5).join(", ")}${risky.length > 5 ? ", ..." : ""}): full review.`);
    core.summary.addRaw(
      `> **High-risk change:** touches ${risky.length} high-risk file(s), so the ${
        highModels.length > 0 ? "high-risk roster" : "usual roster"
      }${redteamModel ? " with the red-team pass" : ""} reviewed it.\n\n`
    );
  }
  core.setOutput("risk", risky.length > 0 ? "high" : "normal");
  if (redteamModel) process.env.REDTEAM_MODEL = redteamModel;
  const { kept: batches, dropped } = capBatches(chunkFiles(files, maxChars), maxBatches);
  if (dropped > 0) {
    core.warning(
      `max_batches=${maxBatches}: ${dropped} batch(es) of the diff were NOT reviewed.`
    );
  }

  core.info(
    `Reviewing ${files.length} files in ${batches.length} batch(es) with models: ${modelIds.join(", ")}`
  );

  const modelRuns: ModelRuns = Object.fromEntries(modelIds.map((id) => [id, { ok: 0, failed: 0 }]));

  // Shared across every batch — see the note at the redTeamGroups call below.
  let redTeamBudget = redTeamMaxFindings();

  const allGroups: FindingGroup[] = [];
  // Index-aligned with allGroups: both are appended together, per batch.
  const allRedTeam: (RedTeamResult | undefined)[] = [];

  // Context needs the PR's own files on disk. A diff_path run (release vetting)
  // reviews someone else's code, so the checkout is the wrong source for it.
  const workspace = process.env.GITHUB_WORKSPACE;
  const reader = contextMode === "files" && source.kind === "pr" && workspace ? checkoutReader(workspace) : null;
  // Rules come from the BASE branch, not the PR: a PR must not be able to
  // rewrite REVIEW.md or CLAUDE.md to tell its own reviewers what to ignore.
  let rules = "";
  if (reader && token && pullRequest?.base?.sha) {
    const octokit = github.getOctokit(token);
    const baseFiles: Record<string, string | null> = {};
    for (const repoPath of RULE_FILES) {
      try {
        const response = await octokit.rest.repos.getContent({
          owner: context.repo.owner,
          repo: context.repo.repo,
          path: repoPath,
          ref: pullRequest.base.sha as string,
          mediaType: { format: "raw" },
        });
        baseFiles[repoPath] = response.data as unknown as string;
      } catch {
        baseFiles[repoPath] = null;
      }
    }
    rules = buildRules((repoPath) => baseFiles[repoPath] ?? null, Number.isFinite(rulesMax) ? rulesMax : 6000);
  }
  if (reader) core.info(`Context: changed files${rules ? " + repo rules" : ""}`);

  // Successful model reviews per batch, for evaluateCoverage.
  const okPerBatch: number[] = [];

  for (const batch of batches) {
    const code = batch.join("\n\n");
    const context = reader
      ? buildFileContext(batchPaths(batch), reader, Number.isFinite(contextMax) ? contextMax : 40000)
      : "";
    const reviews = await reviewWithModels(modelIds, {
      title,
      description,
      language: "mixed",
      code,
      format: "diff",
      ...(context ? { context } : {}),
      ...(rules ? { rules } : {}),
    });

    okPerBatch.push(reviews.filter((review) => review.status === "ok").length);

    for (const review of reviews) {
      const runs = (modelRuns[review.modelId] ??= { ok: 0, failed: 0 });
      if (review.status === "ok") {
        runs.ok += 1;
        core.info(`${review.modelId}: ${review.result.findings.length} finding(s)`);
      } else {
        runs.failed += 1;
        core.info(`${review.modelId}: failed - ${review.error}`);
      }
    }

    const modelFindings: ModelFinding[] = reviews
      .filter((r): r is Extract<typeof r, { status: "ok" }> => r.status === "ok")
      .flatMap((review) =>
        review.result.findings.map((finding) => ({ ...finding, model: review.modelId }))
      );

    const batchGroups = groupFindings(modelFindings);

    // Red-teamed here rather than after the loop: groups accumulate across
    // batches but each one describes its own batch's code, and an exploit built
    // against the wrong source would be nonsense. Returns null when the pass is
    // off, in which case every group in this batch simply has no verdict.
    //
    // The cap is a budget shared across batches, not a per-batch allowance.
    // Left to reset each iteration it would bill up to `cap x batches` while
    // the setting says "per submission" — a silent overrun on the one knob
    // that exists to bound spend. Selection is deterministic, so asking for
    // the selection here yields exactly what redTeamGroups will attempt.
    const attempting = selectForRedTeam(batchGroups, redTeamBudget).length;
    const verdicts = await redTeamGroups(
      batchGroups,
      modelFindings,
      { code, language: "mixed", format: "diff" },
      redTeamBudget
    );
    redTeamBudget -= attempting;

    const keyOf = keyMapFor(modelFindings);
    allGroups.push(...batchGroups);
    allRedTeam.push(
      ...batchGroups.map((group) => {
        if (!verdicts) return undefined;
        const key = groupKey(group, keyOf);
        return key ? verdicts.results[key] : undefined;
      })
    );
  }

  core.info(`Total: ${allGroups.length} grouped finding(s)`);

  const coverage = evaluateCoverage(okPerBatch, minModels, modelIds.length);
  if (!coverage.complete) {
    core.summary.addRaw(`> **${coverage.reason}**\n\n`);
  }
  if (dropped > 0) {
    core.summary.addRaw(
      `> **Partial review.** ${dropped} batch(es) of the diff were over \`max_batches\`=${maxBatches} ` +
        "and were not reviewed. Treat what follows as covering only part of the change.\n\n"
    );
  }
  const summaryMarkdown = renderSummary(allGroups, modelIds.length, allRedTeam);
  await core.summary.addRaw(summaryMarkdown).write();
  core.setOutput("findings_count", String(allGroups.length));
  core.setOutput("skipped", "false");

  // A truncated run reviewed only part of the diff, so it never reports
  // "reviewed", even when fail_on_truncation leaves it green.
  core.setOutput("reviewed", coverage.complete && dropped === 0 ? "true" : "false");
  core.setOutput("truncated", dropped > 0 ? "true" : "false");

  const gateOptions = { failOnSeverity, minAgreement };
  const gate = evaluateGate(allGroups, gateOptions);

  // Written before any setFailed below, so a held run still leaves its report.
  const reportPath = core.getInput("report_path").trim();
  if (reportPath) {
    const report = buildReport({
      title,
      models: modelIds,
      modelRuns,
      batches: batches.length,
      droppedBatches: dropped,
      groups: allGroups,
      gate,
      gateOptions,
      generatedAt: new Date().toISOString(),
      coverage,
    });
    try {
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
      core.setOutput("report_path", reportPath);
    } catch (err) {
      // A missing report must not change the review's verdict.
      core.warning(`Could not write report_path ${reportPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // PR comments. Best effort: a token without pull-requests: write (fork PRs,
  // or a workflow that never granted it) gets a warning, never a changed verdict.
  const commentMode = (core.getInput("comment_mode") || "both").trim().toLowerCase();
  if (source.kind === "pr" && token && commentMode !== "none") {
    const octokit = github.getOctokit(token);
    const { owner, repo } = context.repo;
    const issue_number = pullRequest!.number;
    const runUrl = `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`;
    if (commentMode === "summary" || commentMode === "both") {
      try {
        const header = coverage.complete ? "" : `> **${coverage.reason}**\n\n`;
        const body = buildStickyBody(header + summaryMarkdown, runUrl);
        const existing = await octokit.paginate(octokit.rest.issues.listComments, { owner, repo, issue_number, per_page: 100 });
        // Author check too: anyone can write the marker into a comment of
        // their own, and the action must never edit or trust that one.
        const mine = existing.find(
          (comment) => comment.body?.startsWith(STICKY_MARKER) && comment.user?.login === "github-actions[bot]"
        );
        if (mine) await octokit.rest.issues.updateComment({ owner, repo, comment_id: mine.id, body });
        else await octokit.rest.issues.createComment({ owner, repo, issue_number, body });
      } catch (err) {
        core.warning(`Could not post the summary comment: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (commentMode === "inline" || commentMode === "both") {
      try {
        const existing = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
          owner,
          repo,
          pull_number: issue_number,
          per_page: 100,
        });
        const lineComments = dedupeLineComments(
          buildLineComments(allGroups, files, modelIds.length, minAgreement),
          existing
            .filter((comment) => comment.user?.login === "github-actions[bot]")
            .map((comment) => ({ path: comment.path, line: comment.line, body: comment.body }))
        );
        if (lineComments.length > 0) {
          const review = {
            owner,
            repo,
            pull_number: issue_number,
            commit_id: pullRequest!.head.sha as string,
            event: "COMMENT" as const,
          };
          try {
            await octokit.rest.pulls.createReview({ ...review, comments: lineComments });
          } catch {
            // One bad anchor makes GitHub reject the whole review. Fall back to
            // one review per comment so the valid ones still land.
            for (const comment of lineComments) {
              try {
                await octokit.rest.pulls.createReview({ ...review, comments: [comment] });
              } catch (err) {
                core.warning(
                  `Skipped a line comment on ${comment.path}:${comment.line}: ${err instanceof Error ? err.message : String(err)}`
                );
              }
            }
          }
        }
      } catch (err) {
        core.warning(`Could not post line comments: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Checked before findings: "the reviewers never ran" outranks anything they
  // might have said, and it is the failure that used to pass silently.
  if (!coverage.complete && requireReview && coverage.reason) {
    core.setFailed(coverage.reason);
    return;
  }

  if (dropped > 0 && failOnTruncation) {
    core.setFailed(
      `${dropped} batch(es) were not reviewed (max_batches=${maxBatches}) and fail_on_truncation is on.`
    );
    return;
  }

  if (gate.shouldFail && gate.reason) {
    core.setFailed(gate.reason);
  }
}

run().catch((err) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
