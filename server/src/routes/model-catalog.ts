import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { updateModelTierOverrideSchema, type ModelCatalogResponse, type UpdateModelTierOverride } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { canManageAiConnections } from "./ai-connections.js";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { modelCatalogService } from "../services/model-catalog.js";

export function modelCatalogRoutes(db: Db) {
  const router = Router();
  const service = modelCatalogService(db);
  router.get("/companies/:companyId/model-catalog", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    const body: ModelCatalogResponse = {
      canManage: await canManageAiConnections(db, req, companyId),
      entries: await service.list(companyId),
    };
    res.json(body);
  });
  router.put("/companies/:companyId/model-catalog/overrides", validate(updateModelTierOverrideSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId); assertBoard(req);
    if (!(await canManageAiConnections(db, req, companyId))) throw forbidden("Manage connections permission is required");
    const { modelId, tier } = req.body as UpdateModelTierOverride;
    const actor = getActorInfo(req);
    const previousTier = await service.setOverride(companyId, actor.actorId, modelId, tier);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: tier ? "model_tier_override.set" : "model_tier_override.cleared",
      entityType: "model",
      entityId: modelId,
      details: { modelId, tier, previousTier },
    });
    res.json({ entries: await service.list(companyId) });
  });
  return router;
}
