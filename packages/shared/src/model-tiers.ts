/**
 * Provider-agnostic model catalog records and name-independent tier
 * classification. Model names are not a reliable capability signal (e.g. the
 * Gemini 4 generation uses element names instead of Pro/Flash/Lite), so tiers
 * are derived from manual overrides, relative price, and capabilities first,
 * with name heuristics only as a low-confidence last resort.
 */

export const MODEL_TIERS = ["deep", "standard", "fast"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export type ModelClassificationTier = ModelTier | "unclassified";

export type ModelStage = "stable" | "preview" | "experimental";

export interface ModelPricing {
  /** USD per million input tokens. */
  inputPerMTok: number;
  /** USD per million output tokens. */
  outputPerMTok: number;
}

export interface CatalogModel {
  id: string;
  displayName: string;
  provider: string;
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
  supportsThinking: boolean;
  /** Provider generation methods, e.g. Gemini `supportedGenerationMethods`. */
  supportedMethods: string[];
  /** Output modalities when the provider reports them (e.g. ["text"], ["audio"]). */
  outputModalities?: string[];
  stage: ModelStage;
  deprecated: boolean;
  discoveredAt: string;
  pricing?: ModelPricing | null;
}

export type ModelTierSignal = "override" | "price" | "capability" | "name";

export interface ModelClassification {
  modelId: string;
  provider: string;
  tier: ModelClassificationTier;
  /** Signal that decided the tier; null when unclassified. */
  decidedBy: ModelTierSignal | null;
  /** Human-readable audit trail of the signals considered. */
  reasons: string[];
}

export type ModelTierOverrides = Record<string, ModelTier>;

const TEXT_GENERATION_METHODS = new Set([
  "generatecontent",
  "streamgeneratecontent",
  "chat",
  "completions",
  "messages",
  "responses",
]);

/**
 * True when the model can drive a coding agent: it must expose a text
 * generation method and, when modalities are reported, produce text. Embedding,
 * TTS, image, and AQA models are excluded by capability, never by name.
 */
export function isAgentCapableModel(model: CatalogModel): boolean {
  const generatesText = model.supportedMethods.some((method) =>
    TEXT_GENERATION_METHODS.has(method.toLowerCase()),
  );
  if (!generatesText) return false;
  if (model.outputModalities && model.outputModalities.length > 0) {
    return model.outputModalities.some((modality) => modality.toLowerCase() === "text");
  }
  return true;
}

function isModelTier(value: unknown): value is ModelTier {
  return typeof value === "string" && (MODEL_TIERS as readonly string[]).includes(value);
}

/**
 * Parses manual tier overrides, as used by `PAPERCLIP_MODEL_TIERS`. Accepts a
 * JSON object (`{"gemini-4-argon":"deep"}`) or a comma-separated list
 * (`gemini-4-argon=deep,gemini-4-hydrogen=fast`). Invalid entries are ignored.
 */
export function parseModelTierOverrides(raw: string | null | undefined): ModelTierOverrides {
  const overrides: ModelTierOverrides = {};
  const text = raw?.trim();
  if (!text) return overrides;
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [id, tier] of Object.entries(parsed)) {
          if (id.trim() && isModelTier(tier)) overrides[id.trim()] = tier;
        }
      }
    } catch {
      // Malformed JSON yields no overrides rather than failing the run.
    }
    return overrides;
  }
  for (const entry of text.split(",")) {
    const [id, tier] = entry.split("=").map((part) => part?.trim());
    if (id && isModelTier(tier)) overrides[id] = tier;
  }
  return overrides;
}

/** Output tokens dominate agent workloads, so they weigh more than input. */
function blendedPrice(pricing: ModelPricing): number {
  return (pricing.inputPerMTok + 3 * pricing.outputPerMTok) / 4;
}

function tierFromPercentile(percentile: number): ModelTier {
  if (percentile >= 2 / 3) return "deep";
  if (percentile <= 1 / 3) return "fast";
  return "standard";
}

function priceTiersByProvider(models: CatalogModel[]): Map<string, { tier: ModelTier; reason: string }> {
  const result = new Map<string, { tier: ModelTier; reason: string }>();
  const byProvider = new Map<string, CatalogModel[]>();
  for (const model of models) {
    if (!model.pricing) continue;
    const peers = byProvider.get(model.provider) ?? [];
    peers.push(model);
    byProvider.set(model.provider, peers);
  }
  for (const [provider, peers] of byProvider) {
    // A single priced model has nothing to be ranked against.
    if (peers.length < 2) continue;
    const prices = peers.map((peer) => blendedPrice(peer.pricing!));
    const distinct = [...new Set(prices)].sort((a, b) => a - b);
    if (distinct.length < 2) continue;
    for (const model of peers) {
      const price = blendedPrice(model.pricing!);
      const percentile = distinct.indexOf(price) / (distinct.length - 1);
      result.set(model.id, {
        tier: tierFromPercentile(percentile),
        reason: `price: blended $${price.toFixed(2)}/MTok ranks ${Math.round(percentile * 100)}th percentile among ${peers.length} priced ${provider} models`,
      });
    }
  }
  return result;
}

