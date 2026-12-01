import { describe, expect, it } from "vitest";
import { buildModelCatalogEntries, mergeTierOverrides, toCatalogModel } from "./model-catalog.js";

const at = "2026-12-01T00:00:00.000Z";

describe("model catalog", () => {
  it("prices adapter models from the rate cards and derives stage", () => {
    const priced = toCatalogModel("google", "generateContent", { id: "gemini-4-argon", label: "Argon" }, at);
    expect(priced.pricing).toEqual({ inputPerMTok: 2, outputPerMTok: 10 });
    expect(priced.stage).toBe("stable");
    const preview = toCatalogModel("google", "generateContent", { id: "gemini-9-preview", label: "" }, at);
    expect(preview).toMatchObject({ pricing: null, stage: "preview", displayName: "gemini-9-preview" });
    expect(toCatalogModel("google", "generateContent", { id: "gemini-9-exp-0101", label: "x" }, at).stage).toBe("experimental");
  });

  it("lets board overrides beat env overrides", () => {
    const merged = mergeTierOverrides({ a: "fast", b: "deep" }, { a: "deep" });
    expect(merged.get("a")).toEqual({ tier: "deep", source: "board" });
    expect(merged.get("b")).toEqual({ tier: "deep", source: "env" });
  });

  it("classifies by price, keeps unpriced unknown models unclassified, and applies overrides first", () => {
    const models = [
      toCatalogModel("google", "generateContent", { id: "gemini-4-neon", label: "Neon" }, at),
      toCatalogModel("google", "generateContent", { id: "gemini-4-hydrogen", label: "Hydrogen" }, at),
      toCatalogModel("google", "generateContent", { id: "gemini-4-xenon", label: "Xenon" }, at),
    ];
    const plain = buildModelCatalogEntries(models, new Map());
    expect(plain.map((entry) => [entry.model.id, entry.classification?.tier, entry.classification?.decidedBy])).toEqual([
      ["gemini-4-neon", "deep", "price"],
      ["gemini-4-hydrogen", "fast", "price"],
      ["gemini-4-xenon", "unclassified", null],
    ]);

    const overridden = buildModelCatalogEntries(models, new Map([["gemini-4-neon", { tier: "fast" as const, source: "board" as const }]]));
    expect(overridden[0]).toMatchObject({
      override: { tier: "fast", source: "board" },
      classification: { tier: "fast", decidedBy: "override" },
    });
  });
});
