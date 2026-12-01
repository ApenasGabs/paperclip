import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MODEL_TIERS, type ModelCatalogEntry, type ModelCatalogResponse, type ModelTier, type UpdateModelTierOverride } from "@paperclipai/shared";
import { modelCatalogApi } from "@/api/model-catalog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";

const tierLabels: Record<ModelTier, string> = { deep: "Deep", standard: "Standard", fast: "Fast" };
const signalLabels: Record<string, string> = { override: "Manual", price: "Price", capability: "Capability", name: "Name (low confidence)" };

/** Unclassified models need review first; then deprecated ones; the rest by provider and id. */
function reviewOrder(a: ModelCatalogEntry, b: ModelCatalogEntry) {
  const rank = (entry: ModelCatalogEntry) =>
    entry.classification?.tier === "unclassified" ? 0 : entry.model.deprecated ? 1 : entry.classification ? 2 : 3;
  return rank(a) - rank(b) || a.model.provider.localeCompare(b.model.provider) || a.model.id.localeCompare(b.model.id);
}

export function ModelCatalogView({ entries, canManage, savingModelId, error, onOverride }: {
  entries: ModelCatalogEntry[]; canManage: boolean; savingModelId?: string | null; error?: string | null;
  onOverride: (value: UpdateModelTierOverride) => void;
}) {
  const sorted = [...entries].sort(reviewOrder);
  const unclassified = entries.filter(entry => entry.classification?.tier === "unclassified").length;
  return <section aria-labelledby="model-catalog-heading" className="space-y-4">
    <div className="space-y-1">
      <h2 id="model-catalog-heading" className="text-lg font-semibold">Model catalog</h2>
      <p className="text-sm text-muted-foreground">
        Tiers come from a manual override first, then relative price, capability, and finally a low-confidence name hint.
        Unclassified models never receive work until you set a tier.
      </p>
    </div>
    {unclassified > 0 && <p role="status" className="text-sm font-medium text-destructive">
      {unclassified === 1 ? "1 model needs review." : `${unclassified} models need review.`}
    </p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {sorted.length === 0 ? <p className="text-sm text-muted-foreground">No models were discovered from the configured adapters.</p> :
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">Provider</th>
              <th scope="col" className="px-3 py-2 font-medium">Model</th>
              <th scope="col" className="px-3 py-2 font-medium">Tier</th>
              <th scope="col" className="px-3 py-2 font-medium">Decided by</th>
              <th scope="col" className="px-3 py-2 font-medium">Stage</th>
              <th scope="col" className="px-3 py-2 font-medium">Override</th>
            </tr>
          </thead>
          <tbody>{sorted.map(entry => <ModelCatalogRow key={`${entry.model.provider}:${entry.model.id}`} entry={entry}
            canManage={canManage} saving={savingModelId === entry.model.id} onOverride={onOverride} />)}</tbody>
        </table>
      </div>}
  </section>;
}

function ModelCatalogRow({ entry, canManage, saving, onOverride }: {
  entry: ModelCatalogEntry; canManage: boolean; saving: boolean; onOverride: (value: UpdateModelTierOverride) => void;
}) {
  const { model, classification, override } = entry;
  const tier = classification?.tier;
  return <tr className={`border-t border-border align-top ${tier === "unclassified" ? "bg-destructive/5" : ""}`}>
    <td className="px-3 py-2 text-muted-foreground">{model.provider}</td>
    <td className="px-3 py-2">
      <div className="font-medium">{model.displayName}</div>
      {model.displayName !== model.id && <div className="font-mono text-xs text-muted-foreground">{model.id}</div>}
    </td>
    <td className="px-3 py-2">
      {!classification ? <Badge variant="outline">Not agent-capable</Badge>
        : tier === "unclassified" ? <Badge variant="destructive">Unclassified</Badge>
          : <Badge variant="secondary">{tierLabels[tier as ModelTier]}</Badge>}
    </td>
    <td className="px-3 py-2">
      {classification?.decidedBy && <div>{signalLabels[classification.decidedBy] ?? classification.decidedBy}</div>}
      {classification && <ul className="space-y-0.5 text-xs text-muted-foreground">
        {classification.reasons.map(reason => <li key={reason}>{reason}</li>)}
      </ul>}
    </td>
    <td className="px-3 py-2">
      <div className="flex flex-wrap gap-1">
        <Badge variant="outline">{model.stage}</Badge>
        {model.deprecated && <Badge variant="destructive">Deprecated</Badge>}
      </div>
    </td>
    <td className="px-3 py-2">
      {classification && <NativeSelect aria-label={`Tier override for ${model.id}`}
        value={override?.source === "board" ? override.tier : ""} disabled={!canManage || saving}
        onChange={event => onOverride({ modelId: model.id, tier: (event.target.value || null) as ModelTier | null })}>
        <option value="">{override?.source === "env" ? `Environment (${tierLabels[override.tier]})` : "Automatic"}</option>
        {MODEL_TIERS.map(value => <option key={value} value={value}>{tierLabels[value]}</option>)}
      </NativeSelect>}
    </td>
  </tr>;
}

export function ModelCatalogSection({ companyId }: { companyId: string }) {
  const client = useQueryClient();
  const key = ["model-catalog", companyId];
  const query = useQuery({ queryKey: key, queryFn: () => modelCatalogApi.list(companyId) });
  const save = useMutation({
    mutationFn: (body: UpdateModelTierOverride) => modelCatalogApi.setOverride(companyId, body),
    onSuccess: ({ entries }) => client.setQueryData<ModelCatalogResponse>(key, current => current && { ...current, entries }),
  });
  if (query.isPending) return <p className="text-sm text-muted-foreground">Loading model catalog…</p>;
  if (query.error) return <div role="alert" className="space-y-2">
    <p className="text-sm text-destructive">Could not load the model catalog.</p>
    <Button variant="outline" onClick={() => void query.refetch()}>Try again</Button>
  </div>;
  return <ModelCatalogView entries={query.data.entries} canManage={query.data.canManage}
    savingModelId={save.isPending ? save.variables?.modelId : null} error={save.error?.message}
    onOverride={value => save.mutate(value)} />;
}
