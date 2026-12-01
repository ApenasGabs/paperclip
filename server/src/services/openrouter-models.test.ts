import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it("lists and caches public OpenRouter models in popularity order without sending credentials", async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [
    { id: "z-ai/glm-5", name: "Z.AI GLM" },
    { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet" }, { id: 42 },
  ] }) });
  vi.stubGlobal("fetch", fetch);
  const { listOpenRouterModels } = await import("./openrouter-models.js");
  expect(await listOpenRouterModels()).toEqual([
    { id: "openrouter/z-ai/glm-5", label: "Z.AI GLM" },
    { id: "openrouter/anthropic/claude-sonnet-4.5", label: "Claude Sonnet" },
  ]);
  await listOpenRouterModels();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models?sort=most-popular", { signal: expect.any(AbortSignal) });
  await listOpenRouterModels(true);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("allows retry after a public catalog failure", async () => {
  const fetch = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) });
  vi.stubGlobal("fetch", fetch);
  const { listOpenRouterModels } = await import("./openrouter-models.js");
  await expect(listOpenRouterModels()).rejects.toThrow("Retry or enter a model ID manually");
  await expect(listOpenRouterModels()).resolves.toEqual([]);
});

it("indexes OpenRouter list prices by provider-native model id", async () => {
  const { buildOpenRouterPricingIndex, openRouterPricingKey, listOpenRouterPricing } = await import("./openrouter-models.js");
  const index = buildOpenRouterPricingIndex([
    { id: "anthropic/claude-sonnet-9.1", pricing: { prompt: "0.000003", completion: "0.000015" } },
    { id: "anthropic/claude-sonnet-9.1:thinking", pricing: { prompt: "0.000009", completion: "0.00009" } },
    { id: "google/gemini-4-xenon:free", pricing: { prompt: "0", completion: "0" } },
    { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
    { id: "z-ai/glm-5", pricing: { prompt: "0", completion: "0.000002" } },
    { id: "openai/gpt-9", name: "no pricing" },
  ]);
  expect([...index.keys()]).toEqual(["anthropic:claude-sonnet-9-1"]);
  expect(index.get(openRouterPricingKey("anthropic", "claude-sonnet-9-1-20261101"))).toEqual({
    pricing: { inputPerMTok: 3, outputPerMTok: 15 },
    openRouterId: "anthropic/claude-sonnet-9.1",
  });

  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [
    { id: "google/gemini-4-xenon", name: "Xenon", pricing: { prompt: "0.0000001", completion: "0.0000004" } },
  ] }) });
  vi.stubGlobal("fetch", fetch);
  const { listOpenRouterModels } = await import("./openrouter-models.js");
  expect((await listOpenRouterPricing()).get("google:gemini-4-xenon")?.pricing).toEqual({ inputPerMTok: 0.1, outputPerMTok: 0.4 });
  expect(await listOpenRouterModels()).toEqual([{ id: "openrouter/google/gemini-4-xenon", label: "Xenon" }]);
  expect(fetch).toHaveBeenCalledTimes(1);
});
