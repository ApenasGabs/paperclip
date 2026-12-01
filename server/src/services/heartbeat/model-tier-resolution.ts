import {
  MODEL_TIERS, classifyModels, parseModelTierOverrides, resolveModelForTier,
  type CatalogModel, type ModelTier, type ResolvedTierModel,
} from "@paperclipai/shared";

/**
 * Resolves an agent's `adapterConfig.modelTier` to a concrete model at run
 * start. Agents that only set `model` are untouched. Models that fail with a
 * 404/retired/quota signal are excluded for a cooldown so the next run
 * re-resolves within the same tier first, then an adjacent one.
 */

export const MODEL_UNAVAILABLE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const MODEL_QUOTA_DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;

type AdapterModelOption = { id: string; label: string };

export interface ModelTierRunEvent {
  eventType: "lifecycle";
  stream: "system";
  level: "info" | "warn";
  message: string;
  payload: Record<string, unknown>;
}

export interface ModelTierResolutionOutcome {
  /** Concrete model to run with; null keeps the configured `model`. */
  model: string | null;
  resolution: ResolvedTierModel | null;
  event: ModelTierRunEvent;
}

export interface ModelTierFailureSignal {
  errorCode?: string | null;
  errorFamily?: string | null;
  errorMessage?: string | null;
  retryNotBefore?: string | null;
}

export function readAgentModelTier(config: Record<string, unknown>): ModelTier | null {
  const value = config.modelTier;
  return typeof value === "string" && (MODEL_TIERS as readonly string[]).includes(value)
    ? value as ModelTier
    : null;
}

/** Adapter model lists only carry id/label; treat each as a stable text model. */
export function adapterModelsToCatalog(adapterType: string, models: AdapterModelOption[]): CatalogModel[] {
  return models.map((model) => ({
    id: model.id,
    displayName: model.label || model.id,
    provider: adapterType,
    inputTokenLimit: null,
    outputTokenLimit: null,
    supportsThinking: false,
    supportedMethods: ["generateContent"],
    stage: "stable",
    deprecated: false,
    discoveredAt: new Date(0).toISOString(),
    pricing: null,
  }));
}

/** Per-process exclusions keyed by company and adapter; entries expire. */
export function createModelExclusionStore(now: () => number = Date.now) {
  const entries = new Map<string, Map<string, number>>();
  const scopeKey = (companyId: string, adapterType: string) => `${companyId}:${adapterType}`;
  return {
    now,
    exclude(companyId: string, adapterType: string, modelId: string, untilMs: number) {
      const key = scopeKey(companyId, adapterType);
      const scope = entries.get(key) ?? new Map<string, number>();
      scope.set(modelId, Math.max(untilMs, scope.get(modelId) ?? 0));
      entries.set(key, scope);
    },
    list(companyId: string, adapterType: string): string[] {
      const scope = entries.get(scopeKey(companyId, adapterType));
      if (!scope) return [];
      const current = now();
      for (const [modelId, untilMs] of scope) if (untilMs <= current) scope.delete(modelId);
      return [...scope.keys()];
    },
  };
}

export type ModelExclusionStore = ReturnType<typeof createModelExclusionStore>;

const defaultExclusions = createModelExclusionStore();

const MODEL_UNAVAILABLE_PATTERN =
  /(?:model_not_found|model[^\n]{0,120}(?:\b404\b|not found|does not exist|is not supported|retired|deprecated|decommissioned|no longer (?:available|supported)))/i;
const QUOTA_PATTERN = /(?:quota|resource_exhausted)/i;

/** Classifies an adapter failure as a reason to stop using its model. */
export function classifyModelFailure(signal: ModelTierFailureSignal): "unavailable" | "quota" | null {
  if (signal.errorCode === "model_not_found") return "unavailable";
  if (signal.errorFamily === "provider_quota" || signal.errorCode === "provider_quota") return "quota";
  const message = signal.errorMessage ?? "";
  if (MODEL_UNAVAILABLE_PATTERN.test(message)) return "unavailable";
  if (QUOTA_PATTERN.test(message)) return "quota";
  return null;
}

function resolveTier(input: {
  tier: ModelTier;
  adapterType: string;
  models: AdapterModelOption[];
  excludeModelIds: string[];
  overridesRaw: string | undefined;
}) {
  const catalog = adapterModelsToCatalog(input.adapterType, input.models);
  const classifications = classifyModels(catalog, parseModelTierOverrides(input.overridesRaw));
  return resolveModelForTier(input.tier, catalog, classifications, { excludeModelIds: input.excludeModelIds });
}