const NAME_HINTS: Array<{ pattern: RegExp; tier: ModelTier }> = [
  { pattern: /\b(opus|ultra|pro)\b/, tier: "deep" },
  { pattern: /\b(lite|mini|nano|haiku)\b/, tier: "fast" },
  { pattern: /\b(sonnet|flash)\b/, tier: "standard" },
];

function nameHint(model: CatalogModel): ModelTier | null {
  const name = `${model.id} ${model.displayName}`.toLowerCase().replace(/[-_.]/g, " ");
  return NAME_HINTS.find((hint) => hint.pattern.test(name))?.tier ?? null;
}

/**
 * Classifies models into capability tiers. Signal priority: manual override,
 * relative price within the provider, capability adjustment, then name
 * heuristics. Models without enough signal stay `unclassified` and must not
 * receive work until reviewed.
 */
export function classifyModels(
  models: CatalogModel[],
  overrides: ModelTierOverrides = {},
): ModelClassification[] {
  const eligible = models.filter(isAgentCapableModel);
  const priceTiers = priceTiersByProvider(eligible);
  return eligible.map((model) => {
    const base = { modelId: model.id, provider: model.provider };
    const override = overrides[model.id];
    if (override) {
      return { ...base, tier: override, decidedBy: "override", reasons: [`override: manually set to ${override}`] };
    }

    const priced = priceTiers.get(model.id);
    if (priced) {
      const reasons = [priced.reason];
      if (priced.tier === "deep" && !model.supportsThinking) {
        reasons.push("capability: no thinking support, capped at standard");
        return { ...base, tier: "standard", decidedBy: "capability", reasons };
      }
      return { ...base, tier: priced.tier, decidedBy: "price", reasons };
    }

    const hinted = nameHint(model);
    if (hinted) {
      return {
        ...base,
        tier: hinted,
        decidedBy: "name",
        reasons: [`name: low-confidence heuristic suggests ${hinted}; no price signal available`],
      };
    }

    return {
      ...base,
      tier: "unclassified",
      decidedBy: null,
      reasons: ["no override, price, or name signal; needs manual review"],
    };
  });
}

const TIER_FALLBACK_ORDER: Record<ModelTier, ModelTier[]> = {
  deep: ["deep", "standard", "fast"],
  standard: ["standard", "deep", "fast"],
  fast: ["fast", "standard", "deep"],
};

export interface ResolveModelTierOptions {
  allowPreview?: boolean;
  /** Model ids known to be unavailable (404, retired, out of quota). */
  excludeModelIds?: Iterable<string>;
}

export interface ResolvedTierModel {
  modelId: string;
  requestedTier: ModelTier;
  resolvedTier: ModelTier;
  fallback: boolean;
  reason: string;
}

const STAGE_RANK: Record<ModelStage, number> = { stable: 0, preview: 1, experimental: 2 };

/**
 * Picks the best concrete model for a tier: same tier first, then adjacent
 * tiers. Within a tier, stable beats preview and pricier beats cheaper. Never
 * returns deprecated, excluded, or unclassified models.
 */
export function resolveModelForTier(
  tier: ModelTier,
  models: CatalogModel[],
  classifications: ModelClassification[],
  options: ResolveModelTierOptions = {},
): ResolvedTierModel | null {
  const excluded = new Set(options.excludeModelIds ?? []);
  const byId = new Map(models.map((model) => [model.id, model]));
  for (const candidateTier of TIER_FALLBACK_ORDER[tier]) {
    const candidates = classifications
      .filter((entry) => entry.tier === candidateTier && !excluded.has(entry.modelId))
      .map((entry) => byId.get(entry.modelId))
      .filter((model): model is CatalogModel => {
        if (!model || model.deprecated) return false;
        return model.stage === "stable" || options.allowPreview === true;
      })
      .sort(
        (a, b) =>
          STAGE_RANK[a.stage] - STAGE_RANK[b.stage] ||
          (b.pricing ? blendedPrice(b.pricing) : 0) - (a.pricing ? blendedPrice(a.pricing) : 0) ||
          (b.inputTokenLimit ?? 0) - (a.inputTokenLimit ?? 0),
      );
    const best = candidates[0];
    if (!best) continue;
    const fallback = candidateTier !== tier;
    return {
      modelId: best.id,
      requestedTier: tier,
      resolvedTier: candidateTier,
      fallback,
      reason: fallback
        ? `no available ${tier} model; fell back to ${candidateTier} model ${best.id}`
        : `best available ${tier} model (${best.stage})`,
    };
  }
  return null;
}
