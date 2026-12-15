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
import { capReached, formatSpend, setSpendCap, spendCap, spendTotal } from "../../src/lib/spend";
import { buildLineComments, buildStickyBody, dedupeLineComments, STICKY_MARKER } from "./comments";
import { batchPaths, buildFileContext, buildRules, RULE_FILES, type ReadFile } from "./context";
import { chunkFiles, filterFiles, highRiskFiles, parseDiffFiles } from "./diff";
import {
  nextReviewedThrough,
  planIncremental,
  readReviewedThrough,
  reviewedThroughMarker,
  type ReviewedThrough,
} from "./incremental";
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
  const commentMode = (core.getInput("comment_mode") || "both").trim().toLowerCase();
  // Dollars per run; 0 or blank = no cap. See src/lib/spend.ts. A typo must
  // not quietly remove the cap, so anything else fails the run.
  const maxCostInput = core.getInput("max_cost_usd").trim();
  const maxCost = Number(maxCostInput || "0");
  if (!Number.isFinite(maxCost) || maxCost < 0) {
    core.setFailed(`max_cost_usd must be a number of dollars (0 = no cap), not "${maxCostInput}".`);
    return;
  }
  setSpendCap(maxCost);
  // The marker lives in the sticky comment, so no sticky comment, no
  // incremental review. And a severity gate judges the whole PR, which a
  // delta review cannot see, so a gated run always reviews everything.
  const incrementalOn =
    (core.getInput("incremental") || "true").trim().toLowerCase() === "true" &&
    (commentMode === "summary" || commentMode === "both") &&
    failOnSeverity === "none";

  // Read by the shared library from the environment, same contract as the key.
  // Set after the risk tier is known, below.
  let redteamModel = core.getInput("redteam_model").trim();
  const redteamCategories = core.getInput("redteam_categories").trim();
  if (redteamCategories) process.env.REDTEAM_CATEGORIES = redteamCategories;
  const redteamMax = core.getInput("redteam_max_findings").trim();
  if (redteamMax) process.env.REDTEAM_MAX_FINDINGS = redteamMax;

  let rawDiff: string;
  let plan: ReturnType<typeof planIncremental> = { kind: "full", reason: "incremental reviews are off" };
  let previousReviewed: ReviewedThrough | null = null;
  // Risk of the whole PR, for the `risk` output. The roster follows the code
  // actually reviewed, but a consumer gating on `risk` must see the PR's.
  let prRiskFiles: string[] | null = null;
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
    const head = pullRequest!.head.sha as string;
    const baseRef = (pullRequest!.base?.ref as string | undefined) ?? "";
    if (incrementalOn) {
      try {
        const comments = await octokit.paginate(octokit.rest.issues.listComments, {
          owner,
          repo,
          issue_number: pull_number,
          per_page: 100,
        });
        // Only the action's own comment: anyone can type the marker.
        const sticky = comments.find(
          (comment) => comment.body?.startsWith(STICKY_MARKER) && comment.user?.login === "github-actions[bot]"
        );
        previousReviewed = readReviewedThrough(sticky?.body);
        let compareStatus: string | undefined;
        if (
          previousReviewed &&
          previousReviewed.sha !== head &&
          previousReviewed.base === baseRef &&
          context.payload.action === "synchronize"
        ) {
          const compare = await octokit.rest.repos.compareCommitsWithBasehead({
            owner,
            repo,
            basehead: `${previousReviewed.sha}...${head}`,
            per_page: 1,
          });
          compareStatus = compare.data.status;
        }
        plan = planIncremental({
          enabled: true,
          eventAction: context.payload.action,
          reviewed: previousReviewed,
          head,
          baseRef,
          compareStatus,
        });
      } catch (err) {
        // Any doubt means a full review, never a skipped one.
        core.info(`Incremental check failed, reviewing everything: ${err instanceof Error ? err.message : String(err)}`);
        plan = { kind: "full", reason: "could not read the last review" };
      }
    }
    let fullDiff: string;
    try {
      const response = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number,
        mediaType: { format: "diff" },
      });
      // Requesting the diff media type makes `data` a raw diff string, not the
      // typed pull-request object the client's types otherwise assume.
      fullDiff = response.data as unknown as string;
    } catch (err) {
      core.setFailed(`Failed to fetch PR diff: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    prRiskFiles = highRiskFiles(parseDiffFiles(fullDiff), parseList(core.getInput("high_risk_paths")));
    if (plan.kind === "unchanged") {
      const note = `Nothing new since ${plan.base.slice(0, 7)}, which More Eyes already reviewed in full.`;
      core.info(note);
      await core.summary.addHeading("More Eyes").addRaw(note).write();
      core.setOutput("skipped", "false");
      core.setOutput("reviewed", "true");
      core.setOutput("truncated", "false");
      core.setOutput("risk", prRiskFiles.length > 0 ? "high" : "normal");
      core.setOutput("findings_count", "0");
      core.setOutput("cost_usd", "0.00");
      return;
    }
    rawDiff = fullDiff;
    try {
      if (plan.kind === "delta") {
        const response = await octokit.rest.repos.compareCommitsWithBasehead({
          owner,
          repo,
          basehead: `${plan.base}...${head}`,
          mediaType: { format: "diff" },
        });
        rawDiff = response.data as unknown as string;
        core.info(`Incremental review: only the changes since ${plan.base.slice(0, 7)}.`);
        core.summary.addRaw(
          `> **New changes only:** this push is reviewed from ${plan.base.slice(0, 7)}, the last commit More Eyes reviewed in full. ` +
            "Earlier findings are in earlier runs and line comments.\n\n"
        );
      }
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
  core.setOutput("risk", (prRiskFiles ?? risky).length > 0 ? "high" : "normal");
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
    // The red-team pass is an extra. With a cap set, it stops at 75% of the
    // cap so the remaining batches' required reviews keep the money they need.
    const redTeamAllowed = !(Number.isFinite(spendCap()) && spendTotal() >= 0.75 * spendCap());
    if (!redTeamAllowed && selectForRedTeam(batchGroups, redTeamBudget).length > 0) {
      core.info("Red-team pass skipped for this batch: 75% of the spending cap is used.");
    }
    const attempting = redTeamAllowed ? selectForRedTeam(batchGroups, redTeamBudget).length : 0;
    const verdicts = await redTeamGroups(
      batchGroups,
      modelFindings,
      { code, language: "mixed", format: "diff" },
      redTeamAllowed ? redTeamBudget : 0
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
  // Once the cap is hit it is the likeliest reason a run fell short, and
  // "fewer than 2 models succeeded" alone would send people to the wrong log.
  if (!coverage.complete && capReached() && coverage.reason) {
    coverage.reason = `${coverage.reason} The spending cap of $${spendCap().toFixed(2)} per review was reached; raise max_cost_usd or split the PR.`;
  }
  if (!coverage.complete) {
    core.summary.addRaw(`> **${coverage.reason}**\n\n`);
  }
  const costLine = `Model cost for this review: ${formatSpend()}${Number.isFinite(spendCap()) ? `, cap $${spendCap().toFixed(2)}` : ""}.`;
  core.info(costLine);
  core.setOutput("cost_usd", spendTotal().toFixed(2));
  if (dropped > 0) {
    core.summary.addRaw(
      `> **Partial review.** ${dropped} batch(es) of the diff were over \`max_batches\`=${maxBatches} ` +
        "and were not reviewed. Treat what follows as covering only part of the change.\n\n"
    );
  }
  const summaryMarkdown = `${renderSummary(allGroups, modelIds.length, allRedTeam)}\n\n<sub>${costLine}</sub>`;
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
  if (source.kind === "pr" && token && commentMode !== "none") {
    const octokit = github.getOctokit(token);
    const { owner, repo } = context.repo;
    const issue_number = pullRequest!.number;
    const runUrl = `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`;
    if (commentMode === "summary" || commentMode === "both") {
      try {
        const header = coverage.complete ? "" : `> **${coverage.reason}**\n\n`;
        const reviewedThrough = incrementalOn
          ? nextReviewedThrough(
              coverage.complete && dropped === 0,
              pullRequest!.head.sha as string,
              (pullRequest!.base?.ref as string | undefined) ?? "",
              previousReviewed
            )
          : null;
        const marker = reviewedThrough ? reviewedThroughMarker(reviewedThrough.sha, reviewedThrough.base) : "";
        const body = buildStickyBody(header + summaryMarkdown, runUrl, marker);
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
