#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ALLOWED_OWNERS = ["apenasgabs"];
const DEFAULT_BLOCKED_REPO_HINTS = ["studyzz", "db-dump"];
const ROUTINE_PREFIXES = [
  "guardião de pipeline",
  "guardiao de pipeline",
  "auditoria diária sre",
  "auditoria diaria sre",
];

export function isRoutineNoiseTitle(title) {
  const normalized = String(title || "").trim().toLowerCase();
  return ROUTINE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function detectThirdPartyRepo(
  issue,
  allowedOwners = DEFAULT_ALLOWED_OWNERS,
  blockedRepoHints = DEFAULT_BLOCKED_REPO_HINTS,
) {
  const allowed = new Set(allowedOwners.map((o) => String(o).toLowerCase()));
  const text = `${issue?.title || ""}\n${issue?.description || ""}`;
  const urlMatches = text.matchAll(
    /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi,
  );
  for (const match of urlMatches) {
    const owner = match[1];
    const repo = match[2].replace(/\.git$/i, "");
    if (!allowed.has(owner.toLowerCase())) {
      return `${owner}/${repo}`;
    }
  }
  const titleLower = String(issue?.title || "").toLowerCase();
  for (const hint of blockedRepoHints) {
    const h = String(hint || "").trim().toLowerCase();
    if (!h) continue;
    const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(titleLower)) {
      return h;
    }
  }
  return null;
}

export function extractAllowedPrReference(
  issue,
  allowedOwners = DEFAULT_ALLOWED_OWNERS,
) {
  const allowed = new Set(allowedOwners.map((o) => String(o).toLowerCase()));
  const text = `${issue?.title || ""}\n${issue?.description || ""}`;
  const match = text.match(
    /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/i,
  );
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  const number = Number(match[3]);
  if (!allowed.has(owner.toLowerCase()) || !Number.isInteger(number)) {
    return null;
  }
  return { owner, repo, number, key: `${owner}/${repo}#${number}` };
}

export function chooseTargetAgentByQuota({
  role,
  googleMaxQuota,
  claudeRemaining,
  agents,
  threshold = 30,
}) {
  const googleId =
    role === "qa" ? agents?.sentinelGoogleId : agents?.forgeGoogleId;
  const claudeId =
    role === "qa" ? agents?.sentinelClaudeId : agents?.forgeClaudeId;

  if (!googleId && !claudeId) return null;
  if (!claudeId) return { agentId: googleId, provider: "google", reason: "no_claude_twin" };
  if (!googleId) return { agentId: claudeId, provider: "claude", reason: "no_google_agent" };

  const googleOk = typeof googleMaxQuota === "number" && googleMaxQuota > threshold;
  if (googleOk) {
    return {
      agentId: googleId,
      provider: "google",
      reason: `google_healthy_${googleMaxQuota}pct`,
    };
  }
  const claudeOk = typeof claudeRemaining === "number" && claudeRemaining >= threshold;
  if (claudeOk) {
    return {
      agentId: claudeId,
      provider: "claude",
      reason: `proactive_30pct_google_${googleMaxQuota ?? "na"}_claude_${claudeRemaining}`,
    };
  }
  return {
    agentId: googleId,
    provider: "google",
    reason: `preserve_claude_${claudeRemaining ?? "na"}pct`,
  };
}

