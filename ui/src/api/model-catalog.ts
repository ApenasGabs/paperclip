import type { ModelCatalogEntry, ModelCatalogResponse, UpdateModelTierOverride } from "@paperclipai/shared";
import { api } from "./client";
export const modelCatalogApi = {
  list: (companyId: string) => api.get<ModelCatalogResponse>(`/companies/${companyId}/model-catalog`),
  setOverride: (companyId: string, body: UpdateModelTierOverride) =>
    api.put<{ entries: ModelCatalogEntry[] }>(`/companies/${companyId}/model-catalog/overrides`, body),
};
