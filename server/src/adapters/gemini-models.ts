import type { AdapterModel } from "./types.js";
import {
  DEFAULT_GEMINI_LOCAL_MODEL,
  models as geminiFallbackModels,
} from "@paperclipai/adapter-gemini-local";
import { isAgentCapableModel, type CatalogModel, type ModelStage } from "@paperclipai/shared";

const GEMINI_MODELS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";
const GEMINI_MODELS_PAGE_SIZE = 1000;
// Guards against a misbehaving API returning the same page token forever.
const GEMINI_MODELS_MAX_PAGES = 20;
const GEMINI_MODELS_TIMEOUT_MS = 5000;
const GEMINI_MODELS_CACHE_TTL_MS = 10 * 60_000;

let cached: { keyFingerprint: string; expiresAt: number; catalog: CatalogModel[] } | null = null;

function fingerprint(apiKey: string): string {
  return `${apiKey.length}:${apiKey.slice(-6)}`;
}

function resolveGeminiApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
  return key && key.length > 0 ? key : null;
}

function inferStage(id: string, displayName: string): ModelStage {
  const text = `${id} ${displayName}`.toLowerCase();
  if (/(^|[-\s])exp(erimental)?([-\s\d]|$)/.test(text)) return "experimental";
  if (/(^|[-\s])preview([-\s]|$)/.test(text)) return "preview";
  return "stable";
}

function readTokenLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Maps one Gemini API `Model` resource to a provider-agnostic catalog record. */
export function normalizeGeminiModel(raw: unknown, discoveredAt: string): CatalogModel | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const id = name.replace(/^models\//, "");
  if (!id) return null;
  const displayName =
    typeof record.displayName === "string" && record.displayName.trim() ? record.displayName.trim() : id;
  const description = typeof record.description === "string" ? record.description : "";
  const supportedMethods = Array.isArray(record.supportedGenerationMethods)
    ? record.supportedGenerationMethods.filter((method): method is string => typeof method === "string")
    : [];
  return {
    id,
    displayName,
    provider: "google",
    inputTokenLimit: readTokenLimit(record.inputTokenLimit),
    outputTokenLimit: readTokenLimit(record.outputTokenLimit),
    supportsThinking: record.thinking === true,
    supportedMethods,
    stage: inferStage(id, displayName),
    deprecated: /\bdeprecated\b/i.test(description),
    discoveredAt,
    pricing: null,
  };
}

async function fetchGeminiCatalog(apiKey: string): Promise<CatalogModel[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEMINI_MODELS_TIMEOUT_MS);
  const discoveredAt = new Date().toISOString();
  const catalog: CatalogModel[] = [];
  const seen = new Set<string>();
  try {
    let pageToken: string | null = null;
    for (let page = 0; page < GEMINI_MODELS_MAX_PAGES; page += 1) {
      const url = new URL(GEMINI_MODELS_ENDPOINT);
      url.searchParams.set("pageSize", String(GEMINI_MODELS_PAGE_SIZE));
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const response = await fetch(url, {
        headers: { "x-goog-api-key": apiKey },
        signal: controller.signal,
      });
      // A partial catalog would silently hide models, so any failed page discards it.
      if (!response.ok) return [];

      const payload = (await response.json()) as { models?: unknown; nextPageToken?: unknown };
      for (const raw of Array.isArray(payload.models) ? payload.models : []) {
        const model = normalizeGeminiModel(raw, discoveredAt);
        if (!model || seen.has(model.id)) continue;
        seen.add(model.id);
        catalog.push(model);
      }
      const next = typeof payload.nextPageToken === "string" ? payload.nextPageToken.trim() : "";
      if (!next || next === pageToken) break;
      pageToken = next;
    }
    return catalog;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Returns the live Gemini catalog, cached per API key for a TTL. Returns null
 * when no credential is configured or discovery fails with nothing cached.
 */
async function loadGeminiCatalog(options?: { forceRefresh?: boolean }): Promise<CatalogModel[] | null> {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) return null;

  const now = Date.now();
  const keyFingerprint = fingerprint(apiKey);
  const cacheMatches = cached !== null && cached.keyFingerprint === keyFingerprint;
  if (options?.forceRefresh !== true && cacheMatches && cached!.expiresAt > now) {
    return cached!.catalog;
  }

  const fetched = await fetchGeminiCatalog(apiKey);
  if (fetched.length > 0) {
    cached = { keyFingerprint, expiresAt: now + GEMINI_MODELS_CACHE_TTL_MS, catalog: fetched };
    return fetched;
  }

  // Serve stale discovery over the static list when the API is briefly unreachable.
  return cacheMatches ? cached!.catalog : null;
}

function toAdapterModels(catalog: CatalogModel[] | null): AdapterModel[] {
  if (!catalog) return geminiFallbackModels.map((model) => ({ ...model }));
  const capable = catalog
    .filter((model) => isAgentCapableModel(model) && !model.deprecated)
    .map((model) => ({ id: model.id, label: model.displayName }));
  if (capable.length === 0) return geminiFallbackModels.map((model) => ({ ...model }));
  const autoModel = geminiFallbackModels.find((model) => model.id === DEFAULT_GEMINI_LOCAL_MODEL);
  return autoModel ? [{ ...autoModel }, ...capable] : capable;
}

export async function listGeminiCatalogModels(options?: { forceRefresh?: boolean }): Promise<CatalogModel[] | null> {
  return loadGeminiCatalog(options);
}

export async function listGeminiModels(): Promise<AdapterModel[]> {
  return toAdapterModels(await loadGeminiCatalog());
}

export async function refreshGeminiModels(): Promise<AdapterModel[]> {
  return toAdapterModels(await loadGeminiCatalog({ forceRefresh: true }));
}

export function resetGeminiModelsCacheForTests() {
  cached = null;
}
