import "server-only";
import { unstable_rethrow } from "next/navigation";
import { getModelBySlug } from "./data";
import { catalogFromOpenRouter, loadOpenRouterModels } from "./openrouterCatalog";
import type { ModelWithStats } from "./types";
import { d1Available } from "./xPanelStore";

export type ModelPageModel = {
  model: ModelWithStats;
  /**
   * "d1": the catalog row, with votes and reviews. "openrouter": the model is
   * in OpenRouter's live list but not in D1 yet (the catalog sync has not run
   * since it was added) or D1 is unreachable; no community data.
   */
  source: "d1" | "openrouter";
  /** with source "openrouter": whether D1 answered without the model or could not be read */
  reason?: "not-in-catalog" | "catalog-unavailable";
};

/**
 * The model behind /models/<slug>: the D1 catalog row, or, when D1 has no
 * such slug (or cannot be reached), the matching entry of OpenRouter's live
 * model list, so a model added since the last catalog sync has a page instead
 * of a 404. Null when neither has it.
 */
export async function loadModelForPage(slug: string): Promise<ModelPageModel | null> {
  // Without D1 configured (local dev without credentials) go straight to the OpenRouter list.
  let reason: ModelPageModel["reason"] = "catalog-unavailable";
  if (d1Available()) {
    try {
      const model = await getModelBySlug(slug);
      if (model) return { model, source: "d1" };
      reason = "not-in-catalog";
    } catch (err) {
      unstable_rethrow(err);
      console.error("model page: catalog unavailable, trying OpenRouter:", err instanceof Error ? err.message : err);
    }
  }
  const or = await loadOpenRouterModels();
  if (!or.ok) return null;
  const model = catalogFromOpenRouter(or.models).find((m) => m.slug === slug);
  return model ? { model, source: "openrouter", reason } : null;
}
