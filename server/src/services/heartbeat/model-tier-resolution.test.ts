import { describe, expect, it } from "vitest";
import { createAgentSchema } from "@paperclipai/shared";
import {
  MODEL_UNAVAILABLE_COOLDOWN_MS, classifyModelFailure, createModelExclusionStore,
  handleModelTierFailure, resolveRunModelTier,
} from "./model-tier-resolution.js";

const COMPANY = "company-1";
const ADAPTER = "gemini_local";
const MODELS = [
  { id: "gemini-pro-a", label: "Gemini Pro A" },
  { id: "gemini-pro-b", label: "Gemini Pro B" },
  { id: "gemini-flash", label: "Gemini Flash" },
  { id: "gemini-lite", label: "Gemini Lite" },
];
const listModels = async () => MODELS;

describe("resolveRunModelTier", () => {
  it("resolves an agent's modelTier to a concrete model and logs the reason", async () => {
    const outcome = await resolveRunModelTier({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "fast" },
      listModels, exclusions: createModelExclusionStore(), overridesRaw: "",
    });
    expect(outcome?.model).toBe("gemini-lite");
    expect(outcome?.event.level).toBe("info");
    expect(outcome?.event.message).toContain("modelTier fast resolved to gemini-lite");
    expect(outcome?.event.payload).toMatchObject({ modelTier: "fast", model: "gemini-lite", fallback: false });
  });

  it("leaves legacy agents with only an explicit model untouched", async () => {
    let listed = false;
    const outcome = await resolveRunModelTier({
      companyId: COMPANY, adapterType: ADAPTER, config: { model: "gemini-pro-a" },
      listModels: async () => { listed = true; return MODELS; }, exclusions: createModelExclusionStore(),
    });
    expect(outcome).toBeNull();
    expect(listed).toBe(false);
  });

  it("honours manual tier overrides", async () => {
    const outcome = await resolveRunModelTier({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "fast" },
      listModels, exclusions: createModelExclusionStore(), overridesRaw: "gemini-lite=deep,gemini-flash=fast",
    });
    expect(outcome?.model).toBe("gemini-flash");
  });

  it("keeps the configured model and warns when the catalog cannot be listed", async () => {
    const outcome = await resolveRunModelTier({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "deep", model: "gemini-pro-a" },
      listModels: async () => { throw new Error("network down"); }, exclusions: createModelExclusionStore(),
    });
    expect(outcome?.model).toBeNull();
    expect(outcome?.event.level).toBe("warn");
    expect(outcome?.event.message).toContain("keeping configured model gemini-pro-a");
  });
});

describe("handleModelTierFailure", () => {
  it("excludes a 404 model and re-resolves within the same tier first", async () => {
    const exclusions = createModelExclusionStore();
    const warning = await handleModelTierFailure({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "deep", model: "gemini-pro-a" },
      failure: { errorCode: "model_not_found", errorMessage: "models/gemini-pro-a is not found" },
      listModels, exclusions, overridesRaw: "",
    });
    expect(warning?.level).toBe("warn");
    expect(warning?.payload).toMatchObject({ failedModel: "gemini-pro-a", failureKind: "unavailable",
      nextModel: "gemini-pro-b", nextResolvedTier: "deep", fallback: false });
    expect(exclusions.list(COMPANY, ADAPTER)).toEqual(["gemini-pro-a"]);

    const next = await resolveRunModelTier({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "deep", model: "gemini-pro-a" },
      listModels, exclusions, overridesRaw: "",
    });
    expect(next?.model).toBe("gemini-pro-b");
    expect(next?.event.payload).toMatchObject({ excludedModelIds: ["gemini-pro-a"] });
  });

  it("falls back to an adjacent tier when the whole tier is exhausted", async () => {
    const exclusions = createModelExclusionStore();
    exclusions.exclude(COMPANY, ADAPTER, "gemini-pro-a", Number.MAX_SAFE_INTEGER);
    const warning = await handleModelTierFailure({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "deep", model: "gemini-pro-b" },
      failure: { errorFamily: "provider_quota", retryNotBefore: "2100-01-01T00:00:00.000Z" },
      listModels, exclusions, overridesRaw: "",
    });
    expect(warning?.payload).toMatchObject({ failureKind: "quota", nextModel: "gemini-flash",
      nextResolvedTier: "standard", fallback: true, excludedUntil: "2100-01-01T00:00:00.000Z" });
  });

  it("expires exclusions after the cooldown", async () => {
    let now = 0;
    const exclusions = createModelExclusionStore(() => now);
    await handleModelTierFailure({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "fast", model: "gemini-lite" },
      failure: { errorMessage: "The model gemini-lite has been retired" }, listModels, exclusions,
    });
    expect(exclusions.list(COMPANY, ADAPTER)).toEqual(["gemini-lite"]);
    now = MODEL_UNAVAILABLE_COOLDOWN_MS + 1;
    expect(exclusions.list(COMPANY, ADAPTER)).toEqual([]);
  });

  it("ignores legacy agents and unrelated failures", async () => {
    const exclusions = createModelExclusionStore();
    expect(await handleModelTierFailure({
      companyId: COMPANY, adapterType: ADAPTER, config: { model: "gemini-pro-a" },
      failure: { errorCode: "model_not_found" }, listModels, exclusions,
    })).toBeNull();
    expect(await handleModelTierFailure({
      companyId: COMPANY, adapterType: ADAPTER, config: { modelTier: "deep", model: "gemini-pro-a" },
      failure: { errorCode: "adapter_failed", errorMessage: "GitHub returned 404 for repo" }, listModels, exclusions,
    })).toBeNull();
    expect(exclusions.list(COMPANY, ADAPTER)).toEqual([]);
  });
});

describe("classifyModelFailure", () => {
  it("detects unavailable and quota signals", () => {
    expect(classifyModelFailure({ errorCode: "model_not_found" })).toBe("unavailable");
    expect(classifyModelFailure({ errorMessage: "404 model gemini-x does not exist" })).toBe("unavailable");
    expect(classifyModelFailure({ errorMessage: "RESOURCE_EXHAUSTED: quota exceeded" })).toBe("quota");
    expect(classifyModelFailure({ errorMessage: "process exited 1" })).toBeNull();
  });
});

describe("adapterConfig.modelTier validation", () => {
  it("accepts valid tiers and rejects unknown values", () => {
    expect(createAgentSchema.safeParse({ name: "A", adapterType: "process", adapterConfig: { modelTier: "standard" } }).success).toBe(true);
    expect(createAgentSchema.safeParse({ name: "A", adapterType: "process", adapterConfig: { model: "legacy-model" } }).success).toBe(true);
    const invalid = createAgentSchema.safeParse({ name: "A", adapterType: "process", adapterConfig: { modelTier: "huge" } });
    expect(invalid.success).toBe(false);
  });
});
