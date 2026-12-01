import { z } from "zod";
import { MODEL_TIERS, type CatalogModel, type ModelClassification, type ModelTier } from "./model-tiers.js";

/** Sets (tier) or clears (null) the board's manual tier for one model. */
export const updateModelTierOverrideSchema = z
  .object({
    modelId: z.string().trim().min(1).max(256),
    tier: z.enum(MODEL_TIERS).nullable(),
  })
  .strict();
export type UpdateModelTierOverride = z.infer<typeof updateModelTierOverrideSchema>;

/** Where a manual tier came from: the board UI wins over `PAPERCLIP_MODEL_TIERS`. */
export type ModelTierOverrideSource = "board" | "env";

export interface ModelCatalogEntry {
  model: CatalogModel;
  /** Null when the model is not agent-capable (embedding, TTS, image, ...). */
  classification: ModelClassification | null;
  override: { tier: ModelTier; source: ModelTierOverrideSource } | null;
}

export interface ModelCatalogResponse {
  canManage: boolean;
  entries: ModelCatalogEntry[];
}
