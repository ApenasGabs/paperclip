import type { AdapterModel } from "@paperclipai/adapter-utils";
import type { ModelPricing } from "@paperclipai/shared";
import { normalizePricingModel } from "./model-rate-cards.js";

type OpenRouterEntry = { id?: unknown; name?: unknown; pricing?: { prompt?: unknown; completion?: unknown } };

let cached: { until: number; entries: OpenRouterEntry[] } | undefined;
let pending: Promise<OpenRouterEntry[]> | undefined;

async function loadCatalog(refresh: boolean): Promise<OpenRouterEntry[]> {
  if (!refresh && cached && cached.until > Date.now()) return cached.entries;
  if (pending) return pending;
  pending = (async () => {
    const response = await fetch("https://openrouter.ai/api/v1/models?sort=most-popular", { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("Could not load OpenRouter models. Retry or enter a model ID manually.");
    const body = await response.json() as { data?: OpenRouterEntry[] };
    if (!Array.isArray(body.data)) throw new Error("OpenRouter returned an invalid model catalog.");
    cached = { until: Date.now() + 60_000, entries: body.data };
    return body.data;
  })();
  try { return await pending; } finally { pending = undefined; }
}

/** OpenRouter's public catalog does not require access to anyone's credentials. */
export async function listOpenRouterModels(refresh = false): Promise<AdapterModel[]> {
  return (await loadCatalog(refresh)).flatMap(model => typeof model.id === "string" && model.id.includes("/")
    ? [{ id: `openrouter/${model.id}`, label: typeof model.name === "string" ? model.name : model.id }]
    : []);
}

export type OpenRouterPrice = { pricing: ModelPricing; openRouterId: string };

/** Key shared by provider-native ids and OpenRouter ids: OpenRouter writes
 * versions with dots (`claude-sonnet-4.6`) where Anthropic uses dashes. */
export function openRouterPricingKey(provider: string, modelId: string) {
  return `${provider.toLowerCase()}:${normalizePricingModel(modelId).replace(/\./g, "-")}`;
}

/** OpenRouter quotes USD per token as decimal strings; `-1` marks dynamic routers. */
function perMTok(value: unknown): number | null {
  const perToken = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(perToken) && perToken > 0 ? Math.round(perToken * 1e12) / 1e6 : null;
}

/**
 * Indexes OpenRouter list prices by `provider:model`, so models discovered
 * from a provider's own API can be priced when no reviewed rate card exists.
 * Variants (`:free`, `:thinking`) and free or dynamically priced entries carry
 * no relative-price signal and are skipped.
 */
export function buildOpenRouterPricingIndex(entries: OpenRouterEntry[]): Map<string, OpenRouterPrice> {
  const index = new Map<string, OpenRouterPrice>();
  for (const entry of entries) {
    if (typeof entry.id !== "string" || entry.id.includes(":")) continue;
    const slash = entry.id.indexOf("/");
    if (slash <= 0) continue;
    const inputPerMTok = perMTok(entry.pricing?.prompt);
    const outputPerMTok = perMTok(entry.pricing?.completion);
    if (inputPerMTok === null || outputPerMTok === null) continue;
    const key = openRouterPricingKey(entry.id.slice(0, slash), entry.id.slice(slash + 1));
    if (!index.has(key)) index.set(key, { pricing: { inputPerMTok, outputPerMTok }, openRouterId: entry.id });
  }
  return index;
}

export async function listOpenRouterPricing(refresh = false): Promise<Map<string, OpenRouterPrice>> {
  return buildOpenRouterPricingIndex(await loadCatalog(refresh));
}
