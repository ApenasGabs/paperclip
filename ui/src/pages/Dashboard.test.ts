import type { Agent } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { API_EQUIVALENT_ESTIMATE_HINT } from "../components/ApiEquivalentEstimate";
import { deriveMonthSpendCard, derivePausedAgentBanner } from "./Dashboard";

function agent(overrides: Partial<Agent>): Agent {
  return {
    id: "agent-1",
    name: "Agent",
    status: "idle",
    pauseReason: null,
    ...overrides,
  } as unknown as Agent;
}

describe("derivePausedAgentBanner", () => {
  it("returns null with no agents loaded or an empty company", () => {
    expect(derivePausedAgentBanner(undefined)).toBeNull();
    expect(derivePausedAgentBanner([])).toBeNull();
  });

  it("prefers the imported banner and lists only import-paused agents", () => {
    const banner = derivePausedAgentBanner([
      agent({ id: "a", status: "paused", pauseReason: "import" }),
      agent({ id: "b", status: "paused", pauseReason: "manual" }),
      agent({ id: "c", status: "idle" }),
    ]);
    expect(banner).toEqual({ kind: "imported", pausedImportedAgentIds: ["a"] });
  });

  it("falls back to the all-paused banner when no import pauses exist", () => {
    const banner = derivePausedAgentBanner([
      agent({ id: "a", status: "paused", pauseReason: "manual" }),
      agent({ id: "b", status: "paused", pauseReason: "system" }),
    ]);
    expect(banner).toEqual({ kind: "all-paused" });
  });

  it("shows nothing while at least one agent can run and none are import-paused", () => {
    const banner = derivePausedAgentBanner([
      agent({ id: "a", status: "paused", pauseReason: "manual" }),
      agent({ id: "b", status: "idle" }),
    ]);
    expect(banner).toBeNull();
  });
});

describe("deriveMonthSpendCard", () => {
  it("highlights the API-equivalent estimate when billed spend is zero", () => {
    expect(deriveMonthSpendCard({
      monthSpendCents: 0,
      monthBudgetCents: 0,
      monthUtilizationPercent: 0,
      monthEstimatedApiCostCents: 25479,
      monthEstimatedApiCostUnpricedEventCount: 3,
    })).toEqual({
      value: "≈\u00A0$254.79",
      label: "Month Spend (API eq.)",
      description: "$0.00 billed · API equivalent (est.) · 3 without rate",
      title: API_EQUIVALENT_ESTIMATE_HINT,
    });
  });

  it("keeps billed spend as headline and appends API-equivalent estimate when both are present", () => {
    expect(deriveMonthSpendCard({
      monthSpendCents: 1200,
      monthBudgetCents: 10000,
      monthUtilizationPercent: 12,
      monthEstimatedApiCostCents: 510,
      monthEstimatedApiCostUnpricedEventCount: 1,
    })).toEqual({
      value: "$12.00",
      label: "Month Spend",
      description: "12% of $100.00 budget · ≈\u00A0$5.10 API eq. (est.) · 1 without rate",
      title: API_EQUIVALENT_ESTIMATE_HINT,
    });
  });

  it("surfaces unpriced subscription events even when estimated API cost is zero", () => {
    expect(deriveMonthSpendCard({
      monthSpendCents: 0,
      monthBudgetCents: 0,
      monthUtilizationPercent: 0,
      monthEstimatedApiCostCents: 0,
      monthEstimatedApiCostUnpricedEventCount: 2,
    })).toEqual({
      value: "$0.00",
      label: "Month Spend",
      description: "Unlimited budget · 2 without rate",
      title: API_EQUIVALENT_ESTIMATE_HINT,
    });
  });

  it("preserves the default billed spend card when there is no subscription estimate", () => {
    expect(deriveMonthSpendCard({
      monthSpendCents: 450,
      monthBudgetCents: 0,
      monthUtilizationPercent: 0,
    })).toEqual({
      value: "$4.50",
      label: "Month Spend",
      description: "Unlimited budget",
    });
  });
});
