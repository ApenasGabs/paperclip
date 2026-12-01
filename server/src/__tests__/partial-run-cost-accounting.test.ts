import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "@paperclipai/db";
import {
  agentRuntimeState,
  agents,
  agentWakeupRequests,
  companies,
  costEvents,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import * as usageReceipts from "../services/usage-receipts.js";
import { accountingIntegrityService } from "../services/accounting-integrity.js";
import { accountRunCost, reconcileRunCosts } from "../services/run-cost-accounting.js";
import { createAgentIdentityRedactor } from "../services/agent-identity-redaction.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "../services/heartbeat/run-lifecycle.js";
import { createHeartbeatRunPreparation } from "../services/heartbeat/run-preparation.js";
import { createHeartbeatRunState, getAdapterSessionCodec } from "../services/heartbeat/run-state.js";
import { buildEffectiveRunSessionConfigMetadata } from "../services/heartbeat/workspaces.js";
import {
  createHeartbeatRunCompletion,
  type CompleteHeartbeatRunInput,
  type FailHeartbeatRunInput,
  type HeartbeatRunCompletionDependencies,
} from "../services/heartbeat/run-completion.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

type Dependencies = HeartbeatRunCompletionDependencies;
function buildCompletionDeps(db: Db) {
  const state = createHeartbeatRunState(db);
  const lifecycleDeps = {
    ...state,
    ...createHeartbeatRunPreparation(db),
    issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
    recovery: { escalateStrandedAssignedIssue: vi.fn() },
    companySkills: { completeTestRunForIssue: vi.fn() },
    budgets: { getInvocationBlock: vi.fn(async () => null) },
    treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
    enqueueWakeup: vi.fn(),
    getCurrentUserRedactionOptions: vi.fn(async () => ({ enabled: false })),
    getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(async () => ({ invokable: true })),
    emitTerminalAgentTaskRun: vi.fn(),
    budgetHooks: {},
  } satisfies HeartbeatLifecycleDependencies;
  const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);
  return {
    state,
    lifecycle,
    deps: {
      ...state,
      ...lifecycle,
      setRunStatusIfRunning: vi.fn(lifecycle.setRunStatusIfRunning),
      setWakeupStatus: vi.fn(lifecycle.setWakeupStatus),
      upsertTaskSession: vi.fn(state.upsertTaskSession),
      clearTaskSessions: vi.fn(state.clearTaskSessions),
      classifyAndPersistRunLiveness: vi.fn<Dependencies["classifyAndPersistRunLiveness"]>(async (run) => run),
      completeSkillTestRunForHeartbeatOutcome: vi.fn<Dependencies["completeSkillTestRunForHeartbeatOutcome"]>(async () => null),
      refreshContinuationSummaryForRun: vi.fn<Dependencies["refreshContinuationSummaryForRun"]>(async () => null),
      findRunIssueComment: vi.fn<Dependencies["findRunIssueComment"]>(async () => null),
      findLatestCompletedFinalAgentMessage: vi.fn<Dependencies["findLatestCompletedFinalAgentMessage"]>(async () => null),
      finalizeIssueCommentPolicy: vi.fn<Dependencies["finalizeIssueCommentPolicy"]>(async () => ({ outcome: "not_applicable", queuedRun: null })),
      handleIssueReviewPathDisposition: vi.fn<Dependencies["handleIssueReviewPathDisposition"]>(async () => undefined),
      handleRunLivenessContinuation: vi.fn<Dependencies["handleRunLivenessContinuation"]>(),
      handleSuccessfulRunHandoff: vi.fn<Dependencies["handleSuccessfulRunHandoff"]>(),
      scheduleBoundedRetryForRun: vi.fn<Dependencies["scheduleBoundedRetryForRun"]>(),
      scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn<Dependencies["scheduleInteractionContinuationInfrastructureRetryIfEligible"]>(async () => null),
      timerClaimWasFirstHeartbeat: vi.fn<Dependencies["timerClaimWasFirstHeartbeat"]>(() => undefined),
      releaseIssueExecutionAndPromote: vi.fn<Dependencies["releaseIssueExecutionAndPromote"]>(async () => undefined),
      finalizeAgentStatus: vi.fn<Dependencies["finalizeAgentStatus"]>(async () => undefined),
      enqueueWakeup: vi.fn<Dependencies["enqueueWakeup"]>(),
      issuesSvc: { addComment: vi.fn<Dependencies["issuesSvc"]["addComment"]>() },
      recovery: {
        reconcileLegacyContinuation: vi.fn<Dependencies["recovery"]["reconcileLegacyContinuation"]>(),
        reconcileResolvedDependencyWakeBackstop: vi.fn<Dependencies["recovery"]["reconcileResolvedDependencyWakeBackstop"]>(),
      },
      getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
      budgetHooks: {},
      runLogStore: { finalize: vi.fn<Dependencies["runLogStore"]["finalize"]>(async () => ({ bytes: 64, sha256: "hash", compressed: false })) },
      traceStore: { finalize: vi.fn<Dependencies["traceStore"]["finalize"]>() },
      processRunCancellationSettlements: new Map<string, { settled: Promise<void>; failed: boolean }>(),
      failedProcessRunCancellations: new Map<string, { settled: Promise<void>; failed: boolean }>(),
    } satisfies Dependencies,
  };
}

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("partial run cost accounting for cancelled, failed, and timed_out runs", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let spoolDir: string;

  beforeAll(async () => {
    spoolDir = await mkdtemp(join(tmpdir(), "paperclip-partial-cost-spool-"));
    database = await startEmbeddedPostgresTestDatabase("paperclip-partial-cost-accounting");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    if (spoolDir) await rm(spoolDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function seedRun(overrides: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [company] = await db.insert(companies).values({ name: "Partial Costs", issuePrefix: "PC" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Worker", adapterType: "claude_local" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Tracked partial work", assigneeAgentId: agent.id }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: agent.id, source: "on_demand", status: "claimed" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      issueId: issue.id,
      scopeKind: "issue",
      wakeupRequestId: wake.id,
      status: "running",
      runtimeMode: "legacy",
      ...overrides,
    }).returning();
    return { company, agent, issue, wake, run };
  }

  async function buildInputs(seed: Awaited<ReturnType<typeof seedRun>>) {
    const { deps, lifecycle } = buildCompletionDeps(db);
    const completion = createHeartbeatRunCompletion(db, deps);
    const controller = new AbortController();
    const sessionConfigMetadata = await buildEffectiveRunSessionConfigMetadata({
      adapterType: seed.agent.adapterType,
      effectiveAdapterConfig: {},
      agentRuntimeConfig: {},
      issueOverrides: null,
      workspaceConfig: null,
      environment: null,
      environmentEnv: null,
      projectEnv: null,
      routineEnv: null,
      runtimeSkills: [],
    });
    const makeCompleteInput = (
      adapterResult: CompleteHeartbeatRunInput["adapterResult"],
      run = seed.run,
    ): CompleteHeartbeatRunInput => ({
      run,
      agent: seed.agent,
      issueId: seed.issue.id,
      issueRef: seed.issue,
      signal: controller.signal,
      output: {
        handle: { store: "local_file", logRef: `log-${run.id}` },
        outputProgressState: { pending: { bytes: 10 } },
        flushOutputProgress: vi.fn(async () => {}),
        stdoutExcerpt: "",
        stderrExcerpt: "",
      },
      session: {
        runtimeForAdapter: { sessionId: null, sessionDisplayId: null },
        previousSessionParams: null,
        taskKey: seed.issue.id,
        configuredModel: "claude-sonnet-4-6",
        sessionConfigMetadata,
      },
      readFailureReportSecrets: () => [],
      adapterResult,
      sessionCodec: getAdapterSessionCodec(seed.agent.adapterType),
      taskSessionForRun: null,
      sessionCompaction: { rotate: false, reason: null },
      configFreshnessResultMetadata: { version: 1 },
      runLedgerScope: { issueId: seed.issue.id, projectId: null, billingCode: null },
      currentUserRedactionOptions: { enabled: false },
      providerTraceCapture: false,
      onProviderTraceFinalized: vi.fn(),
      issueContext: null,
      onLog: vi.fn(async () => {}),
    });

    const makeFailInput = (err: unknown): FailHeartbeatRunInput => ({
      ...makeCompleteInput({ exitCode: 1, signal: null, timedOut: false }),
      runId: seed.run.id,
      err,
      identityRedactor: createAgentIdentityRedactor(),
      requiredWorkspaceRestoreEvidence: null,
      legacyAdapterEntered: true,
      goalCheckpointSession: { current: null },
      previousSessionDisplayId: null,
      taskSession: null,
    });

    return { completion, lifecycle, controller, makeCompleteInput, makeFailInput };
  }

  it.each([
    {
      name: "cancelled",
      abort: true,
      adapterResult: {
        exitCode: null,
        signal: "SIGTERM",
        timedOut: false,
        usageComplete: false,
        usage: { inputTokens: 1200, cachedInputTokens: 300, outputTokens: 250 },
        usageBasis: "per_run" as const,
        provider: "anthropic",
        biller: "anthropic",
        model: "claude-sonnet-4-6",
        billingType: "metered_api" as const,
        costUsd: null,
        errorMessage: "Cancelled by operator",
      },
      expectedStatus: "cancelled",
      expectedCostCents: 0,
      expectedCostStatus: "unpriced",
    },
    {
      name: "failed",
      abort: false,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: false,
        usageComplete: false,
        usage: { inputTokens: 2000, cachedInputTokens: 500, outputTokens: 400 },
        usageBasis: "per_run" as const,
        provider: "anthropic",
        biller: "anthropic",
        model: "claude-sonnet-4-6",
        billingType: "metered_api" as const,
        costUsd: 0.04,
        errorCode: "provider_quota",
        errorMessage: "Quota exceeded mid-turn",
      },
      expectedStatus: "failed",
      expectedCostCents: 4,
      expectedCostStatus: "reported",
    },
    {
      name: "timed_out",
      abort: false,
      adapterResult: {
        exitCode: null,
        signal: "SIGTERM",
        timedOut: true,
        usageComplete: false,
        usage: { inputTokens: 3500, cachedInputTokens: 100, outputTokens: 650 },
        usageBasis: "per_run" as const,
        provider: "google",
        biller: "google",
        model: "gemini-2.5-flash",
        billingType: "subscription_included" as const,
        costUsd: null,
        errorMessage: "Timed out after 1800s",
      },
      expectedStatus: "timed_out",
      expectedCostCents: 0,
      expectedCostStatus: "reported",
    },
  ])("records partial usage in cost_events for $name runs without duplicating on reconciliation", async (scenario) => {
    const seed = await seedRun();
    const { completion, controller, makeCompleteInput } = await buildInputs(seed);
    const recorder = await usageReceipts.createRunUsageRecorder(
      db,
      { companyId: seed.company.id, runId: seed.run.id, adapterType: seed.agent.adapterType },
      spoolDir,
    );
    const captured = await recorder.complete(scenario.adapterResult);
    expect(captured.complete).toBe(false);

    if (scenario.abort) controller.abort(new Error("Stop requested"));
    await completion.completeRun(
      makeCompleteInput({
        ...scenario.adapterResult,
        ...captured,
        usageComplete: captured.complete,
      }),
    );

    const [savedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.run.id));
    expect(savedRun).toMatchObject({
      status: scenario.expectedStatus,
      costAccountingPending: false,
      usageJson: {
        accountingReceiptReady: false,
        accountingReceiptFinalized: true,
      },
    });
    expect(savedRun.costAccountedAt).not.toBeNull();

    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, seed.run.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      inputTokens: scenario.adapterResult.usage.inputTokens,
      cachedInputTokens: scenario.adapterResult.usage.cachedInputTokens,
      outputTokens: scenario.adapterResult.usage.outputTokens,
      costCents: scenario.expectedCostCents,
      costStatus: scenario.expectedCostStatus,
      provider: scenario.adapterResult.provider,
      model: scenario.adapterResult.model,
      billingType: scenario.adapterResult.billingType,
    });

    // Retrying accounting or running reconciliation must not create duplicate cost_events.
    expect(await accountRunCost(db, seed.run.id)).toBe(false);
    expect(await reconcileRunCosts(db)).toEqual({ scanned: 0, accounted: 0 });
    expect(await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, seed.run.id))).toHaveLength(1);
  });

  it.each([false, true])("records partial checkpointed usage when failRun handles a thrown adapter error (aborted=%s)", async (aborted) => {
    const seed = await seedRun();
    const { completion, controller, makeFailInput } = await buildInputs(seed);
    const recorder = await usageReceipts.createRunUsageRecorder(
      db,
      { companyId: seed.company.id, runId: seed.run.id, adapterType: seed.agent.adapterType },
      spoolDir,
    );
    await recorder.capture({
      usage: { inputTokens: 900, cachedInputTokens: 150, outputTokens: 120 },
      usageBasis: "per_run",
      provider: "anthropic",
      biller: "anthropic",
      model: "claude-sonnet-4-6",
      billingType: "metered_api",
      costUsd: 0.02,
      complete: false,
    });

    if (aborted) controller.abort(new Error("Operator stopped"));
    await completion.failRun(makeFailInput(new Error("Child transport crashed")));

    const [savedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.run.id));
    expect(savedRun).toMatchObject({
      status: aborted ? "cancelled" : "failed",
      costAccountingPending: false,
    });
    expect(savedRun.costAccountedAt).not.toBeNull();

    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, seed.run.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      inputTokens: 900,
      cachedInputTokens: 150,
      outputTokens: 120,
      costCents: 2,
      costStatus: "reported",
    });

    const [runtimeState] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, seed.agent.id));
    expect(runtimeState?.totalInputTokens).toBe(900);
    expect(runtimeState?.totalOutputTokens).toBe(120);
  });

  it("does not fabricate or duplicate costs across same-run attempts or cross-run session retries", async () => {
    const seed = await seedRun();
    const { completion, controller, makeCompleteInput } = await buildInputs(seed);

    // Same-run retry: attempt 1 failed partway, attempt 2 timed out partway.
    const recorder = await usageReceipts.createRunUsageRecorder(
      db,
      { companyId: seed.company.id, runId: seed.run.id, adapterType: seed.agent.adapterType },
      spoolDir,
    );
    await recorder.capture({
      attemptId: randomUUID(),
      usage: { inputTokens: 400, cachedInputTokens: 50, outputTokens: 80 },
      usageBasis: "per_run",
      provider: "openai",
      biller: "openai",
      model: "gpt-5",
      billingType: "metered_api",
      complete: false,
    });
    const secondAttemptId = randomUUID();
    await recorder.capture({
      attemptId: secondAttemptId,
      usage: { inputTokens: 600, cachedInputTokens: 100, outputTokens: 120 },
      usageBasis: "per_run",
      provider: "openai",
      biller: "openai",
      model: "gpt-5",
      billingType: "metered_api",
      complete: false,
    });
    const captured = await recorder.complete({
      exitCode: null,
      signal: "SIGTERM",
      timedOut: true,
      usageComplete: false,
      attemptId: secondAttemptId,
      usage: { inputTokens: 600, cachedInputTokens: 100, outputTokens: 120 },
      usageBasis: "per_run",
      provider: "openai",
      biller: "openai",
      model: "gpt-5",
      billingType: "metered_api",
      sessionId: "sess-retry-1",
      sessionParams: { sessionId: "sess-retry-1" },
    } as CompleteHeartbeatRunInput["adapterResult"]);

    await completion.completeRun(
      makeCompleteInput({
        exitCode: null,
        signal: "SIGTERM",
        timedOut: true,
        sessionId: "sess-retry-1",
        sessionParams: { sessionId: "sess-retry-1" },
        ...captured,
        usageComplete: captured.complete,
      }),
    );

    const firstRunEvents = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, seed.run.id));
    expect(firstRunEvents).toHaveLength(1);
    expect(firstRunEvents[0]).toMatchObject({
      inputTokens: 1000,
      cachedInputTokens: 150,
      outputTokens: 200,
    });

    // Cross-run retry resuming the same session with session_cumulative totals:
    // Run 2 reports cumulative 1500 input / 250 cached / 350 output, so it must record ONLY the delta (500 / 100 / 150).
    const [wake2] = await db.insert(agentWakeupRequests).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      source: "automation",
      status: "claimed",
    }).returning();
    const [run2] = await db.insert(heartbeatRuns).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      issueId: seed.issue.id,
      scopeKind: "issue",
      wakeupRequestId: wake2.id,
      retryOfRunId: seed.run.id,
      status: "running",
      runtimeMode: "legacy",
    }).returning();

    const recorder2 = await usageReceipts.createRunUsageRecorder(
      db,
      { companyId: seed.company.id, runId: run2.id, adapterType: seed.agent.adapterType },
      spoolDir,
    );
    const captured2 = await recorder2.complete({
      exitCode: 0,
      signal: null,
      timedOut: false,
      usageComplete: true,
      usage: { inputTokens: 1500, cachedInputTokens: 250, outputTokens: 350 },
      usageBasis: "session_cumulative",
      provider: "openai",
      biller: "openai",
      model: "gpt-5",
      billingType: "metered_api",
      costUsd: 0.05,
      sessionId: "sess-retry-1",
      sessionParams: { sessionId: "sess-retry-1" },
    });

    await completion.completeRun(
      makeCompleteInput(
        {
          exitCode: 0,
          signal: null,
          timedOut: false,
          sessionId: "sess-retry-1",
          sessionParams: { sessionId: "sess-retry-1" },
          ...captured2,
          usageComplete: captured2.complete,
        },
        run2,
      ),
    );

    const run2Events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, run2.id));
    expect(run2Events).toHaveLength(1);
    expect(run2Events[0]).toMatchObject({
      inputTokens: 500,
      cachedInputTokens: 100,
      outputTokens: 150,
    });
    expect(controller.signal.aborted).toBe(false);
  });

  it("records partial checkpointed usage when terminalizeRunOnLeaseRelease interrupts a run", async () => {
    const seed = await seedRun();
    const { lifecycle } = await buildInputs(seed);
    const recorder = await usageReceipts.createRunUsageRecorder(
      db,
      { companyId: seed.company.id, runId: seed.run.id, adapterType: seed.agent.adapterType },
      spoolDir,
    );
    await recorder.capture({
      usage: { inputTokens: 750, cachedInputTokens: 50, outputTokens: 90 },
      usageBasis: "per_run",
      provider: "google",
      biller: "google",
      model: "gemini-2.5-flash",
      billingType: "subscription_included",
      complete: false,
    });

    const [latest] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.run.id));
    const terminal = await lifecycle.terminalizeRunOnLeaseRelease(latest!);
    expect(terminal.status).toBe("interrupted");

    const [settled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.run.id));
    expect(settled.costAccountingPending).toBe(false);
    expect(settled.costAccountedAt).not.toBeNull();
    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, seed.run.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      inputTokens: 750,
      cachedInputTokens: 50,
      outputTokens: 90,
      costCents: 0,
      billingType: "subscription_included",
    });
  });

  it("classifies finalized partial runs as retryable in accountingIntegrityService.health while keeping unfinalized or succeeded incomplete receipts waiting", async () => {
    const seed = await seedRun();
    await db
      .update(heartbeatRuns)
      .set({
        status: "failed",
        costAccountingPending: true,
        finishedAt: new Date(),
        usageJson: {
          accountingReceiptReady: false,
          accountingReceiptFinalized: true,
          provider: "google",
          model: "gemini-2.5-flash",
          billingType: "subscription_included",
          inputTokens: 210,
          outputTokens: 30,
        },
      })
      .where(eq(heartbeatRuns.id, seed.run.id));

    const [wakeUnfinalized] = await db.insert(agentWakeupRequests).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      source: "automation",
      status: "claimed",
    }).returning();
    const [unfinalized] = await db.insert(heartbeatRuns).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      issueId: seed.issue.id,
      scopeKind: "issue",
      wakeupRequestId: wakeUnfinalized.id,
      status: "failed",
      costAccountingPending: true,
      finishedAt: new Date(),
      usageJson: {
        accountingReceiptReady: false,
      },
    }).returning();

    const [wakeSucceeded] = await db.insert(agentWakeupRequests).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      source: "automation",
      status: "claimed",
    }).returning();
    const [succeededIncomplete] = await db.insert(heartbeatRuns).values({
      companyId: seed.company.id,
      agentId: seed.agent.id,
      issueId: seed.issue.id,
      scopeKind: "issue",
      wakeupRequestId: wakeSucceeded.id,
      status: "succeeded",
      costAccountingPending: true,
      finishedAt: new Date(),
      usageJson: {
        accountingReceiptReady: false,
        accountingReceiptFinalized: true,
      },
    }).returning();

    const integrity = accountingIntegrityService(db);
    const before = await integrity.health(seed.company.id);
    expect(before.pendingRunCount).toBe(3);
    expect(before.items.find((item) => item.runId === seed.run.id)?.state).toBe("retryable");
    expect(before.items.find((item) => item.runId === unfinalized.id)?.state).toBe("waiting_for_receipt");
    expect(before.items.find((item) => item.runId === succeededIncomplete.id)?.state).toBe("waiting_for_receipt");

    expect(await integrity.retry(seed.company.id, seed.run.id, "board")).toEqual({ accounted: true });
    expect(await integrity.retry(seed.company.id, unfinalized.id, "board")).toEqual({ accounted: false });
    expect(await integrity.retry(seed.company.id, succeededIncomplete.id, "board")).toEqual({ accounted: false });

    const after = await integrity.health(seed.company.id);
    expect(after.pendingRunCount).toBe(2);
    expect(after.items.find((item) => item.runId === seed.run.id)).toBeUndefined();
  });
});
