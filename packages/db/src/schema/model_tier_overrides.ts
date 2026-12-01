import { pgTable, uuid, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/** Board-set model tier overrides; they take precedence over every other tier signal. */
export const modelTierOverrides = pgTable(
  "model_tier_overrides",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    modelId: text("model_id").notNull(),
    tier: text("tier").$type<"deep" | "standard" | "fast">().notNull(),
    updatedByUserId: text("updated_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyModelUnique: uniqueIndex("model_tier_overrides_company_model_idx").on(table.companyId, table.modelId),
  }),
);
