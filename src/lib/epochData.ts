import "server-only";
import { unstable_rethrow } from "next/navigation";
import { d1Query } from "./d1";
import { cachedJson } from "./edgeCache";
import { EPOCH_ZIP_URL, epochGpqaOf, epochSnapshotFromZip, parseEpochScores, type EpochScore } from "./epoch";
import type { EpochGpqa } from "./estimates";
import { buildMatchIndex } from "./modelMatch";
import { loadMatchCandidates } from "./openrouterCatalog";
import { d1Available } from "./xPanelStore";

/**
 * Epoch scores for one OpenRouter id, read from the epoch_scores table that
 * scripts/sync-epoch.mjs fills daily. Unzipping and parsing Epoch's archive
 * costs too much CPU for a Worker request, so pages only read one small row.
 * Empty when the model has no scores, the table is not there yet, or D1 is
 * unreachable (local dev without credentials). Never throws.
 */
export async function getEpochForModel(id: string): Promise<EpochScore[]> {
  if (!d1Available()) return [];
  try {
    const rows = await d1Query<{ scores: string }>("select scores from epoch_scores where model_id = ?", [id]);
    return parseEpochScores(rows[0]?.scores);
  } catch (err) {
    unstable_rethrow(err);
    console.error("epoch: scores unavailable:", err instanceof Error ? err.message : err);
    return [];
  }
}

export type EpochGpqaLoad =
  | { ok: true; byId: Record<string, EpochGpqa>; source: "d1" | "zip" }
  | { ok: false; error: string };

const GPQA_CACHE_KEY = "epoch-gpqa-v1";
const TTL_S = 6 * 60 * 60;

/** GPQA Diamond per model from the stored epoch_scores rows. Throws on failure. */
async function gpqaFromD1(): Promise<Record<string, EpochGpqa>> {
  const rows = await d1Query<{ model_id: string; scores: string }>("select model_id, scores from epoch_scores");
  const out: Record<string, EpochGpqa> = {};
  for (const r of rows) {
    const g = epochGpqaOf(parseEpochScores(r.scores));
    if (g) out[r.model_id] = g;
  }
  return out;
}

/**
 * Local development only: parse Epoch's archive directly, as the daily sync
 * does, when D1 is not reachable (no credentials), so estimates can be
 * previewed. Production pages read the stored rows only.
 */
async function gpqaFromZip(): Promise<Record<string, EpochGpqa>> {
  const res = await fetch(EPOCH_ZIP_URL, { headers: { Accept: "application/zip" } });
  if (!res.ok) throw new Error(`${EPOCH_ZIP_URL} returned ${res.status}`);
  const snap = await epochSnapshotFromZip(await res.arrayBuffer(), buildMatchIndex(await loadMatchCandidates()));
  const out: Record<string, EpochGpqa> = {};
  for (const [id, scores] of Object.entries(snap.byModel)) {
    const g = epochGpqaOf(scores);
    if (g) out[id] = g;
  }
  return out;
}

let memory: { data: Record<string, EpochGpqa>; source: "d1" | "zip"; ts: number } | null = null;

export function resetEpochGpqaMemoryCache() {
  memory = null;
}

/**
 * Epoch GPQA Diamond for every matched model, from D1 (cached 6h per isolate
 * and per colo). Under `next dev` only, a missing or failing D1 falls back to
 * Epoch's archive. Never throws.
 */
export async function loadEpochGpqa(): Promise<EpochGpqaLoad> {
  if (memory && Date.now() - memory.ts < TTL_S * 1000) {
    return { ok: true, byId: memory.data, source: memory.source };
  }
  let error = "D1 is not configured";
  if (d1Available()) {
    try {
      // An empty table (sync not run yet) is cached briefly so it is retried soon.
      const data = await cachedJson(GPQA_CACHE_KEY, (d) => (Object.keys(d).length ? TTL_S : 300), gpqaFromD1);
      memory = { data, source: "d1", ts: Date.now() };
      return { ok: true, byId: data, source: "d1" };
    } catch (err) {
      unstable_rethrow(err);
      error = err instanceof Error ? err.message : String(err);
      console.error("epoch gpqa: unavailable:", error);
    }
  }
  if (process.env.NODE_ENV === "development") {
    try {
      const data = await gpqaFromZip();
      memory = { data, source: "zip", ts: Date.now() };
      return { ok: true, byId: data, source: "zip" };
    } catch (err) {
      unstable_rethrow(err);
      error = err instanceof Error ? err.message : String(err);
      console.error("epoch gpqa: dev archive fallback failed:", error);
    }
  }
  return { ok: false, error };
}
