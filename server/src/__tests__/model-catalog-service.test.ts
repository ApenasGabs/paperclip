import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, modelTierOverrides } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildOpenRouterPricingIndex } from "../services/openrouter-models.js";

const adapterModels: Record<string, Array<{ id: string; label: string }>> = {
  gemini_local: [
    { id: "gemini-4-argon", label: "Argon" },
    { id: "gemini-4-hydrogen", label: "Hydrogen" },
    // No reviewed rate card and no name hint: only OpenRouter can price it.
    { id: "gemini-4-xenon", label: "Xenon" },
  ],
};

vi.mock("../adapters/index.js", () => ({
  listAdapterModels: async (adapterType: string) => adapterModels[adapterType] ?? [],
}));

const { modelCatalogService } = await import("../services/model-catalog.js");

const openRouterPrices = buildOpenRouterPricingIndex([
  { id: "google/gemini-4-xenon", pricing: { prompt: "0.0000001", completion: "0.0000004" } },
  // Rate cards win over OpenRouter for models they cover.
  { id: "google/gemini-4-argon", pricing: { prompt: "0.00000001", completion: "0.00000001" } },
]);

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping model catalog service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

describeEmbeddedPostgres("modelCatalogService", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const previousTiers = process.env.PAPERCLIP_MODEL_TIERS;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("model-catalog-service");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });

  afterEach(async () => {
    if (previousTiers === undefined) delete process.env.PAPERCLIP_MODEL_TIERS;
    else process.env.PAPERCLIP_MODEL_TIERS = previousTiers;
    await db.delete(modelTierOverrides);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (stopDb) await stopDb();
  });

  async function seedCompany() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: "Acme", issuePrefix: `M${id.slice(0, 7)}`.toUpperCase(), status: "active" });
    return id;
  }

  const tiers = (entries: Awaited<ReturnType<ReturnType<typeof modelCatalogService>["list"]>>) =>
    Object.fromEntries(entries.map((entry) => [entry.model.id, [entry.classification?.tier, entry.classification?.decidedBy]]));

  it("prices uncarded models from OpenRouter and records the pricing source", async () => {
    delete process.env.PAPERCLIP_MODEL_TIERS;
    const service = modelCatalogService(db, { openRouterPricing: async () => openRouterPrices });
    const entries = await service.list(await seedCompany());

    expect(tiers(entries)).toEqual({
      "gemini-4-argon": ["deep", "price"],
      "gemini-4-hydrogen": ["standard", "price"],
      "gemini-4-xenon": ["fast", "price"],
    });
    const byId = new Map(entries.map((entry) => [entry.model.id, entry]));
    expect(byId.get("gemini-4-xenon")?.model.pricing).toEqual({ inputPerMTok: 0.1, outputPerMTok: 0.4 });
    expect(byId.get("gemini-4-xenon")?.classification?.reasons).toContain(
      "pricing source: OpenRouter list price for google/gemini-4-xenon",
    );
    expect(byId.get("gemini-4-argon")?.model.pricing).toEqual({ inputPerMTok: 2, outputPerMTok: 10 });
    expect(byId.get("gemini-4-argon")?.classification?.reasons.at(-1)).toMatch(/^pricing source: rate card google-standard-/);
  });

  it("applies PAPERCLIP_MODEL_TIERS per company, with board overrides scoped to their company", async () => {
    process.env.PAPERCLIP_MODEL_TIERS = "gemini-4-xenon=deep,gemini-4-argon=fast";
    const service = modelCatalogService(db, { openRouterPricing: async () => openRouterPrices });
    const withBoard = await seedCompany();
    const envOnly = await seedCompany();
    await service.setOverride(withBoard, "user-1", "gemini-4-xenon", "standard");

    const boardEntries = await service.list(withBoard);
    expect(tiers(boardEntries)["gemini-4-xenon"]).toEqual(["standard", "override"]);
    expect(boardEntries.find((entry) => entry.model.id === "gemini-4-xenon")?.override).toEqual({ tier: "standard", source: "board" });

    const envEntries = await service.list(envOnly);
    expect(tiers(envEntries)).toMatchObject({ "gemini-4-xenon": ["deep", "override"], "gemini-4-argon": ["fast", "override"] });
    const xenon = envEntries.find((entry) => entry.model.id === "gemini-4-xenon");
    expect(xenon?.override).toEqual({ tier: "deep", source: "env" });
    expect(xenon?.classification?.reasons).toEqual(["override: manually set to deep"]);
  });

  it("still classifies from rate cards when OpenRouter is unavailable", async () => {
    delete process.env.PAPERCLIP_MODEL_TIERS;
    const service = modelCatalogService(db, { openRouterPricing: async () => { throw new Error("offline"); } });
    const entries = await service.list(await seedCompany());

    expect(tiers(entries)).toEqual({
      "gemini-4-argon": ["deep", "price"],
      "gemini-4-hydrogen": ["fast", "price"],
      "gemini-4-xenon": ["unclassified", null],
    });
  });
});