/** Run-start resolution. Returns null when the agent has no `modelTier`. */
export async function resolveRunModelTier(input: {
  companyId: string;
  adapterType: string;
  config: Record<string, unknown>;
  listModels: (adapterType: string) => Promise<AdapterModelOption[]>;
  exclusions?: ModelExclusionStore;
  overridesRaw?: string;
}): Promise<ModelTierResolutionOutcome | null> {
  const tier = readAgentModelTier(input.config);
  if (!tier) return null;
  const exclusions = input.exclusions ?? defaultExclusions;
  const excludeModelIds = exclusions.list(input.companyId, input.adapterType);
  const configuredModel = typeof input.config.model === "string" && input.config.model.trim()
    ? input.config.model.trim()
    : null;
  let models: AdapterModelOption[] = [];
  let listError: string | null = null;
  try {
    models = await input.listModels(input.adapterType);
  } catch (error) {
    listError = error instanceof Error ? error.message : String(error);
  }
  const resolution = models.length > 0
    ? resolveTier({ tier, adapterType: input.adapterType, models, excludeModelIds, overridesRaw: input.overridesRaw ?? process.env.PAPERCLIP_MODEL_TIERS })
    : null;
  if (!resolution) {
    const why = listError
      ? `model catalog unavailable (${listError})`
      : models.length === 0 ? "adapter reported no models" : `no classified ${tier} model available`;
    return {
      model: null,
      resolution: null,
      event: {
        eventType: "lifecycle", stream: "system", level: "warn",
        message: `modelTier ${tier}: ${why}; keeping configured model ${configuredModel ?? "(adapter default)"}`,
        payload: { modelTier: tier, model: configuredModel, excludedModelIds: excludeModelIds, reason: why },
      },
    };
  }
  const excludedNote = excludeModelIds.length > 0 ? ` (excluded: ${excludeModelIds.join(", ")})` : "";
  return {
    model: resolution.modelId,
    resolution,
    event: {
      eventType: "lifecycle", stream: "system", level: resolution.fallback ? "warn" : "info",
      message: `modelTier ${tier} resolved to ${resolution.modelId}: ${resolution.reason}${excludedNote}`,
      payload: { modelTier: tier, model: resolution.modelId, resolvedTier: resolution.resolvedTier,
        fallback: resolution.fallback, reason: resolution.reason, excludedModelIds: excludeModelIds },
    },
  };
}

/**
 * After a tiered run fails because its model is gone or out of quota, exclude
 * that model and re-resolve so the warning names the replacement the next run
 * will use. Returns null for non-tier agents or unrelated failures.
 */
export async function handleModelTierFailure(input: {
  companyId: string;
  adapterType: string;
  config: Record<string, unknown>;
  failure: ModelTierFailureSignal;
  listModels: (adapterType: string) => Promise<AdapterModelOption[]>;
  exclusions?: ModelExclusionStore;
  overridesRaw?: string;
}): Promise<ModelTierRunEvent | null> {
  const tier = readAgentModelTier(input.config);
  const failedModel = typeof input.config.model === "string" ? input.config.model.trim() : "";
  if (!tier || !failedModel) return null;
  const kind = classifyModelFailure(input.failure);
  if (!kind) return null;
  const exclusions = input.exclusions ?? defaultExclusions;
  const now = exclusions.now();
  const retryAt = input.failure.retryNotBefore ? Date.parse(input.failure.retryNotBefore) : NaN;
  const untilMs = kind === "quota"
    ? (Number.isFinite(retryAt) && retryAt > now ? retryAt : now + MODEL_QUOTA_DEFAULT_COOLDOWN_MS)
    : now + MODEL_UNAVAILABLE_COOLDOWN_MS;
  exclusions.exclude(input.companyId, input.adapterType, failedModel, untilMs);
  const excludeModelIds = exclusions.list(input.companyId, input.adapterType);
  let replacement: ResolvedTierModel | null = null;
  try {
    const models = await input.listModels(input.adapterType);
    replacement = resolveTier({ tier, adapterType: input.adapterType, models, excludeModelIds,
      overridesRaw: input.overridesRaw ?? process.env.PAPERCLIP_MODEL_TIERS });
  } catch {
    replacement = null;
  }
  const label = kind === "quota" ? "is out of quota" : "is unavailable (404/retired)";
  return {
    eventType: "lifecycle", stream: "system", level: "warn",
    message: replacement
      ? `Model ${failedModel} ${label}; excluded until ${new Date(untilMs).toISOString()}. modelTier ${tier} will use ${replacement.modelId} next: ${replacement.reason}`
      : `Model ${failedModel} ${label}; excluded until ${new Date(untilMs).toISOString()}. No other model available for modelTier ${tier}`,
    payload: { modelTier: tier, failedModel, failureKind: kind, excludedUntil: new Date(untilMs).toISOString(),
      excludedModelIds: excludeModelIds, nextModel: replacement?.modelId ?? null,
      nextResolvedTier: replacement?.resolvedTier ?? null, fallback: replacement?.fallback ?? null },
  };
}