export function planBoardSweep({
  issues = [],
  activeRunAgentIds = new Set(),
  activeRunIssueIds = new Set(),
  prStatesByKey = {},
  quotas = { googleMaxQuota: 100, claudeRemaining: null },
  config = {},
  nowMs = Date.now(),
}) {
  const allowedOwners = config.allowedOwners || DEFAULT_ALLOWED_OWNERS;
  const blockedRepoHints = config.blockedRepoHints || DEFAULT_BLOCKED_REPO_HINTS;
  const stalledHours = Number.isFinite(config.stalledHours) ? config.stalledHours : 2;
  const staleHours = Number.isFinite(config.staleHours) ? config.staleHours : 24;
  const wipLimit = Number.isFinite(config.wipLimit) ? config.wipLimit : 2;
  const threshold = Number.isFinite(config.threshold) ? config.threshold : 30;
  const agents = config.agents || {};

  const actions = [];
  const needsHumanReview = [];
  const needsOrchestratorAttention = [];
  const skippedByWip = [];

  const assignedRequeueCount = new Map();

  for (const issue of issues) {
    if (!issue || ["done", "cancelled", "canceled"].includes(issue.status)) {
      continue;
    }
    const updatedMs = new Date(issue.updatedAt || issue.createdAt || nowMs).getTime();
    const ageHours = Math.max(0, (nowMs - updatedMs) / 3600000);
    const id = issue.identifier || issue.id;

    // 1. Faxina de ruído de rotinas (Guardião de Pipeline / Auditoria Diária SRE)
    if (isRoutineNoiseTitle(issue.title)) {
      if (issue.status === "blocked" || (issue.status === "todo" && ageHours > 6)) {
        actions.push({
          type: "cancel_routine_noise",
          issueId: issue.id,
          identifier: id,
          title: issue.title,
          patch: {
            status: "cancelled",
            comment: "[board-sweeper] Cancelado automaticamente: execução antiga/bloqueada de rotina recorrente.",
          },
        });
      }
      continue;
    }

    // 2. Fronteira inegociável de repositórios (somente allowlist ApenasGabs)
    const thirdParty = detectThirdPartyRepo(issue, allowedOwners, blockedRepoHints);
    if (thirdParty) {
      actions.push({
        type: "cancel_third_party_repo",
        issueId: issue.id,
        identifier: id,
        title: issue.title,
        repo: thirdParty,
        patch: {
          status: "cancelled",
          comment: `[board-sweeper] Cancelado automaticamente: repositório fora da allowlist ApenasGabs (${thirdParty}).`,
        },
      });
      continue;
    }

    // 3. Watchdog de in_progress zumbi (sem run ativo há > stalledHours)
    if (issue.status === "in_progress") {
      const hasActiveRun =
        activeRunIssueIds.has(issue.id) ||
        (issue.assigneeAgentId && activeRunAgentIds.has(issue.assigneeAgentId));
      if (!hasActiveRun && ageHours >= stalledHours) {
        const isQa =
          /^(review|test)\(/i.test(issue.title || "") ||
          issue.assigneeAgentId === agents.sentinelGoogleId ||
          issue.assigneeAgentId === agents.sentinelClaudeId;
        const target = chooseTargetAgentByQuota({
          role: isQa ? "qa" : "engineering",
          googleMaxQuota: quotas.googleMaxQuota,
          claudeRemaining: quotas.claudeRemaining,
          agents,
          threshold,
        });
        const targetAgentId = target?.agentId || issue.assigneeAgentId;
        const currentCount = assignedRequeueCount.get(targetAgentId) || 0;
        if (targetAgentId && currentCount >= wipLimit) {
          skippedByWip.push({
            identifier: id,
            title: issue.title,
            targetAgentId,
            ageHours: Math.round(ageHours * 10) / 10,
          });
          continue;
        }
        if (targetAgentId) {
          assignedRequeueCount.set(targetAgentId, currentCount + 1);
        }
        actions.push({
          type: "requeue_stalled_in_progress",
          issueId: issue.id,
          identifier: id,
          title: issue.title,
          ageHours: Math.round(ageHours * 10) / 10,
          routingReason: target?.reason || "keep_assignee",
          patch: {
            status: "todo",
            ...(targetAgentId ? { assigneeAgentId: targetAgentId } : {}),
            comment: `[board-sweeper] Card in_progress sem run ativo há ${Math.round(ageHours * 10) / 10}h recolocado em todo (regra 30%: ${target?.reason || "keep_assignee"}).`,
          },
        });
      }
      continue;
    }

    // 4. Sync de in_review com GitHub (somente ApenasGabs/*)
    if (issue.status === "in_review") {
      const prRef = extractAllowedPrReference(issue, allowedOwners);
      const prState = prRef ? prStatesByKey[prRef.key] : null;
      if (prRef && prState === "MERGED") {
        actions.push({
          type: "close_merged_in_review",
          issueId: issue.id,
          identifier: id,
          title: issue.title,
          pr: prRef.key,
          patch: {
            status: "done",
            comment: `[board-sweeper] PR ${prRef.key} já foi mergeado no GitHub. Card encerrado automaticamente.`,
          },
        });
        continue;
      }
      if (!issue.assigneeAgentId && (!prRef || prState === "OPEN")) {
        const target = chooseTargetAgentByQuota({
          role: "qa",
          googleMaxQuota: quotas.googleMaxQuota,
          claudeRemaining: quotas.claudeRemaining,
          agents,
          threshold,
        });
        if (target?.agentId) {
          actions.push({
            type: "assign_in_review_reviewer",
            issueId: issue.id,
            identifier: id,
            title: issue.title,
            routingReason: target.reason,
            patch: {
              assigneeAgentId: target.agentId,
              comment: `[board-sweeper] Card em in_review sem revisor atribuído via regra 30% (${target.reason}).`,
            },
          });
          continue;
        }
      }
      if (ageHours >= staleHours) {
        needsHumanReview.push({
          identifier: id,
          title: issue.title,
          ageHours: Math.round(ageHours * 10) / 10,
          pr: prRef?.key || null,
        });
      }
      continue;
    }

    // 5. Bloqueios reais parados há > staleHours
    if (issue.status === "blocked" && ageHours >= staleHours) {
      needsOrchestratorAttention.push({
        identifier: id,
        title: issue.title,
        ageHours: Math.round(ageHours * 10) / 10,
        assigneeAgentId: issue.assigneeAgentId || null,
      });
    }
  }

  return {
    actions,
    needsHumanReview,
    needsOrchestratorAttention,
    skippedByWip,
    summary: {
      totalScanned: issues.length,
      totalActions: actions.length,
      routineNoiseCancelled: actions.filter((a) => a.type === "cancel_routine_noise").length,
      thirdPartyCancelled: actions.filter((a) => a.type === "cancel_third_party_repo").length,
      stalledRequeued: actions.filter((a) => a.type === "requeue_stalled_in_progress").length,
      mergedClosed: actions.filter((a) => a.type === "close_merged_in_review").length,
      reviewersAssigned: actions.filter((a) => a.type === "assign_in_review_reviewer").length,
      skippedByWip: skippedByWip.length,
      needsHumanReview: needsHumanReview.length,
      needsOrchestratorAttention: needsOrchestratorAttention.length,
    },
  };
}

function readPoolQuotas() {
  const candidates = [
    process.env.KRAKEN_POOL_STATE_FILE,
    "/paperclip/accounts/pool-state.json",
    "/DATA/AppData/paperclip/data/accounts/pool-state.json",
  ].filter(Boolean);

  let googleMaxQuota = 100;
  let claudeRemaining = null;
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      const now = Date.now();
      const quotas = Object.values(state.accounts || {})
        .filter((a) => (a.cooldownUntil || 0) <= now)
        .map((a) => a?.liveQuota?.data?.gemini)
        .filter((q) => typeof q === "number");
      if (quotas.length > 0) {
        googleMaxQuota = Math.max(...quotas);
      }
      if (typeof state?.claudeQuota?.remaining === "number") {
        claudeRemaining = state.claudeQuota.remaining;
      }
      break;
    } catch {
      // ignore malformed file
    }
  }
  return { googleMaxQuota, claudeRemaining };
}

