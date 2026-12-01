#!/usr/bin/env node
const { spawn, execFileSync } = require('child_process');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const dgram = require('dgram');

const BASE_DIR = process.env.KRAKEN_POOL_DIR || '/paperclip/accounts';
const TOKENS_DIR = path.join(BASE_DIR, 'tokens');
const PROFILES_DIR = path.join(BASE_DIR, 'profiles');
const STATE_FILE = path.join(BASE_DIR, 'pool-state.json');
const SHARED_GEMINI = process.env.KRAKEN_SHARED_GEMINI_DIR || '/paperclip/.gemini';
const AGY_BIN = process.env.KRAKEN_AGY_BIN || '/usr/local/bin/agy';
const CLAUDE_CREDENTIALS_FILE = process.env.KRAKEN_CLAUDE_CREDENTIALS_FILE || '/paperclip/.claude/.credentials.json';
const CLAUDE_USAGE_URL = process.env.KRAKEN_CLAUDE_USAGE_URL || 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_QUOTA_TTL_MS = 5 * 60 * 1000;
const parsedThreshold = Number(process.env.KRAKEN_PROACTIVE_HANDOFF_THRESHOLD);
const PROACTIVE_HANDOFF_THRESHOLD = Number.isFinite(parsedThreshold) && parsedThreshold > 0 && parsedThreshold <= 100 ? parsedThreshold : 30;

// Remote 32GB Windows Compute Node configuration
const REMOTE_HOST = process.env.KRAKEN_COMPUTE_HOST || '192.168.31.4';
const REMOTE_PORT = Number(process.env.KRAKEN_COMPUTE_PORT || 9224);
const WOL_MAC = '00:E0:22:20:01:F4';
const WOL_BROADCAST = '192.168.31.255';
const parsedSlots = Number.parseInt(process.env.KRAKEN_MAX_LOCAL_SLOTS || '', 10);
const MAX_LOCAL_GABISA = Number.isFinite(parsedSlots) && parsedSlots > 0 ? parsedSlots : 4;
// Fase 0 (2026-11-11): worker remoto/WOL opt-in; Dell roda 24/7. Espera de slot limitada.
const REMOTE_ENABLED = process.env.KRAKEN_ENABLE_REMOTE === '1';
const parsedWaitSec = Number(process.env.KRAKEN_SLOT_WAIT_MAX_SEC);
const SLOT_WAIT_MAX_MS = (process.env.KRAKEN_SLOT_WAIT_MAX_SEC !== undefined && Number.isFinite(parsedWaitSec) && parsedWaitSec >= 0 ? parsedWaitSec : 600) * 1000;

function sendWakeOnLan(macStr) {
  try {
    const mac = macStr.split(':').map(h => parseInt(h, 16));
    const pkt = Buffer.alloc(102);
    pkt.fill(0xff, 0, 6);
    for (let i = 1; i <= 16; i++) {
      for (let j = 0; j < 6; j++) pkt[i * 6 + j] = mac[j];
    }
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => sock.close());
    sock.bind(() => {
      sock.setBroadcast(true);
      sock.send(pkt, 0, pkt.length, 9, WOL_BROADCAST, () => sock.close());
    });
  } catch {}
}

function checkRemoteWorker(timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: REMOTE_HOST, port: REMOTE_PORT, path: '/health', timeout: timeoutMs }, (res) => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function ensureDirs() {
  fs.mkdirSync(TOKENS_DIR, { recursive: true });
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
}

function syncTokensFromShared() {
  try {
    const cliDir = path.join(SHARED_GEMINI, 'antigravity-cli');
    if (fs.existsSync(cliDir)) {
      for (const f of fs.readdirSync(cliDir)) {
        if (!f.startsWith('antigravity-oauth-token')) continue;
        const full = path.join(cliDir, f);
        try {
          const raw = fs.readFileSync(full, 'utf8');
          const j = JSON.parse(raw);
          if (j.id_token) {
            const payload = JSON.parse(Buffer.from(j.id_token.split('.')[1], 'base64').toString());
            if (payload.email) {
              const safeId = payload.email.replace(/[^a-zA-Z0-9._-]/g, '_');
              const dest = path.join(TOKENS_DIR, safeId + '.json');
              if (!fs.existsSync(dest) || f === 'antigravity-oauth-token') {
                fs.writeFileSync(dest, raw, { mode: 0o600 });
              }
            }
          }
        } catch {}
      }
    }
    for (const krakenAccDir of ['/kraken-data/accounts', '/paperclip/kraken-data/accounts']) {
      if (fs.existsSync(krakenAccDir)) {
        for (const f of fs.readdirSync(krakenAccDir)) {
          if (!f.endsWith('.json')) continue;
          const full = path.join(krakenAccDir, f);
          try {
            const raw = fs.readFileSync(full, 'utf8');
            const j = JSON.parse(raw);
            let tokenObj = j.oauthToken || j.antigravityToken;
            if (!tokenObj && j.raw) {
              try { tokenObj = JSON.parse(j.raw); } catch {}
            }
            if (!tokenObj) tokenObj = j;
            if (tokenObj.id_token && (tokenObj.token || tokenObj.access_token)) {
              const payload = JSON.parse(Buffer.from(tokenObj.id_token.split('.')[1], 'base64').toString());
              const email = payload.email || j.email || f.replace('.json', '');
              const safeId = email.replace(/[^a-zA-Z0-9._-]/g, '_');
              fs.writeFileSync(path.join(TOKENS_DIR, safeId + '.json'), JSON.stringify(tokenObj), { mode: 0o600 });
            }
          } catch {}
        }
      }
    }
  } catch {}
}

