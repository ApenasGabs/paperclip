import { describe, expect, it } from "vitest";
import {
  buildIssueRunLimitComment,
  DEFAULT_ISSUE_RUN_WINDOW_SEC,
  evaluateIssueRunLimit,
  isIssueRunLimitCandidateWake,
  ISSUE_RUN_LIMIT_REASON,
  issueRunLimitCountSince,
  parseIssueRunLimitPolicy,
} from "../services/issue-run-limit.js";

describe("parseIssueRunLimitPolicy", () => {
  it("is disabled by default", () => {
    expect(parseIssueRunLimitPolicy(undefined)).toEqual({
      maxRunsPerIssue: null,
      windowSec: DEFAULT_ISSUE_RUN_WINDOW_SEC,
    });
  });

  it("reads the limit, its alias, and a custom window", () => {
    expect(parseIssueRunLimitPolicy({ maxRunsPerIssue: 20, issueRunWindowSec: 3600 })).toEqual({
      maxRunsPerIssue: 20,
      windowSec: 3600,
    });
    expect(parseIssueRunLimitPolicy({ issueRunLimit: "5" }).maxRunsPerIssue).toBe(5);
  });

  it("treats zero, negative, and invalid values as unset", () => {
    expect(parseIssueRunLimitPolicy({ maxRunsPerIssue: 0 }).maxRunsPerIssue).toBeNull();
    expect(parseIssueRunLimitPolicy({ maxRunsPerIssue: -3 }).maxRunsPerIssue).toBeNull();
    expect(parseIssueRunLimitPolicy({ maxRunsPerIssue: "abc" }).maxRunsPerIssue).toBeNull();
    expect(parseIssueRunLimitPolicy({ issueRunWindowSec: 0 }).windowSec).toBe(
      DEFAULT_ISSUE_RUN_WINDOW_SEC,
    );
  });
});

describe("evaluateIssueRunLimit", () => {
  const policy = { maxRunsPerIssue: 3, windowSec: 3600 };

  it("allows runs below the limit", () => {
    expect(evaluateIssueRunLimit({ policy, observedRuns: 2 })).toEqual({ blocked: false });
  });

  it("blocks once the limit is reached", () => {
    expect(evaluateIssueRunLimit({ policy, observedRuns: 3 })).toEqual({
      blocked: true,
      observed: 3,
      limit: 3,
      windowSec: 3600,
    });
  });

  it("never blocks when the policy is disabled", () => {
    expect(
      evaluateIssueRunLimit({
        policy: { maxRunsPerIssue: null, windowSec: 3600 },
        observedRuns: 10_000,
      }),
    ).toEqual({ blocked: false });
  });
});

describe("issueRunLimitCountSince", () => {
  const now = new Date("2026-11-30T12:00:00.000Z");

  it("counts from the window start without a prior pause", () => {
    expect(issueRunLimitCountSince({ now, windowSec: 3600, lastPausedAt: null })).toEqual(
      new Date("2026-11-30T11:00:00.000Z"),
    );
  });

  it("resets the budget after a pause inside the window", () => {
    const lastPausedAt = new Date("2026-11-30T11:30:00.000Z");
    expect(issueRunLimitCountSince({ now, windowSec: 3600, lastPausedAt })).toEqual(lastPausedAt);
  });

  it("ignores pauses older than the window", () => {
    expect(
      issueRunLimitCountSince({
        now,
        windowSec: 3600,
        lastPausedAt: new Date("2026-11-29T00:00:00.000Z"),
      }),
    ).toEqual(new Date("2026-11-30T11:00:00.000Z"));
  });
});

describe("isIssueRunLimitCandidateWake", () => {
  it("lets human-requested wakes bypass the limit", () => {
    expect(isIssueRunLimitCandidateWake({ requestedByActorType: "user" })).toBe(false);
    expect(isIssueRunLimitCandidateWake({ requestedByActorType: "agent" })).toBe(true);
    expect(isIssueRunLimitCandidateWake({ requestedByActorType: "system" })).toBe(true);
    expect(isIssueRunLimitCandidateWake({ requestedByActorType: null })).toBe(true);
  });
});

describe("buildIssueRunLimitComment", () => {
  it("explains the pause and how to resume", () => {
    const body = buildIssueRunLimitComment({
      issueLabel: "APE-1",
      agentName: "Forge",
      observed: 40,
      limit: 40,
      windowSec: DEFAULT_ISSUE_RUN_WINDOW_SEC,
    });
    expect(body).toContain("Paperclip paused APE-1");
    expect(body).toContain(ISSUE_RUN_LIMIT_REASON);
    expect(body).toContain("40 of 40 allowed in the last 24h");
    expect(body).toContain("maxRunsPerIssue");
  });
});
