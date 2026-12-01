import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { modelTierOverrides } from "@paperclipai/db";
import {
  classifyModels,
  parseModelTierOverrides,
  type CatalogModel,
  type ModelCatalogEntry,
  type ModelStage,
  type ModelTier,
  type ModelTierOverrides,
  type ModelTierOverrideSource,
} from "@paperclipai/shared";
import { listAdapterModels } from "../adapters/index.js";
import { lookupRateCard, type RateCardProvider } from "./model-rate-cards.js";

/** Coding-agent adapters whose model lists feed the catalog, with the provider and generation method they run. */
const CATALOG_SOURCES: Array<{ adapterType: string; provider: RateCardProvider; method: string }> = [
  { adapterType: "claude_local", provider: "anthropic", method: "messages" },
  { adapterType: "codex_local", provider: "openai", method: "responses" },
  { adapterType: "gemini_local", provider: "google", method: "generateContent" },
];

function stageFor(modelId: string): ModelStage {
  const id = modelId.toLowerCase();
  if (/(^|[-_.])exp(erimental)?([-_.]|$)/.test(id)) return "experimental";
  if (id.includes("preview")) return "preview";
  return "stable";
}

export function toCatalogModel(
  provider: RateCardProvider,
  method: string,
  model: { id: string; label: string },
  discoveredAt: string,
): CatalogModel {
  const card = lookupRateCard(provider, model.id);
  return {
    id: model.id,
    displayName: model.label || model.id,
    provider,
    inputTokenLimit: null,
    outputTokenLimit: null,
    // Adapter lists only expose coding-agent models, all of which reason.
    supportsThinking: true,
    supportedMethods: [method],
    stage: stageFor(model.id),
    deprecated: false,
    discoveredAt,
    pricing: card ? { inputPerMTok: Number(card.rates[0]), outputPerMTok: Number(card.rates[3]) } : null,
  };
}

/**
 * Merges manual tiers: board overrides take precedence over
 * `PAPERCLIP_MODEL_TIERS`, which in turn beats every automatic signal.
 */
export function mergeTierOverrides(
  envOverrides: ModelTierOverrides,
  boardOverrides: ModelTierOverrides,
): Map<string, { tier: ModelTier; source: ModelTierOverrideSource }> {
  const merged = new Map<string, { tier: ModelTier; source: ModelTierOverrideSource }>();
  for (const [modelId, tier] of Object.entries(envOverrides)) merged.set(modelId, { tier, source: "env" });
  for (const [modelId, tier] of Object.entries(boardOverrides)) merged.set(modelId, { tier, source: "board" });
  return merged;
}

export function buildModelCatalogEntries(
  models: CatalogModel[],
  overrides: Map<string, { tier: ModelTier; source: ModelTierOverrideSource }>,
): ModelCatalogEntry[] {
  const tiers = Object.fromEntries([...overrides].map(([modelId, entry]) => [modelId, entry.tier]));
  const classifications = new Map(classifyModels(models, tiers).map((entry) => [`${entry.provider}:${entry.modelId}`, entry]));
  return models.map((model) => ({
    model,
    classification: classifications.get(`${model.provider}:${model.id}`) ?? null,
    override: overrides.get(model.id) ?? null,
  }));
}

export function modelCatalogService(db: Db) {
  async function boardOverrides(companyId: string): Promise<ModelTierOverrides> {
    const rows = await db
      .select({ modelId: modelTierOverrides.modelId, tier: modelTierOverrides.tier })
      .from(modelTierOverrides)
      .where(eq(modelTierOverrides.companyId, companyId));
    return Object.fromEntries(rows.map((row) => [row.modelId, row.tier]));
  }

  return {
    async list(companyId: string): Promise<ModelCatalogEntry[]> {
      const discoveredAt = new Date().toISOString();
      const models: CatalogModel[] = [];
      const seen = new Set<string>();
      for (const source of CATALOG_SOURCES) {
        for (const model of await listAdapterModels(source.adapterType)) {
          const key = `${source.provider}:${model.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          models.push(toCatalogModel(source.provider, source.method, model, discoveredAt));
        }
      }
      const overrides = mergeTierOverrides(
        parseModelTierOverrides(process.env.PAPERCLIP_MODEL_TIERS),
        await boardOverrides(companyId),
      );
      return buildModelCatalogEntries(models, overrides);
    },

    /** Returns the previous board tier so the caller can audit the change. */
    async setOverride(companyId: string, userId: string, modelId: string, tier: ModelTier | null): Promise<ModelTier | null> {
      const scope = and(eq(modelTierOverrides.companyId, companyId), eq(modelTierOverrides.modelId, modelId));
      return db.transaction(async (tx) => {
        const previous = await tx
          .select({ tier: modelTierOverrides.tier })
          .from(modelTierOverrides)
          .where(scope)
          .then((rows) => rows[0]?.tier ?? null);
        if (tier === null) {
          await tx.delete(modelTierOverrides).where(scope);
        } else {
          await tx
            .insert(modelTierOverrides)
            .values({ companyId, modelId, tier, updatedByUserId: userId })
            .onConflictDoUpdate({
              target: [modelTierOverrides.companyId, modelTierOverrides.modelId],
              set: { tier, updatedByUserId: userId, updatedAt: new Date() },
            });
        }
        return previous;
      });
    },
  };
}