function ensureProfile(safeId, email, tokenRaw) {
  const homeDir = path.join(PROFILES_DIR, safeId);
  const geminiDir = path.join(homeDir, '.gemini');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  fs.mkdirSync(cliDir, { recursive: true });

  const linkIfMissing = (target, linkPath) => {
    try {
      if (!fs.existsSync(linkPath)) fs.symlinkSync(target, linkPath);
    } catch {}
  };

  linkIfMissing(path.join(SHARED_GEMINI, 'config'), path.join(geminiDir, 'config'));
  linkIfMissing('config', path.join(geminiDir, 'antigravity'));
  linkIfMissing(path.join(SHARED_GEMINI, 'oauth_creds.json'), path.join(geminiDir, 'oauth_creds.json'));
  linkIfMissing(path.join(SHARED_GEMINI, 'skills'), path.join(geminiDir, 'skills'));
  linkIfMissing(path.join(SHARED_GEMINI, 'settings.json'), path.join(geminiDir, 'settings.json'));
  linkIfMissing(path.join(SHARED_GEMINI, 'antigravity-cli', 'settings.json'), path.join(cliDir, 'settings.json'));
  linkIfMissing(path.join(SHARED_GEMINI, 'antigravity-cli', 'mcp'), path.join(cliDir, 'mcp'));
  linkIfMissing('/workspace/.code-review-graph', path.join(homeDir, '.code-review-graph'));
  linkIfMissing('/workspace/.local', path.join(homeDir, '.local'));
  linkIfMissing('/paperclip/.gitconfig', path.join(homeDir, '.gitconfig'));
  linkIfMissing('/paperclip/.git-credentials', path.join(homeDir, '.git-credentials'));
  const binDir = path.join(cliDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  linkIfMissing('/workspace/.local/share/uv/tools/code-review-graph/bin/code-review-graph', path.join(binDir, 'code-review-graph'));
  linkIfMissing('/workspace/.local/share/uv/tools/code-review-graph/bin/crg-daemon', path.join(binDir, 'crg-daemon'));

  const instIdSrc = path.join(SHARED_GEMINI, 'antigravity-cli', 'installation_id');
  const instIdDst = path.join(cliDir, 'installation_id');
  if (fs.existsSync(instIdSrc) && !fs.existsSync(instIdDst)) {
    fs.copyFileSync(instIdSrc, instIdDst);
  }

  fs.writeFileSync(path.join(geminiDir, 'google_accounts.json'), JSON.stringify({ active: email, old: [] }, null, 2));
  fs.writeFileSync(path.join(cliDir, 'antigravity-oauth-token'), tokenRaw, { mode: 0o600 });
  return homeDir;
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {}
  return { accounts: {}, conversations: {}, localActivePids: [] };
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch {}
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Cota ao vivo é persistida em state.accounts[id].liveQuota com TTL, pois cada
// execução do wrapper é um processo curto (cache só em memória não sobrevive).
const LIVE_QUOTA_TTL_MS = 5 * 60 * 1000;
const DEFAULT_LIVE_QUOTA = () => ({ gemini: 100, claudeGpt: 100, resetTimes: {} });

function normalizeModelId(modelId) {
  if (!modelId) return modelId;
  const m = String(modelId).toLowerCase();
  if (m.startsWith('gemini-4-argon-')) {
    return m.replace('gemini-4-argon-', 'gemini-4-carbon-');
  }
  if (m === 'gemini-4-argon') return 'gemini-4-carbon-low';
  if (m.includes('flash')) return 'gemini-4-hydrogen-medium';
  return modelId;
}

function getModelFamily(modelId) {
  if (!modelId) return 'gemini';
  const m = String(modelId).toLowerCase();
  if (m.includes('claude') || m.includes('gpt') || m.includes('3p')) return 'claudeGpt';
  return 'gemini';
}

function resolveConcreteModel(requestedModel, liveQuota) {
  if (requestedModel && requestedModel !== 'gemini' && requestedModel !== 'auto') {
    const normalized = normalizeModelId(requestedModel);
    return { model: normalized, family: getModelFamily(normalized) };
  }
  // Ordem crescente de custo (tabela 2026-12-01): Hydrogen ($1.50/$7.50) > Neon ($3/$15) > Carbon ($4/$20) > Sonnet 3P > Opus 3P
  const chain = [
    { family: 'gemini', model: 'gemini-4-hydrogen-high' },
    { family: 'gemini', model: 'gemini-4-neon-medium' },
    { family: 'gemini', model: 'gemini-4-carbon-low' },
    { family: 'claudeGpt', model: 'claude-sonnet-5-5-medium' },
    { family: 'claudeGpt', model: 'claude-opus-5-5-medium' }
  ];
  for (const tier of chain) {
    const q = liveQuota ? (liveQuota[tier.family] ?? 100) : 100;
    if (q > 5) return tier;
  }
  return { family: 'gemini', model: 'gemini-4-hydrogen-medium' };
}

function parseResetCooldownMs(text) {
  const defaultMs = 30 * 60 * 1000;
  if (!text) return defaultMs;
  const match = String(text).match(/resets?\s+in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i);
  if (!match || (!match[1] && !match[2] && !match[3])) return defaultMs;
  const hours = parseInt(match[1] || '0', 10) || 0;
  const mins = parseInt(match[2] || '0', 10) || 0;
  const secs = parseInt(match[3] || '0', 10) || 0;
  const totalSec = hours * 3600 + mins * 60 + secs;
  return totalSec > 0 ? (totalSec + 120) * 1000 : defaultMs;
}

function fetchLiveQuotaForProfile(acc, homeDir) {
  const now = Date.now();
  const cached = acc.liveQuota;
  if (cached && cached.data && (now - (cached.fetchedAt || 0)) < LIVE_QUOTA_TTL_MS) {
    return cached.data;
  }
  try {
    const stdout = execFileSync(AGY_BIN, ['--print', '/usage', '--output-format', 'json'], {
      env: { ...process.env, HOME: homeDir },
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).toString();
    const parsed = JSON.parse(stdout);
    const rawGroups = parsed?.command?.data?.groups || [];
    const summary = DEFAULT_LIVE_QUOTA();

    for (const g of rawGroups) {
      const gName = (g.name || '').toLowerCase();
      let key = 'gemini';
      if (gName.includes('claude') || gName.includes('gpt')) key = 'claudeGpt';

      for (const b of (g.buckets || [])) {
        const pct = Math.round((typeof b.remaining_fraction === 'number' ? b.remaining_fraction : 1) * 100);
        summary[key] = Math.min(summary[key], pct);
        if (b.reset_time && pct <= 10) {
          summary.resetTimes[key] = b.reset_time;
        }
      }
    }
    acc.liveQuota = { fetchedAt: now, data: summary };
    return summary;
  } catch {
    return (cached && cached.data) || DEFAULT_LIVE_QUOTA();
  }
}

function getAvailableAccounts(state) {
  ensureDirs();
  syncTokensFromShared();
  const files = fs.readdirSync(TOKENS_DIR).filter(f => f.endsWith('.json'));
  const list = [];
  const now = Date.now();
  const fiveHoursAgo = now - 5 * 3600 * 1000;

  for (const f of files) {
    const safeId = f.replace(/\.json$/, '');
    const raw = fs.readFileSync(path.join(TOKENS_DIR, f), 'utf8');
    let email = safeId;
    try {
      const j = JSON.parse(raw);
      if (j.id_token) {
        const p = JSON.parse(Buffer.from(j.id_token.split('.')[1], 'base64').toString());
        if (p.email) email = p.email;
      }
    } catch {}
    const homeDir = ensureProfile(safeId, email, raw);
    if (!state.accounts[safeId]) {
      state.accounts[safeId] = { email, activePids: [], history: [], cooldownUntil: 0, totalRuns: 0 };
    }
    const acc = state.accounts[safeId];
    acc.email = email;
    acc.activePids = (acc.activePids || []).filter(isPidAlive);
    acc.history = (acc.history || []).filter(h => h.ts > fiveHoursAgo);
    const tokens5h = acc.history.reduce((s, h) => s + (h.tokens || 0), 0);
    // Conta em cooldown não consulta /usage (até 10s por conta); fica fora da seleção.
    const liveQuota = (acc.cooldownUntil || 0) > now
      ? ((acc.liveQuota && acc.liveQuota.data) || { gemini: 0, claudeGpt: 0, resetTimes: {} })
      : fetchLiveQuotaForProfile(acc, homeDir);

    list.push({
      safeId,
      email,
      homeDir,
      tokenRaw: raw,
      activeCount: acc.activePids.length,
      tokens5h,
      cooldownUntil: acc.cooldownUntil || 0,
      totalRuns: acc.totalRuns || 0,
      liveQuota
    });
  }
  return list;
}

const ROUTING_PROFILES_FILE = process.env.KRAKEN_ROUTING_PROFILES_FILE || '/paperclip/agent-routing-profiles.json';
const FALLBACK_TIERS = ['hydrogen', 'neon', 'carbon', 'sonnet3p', 'opus3p'];

function readRoutingConfig() {
  try {
    return JSON.parse(fs.readFileSync(ROUTING_PROFILES_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function currentAgentEntry(cfg) {
  return (cfg && (cfg.agents || {})[process.env.PAPERCLIP_AGENT_ID || '']) || null;
}

function loadRoutingProfile() {
  const cfg = readRoutingConfig();
  if (!cfg) return { name: 'fallback', tiers: FALLBACK_TIERS };
  const agent = currentAgentEntry(cfg);
  const name = (agent && agent.profile) || cfg.default || 'light';
  const tiers = (cfg.profiles || {})[name];
  return { name, tiers: Array.isArray(tiers) && tiers.length ? tiers : FALLBACK_TIERS };
}

// --- Handoff para o gêmeo Claude -------------------------------------------
// Quando o pool Google esgota, a issue atual vai para um agente Claude (conta
// Anthropic) pela API do Paperclip: isso gera wakeup do gêmeo, activity log e
// um comentário com instruções, para que o gêmeo continue sem perguntar ao board.

function paperclipApiBase() {
  const raw = process.env.PAPERCLIP_API_URL;
  if (!raw) return null;
  return raw.replace(/\/+$/, '').replace(/\/api$/, '');
}

async function paperclipApi(method, apiPath, body) {
  const base = paperclipApiBase();
  const key = process.env.PAPERCLIP_API_KEY;
  if (!base || !key) throw new Error('PAPERCLIP_API_URL/PAPERCLIP_API_KEY ausentes no ambiente do run');
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  if (process.env.PAPERCLIP_RUN_ID) headers['X-Paperclip-Run-Id'] = process.env.PAPERCLIP_RUN_ID;
  const res = await fetch(base + '/api' + apiPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(method + ' ' + apiPath + ' -> HTTP ' + res.status + ': ' + text.slice(0, 300));
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

// Gêmeo: claudeTwin explícito do agente > roleTwins[papel] > roleTwins.default.
function resolveClaudeTwin(cfg, agentEntry, role) {
  if (agentEntry && agentEntry.claudeTwin) return agentEntry.claudeTwin;
  const roleTwins = (cfg && cfg.roleTwins) || {};
  return (role && roleTwins[role]) || roleTwins.default || null;
}

// Revisor enquanto o pool Google está fora: reviewerTwin > roleTwins.qa.
function resolveReviewerTwin(cfg) {
  if (!cfg) return null;
  return cfg.reviewerTwin || ((cfg.roleTwins || {}).qa) || null;
}

function nextPoolReleaseIso(state) {
  const now = Date.now();
  const times = Object.values((state && state.accounts) || {})
    .map(a => a.cooldownUntil || 0)
    .filter(t => t > now);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

function parseClaudeUsageResponse(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const values = [];
  let fiveHour = null;
  let sevenDay = null;
  if (usage.five_hour && typeof usage.five_hour.utilization === 'number' && Number.isFinite(usage.five_hour.utilization)) {
    fiveHour = Math.max(0, Math.min(100, Math.round(100 - usage.five_hour.utilization)));
    values.push(fiveHour);
  }
  if (usage.seven_day && typeof usage.seven_day.utilization === 'number' && Number.isFinite(usage.seven_day.utilization)) {
    sevenDay = Math.max(0, Math.min(100, Math.round(100 - usage.seven_day.utilization)));
    values.push(sevenDay);
  }
  if (values.length === 0) return null;
  return {
    remaining: Math.min(...values),
    fiveHour,
    sevenDay
  };
}

function readClaudeOAuthToken(credentialsFile = CLAUDE_CREDENTIALS_FILE) {
  try {
    if (!fs.existsSync(credentialsFile)) return null;
    const raw = JSON.parse(fs.readFileSync(credentialsFile, 'utf8'));
    const oauth = raw && raw.claudeAiOauth;
    if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken.trim()) return null;
    if (typeof oauth.expiresAt === 'number' && oauth.expiresAt > 0 && Date.now() >= oauth.expiresAt) {
      return null;
    }
    return oauth.accessToken.trim();
  } catch {
    return null;
  }
}

function fetchJsonUrl(urlStr, headers, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers,
      timeout: timeoutMs
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        } else {
          reject(new Error('HTTP ' + res.statusCode));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

async function fetchLiveClaudeQuota(state, options = {}) {
  const now = Date.now();
  const cached = state && state.claudeQuota;
  if (cached && typeof cached.remaining === 'number' && (now - (cached.fetchedAt || 0)) < CLAUDE_QUOTA_TTL_MS) {
    return cached;
  }
  const token = readClaudeOAuthToken(options.credentialsFile || CLAUDE_CREDENTIALS_FILE);
  if (!token) {
    return (cached && typeof cached.remaining === 'number') ? cached : null;
  }
  try {
    const usage = await fetchJsonUrl(options.usageUrl || CLAUDE_USAGE_URL, {
      Authorization: 'Bearer ' + token,
      'anthropic-beta': 'oauth-2025-04-20',
      Accept: 'application/json',
      'User-Agent': 'Paperclip-AgyWrapper/1.0'
    }, 8000);
    const parsed = parseClaudeUsageResponse(usage);
    if (!parsed) return (cached && typeof cached.remaining === 'number') ? cached : null;
    const entry = { fetchedAt: now, ...parsed };
    if (state) state.claudeQuota = entry;
    return entry;
  } catch {
    return (cached && typeof cached.remaining === 'number') ? cached : null;
  }
}

// Regra canônica dos 30%:
// - Google > 30%: mantém no Google
// - Google <= 30% && Claude >= 30%: handoff proativo para o gêmeo Claude
// - Google <= 30% && Claude < 30% (ou desconhecido): mantém no Google para preservar cota Claude
function shouldProactivelyHandoffToClaude({ bestGoogleQuota, claudeRemaining, threshold = PROACTIVE_HANDOFF_THRESHOLD }) {
  if (typeof bestGoogleQuota !== 'number' || !Number.isFinite(bestGoogleQuota)) return false;
  if (bestGoogleQuota > threshold) return false;
  if (typeof claudeRemaining !== 'number' || !Number.isFinite(claudeRemaining)) return false;
  return claudeRemaining >= threshold;
}

function buildHandoffComment({ fromName, fromRole, twinId, twinName, reviewerId, reviewerName, releaseIso, reason, googleQuota, claudeQuota }) {
  const release = releaseIso ? `Próxima liberação estimada de cota Google: ${releaseIso}.` : 'Sem previsão de liberação de cota Google.';
  const reviewLine = reviewerId && reviewerId === twinId
    ? '3. **Revisão/QA:** você é o revisor desta etapa. Conclua a revisão e registre o veredito aqui, sem redirecionar.'
    : reviewerId
      ? `3. **Revisão/QA:** quando houver PR ou entrega para revisar, atribua a revisão a **${reviewerName || reviewerId}** (\`${reviewerId}\`). Enquanto o pool Google estiver abaixo do limite, revisões vão para o gêmeo Claude de QA; não pergunte quem revisa.`
      : '3. **Revisão/QA:** siga o fluxo de revisão descrito na issue ou no seu AGENTS.md; não pergunte quem revisa.';
  const isProactive = reason === 'proactive_30pct';
  const heading = isProactive
    ? '## 🔁 Handoff automático (Regra 30%): Google <= 30% e Claude >= 30%'
    : '## 🔁 Handoff automático: pool Google esgotado';
  const summaryLine = isProactive
    ? `**${fromName || 'O agente anterior'}**${fromRole ? ` (${fromRole})` : ''} redirecionou esta issue proativamente pela regra dos 30%: melhor conta Google em **${googleQuota}%** (<= ${PROACTIVE_HANDOFF_THRESHOLD}%) e cota Claude em **${claudeQuota}%** (>= ${PROACTIVE_HANDOFF_THRESHOLD}%).`
    : `**${fromName || 'O agente anterior'}**${fromRole ? ` (${fromRole})` : ''} não conseguiu executar esta issue: todas as contas do pool Antigravity/Google estão sem cota ou em cooldown. ${release}`;
  return [
    heading,
    '',
    summaryLine,
    `A issue foi reatribuída a você (**${twinName || twinId}**, gêmeo Claude) para que o trabalho não pare.`,
    '',
    '**Instruções (não peça confirmação ao board para nada abaixo):**',
    '1. **Assuma e continue de onde parou.** A descrição, os documentos e os comentários desta issue são a especificação. Não refaça trabalho já entregue.',
    '2. **Esta reatribuição já é a autorização para executar.** Não pergunte "devo começar?" nem "posso seguir?". Só escale para humano se a issue exigir aprovação explícita (approval gate) ou se houver ambiguidade real de requisito que a issue não resolve; nesse caso, explique a dúvida concreta.',
    reviewLine,
    '4. **Conclua normalmente:** siga a Definition of Done (status, comentário final, PR). Não devolva a issue ao agente Google quando a cota voltar.',
    '5. **Economize cota Anthropic:** se não houver trabalho acionável, encerre o run em vez de repetir perguntas.'
  ].join('\n');
}

async function fetchAgentName(id) {
  try {
    const a = await paperclipApi('GET', '/agents/' + encodeURIComponent(id));
    return (a && a.name) || null;
  } catch {
    return null;
  }
}

async function handoffToClaudeTwin(state, meta = {}) {
  const taskId = process.env.PAPERCLIP_TASK_ID;
  if (!taskId) {
    process.stderr.write('[agy-pool] Handoff ignorado: run sem PAPERCLIP_TASK_ID (sem issue para reatribuir).\n');
    return false;
  }
  const cfg = readRoutingConfig();
  const agentEntry = currentAgentEntry(cfg);
  try {
    let me = null;
    try { me = await paperclipApi('GET', '/agents/me'); } catch {}
    const role = (me && me.role) || (agentEntry && agentEntry.role) || null;
    const twinId = resolveClaudeTwin(cfg, agentEntry, role);
    if (!twinId) {
      process.stderr.write('[agy-pool] Handoff ignorado: nenhum gêmeo Claude configurado para este agente (claudeTwin/roleTwins em ' + ROUTING_PROFILES_FILE + ').\n');
      return false;
    }
    if (twinId === process.env.PAPERCLIP_AGENT_ID) return false;
    const reviewerId = resolveReviewerTwin(cfg);
    const [twinName, reviewerName] = await Promise.all([
      fetchAgentName(twinId),
      reviewerId ? fetchAgentName(reviewerId) : Promise.resolve(null)
    ]);
    const comment = buildHandoffComment({
      fromName: (me && me.name) || (agentEntry && agentEntry.name),
      fromRole: role,
      twinId,
      twinName,
      reviewerId,
      reviewerName,
      releaseIso: nextPoolReleaseIso(state),
      reason: meta.reason,
      googleQuota: meta.googleQuota,
      claudeQuota: meta.claudeQuota
    });
    await paperclipApi('PATCH', '/issues/' + encodeURIComponent(taskId), {
      assigneeAgentId: twinId,
      status: 'todo',
      comment
    });
    const label = meta.reason === 'proactive_30pct'
      ? `Regra 30% (Google ${meta.googleQuota}% <= ${PROACTIVE_HANDOFF_THRESHOLD}%, Claude ${meta.claudeQuota}% >= ${PROACTIVE_HANDOFF_THRESHOLD}%)`
      : 'Pool Google esgotado';
    process.stderr.write(`[agy-pool] ${label}: issue ${taskId} reatribuída via API ao gêmeo Claude ${twinName || twinId}.\n`);
    return true;
  } catch (e) {
    process.stderr.write('[agy-pool] Handoff para gêmeo Claude falhou: ' + e.message + '\n');
    return false;
  }
}

function selectBestAccount(state, resumeConvId, excludeIds = new Set(), requestedModel = 'gemini') {
  const all = getAvailableAccounts(state).filter(a => !excludeIds.has(a.safeId));
  if (all.length === 0) return null;

  // Conta em cooldown (429/ResourceExhausted recente) nunca é reescolhida: se todas
  // estiverem em cooldown, o pool está esgotado e o chamador faz handoff ao gêmeo.
  const now = Date.now();
  const eligibleAccounts = all.filter(a => (a.cooldownUntil || 0) <= now);
  if (eligibleAccounts.length === 0) return null;

  // 1. Conta forçada explicitamente via variável de ambiente AGY_ACCOUNT
  if (process.env.AGY_ACCOUNT) {
    const forced = eligibleAccounts.find(a => a.email.includes(process.env.AGY_ACCOUNT) || a.safeId.includes(process.env.AGY_ACCOUNT));
    if (forced) {
      const resolved = resolveConcreteModel(requestedModel, forced.liveQuota);
      forced.effectiveModel = resolved.model;
      forced.effectiveFamily = resolved.family;
      return forced;
    }
  }

  // 2. Continuidade de sessão / conversa existente
  if (resumeConvId && state.conversations[resumeConvId]) {
    const ownerId = state.conversations[resumeConvId];
    const owner = eligibleAccounts.find(a => a.safeId === ownerId);
    if (owner && owner.activeCount === 0) {
      const resolved = resolveConcreteModel(requestedModel, owner.liveQuota);
      const q = owner.liveQuota ? (owner.liveQuota[resolved.family] ?? 100) : 100;
      if (q > 5) {
        owner.effectiveModel = resolved.model;
        owner.effectiveFamily = resolved.family;
        return owner;
      }
    }
  }

  // 3. Catálogo de tiers ordenável por perfil (custo vs. inteligência, modelos reais do agy CLI)
  const normalizedRequested = normalizeModelId(requestedModel);
  const tierCatalog = {
    hydrogen: { family: "gemini", model: (normalizedRequested && normalizedRequested.includes("hydrogen")) ? normalizedRequested : "gemini-4-hydrogen-high", label: "Hydrogen" },
    neon: { family: "gemini", model: (normalizedRequested && normalizedRequested.includes("neon")) ? normalizedRequested : "gemini-4-neon-medium", label: "Neon" },
    carbon: { family: "gemini", model: (normalizedRequested && normalizedRequested.includes("carbon")) ? normalizedRequested : "gemini-4-carbon-low", label: "Carbon Low" },
    // Aliases retrocompatíveis para perfis legados que ainda listem argon/flash
    argon: { family: "gemini", model: (normalizedRequested && normalizedRequested.includes("carbon")) ? normalizedRequested : "gemini-4-carbon-low", label: "Carbon Low (alias argon)" },
    flash: { family: "gemini", model: "gemini-4-hydrogen-medium", label: "Hydrogen Medium (alias flash)" },
    sonnet3p: { family: "claudeGpt", model: "claude-sonnet-5-5-medium", label: "Sonnet 3P" },
    opus3p: { family: "claudeGpt", model: "claude-opus-5-5-medium", label: "Opus 3P" }
  };
  const routingProfile = loadRoutingProfile();
  let searchChain = routingProfile.tiers.map(t => tierCatalog[t]).filter(Boolean);
  process.stderr.write(`[agy-pool] Routing profile: ${routingProfile.name} (${routingProfile.tiers.join(' > ')})\n`);

  // 4. Avalia cada tier na ordem do perfil ativo com cota saudável (> 30%)
  for (const tier of searchChain) {
    const candidates = eligibleAccounts
      .map(acc => ({
        acc,
        quota: acc.liveQuota ? (acc.liveQuota[tier.family] ?? 100) : 100
      }))
      .filter(item => item.quota > PROACTIVE_HANDOFF_THRESHOLD);

    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        if (b.quota !== a.quota) return b.quota - a.quota;
        if (a.acc.activeCount !== b.acc.activeCount) return a.acc.activeCount - b.acc.activeCount;
        if (Math.abs(a.acc.tokens5h - b.acc.tokens5h) > 50000) return a.acc.tokens5h - b.acc.tokens5h;
        return a.acc.totalRuns - b.acc.totalRuns;
      });

      const winnerItem = candidates[0];
      const winner = winnerItem.acc;
      winner.effectiveModel = tier.model;
      winner.effectiveFamily = tier.family;

      if (tier.model !== requestedModel) {
        process.stderr.write(`[agy-pool] Cascade router (${routingProfile.tiers.join(' > ')}): ${requestedModel} sem cota (>30%), selecionado ${tier.model} (${tier.label}) na conta ${winner.email} com maior cota restante (${winnerItem.quota}%)
`);
      } else {
        process.stderr.write(`[agy-pool] Dynamic router: selecionada conta ${winner.email} para ${tier.model} (${tier.label}) com maior cota restante (${winnerItem.quota}%)
`);
      }
      return winner;
    }
  }

  // 4.1 Segunda passagem com tolerância emergencial (> 5%) se nenhuma conta Google estiver > 30%
  for (const tier of searchChain) {
    const candidates = eligibleAccounts
      .map(acc => ({
        acc,
        quota: acc.liveQuota ? (acc.liveQuota[tier.family] ?? 100) : 100
      }))
      .filter(item => item.quota > 5);

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.quota - a.quota);
      const winnerItem = candidates[0];
      const winner = winnerItem.acc;
      winner.effectiveModel = tier.model;
      winner.effectiveFamily = tier.family;
      winner.belowHealthyThreshold = true;
      winner.bestGoogleQuota = winnerItem.quota;
      process.stderr.write(`[agy-pool] Warning: Nenhuma conta Google com > ${PROACTIVE_HANDOFF_THRESHOLD}%. Melhor residual: ${tier.model} na conta ${winner.email} com ${winnerItem.quota}%.\n`);
      return winner;
    }
  }

  // 5. Nenhuma conta Google com cota utilizável (> 5%) em nenhum tier do perfil:
  // não força conta Google esgotada; o chamador faz handoff ao gêmeo Claude.
  process.stderr.write('[agy-pool] Nenhuma conta Google com cota utilizável (> 5%) nos tiers ' + routingProfile.tiers.join(' > ') + '.\n');
  return null;
}

async function waitForLocalSlotIfNeeded() {
  const startedWait = Date.now();
  let lastLog = 0;
  while (true) {
    const state = loadState();
    state.localActivePids = (state.localActivePids || []).filter(isPidAlive);
    if (state.localActivePids.length < MAX_LOCAL_GABISA) {
      state.localActivePids.push(process.pid);
      saveState(state);
      return;
    }
    const waited = Date.now() - startedWait;
    if (waited - lastLog >= 60000 || lastLog === 0) {
      lastLog = waited || 1;
      process.stderr.write('[agy-pool] Waiting for local slot (' + state.localActivePids.length + '/' + MAX_LOCAL_GABISA + ' busy: ' + state.localActivePids.join(',') + ') for ' + Math.round(waited / 1000) + 's\n');
    }
    if (waited > SLOT_WAIT_MAX_MS) {
      process.stderr.write('[agy-pool] ERROR: no local slot freed after ' + Math.round(waited / 1000) + 's. Busy PIDs: ' + state.localActivePids.join(',') + '. Aborting run.\n');
      process.exit(4);
    }
    if (REMOTE_ENABLED) {
      sendWakeOnLan(WOL_MAC);
      if (await checkRemoteWorker(1000)) return;
    }
    await new Promise(r => setTimeout(r, 3000));
  }
}

const rawArgs = process.argv.slice(2);
const baseAgyArgs = ['--dangerously-skip-permissions'];
let promptVal = null;
let resumeSid = null;
let requestedModel = 'gemini';

for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === '--approval-mode') {
    i++;
  } else if (a.startsWith('--approval-mode=')) {
    // skip
  } else if (a === '--sandbox' || a.startsWith('--sandbox=')) {
    // skip
  } else if (a === '-acp' || a === '--acp') {
    // skip acp flag from paperclip
  } else if (a === '--model') {
    const m = rawArgs[++i];
    if (m && m !== 'auto') {
      requestedModel = m;
    }
  } else if (a.startsWith('--model=')) {
    const m = a.slice('--model='.length);
    if (m && m !== 'auto') {
      requestedModel = m;
    }
  } else if (a === '--resume' || a === '-r' || a === '--conversation') {
    resumeSid = rawArgs[++i];
  } else if (a.startsWith('--conversation=')) {
    resumeSid = a.slice('--conversation='.length);
  } else if (a === '--prompt' || a === '-p') {
    promptVal = rawArgs[++i] || '';
  } else if (a.startsWith('--prompt=')) {
    promptVal = a.slice('--prompt='.length);
  } else {
    baseAgyArgs.push(a);
  }
}

async function runWithFailover() {
  const triedAccounts = new Set();

  while (true) {
    const state = loadState();
    const chosen = selectBestAccount(state, resumeSid, triedAccounts, requestedModel);
    if (!chosen) {
      process.stderr.write('[agy-pool] All accounts in pool are currently exhausted!\n');
      saveState(state); // persiste a cota consultada para o próximo run não repetir /usage
      await finishWithHandoff(state);
    }

    // Regra dos 30%: se nenhuma conta Google passou da faixa saudável (> 30%),
    // consulta a cota real do Claude e faz handoff proativo apenas se Claude >= 30%.
    if (chosen.belowHealthyThreshold && triedAccounts.size === 0) {
      const claudeQuota = await fetchLiveClaudeQuota(state);
      const claudeRemaining = claudeQuota ? claudeQuota.remaining : null;
      saveState(state);
      if (shouldProactivelyHandoffToClaude({
        bestGoogleQuota: chosen.bestGoogleQuota,
        claudeRemaining,
        threshold: PROACTIVE_HANDOFF_THRESHOLD
      })) {
        process.stderr.write(`[agy-pool] Regra 30%: Google <= ${PROACTIVE_HANDOFF_THRESHOLD}% (${chosen.bestGoogleQuota}%) e Claude >= ${PROACTIVE_HANDOFF_THRESHOLD}% (${claudeRemaining}%). Acionando handoff proativo ao gêmeo Claude...\n`);
        const handedOff = await handoffToClaudeTwin(state, {
          reason: 'proactive_30pct',
          googleQuota: chosen.bestGoogleQuota,
          claudeQuota: claudeRemaining
        });
        if (handedOff) {
          process.stdout.write(JSON.stringify({
            type: 'result',
            status: 'success',
            is_error: false,
            result: `Regra 30%: Google (${chosen.bestGoogleQuota}%) <= ${PROACTIVE_HANDOFF_THRESHOLD}% e Claude (${claudeRemaining}%) >= ${PROACTIVE_HANDOFF_THRESHOLD}%. Issue entregue ao gêmeo Claude.`,
            response: `Regra 30%: Google (${chosen.bestGoogleQuota}%) <= ${PROACTIVE_HANDOFF_THRESHOLD}% e Claude (${claudeRemaining}%) >= ${PROACTIVE_HANDOFF_THRESHOLD}%. Issue entregue ao gêmeo Claude.`,
            usage: {}
          }) + '\n');
          process.exit(0);
        }
        process.stderr.write('[agy-pool] Handoff proativo indisponível (sem gêmeo/task); continuando no residual Google.\n');
      } else {
        process.stderr.write(`[agy-pool] Regra 30%: Google <= ${PROACTIVE_HANDOFF_THRESHOLD}% (${chosen.bestGoogleQuota}%), mas Claude < ${PROACTIVE_HANDOFF_THRESHOLD}% (${claudeRemaining ?? 'N/A'}%). Mantendo no Google para preservar cota Claude.\n`);
      }
    }

    triedAccounts.add(chosen.safeId);

    if (state.accounts[chosen.safeId]) {
      state.accounts[chosen.safeId].activePids.push(process.pid);
      state.accounts[chosen.safeId].totalRuns = (state.accounts[chosen.safeId].totalRuns || 0) + 1;
      saveState(state);
    }

    const runArgs = [...baseAgyArgs];
    if (chosen.effectiveModel) {
      runArgs.push('--model', chosen.effectiveModel);
    }
    if (resumeSid && state.conversations[resumeSid] === chosen.safeId) {
      runArgs.push('--conversation', resumeSid);
    }
    if (promptVal !== null) {
      runArgs.push('--prompt=' + promptVal);
    }

    const isRemoteUp = REMOTE_ENABLED ? await checkRemoteWorker(600) : false;
    if (!isRemoteUp) {
      if (REMOTE_ENABLED) sendWakeOnLan(WOL_MAC);
      await waitForLocalSlotIfNeeded();
    }

    const family = chosen.effectiveFamily || getModelFamily(requestedModel);
    const livePct = chosen.liveQuota ? (chosen.liveQuota[family] ?? 'N/A') : 'N/A';
    process.stderr.write('[agy-pool] Dynamic router selected account: ' + chosen.email + ' (Live ' + family + ' Quota: ' + livePct + '%, 5h tokens: ' + (chosen.tokens5h || 0) + ', active: ' + (chosen.activeCount || 0) + ', node: ' + (isRemoteUp ? 'PC-32GB' : 'gabisa') + ')\n');

    const outcome = await new Promise((resolve) => {
      let quotaErrorDetected = false;
      let quotaErrorText = '';
      let rawStderr = '';
      let totalTokensUsed = 0;
      let detectedConvId = null;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) {
          process.stdout.write(line + '\n');
          return;
        }
        try {
          const obj = JSON.parse(trimmed);
          if (obj.event === 'init') {
            detectedConvId = obj.conversation_id;
            process.stdout.write(JSON.stringify({
              type: 'system',
              subtype: 'init',
              session_id: obj.conversation_id,
              model: 'agy (' + chosen.email + ')'
            }) + '\n');
          } else if (obj.event === 'session_start' && obj.session_start) {
            const s = obj.session_start;
            detectedConvId = s.conversation_id;
            process.stdout.write(JSON.stringify({
              type: 'system',
              subtype: 'init',
              session_id: s.conversation_id,
              model: (s.model || 'agy') + ' (' + chosen.email + ')'
            }) + '\n');
          } else if (obj.event === 'step_update' && obj.step_update) {
            const u = obj.step_update;
            if (u.usage && u.usage.total_tokens) {
              totalTokensUsed = Math.max(totalTokensUsed, u.usage.total_tokens);
            }
            if (u.step_type === 'agent_response' && u.text_delta) {
              process.stdout.write(JSON.stringify({
                type: 'assistant',
                message: { role: 'assistant', content: [{ type: 'text', text: u.text_delta }] }
              }) + '\n');
            } else if (u.thinking_delta) {
              process.stdout.write(JSON.stringify({
                type: 'thinking',
                text: u.thinking_delta
              }) + '\n');
            } else {
              process.stdout.write(JSON.stringify({
                type: 'system',
                subtype: u.step_type ? (u.step_type + ':' + (u.state || '')) : 'step_update'
              }) + '\n');
            }
          } else if (obj.event === 'result' && obj.result) {
            const r = obj.result;
            if (r.conversation_id) detectedConvId = r.conversation_id;
            if (r.usage && r.usage.total_tokens) {
              totalTokensUsed = Math.max(totalTokensUsed, r.usage.total_tokens);
            }
            const errText = JSON.stringify(r);
            if (r.status !== 'SUCCESS' && /quota|429|ResourceExhausted|rate.?limit|exhausted/i.test(errText)) {
              quotaErrorDetected = true;
              quotaErrorText += ' ' + errText;
            }
            if (!quotaErrorDetected) {
              const isErr = r.status && r.status !== 'SUCCESS';
              process.stdout.write(JSON.stringify({
                type: 'result',
                status: isErr ? 'error' : 'success',
                is_error: !!isErr,
                session_id: r.conversation_id,
                response: r.response || '',
                result: r.response || '',
                usage: r.usage || {}
              }) + '\n');
            }
          } else {
            process.stdout.write(line + '\n');
          }
        } catch {
          process.stdout.write(line + '\n');
        }
      };

      const child = spawn(AGY_BIN, runArgs, {
        env: {
          ...process.env,
          HOME: chosen.homeDir,
          CRG_HOME: '/workspace/.code-review-graph',
          PATH: '/workspace/.local/bin:/paperclip/.local/bin:' + (process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'),
          PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
          BROWSERLESS_URL: 'http://192.168.31.5:9222?token=kraken_cdp_secret',
          BROWSERLESS_WS_ENDPOINT: 'ws://192.168.31.5:9222?token=kraken_cdp_secret'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });

      child.stderr.on('data', (d) => {
        const s = d.toString();
        rawStderr += s;
        if (/quota|429|ResourceExhausted|rate.?limit|exhausted/i.test(s)) {
          quotaErrorDetected = true;
        }
        process.stderr.write(d);
      });

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', handleLine);

      child.on('exit', (code, signal) => {
        resolve({ code, signal, quotaErrorDetected, rawStderr, quotaErrorText, totalTokensUsed, detectedConvId });
      });
    });

    const postState = loadState();
    postState.localActivePids = (postState.localActivePids || []).filter(p => p !== process.pid && isPidAlive(p));
    if (postState.accounts[chosen.safeId]) {
      const acc = postState.accounts[chosen.safeId];
      acc.activePids = (acc.activePids || []).filter(p => p !== process.pid && isPidAlive(p));
      if (outcome.totalTokensUsed > 0) {
        acc.history = acc.history || [];
        acc.history.push({ ts: Date.now(), tokens: outcome.totalTokensUsed });
      }
      if (outcome.quotaErrorDetected) {
        const cooldownMs = parseResetCooldownMs((outcome.rawStderr || '') + '\n' + (outcome.quotaErrorText || ''));
        acc.cooldownUntil = Date.now() + cooldownMs;
        acc.liveQuota = null; // força nova leitura de /usage quando o cooldown acabar
        process.stderr.write('[agy-pool] Account ' + chosen.email + ' hit quota limit! Placing in ' + Math.round(cooldownMs / 60000) + 'm cooldown and failing over...\n');
      }
    }
    if (outcome.detectedConvId && !outcome.quotaErrorDetected) {
      postState.conversations[outcome.detectedConvId] = chosen.safeId;
    }
    const nowTs = Date.now();
    const remainingAccounts = outcome.quotaErrorDetected
      ? getAvailableAccounts(postState).filter(a => !triedAccounts.has(a.safeId) && (a.cooldownUntil || 0) <= nowTs)
      : [];
    saveState(postState);

    if (outcome.quotaErrorDetected && remainingAccounts.length > 0) {
      continue;
    }
    if (outcome.quotaErrorDetected) {
      await finishWithHandoff(postState);
    }

    if (outcome.signal) process.kill(process.pid, outcome.signal);
    else process.exit(outcome.code ?? 0);
  }
}

// Pool esgotado: entrega a issue ao gêmeo Claude. Com handoff feito, o run do
// agente Google termina limpo (a issue já é do gêmeo); sem gêmeo, sai com 3.
async function finishWithHandoff(state) {
  const handedOff = await handoffToClaudeTwin(state);
  if (handedOff) {
    process.stdout.write(JSON.stringify({
      type: 'result',
      status: 'success',
      is_error: false,
      result: 'Pool Google esgotado: issue entregue ao gêmeo Claude via API do Paperclip.',
      response: 'Pool Google esgotado: issue entregue ao gêmeo Claude via API do Paperclip.',
      usage: {}
    }) + '\n');
    process.exit(0);
  }
  process.stderr.write('[agy-pool] Pool Google esgotado e sem handoff possível. Pausing execution.\n');
  process.exit(3);
}

if (require.main === module) {
  runWithFailover().catch((e) => {
    process.stderr.write('[agy-pool] Fatal: ' + (e && e.stack ? e.stack : e) + '\n');
    process.exit(1);
  });
}

module.exports = {
  parseClaudeUsageResponse,
  shouldProactivelyHandoffToClaude,
  normalizeModelId,
  getModelFamily,
  resolveConcreteModel,
  PROACTIVE_HANDOFF_THRESHOLD
};
