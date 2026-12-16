/**
 * Runs every reviewer over the bug bank (bench/cases/*.json) and prints a
 * scoreboard: per-model catch rate on planted bugs, false alarms on clean
 * changes, and what the panel catches when it needs 2+ models to agree.
 *
 * Run with: npm run bench -- [--models a,b] [--json bug-bank.json]
 * Needs OPENROUTER_API_KEY. Costs one review per model per case: roughly
 * $3-8 for the full roster over 30 small cases.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MODELS } from "../src/lib/models";
import { spendByModel, spendTotal } from "../src/lib/spend";
import { reviewCode } from "../src/lib/review";
import type { Finding } from "../src/lib/validation";
import { buildFileContext } from "../action/src/context";
import {
  renderScoreboard,
  scoreCase,
  tally,
  validateCase,
  type BenchCase,
  type CaseOutcome,
} from "./bug-bank-lib";

const CASES_DIR = path.join(__dirname, "..", "bench", "cases");
const MIN_AGREEMENT = 2;
const CONCURRENCY = 4;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
}

export function loadCases(dir = CASES_DIR): BenchCase[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const problems: string[] = [];
  const cases = files.map((file) => {
    const value = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    problems.push(...validateCase(value, file));
    return value as BenchCase;
  });
  if (problems.length) throw new Error(`Invalid bug bank cases:\n${problems.join("\n")}`);
  return cases;
}

let useContext = false;

async function reviewOne(modelId: string, bench: BenchCase): Promise<{ outcome: CaseOutcome; findings: Finding[] }> {
  try {
    const result = await reviewCode(modelId, {
      title: bench.title,
      description: bench.description,
      language: "mixed",
      code: bench.diff,
      format: "diff",
      ...(useContext && bench.files
        ? { context: buildFileContext(Object.keys(bench.files), (p) => bench.files?.[p] ?? null, 40000) }
        : {}),
    });
    return { outcome: scoreCase(bench, result.findings), findings: result.findings };
  } catch (err) {
    return { outcome: { kind: "failed", error: err instanceof Error ? err.message : String(err) }, findings: [] };
  }
}

/** Small worker pool so one model's cases don't all hit the provider at once. */
async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]);
      }
    })
  );
  return out;
}

async function main() {
  if (!process.env.OPENROUTER_API_KEY) {
    console.error("OPENROUTER_API_KEY is not set.");
    process.exit(1);
  }
  useContext = process.argv.includes("--context");
  const only = arg("--only");
  const cases = loadCases().filter((c) => !only || (only === "with-files" ? Boolean(c.files) : only.endsWith("*") ? c.id.startsWith(only.slice(0, -1)) : c.id === only));
  const modelIds = (arg("--models")?.split(",").map((s) => s.trim()).filter(Boolean)) ?? MODELS.map((m) => m.id);

  const perModel: CaseOutcome[][] = [];
  const raw: Record<string, { id: string; outcome: CaseOutcome; findings: Finding[] }[]> = {};
  await Promise.all(
    modelIds.map(async (modelId, index) => {
      const results = await pool(cases, CONCURRENCY, (bench) => reviewOne(modelId, bench));
      perModel[index] = results.map((r) => r.outcome);
      raw[modelId] = results.map((r, i) => ({ id: cases[i].id, ...r }));
      console.error(`[bench] ${modelId} done`);
    })
  );

  const scores = modelIds.map((id, i) => tally(id, cases, perModel[i]));
  const generatedAt = new Date().toISOString();
  const jsonPath = arg("--json");
  console.log(renderScoreboard(cases, scores, perModel, MIN_AGREEMENT, generatedAt));

  // What each model cost over this run, as OpenRouter billed it: the number
  // that decides whether a better score is worth its price.
  const costByProviderModel = new Map(spendByModel());
  const costs = modelIds.map((id) => {
    const providerModel = MODELS.find((m) => m.id === id)?.providerModel ?? id;
    const usd = costByProviderModel.get(providerModel) ?? 0;
    return { modelId: id, usd, perCase: cases.length ? usd / cases.length : 0 };
  });
  console.log(
    [
      "",
      "### Cost",
      "",
      "| Model | Total | Per case |",
      "| --- | --- | --- |",
      ...costs.map((c) => `| ${c.modelId} | $${c.usd.toFixed(3)} | $${c.perCase.toFixed(4)} |`),
      "",
      `Whole run: $${spendTotal().toFixed(2)}.`,
    ].join("\n")
  );
  if (jsonPath) writeFileSync(jsonPath, JSON.stringify({ generatedAt, scores, costs, raw }, null, 2) + "\n");

  // A score from a model that mostly failed is not a score. Exit non-zero so
  // the weekly run shows red instead of posting a hollow scoreboard.
  const broken = scores.filter((s) => s.failed > cases.length / 2);
  if (broken.length > 0) {
    console.error(`[bench] more than half the runs failed for: ${broken.map((s) => s.modelId).join(", ")}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
