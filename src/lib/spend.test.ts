import { afterEach, describe, expect, it } from "vitest";
import { ReviewError } from "./errors";
import {
  assertUnderCap,
  capReached,
  formatSpend,
  recordSpend,
  resetSpend,
  setSpendCap,
  spendByModel,
  spendTotal,
} from "./spend";

afterEach(() => resetSpend());

describe("spend", () => {
  it("adds up usage.cost per model, most expensive first", () => {
    recordSpend("openai/gpt-5.5", { cost: 0.1 });
    recordSpend("google/gemini-3.5-flash", { cost: 0.02 });
    recordSpend("openai/gpt-5.5", { cost: 0.05 });
    expect(spendTotal()).toBeCloseTo(0.17);
    expect(spendByModel().map(([m]) => m)).toEqual(["openai/gpt-5.5", "google/gemini-3.5-flash"]);
    expect(formatSpend()).toBe("$0.17 (gpt-5.5 $0.15, gemini-3.5-flash $0.02)");
  });

  it("ignores missing, negative and non-numeric costs", () => {
    recordSpend("m", undefined);
    recordSpend("m", null);
    recordSpend("m", { cost: "0.5" });
    recordSpend("m", { cost: -1 });
    recordSpend("m", { cost: Number.NaN });
    expect(spendTotal()).toBe(0);
    expect(formatSpend()).toBe("$0.00");
  });

  it("has no cap until one is set, and 0 or junk means no cap", () => {
    recordSpend("m", { cost: 1000 });
    expect(capReached()).toBe(false);
    setSpendCap(0);
    expect(capReached()).toBe(false);
    setSpendCap(Number.NaN);
    expect(capReached()).toBe(false);
  });

  it("refuses further calls once the cap is reached", () => {
    setSpendCap(0.5);
    recordSpend("m", { cost: 0.3 });
    expect(() => assertUnderCap("gpt-5.5")).not.toThrow();
    recordSpend("m", { cost: 0.2 });
    expect(capReached()).toBe(true);
    expect(() => assertUnderCap("gpt-5.5")).toThrow(ReviewError);
    expect(() => assertUnderCap("gpt-5.5")).toThrow(/spending cap of \$0\.50 was reached \(\$0\.50 spent\)/);
  });
});
