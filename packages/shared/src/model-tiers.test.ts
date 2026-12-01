import { describe, expect, it } from "vitest";
import {
  classifyModels,
  isAgentCapableModel,
  parseModelTierOverrides,
  resolveModelForTier,
  type CatalogModel,
} from "./model-tiers.js";

function model(overrides: Partial<CatalogModel> & { id: string }): CatalogModel {
  return {
    displayName: overrides.id,
    provider: "gemini",
    inputTokenLimit: 1_000_000,
    outputTokenLimit: 65_536,
    supportsThinking: true,
    supportedMethods: ["generateContent", "countTokens"],
    stage: "stable",
    deprecated: false,
    discoveredAt: "2026-12-01T00:00:00.000Z",
    pricing: null,
    ...overrides,
  };
}

const elementCatalog = [
  model({ id: "gemini-4-argon", pricing: { inputPerMTok: 2.5, outputPerMTok: 15 } }),
  model({ id: "gemini-4-carbon", pricing: { inputPerMTok: 0.5, outputPerMTok: 3 } }),
  model({ id: "gemini-4-hydrogen", supportsThinking: false, pricing: { inputPerMTok: 0.1, outputPerMTok: 0.4 } }),
];

function tierOf(id: string, models: CatalogModel[], overrides = {}) {
  return classifyModels(models, overrides).find((entry) => entry.modelId === id);
}

describe("isAgentCapableModel", () => {
  it("excludes embedding, TTS, image, and AQA models by capability", () => {
    expect(isAgentCapableModel(model({ id: "text-embedding-005", supportedMethods: ["embedContent"] }))).toBe(false);
    expect(isAgentCapableModel(model({ id: "x-tts", outputModalities: ["audio"] }))).toBe(false);
    expect(isAgentCapableModel(model({ id: "x-image", supportedMethods: ["predict"] }))).toBe(false);
    expect(isAgentCapableModel(model({ id: "aqa", supportedMethods: ["generateAnswer"] }))).toBe(false);
    expect(isAgentCapableModel(model({ id: "gemini-4-argon" }))).toBe(true);
  });
});

describe("classifyModels", () => {
  it("classifies element-named models by relative price, not by name", () => {
    expect(tierOf("gemini-4-argon", elementCatalog)).toMatchObject({ tier: "deep", decidedBy: "price" });
    expect(tierOf("gemini-4-carbon", elementCatalog)).toMatchObject({ tier: "standard", decidedBy: "price" });
    expect(tierOf("gemini-4-hydrogen", elementCatalog)).toMatchObject({ tier: "fast", decidedBy: "price" });
  });

  it("caps a pricey model without thinking support at standard", () => {
    const catalog = elementCatalog.map((entry) =>
      entry.id === "gemini-4-argon" ? { ...entry, supportsThinking: false } : entry,
    );
    expect(tierOf("gemini-4-argon", catalog)).toMatchObject({ tier: "standard", decidedBy: "capability" });
  });

  it("lets a manual override win over every other signal", () => {
    const result = tierOf("gemini-4-hydrogen", elementCatalog, { "gemini-4-hydrogen": "deep" });
    expect(result).toMatchObject({ tier: "deep", decidedBy: "override" });
    expect(result?.reasons[0]).toContain("override");
  });

  it("ranks price only within the same provider", () => {
    const mixed = [
      ...elementCatalog,
      model({ id: "cheap-other", provider: "other", pricing: { inputPerMTok: 0.01, outputPerMTok: 0.02 } }),
    ];
    expect(tierOf("cheap-other", mixed)).toMatchObject({ tier: "unclassified" });
    expect(tierOf("gemini-4-argon", mixed)).toMatchObject({ tier: "deep" });
  });

  it("falls back to a low-confidence name hint, then unclassified", () => {
    expect(tierOf("gemini-2.5-flash-lite", [model({ id: "gemini-2.5-flash-lite" })])).toMatchObject({
      tier: "fast",
      decidedBy: "name",
    });
    expect(tierOf("gemini-4-neon", [model({ id: "gemini-4-neon" })])).toMatchObject({
      tier: "unclassified",
      decidedBy: null,
    });
  });

  it("omits models that cannot drive an agent", () => {
    const result = classifyModels([...elementCatalog, model({ id: "embed", supportedMethods: ["embedContent"] })]);
    expect(result.map((entry) => entry.modelId)).not.toContain("embed");
  });
});

describe("parseModelTierOverrides", () => {
  it("accepts JSON and comma-separated forms and drops invalid tiers", () => {
    expect(parseModelTierOverrides('{"a":"deep","b":"bogus"}')).toEqual({ a: "deep" });
    expect(parseModelTierOverrides("a=fast, b=standard,c=nope")).toEqual({ a: "fast", b: "standard" });
    expect(parseModelTierOverrides("{not json")).toEqual({});
    expect(parseModelTierOverrides(undefined)).toEqual({});
  });
});

describe("resolveModelForTier", () => {
  const classifications = classifyModels(elementCatalog);

  it("resolves a tier to a concrete model with a reason", () => {
    expect(resolveModelForTier("deep", elementCatalog, classifications)).toMatchObject({
      modelId: "gemini-4-argon",
      resolvedTier: "deep",
      fallback: false,
    });
  });

  it("falls back to the adjacent tier when the model is missing or retired", () => {
    const excluded = resolveModelForTier("deep", elementCatalog, classifications, {
      excludeModelIds: ["gemini-4-argon"],
    });
    expect(excluded).toMatchObject({ modelId: "gemini-4-carbon", resolvedTier: "standard", fallback: true });

    const retired = elementCatalog.map((entry) =>
      entry.id === "gemini-4-hydrogen" ? { ...entry, deprecated: true } : entry,
    );
    expect(resolveModelForTier("fast", retired, classifyModels(retired))).toMatchObject({
      modelId: "gemini-4-carbon",
      fallback: true,
    });
  });

  it("prefers stable models and skips previews unless opted in", () => {
    const catalog = [
      ...elementCatalog,
      model({ id: "gemini-4-xenon-preview", stage: "preview", pricing: { inputPerMTok: 5, outputPerMTok: 30 } }),
    ];
    const tiers = classifyModels(catalog, { "gemini-4-xenon-preview": "deep" });
    expect(resolveModelForTier("deep", catalog, tiers)?.modelId).toBe("gemini-4-argon");
    expect(resolveModelForTier("deep", catalog, tiers, { allowPreview: true })?.modelId).toBe("gemini-4-argon");
    const onlyPreview = tiers.filter((entry) => entry.modelId !== "gemini-4-argon");
    expect(resolveModelForTier("deep", catalog, onlyPreview, { allowPreview: true })?.modelId).toBe(
      "gemini-4-xenon-preview",
    );
  });

  it("never resolves to an unclassified model", () => {
    const catalog = [model({ id: "gemini-4-neon" })];
    expect(resolveModelForTier("standard", catalog, classifyModels(catalog))).toBeNull();
  });
});
