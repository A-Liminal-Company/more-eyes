/**
 * What a run has spent on model calls, and an optional ceiling on it.
 *
 * OpenRouter returns the billed cost of each call in `usage.cost` (US dollars).
 * Every OpenRouter call site records it here, and checks the cap before it
 * sends anything, so a run can print its real cost and stop before it eats a
 * month's budget on one pull request.
 *
 * The cap is checked before each call, not reserved ahead of it, so calls
 * already in flight when the cap is crossed still finish and bill. A run can
 * end a little over the cap: by at most one batch's worth of parallel calls.
 *
 * Module-level on purpose: the action is one process per review. In the web
 * app nothing sets a cap, so it stays unlimited there.
 */
import { ReviewError } from "./errors";

let spent = 0;
let cap = Number.POSITIVE_INFINITY;
const byModel = new Map<string, number>();

/** A positive number of dollars sets the cap; anything else removes it. */
export function setSpendCap(usd: number): void {
  cap = Number.isFinite(usd) && usd > 0 ? usd : Number.POSITIVE_INFINITY;
}

export function spendCap(): number {
  return cap;
}

export function resetSpend(): void {
  spent = 0;
  cap = Number.POSITIVE_INFINITY;
  byModel.clear();
}

/**
 * Adds one call's cost. Takes the response's `usage` as-is: a provider that
 * reports no cost (or a malformed one) adds nothing rather than throwing.
 */
export function recordSpend(model: string, usage: unknown): void {
  const cost = (usage as { cost?: unknown } | null | undefined)?.cost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) return;
  spent += cost;
  byModel.set(model, (byModel.get(model) ?? 0) + cost);
}

export function spendTotal(): number {
  return spent;
}

/** Cost per model, most expensive first. */
export function spendByModel(): [string, number][] {
  return [...byModel.entries()].sort((a, b) => b[1] - a[1]);
}

export function capReached(): boolean {
  return spent >= cap;
}

/** Throws before a call is sent once the cap is reached. */
export function assertUnderCap(what: string): void {
  if (capReached()) {
    throw new ReviewError(
      `${what} not run: the spending cap of $${cap.toFixed(2)} was reached ($${spent.toFixed(2)} spent).`
    );
  }
}

/** One line for a summary: "$0.42 (claude-sonnet-5 $0.20, gpt-5.5 $0.15, ...)". */
export function formatSpend(): string {
  const parts = spendByModel().map(([model, usd]) => `${model.replace(/^[^/]+\//, "")} $${usd.toFixed(2)}`);
  return `$${spent.toFixed(2)}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
}
