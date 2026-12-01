// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { CatalogModel, ModelCatalogEntry } from "@paperclipai/shared";
import { ModelCatalogView } from "./ModelCatalogSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
  id, displayName: id, provider: "google", inputTokenLimit: null, outputTokenLimit: null, supportsThinking: true,
  supportedMethods: ["generateContent"], stage: "stable", deprecated: false, discoveredAt: "2026-12-01T00:00:00.000Z", ...extra,
});
const entries: ModelCatalogEntry[] = [
  { model: model("gemini-4-argon"), override: null,
    classification: { modelId: "gemini-4-argon", provider: "google", tier: "deep", decidedBy: "price", reasons: ["price: top"] } },
  { model: model("gemini-4-xenon", { stage: "preview", deprecated: true }), override: null,
    classification: { modelId: "gemini-4-xenon", provider: "google", tier: "unclassified", decidedBy: null, reasons: ["needs manual review"] } },
  { model: model("gemini-4-neon"), override: { tier: "fast", source: "env" },
    classification: { modelId: "gemini-4-neon", provider: "google", tier: "fast", decidedBy: "override", reasons: ["override: manually set to fast"] } },
];

it("lists unclassified models first and persists a manual tier", async () => {
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container), onOverride = vi.fn();
  try {
    await act(async () => root.render(<ModelCatalogView entries={entries} canManage onOverride={onOverride} />));
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows[0]?.textContent).toContain("gemini-4-xenon");
    expect(rows[0]?.textContent).toContain("Unclassified");
    expect(rows[0]?.textContent).toContain("Deprecated");
    expect(rows[0]?.textContent).toContain("preview");
    expect(container.textContent).toContain("1 model needs review.");
    expect(container.textContent).toContain("Environment (Fast)");

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Tier override for gemini-4-xenon"]')!;
    await act(async () => {
      select.value = "standard";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onOverride).toHaveBeenCalledWith({ modelId: "gemini-4-xenon", tier: "standard" });
  } finally {
    act(() => root.unmount()); container.remove();
  }
});

it("disables overrides for viewers", async () => {
  const container = document.createElement("div"); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ModelCatalogView entries={entries} canManage={false} onOverride={vi.fn()} />));
    expect([...container.querySelectorAll("select")].every(select => select.disabled)).toBe(true);
  } finally {
    act(() => root.unmount()); container.remove();
  }
});