function readPaperclipToken() {
  if (process.env.PAPERCLIP_BOARD_API_KEY) return process.env.PAPERCLIP_BOARD_API_KEY.trim();
  if (process.env.PAPERCLIP_API_KEY) return process.env.PAPERCLIP_API_KEY.trim();
  for (const p of ["/app/data/paperclip_token", "/paperclip/paperclip_token"]) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8").trim();
    }
  }
  return "";
}

async function paperclipFetch(baseUrl, token, method, apiPath, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (process.env.PAPERCLIP_RUN_ID) {
    headers["X-Paperclip-Run-Id"] = process.env.PAPERCLIP_RUN_ID;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, data: json };
}

function fetchPrStateSafe(prRef) {
  try {
    const out = execFileSync(
      "gh",
      [
        "api",
        `repos/${prRef.owner}/${prRef.repo}/pulls/${prRef.number}`,
        "--jq",
        "if .merged then \"MERGED\" else (.state | ascii_upcase) end",
      ],
      { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

function parseCliArgs(argv) {
  const opts = {
    apply: false,
    json: false,
    wakeOrchestrator: false,
    stalledHours: 2,
    staleHours: 24,
    wipLimit: 2,
  };
  for (const arg of argv) {
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--wake-orchestrator") opts.wakeOrchestrator = true;
    else if (arg.startsWith("--stalled-hours=")) opts.stalledHours = Number(arg.split("=")[1]) || 2;
    else if (arg.startsWith("--stale-hours=")) opts.staleHours = Number(arg.split("=")[1]) || 24;
    else if (arg.startsWith("--wip-limit=")) opts.wipLimit = Number(arg.split("=")[1]) || 2;
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const baseUrl = (process.env.PAPERCLIP_API_URL || "http://192.168.31.5:3101").replace(/\/$/, "");
  const companyId = process.env.PAPERCLIP_COMPANY_ID || "4034eb89-a640-48d2-8b4d-f2bb0f10a119";
  const token = readPaperclipToken();
  if (!token) {
    process.stderr.write("[board-sweeper] Token não encontrado (PAPERCLIP_BOARD_API_KEY / PAPERCLIP_API_KEY).\n");
    process.exit(1);
  }

  const [issuesRes, agentsRes, runsRes] = await Promise.all([
    paperclipFetch(
      baseUrl,
      token,
      "GET",
      `/api/companies/${companyId}/issues?status=backlog,todo,in_progress,in_review,blocked&limit=300`,
    ),
    paperclipFetch(baseUrl, token, "GET", `/api/companies/${companyId}/agents`),
    paperclipFetch(baseUrl, token, "GET", `/api/companies/${companyId}/heartbeat-runs?limit=40`),
  ]);

  if (!issuesRes.ok) {
    process.stderr.write(`[board-sweeper] Falha ao listar issues: HTTP ${issuesRes.status}\n`);
    process.exit(1);
  }

  const issues = Array.isArray(issuesRes.data) ? issuesRes.data : issuesRes.data?.issues || issuesRes.data?.data || [];
  const agentsList = Array.isArray(agentsRes.data) ? agentsRes.data : agentsRes.data?.agents || agentsRes.data?.data || [];
  const runsList = Array.isArray(runsRes.data) ? runsRes.data : runsRes.data?.runs || runsRes.data?.data || [];

  const activeRunAgentIds = new Set();
  const activeRunIssueIds = new Set();
  for (const r of runsList) {
    if (r && ["running", "queued"].includes(r.status)) {
      if (r.agentId) activeRunAgentIds.add(r.agentId);
      if (r.issueId) activeRunIssueIds.add(r.issueId);
    }
  }
  for (const a of agentsList) {
    if (a && a.status === "running" && a.id) activeRunAgentIds.add(a.id);
  }

  const findAgentId = (name) =>
    agentsList.find((a) => String(a.name || "").toLowerCase() === name.toLowerCase())?.id || null;

  const agents = {
    forgeGoogleId: findAgentId("Kraken Forge"),
    forgeClaudeId: findAgentId("Kraken Forge Claude"),
    sentinelGoogleId: findAgentId("Kraken Sentinel"),
    sentinelClaudeId: findAgentId("Kraken Sentinel Claude"),
    orchestratorId: findAgentId("Pai do Kraken"),
  };

  const prStatesByKey = {};
  for (const issue of issues) {
    if (issue.status !== "in_review") continue;
    const prRef = extractAllowedPrReference(issue, DEFAULT_ALLOWED_OWNERS);
    if (prRef && !(prRef.key in prStatesByKey)) {
      prStatesByKey[prRef.key] = fetchPrStateSafe(prRef);
    }
  }

  const quotas = readPoolQuotas();
  const plan = planBoardSweep({
    issues,
    activeRunAgentIds,
    activeRunIssueIds,
    prStatesByKey,
    quotas,
    config: {
      stalledHours: opts.stalledHours,
      staleHours: opts.staleHours,
      wipLimit: opts.wipLimit,
      agents,
    },
  });

  const applyResults = [];
  if (opts.apply) {
    for (const action of plan.actions) {
      const res = await paperclipFetch(
        baseUrl,
        token,
        "PATCH",
        `/api/issues/${encodeURIComponent(action.issueId)}`,
        action.patch,
      );
      applyResults.push({
        identifier: action.identifier,
        type: action.type,
        ok: res.ok,
        status: res.status,
        error: res.ok ? null : res.data?.error || res.data?.raw || `HTTP ${res.status}`,
      });
    }
    if (
      opts.wakeOrchestrator &&
      plan.needsOrchestratorAttention.length > 0 &&
      agents.orchestratorId
    ) {
      await paperclipFetch(
        baseUrl,
        token,
        "POST",
        `/api/agents/${encodeURIComponent(agents.orchestratorId)}/wakeup`,
        { reason: "board_sweeper_real_blockers" },
      );
    }
  }

  const output = {
    mode: opts.apply ? "apply" : "dry-run",
    quotas,
    summary: plan.summary,
    actions: plan.actions.map((a) => ({
      identifier: a.identifier,
      type: a.type,
      title: a.title,
      ...(a.routingReason ? { routingReason: a.routingReason } : {}),
      ...(a.repo ? { repo: a.repo } : {}),
      ...(a.pr ? { pr: a.pr } : {}),
    })),
    skippedByWip: plan.skippedByWip,
    needsHumanReview: plan.needsHumanReview,
    needsOrchestratorAttention: plan.needsOrchestratorAttention,
    ...(opts.apply ? { applyResults } : {}),
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[board-sweeper] mode=${output.mode} | google=${quotas.googleMaxQuota}% | claude=${quotas.claudeRemaining ?? "N/A"}%\n`,
    );
    process.stdout.write(`Summary: ${JSON.stringify(output.summary)}\n`);
    for (const a of output.actions) {
      process.stdout.write(`  - [${a.type}] ${a.identifier}: ${a.title}\n`);
    }
    if (output.skippedByWip.length > 0) {
      process.stdout.write(`Skipped by WIP (${output.skippedByWip.length}): ${output.skippedByWip.map((x) => x.identifier).join(", ")}\n`);
    }
    if (output.needsHumanReview.length > 0) {
      process.stdout.write(`Needs human review (${output.needsHumanReview.length}): ${output.needsHumanReview.map((x) => x.identifier).join(", ")}\n`);
    }
    if (output.needsOrchestratorAttention.length > 0) {
      process.stdout.write(`Real blockers >${opts.staleHours}h (${output.needsOrchestratorAttention.length}): ${output.needsOrchestratorAttention.map((x) => x.identifier).join(", ")}\n`);
    }
  }
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`[board-sweeper] Fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
