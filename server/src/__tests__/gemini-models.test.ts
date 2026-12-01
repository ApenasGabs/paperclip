import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { models as geminiFallbackModels } from "@paperclipai/adapter-gemini-local";
import { classifyModels } from "@paperclipai/shared";
import {
  listGeminiCatalogModels,
  listGeminiModels,
  normalizeGeminiModel,
  refreshGeminiModels,
  resetGeminiModelsCacheForTests,
} from "../adapters/gemini-models.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const argon = {
  name: "models/gemini-4-argon",
  displayName: "Gemini 4 Argon",
  inputTokenLimit: 2_000_000,
  outputTokenLimit: 65_536,
  supportedGenerationMethods: ["generateContent", "countTokens"],
  thinking: true,
};
const hydrogenPreview = {
  name: "models/gemini-4-hydrogen-preview",
  displayName: "Gemini 4 Hydrogen Preview",
  inputTokenLimit: 1_000_000,
  outputTokenLimit: 32_768,
  supportedGenerationMethods: ["generateContent"],
};
const embedding = {
  name: "models/text-embedding-005",
  displayName: "Text Embedding 005",
  supportedGenerationMethods: ["embedContent"],
};
const retired = {
  name: "models/gemini-2.0-flash",
  displayName: "Gemini 2.0 Flash",
  description: "Deprecated: migrate to a newer model.",
  supportedGenerationMethods: ["generateContent"],
};

describe("gemini model discovery", () => {
  beforeEach(() => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    resetGeminiModelsCacheForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
  });

  it("returns the static fallback without calling the API when no credential is set", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    expect(await listGeminiModels()).toEqual(geminiFallbackModels);
    expect(await refreshGeminiModels()).toEqual(geminiFallbackModels);
    expect(await listGeminiCatalogModels()).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("follows nextPageToken across pages and authenticates with the API key header", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ models: [argon, embedding], nextPageToken: "page-2" }))
      .mockResolvedValueOnce(jsonResponse({ models: [hydrogenPreview, retired] }));

    const catalog = await listGeminiCatalogModels();

    expect(catalog?.map((model) => model.id)).toEqual([
      "gemini-4-argon",
      "text-embedding-005",
      "gemini-4-hydrogen-preview",
      "gemini-2.0-flash",
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetchSpy.mock.calls[0]!;
    const secondUrl = new URL(String(fetchSpy.mock.calls[1]![0]));
    expect(new URL(String(firstUrl)).searchParams.has("pageToken")).toBe(false);
    expect(secondUrl.searchParams.get("pageToken")).toBe("page-2");
    expect((firstInit?.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-gemini-key");
    expect(String(firstUrl)).not.toContain("test-gemini-key");
  });

  it("lists only agent-capable, non-deprecated models plus the auto alias", async () => {
    process.env.GOOGLE_API_KEY = "test-google-key";
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ models: [argon, hydrogenPreview, embedding, retired] }),
    );

    const models = await listGeminiModels();

    expect(models).toEqual([
      { id: "auto", label: "Auto" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon" },
      { id: "gemini-4-hydrogen-preview", label: "Gemini 4 Hydrogen Preview" },
    ]);
  });

  it("normalizes API fields into classifiable catalog records", async () => {
    const discoveredAt = "2026-12-01T00:00:00.000Z";
    const model = normalizeGeminiModel(argon, discoveredAt);

    expect(model).toEqual({
      id: "gemini-4-argon",
      displayName: "Gemini 4 Argon",
      provider: "google",
      inputTokenLimit: 2_000_000,
      outputTokenLimit: 65_536,
      supportsThinking: true,
      supportedMethods: ["generateContent", "countTokens"],
      stage: "stable",
      deprecated: false,
      discoveredAt,
      pricing: null,
    });
    expect(normalizeGeminiModel(hydrogenPreview, discoveredAt)?.stage).toBe("preview");
    expect(normalizeGeminiModel({ ...argon, name: "models/gemini-4-neon-exp-0601" }, discoveredAt)?.stage)
      .toBe("experimental");
    expect(normalizeGeminiModel(retired, discoveredAt)?.deprecated).toBe(true);
    expect(normalizeGeminiModel({ displayName: "no name" }, discoveredAt)).toBeNull();

    const classified = classifyModels(
      [argon, embedding].map((raw) => normalizeGeminiModel(raw, discoveredAt)!),
    );
    expect(classified.map((entry) => entry.modelId)).toEqual(["gemini-4-argon"]);
  });

  it("caches discovery within the TTL and refetches on refresh", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => jsonResponse({ models: [argon] }));

    await listGeminiModels();
    await listGeminiModels();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await refreshGeminiModels();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("serves the cached catalog when a refresh fails, and the fallback when nothing is cached", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));

    expect(await listGeminiModels()).toEqual(geminiFallbackModels);

    fetchSpy.mockResolvedValueOnce(jsonResponse({ models: [argon] }));
    const discovered = await refreshGeminiModels();
    expect(discovered.map((model) => model.id)).toEqual(["auto", "gemini-4-argon"]);

    fetchSpy.mockResolvedValueOnce(jsonResponse({ error: { message: "quota" } }, 429));
    expect(await refreshGeminiModels()).toEqual(discovered);
  });

  it("discards a partially fetched catalog when a later page fails", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    vi.spyOn(globalThis, "fetch")
      .mockImplementation(async () => jsonResponse({}, 500))
      .mockResolvedValueOnce(jsonResponse({ models: [argon], nextPageToken: "page-2" }));

    expect(await listGeminiCatalogModels()).toBeNull();
    expect(await listGeminiModels()).toEqual(geminiFallbackModels);
  });
});
