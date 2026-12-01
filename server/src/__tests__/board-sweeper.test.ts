import { describe, expect, it } from "vitest";
import {
  chooseTargetAgentByQuota,
  detectThirdPartyRepo,
  extractAllowedPrReference,
  isRoutineNoiseTitle,
  planBoardSweep,
} from "../../../scripts/board-sweeper.mjs";

const AGENTS = {
  forgeGoogleId: "agent-forge-google",
  forgeClaudeId: "agent-forge-claude",
  sentinelGoogleId: "agent-sentinel-google",
  sentinelClaudeId: "agent-sentinel-claude",
  orchestratorId: "agent-pai-do-kraken",
};

const NOW = Date.parse("2026-12-01T22:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3600 * 1000).toISOString();

describe("board-sweeper deterministic rules", () => {
  it("detects routine noise and third-party repositories outside ApenasGabs", () => {
    expect(isRoutineNoiseTitle("Guardião de Pipeline (Auto-Handoff in_review → Sentinel)")).toBe(true);
    expect(isRoutineNoiseTitle("Auditoria Diária SRE & Validação de Logs (08:00 BRT)")).toBe(true);
    expect(isRoutineNoiseTitle("feat(models): catálogo dinâmico")).toBe(false);

    expect(
      detectThirdPartyRepo({
        title: "review(studyzz pr #104): Revisão",
        description: "https://github.com/leozizz/studyzz/pull/104",
      }),
    ).toBe("leozizz/studyzz");

    expect(
      detectThirdPartyRepo({
        title: "test(db-dump #1): Validar extração",
        description: "",
      }),
    ).toBe("db-dump");

    expect(
      detectThirdPartyRepo({
        title: "feat(models): catálogo",
        description: "https://github.com/ApenasGabs/paperclip/pull/33",
      }),
    ).toBeNull();
  });

  it("extracts PR references only for allowed owner ApenasGabs", () => {
    expect(
      extractAllowedPrReference({
        title: "review PR",
        description: "https://github.com/ApenasGabs/paperclip/pull/33",
      }),
    ).toEqual({
      owner: "ApenasGabs",
      repo: "paperclip",
      number: 33,
      key: "ApenasGabs/paperclip#33",
    });

    expect(
      extractAllowedPrReference({
        title: "review third-party",
        description: "https://github.com/leozizz/studyzz/pull/104",
      }),
    ).toBeNull();
  });

  it("applies the 30% routing rule for Google vs Claude assignment", () => {
    expect(
      chooseTargetAgentByQuota({
        role: "engineering",
        googleMaxQuota: 93,
        claudeRemaining: 100,
        agents: AGENTS,
      })?.agentId,
    ).toBe(AGENTS.forgeGoogleId);

    expect(
      chooseTargetAgentByQuota({
        role: "engineering",
        googleMaxQuota: 25,
        claudeRemaining: 60,
        agents: AGENTS,
      })?.agentId,
    ).toBe(AGENTS.forgeClaudeId);

    expect(
      chooseTargetAgentByQuota({
        role: "qa",
        googleMaxQuota: 20,
        claudeRemaining: 15,
        agents: AGENTS,
      })?.agentId,
    ).toBe(AGENTS.sentinelGoogleId);
  });

  it("plans cleanup, stalled requeue with WIP limit, in_review sync, and real blocker escalation", () => {
    const plan = planBoardSweep({
      nowMs: NOW,
      activeRunAgentIds: new Set(),
      activeRunIssueIds: new Set(["id-active"]),
      quotas: { googleMaxQuota: 92, claudeRemaining: 15 },
      prStatesByKey: {
        "ApenasGabs/paperclip#26": "MERGED",
        "ApenasGabs/querovagas#40": "OPEN",
      },
      config: { agents: AGENTS, wipLimit: 1, stalledHours: 2, staleHours: 24 },
      issues: [
        {
          id: "id-routine",
          identifier: "APE-818",
          status: "blocked",
          title: "Guardião de Pipeline (Auto-Handoff)",
          updatedAt: hoursAgo(5),
        },
        {
          id: "id-third",
          identifier: "APE-777",
          status: "blocked",
          title: "test(db-dump #1): Validar extração",
          updatedAt: hoursAgo(40),
        },
        {
          id: "id-active",
          identifier: "APE-700",
          status: "in_progress",
          assigneeAgentId: AGENTS.forgeClaudeId,
          title: "feat(x): com run ativo",
          updatedAt: hoursAgo(10),
        },
        {
          id: "id-stalled-1",
          identifier: "APE-747",
          status: "in_progress",
          assigneeAgentId: AGENTS.forgeClaudeId,
          title: "feat(search): busca unificada",
          updatedAt: hoursAgo(40),
        },
        {
          id: "id-stalled-2",
          identifier: "APE-748",
          status: "in_progress",
          assigneeAgentId: AGENTS.forgeClaudeId,
          title: "feat(remote): controles do Host",
          updatedAt: hoursAgo(40),
        },
        {
          id: "id-merged",
          identifier: "APE-826",
          status: "in_review",
          title: "review: PR #26",
          description: "https://github.com/ApenasGabs/paperclip/pull/26",
          updatedAt: hoursAgo(30),
        },
        {
          id: "id-review-unassigned",
          identifier: "APE-575",
          status: "in_review",
          assigneeAgentId: null,
          title: "fix(ui): Overflow 375px",
          description: "https://github.com/ApenasGabs/querovagas/pull/40",
          updatedAt: hoursAgo(50),
        },
        {
          id: "id-review-human",
          identifier: "APE-29",
          status: "in_review",
          assigneeAgentId: AGENTS.forgeGoogleId,
          title: "ops(infra): Parar gabot",
          updatedAt: hoursAgo(480),
        },
        {
          id: "id-blocker",
          identifier: "APE-757",
          status: "blocked",
          assigneeAgentId: "agent-mender",
          title: "fix(cloudflare): wrangler login",
          updatedAt: hoursAgo(48),
        },
      ],
    });

    expect(plan.summary).toMatchObject({
      routineNoiseCancelled: 1,
      thirdPartyCancelled: 1,
      stalledRequeued: 1,
      skippedByWip: 1,
      mergedClosed: 1,
      reviewersAssigned: 1,
      needsHumanReview: 1,
      needsOrchestratorAttention: 1,
    });

    const requeued = plan.actions.find((a) => a.type === "requeue_stalled_in_progress");
    expect(requeued?.identifier).toBe("APE-747");
    expect(requeued?.patch.assigneeAgentId).toBe(AGENTS.forgeGoogleId);
    expect(plan.skippedByWip[0]?.identifier).toBe("APE-748");
    expect(plan.needsHumanReview[0]?.identifier).toBe("APE-29");
    expect(plan.needsOrchestratorAttention[0]?.identifier).toBe("APE-757");
  });
});
