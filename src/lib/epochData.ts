import "server-only";
import { unstable_rethrow } from "next/navigation";
import { d1Query } from "./d1";
import { cachedJson } from "./edgeCache";
import { EPOCH_ZIP_URL, eciOf, epochSnapshotFromZip, parseEpochScores, type EpochScore } from "./epoch";
import type { EciScore } from "./eci";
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

export type EciLoad =
  | { ok: true; byId: Record<string, EciScore>; source: "d1" | "zip" }
  | { ok: false; error: string };

// v1 held GPQA Diamond only (the earlier estimate path); v2 holds the ECI.
const ECI_CACHE_KEY = "epoch-eci-v2";
const TTL_S = 6 * 60 * 60;

/** Epoch Capabilities Index per model from the stored epoch_scores rows. Throws on failure. */
async function eciFromD1(): Promise<Record<string, EciScore>> {
  const rows = await d1Query<{ model_id: string; scores: string }>("select model_id, scores from epoch_scores");
  const out: Record<string, EciScore> = {};
  for (const r of rows) {
    const e = eciOf(parseEpochScores(r.scores));
    if (e) out[r.model_id] = e;
  }
  return out;
}

/**
 * Local development only: parse Epoch's archive directly, as the daily sync
 * does, when D1 is not reachable (no credentials), so the ranking can be
 * previewed. Production pages read the stored rows only.
 */
async function eciFromZip(): Promise<Record<string, EciScore>> {
  const res = await fetch(EPOCH_ZIP_URL, { headers: { Accept: "application/zip" } });
  if (!res.ok) throw new Error(`${EPOCH_ZIP_URL} returned ${res.status}`);
  const snap = await epochSnapshotFromZip(await res.arrayBuffer(), buildMatchIndex(await loadMatchCandidates()));
  const out: Record<string, EciScore> = {};
  for (const [id, scores] of Object.entries(snap.byModel)) {
    const e = eciOf(scores);
    if (e) out[id] = e;
  }
  return out;
}

let memory: { data: Record<string, EciScore>; source: "d1" | "zip"; ts: number } | null = null;

export function resetEpochEciMemoryCache() {
  memory = null;
}

/**
 * Epoch Capabilities Index for every matched model, from D1 (cached 6h per
 * isolate and per colo). Under `next dev` only, a missing, failing or empty
 * D1 falls back to Epoch's archive. Never throws; an empty table is a failure
 * because nothing can be ranked without it.
 */
export async function loadEpochEci(): Promise<EciLoad> {
  if (memory && Date.now() - memory.ts < TTL_S * 1000) {
    return { ok: true, byId: memory.data, source: memory.source };
  }
  let error = "D1 is not configured";
  if (d1Available()) {
    try {
      // An empty table (sync not run yet) is cached briefly so it is retried soon.
      const data = await cachedJson(ECI_CACHE_KEY, (d) => (Object.keys(d).length ? TTL_S : 300), eciFromD1);
      if (Object.keys(data).length > 0) {
        memory = { data, source: "d1", ts: Date.now() };
        return { ok: true, byId: data, source: "d1" };
      }
      error = "no Epoch Capabilities Index scores stored yet";
    } catch (err) {
      unstable_rethrow(err);
      error = err instanceof Error ? err.message : String(err);
      console.error("epoch eci: unavailable:", error);
    }
  }
  if (process.env.NODE_ENV === "development") {
    try {
      const data = await eciFromZip();
      memory = { data, source: "zip", ts: Date.now() };
      return { ok: true, byId: data, source: "zip" };
    } catch (err) {
      unstable_rethrow(err);
      error = err instanceof Error ? err.message : String(err);
      console.error("epoch eci: dev archive fallback failed:", error);
    }
  }
  return { ok: false, error };
}
