import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const wrapperPath = path.resolve(
  import.meta.dirname,
  "../../../packages/adapters/antigravity-local/scripts/agy-wrapper.sh",
);
const wrapper = require(wrapperPath) as {
  parseClaudeUsageResponse: (usage: unknown) => {
    remaining: number;
    fiveHour: number | null;
    sevenDay: number | null;
  } | null;
  shouldProactivelyHandoffToClaude: (args: {
    bestGoogleQuota: number;
    claudeRemaining: number | null;
    threshold?: number;
  }) => boolean;
  normalizeModelId: (modelId: string) => string;
  getModelFamily: (modelId: string) => string;
  resolveConcreteModel: (
    requestedModel: string,
    liveQuota: Record<string, number>,
  ) => { family: string; model: string };
  PROACTIVE_HANDOFF_THRESHOLD: number;
};

describe("agy-wrapper 30% proactive routing rule", () => {
  it("parses Anthropic OAuth usage response and takes the stricter remaining window", () => {
    expect(
      wrapper.parseClaudeUsageResponse({
        five_hour: { utilization: 25 },
        seven_day: { utilization: 62.4 },
      }),
    ).toEqual({
      remaining: 38,
      fiveHour: 75,
      sevenDay: 38,
    });

    expect(
      wrapper.parseClaudeUsageResponse({
        five_hour: { utilization: 10 },
      }),
    ).toEqual({
      remaining: 90,
      fiveHour: 90,
      sevenDay: null,
    });

    expect(wrapper.parseClaudeUsageResponse(null)).toBeNull();
    expect(wrapper.parseClaudeUsageResponse({})).toBeNull();
  });

  it("keeps runs on Google when Google quota is above 30%", () => {
    expect(
      wrapper.shouldProactivelyHandoffToClaude({
        bestGoogleQuota: 31,
        claudeRemaining: 100,
      }),
    ).toBe(false);
  });

  it("hands off proactively to Claude when Google <= 30% and Claude >= 30%", () => {
    expect(
      wrapper.shouldProactivelyHandoffToClaude({
        bestGoogleQuota: 30,
        claudeRemaining: 30,
      }),
    ).toBe(true);

    expect(
      wrapper.shouldProactivelyHandoffToClaude({
        bestGoogleQuota: 18,
        claudeRemaining: 75,
      }),
    ).toBe(true);
  });

  it("preserves Claude quota and stays on Google when both Google <= 30% and Claude < 30%", () => {
    expect(
      wrapper.shouldProactivelyHandoffToClaude({
        bestGoogleQuota: 20,
        claudeRemaining: 29,
      }),
    ).toBe(false);

    expect(
      wrapper.shouldProactivelyHandoffToClaude({
        bestGoogleQuota: 15,
        claudeRemaining: null,
      }),
    ).toBe(false);
  });

  it("normalizes deprecated argon/flash model IDs and resolves cheapest-first order", () => {
    expect(wrapper.normalizeModelId("gemini-4-argon-low")).toBe("gemini-4-carbon-low");
    expect(wrapper.normalizeModelId("gemini-3.8-flash-high")).toBe("gemini-4-hydrogen-medium");
    expect(wrapper.getModelFamily("gemini-4-carbon-low")).toBe("gemini");
    expect(wrapper.getModelFamily("claude-sonnet-5-5-medium")).toBe("claudeGpt");

    expect(
      wrapper.resolveConcreteModel("auto", { gemini: 80, claudeGpt: 80 }),
    ).toEqual({ family: "gemini", model: "gemini-4-hydrogen-high" });

    expect(
      wrapper.resolveConcreteModel("auto", { gemini: 0, claudeGpt: 50 }),
    ).toEqual({ family: "claudeGpt", model: "claude-sonnet-5-5-medium" });
  });
});
