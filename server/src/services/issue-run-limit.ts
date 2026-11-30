/**
 * GH #17: cap how many heartbeat runs one agent may start for the same issue
 * inside a rolling window.
 *
 * The no-progress rewake throttle (PAP-13775) only slows down runs that leave
 * nothing behind, and the per-agent daily caps only bound the agent as a
 * whole. Neither stops a single issue from looping through hundreds of runs
 * that each post a comment or touch the issue (two issues reached 195 runs and
 * 162M input tokens in one day this way).
 *
 * When the limit is reached the issue is paused (`blocked`) with an
 * explanatory comment. Human-requested wakes bypass the gate, and only runs
 * started after the most recent pause count toward the limit, so a person who
 * unblocks the issue grants a fresh budget instead of hitting the gate again
 * immediately.
 */
import { asNumber, parseObject } from "../adapters/utils.js";

export const ISSUE_RUN_LIMIT_REASON = "heartbeat.issue_run_limit";
export const ISSUE_RUN_LIMIT_ACTIVITY_ACTION = "issue.run_limit_reached";
export const DEFAULT_ISSUE_RUN_WINDOW_SEC = 24 * 60 * 60;

export interface IssueRunLimitPolicy {
  maxRunsPerIssue: number | null;
  windowSec: number;
}

function optionalPositiveInteger(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const normalized = Math.floor(typeof value === "string" ? Number(value) : asNumber(value, 0));
  return Number.isFinite(normalized) && normalized > 0 ? normalized : null;
}

export function parseIssueRunLimitPolicy(heartbeatConfig: unknown): IssueRunLimitPolicy {
  const heartbeat = parseObject(heartbeatConfig);
  return {
    maxRunsPerIssue: optionalPositiveInteger(
      heartbeat.maxRunsPerIssue ?? heartbeat.issueRunLimit,
    ),
    windowSec:
      optionalPositiveInteger(heartbeat.issueRunWindowSec) ?? DEFAULT_ISSUE_RUN_WINDOW_SEC,
  };
}

export function isIssueRunLimitCandidateWake(input: {
  requestedByActorType: string | null;
}) {
  return input.requestedByActorType !== "user";
}

/**
 * Runs are counted from the later of the window start and the last pause, so
 * resuming a paused issue resets its budget.
 */
export function issueRunLimitCountSince(input: {
  now: Date;
  windowSec: number;
  lastPausedAt: Date | null;
}) {
  const windowStart = new Date(input.now.getTime() - input.windowSec * 1000);
  if (input.lastPausedAt && input.lastPausedAt > windowStart) return input.lastPausedAt;
  return windowStart;
}

export type IssueRunLimitDecision =
  | { blocked: false }
  | { blocked: true; observed: number; limit: number; windowSec: number };

export function evaluateIssueRunLimit(input: {
  policy: IssueRunLimitPolicy;
  observedRuns: number;
}): IssueRunLimitDecision {
  const limit = input.policy.maxRunsPerIssue;
  if (limit === null || input.observedRuns < limit) return { blocked: false };
  return {
    blocked: true,
    observed: input.observedRuns,
    limit,
    windowSec: input.policy.windowSec,
  };
}

function formatWindow(windowSec: number) {
  if (windowSec % 3600 === 0) return `${windowSec / 3600}h`;
  if (windowSec % 60 === 0) return `${windowSec / 60}min`;
  return `${windowSec}s`;
}

export function buildIssueRunLimitComment(input: {
  issueLabel: string;
  agentName: string;
  observed: number;
  limit: number;
  windowSec: number;
}) {
  return [
    `Paperclip paused ${input.issueLabel}: ${input.agentName} reached the per-issue run limit.`,
    "",
    `- Code: \`${ISSUE_RUN_LIMIT_REASON}\``,
    `- Runs: ${input.observed} of ${input.limit} allowed in the last ${formatWindow(input.windowSec)}`,
    "- Next action: review the thread, then move the issue back to `todo` (or comment) to grant a fresh run budget. Adjust `runtimeConfig.heartbeat.maxRunsPerIssue` / `issueRunWindowSec` on the agent to change the limit.",
  ].join("\n");
}
