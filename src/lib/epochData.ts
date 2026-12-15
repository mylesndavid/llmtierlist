import "server-only";
import { unstable_rethrow } from "next/navigation";
import { d1Query } from "./d1";
import { cachedJson } from "./edgeCache";
import { EPOCH_ZIP_URL, eciOf, epochFromZip, parseEpochScores, type EpochScore } from "./epoch";
import type { EciScore } from "./eci";
import { buildMatchIndex } from "./modelMatch";
import { loadOpenRouterModels } from "./openrouterCatalog";
import {
  computeEpochProvisionals,
  computeProvisionals,
  fetchReadme,
  pickProvisionals,
  provisionalOf,
  withoutProvisional,
} from "./provisional";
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
    return withoutProvisional(parseEpochScores(rows[0]?.scores));
  } catch (err) {
    unstable_rethrow(err);
    console.error("epoch: scores unavailable:", err instanceof Error ? err.message : err);
    return [];
  }
}

export type EciLoad =
  | {
      ok: true;
      /** Epoch AI's own ECI by OpenRouter id */
      byId: Record<string, EciScore>;
      /**
       * Provisional ECIs the sync fitted from Epoch's own results or labs' model cards for new models
       * Epoch has not scored (see provisional.ts); never Epoch's data
       */
      provisional: Record<string, EciScore>;
      source: "d1" | "zip";
    }
  | { ok: false; error: string };

interface EciData {
  byId: Record<string, EciScore>;
  provisional: Record<string, EciScore>;
}

// v1 held GPQA Diamond only (the earlier estimate path); v2 held the ECI; v3 adds provisional ECIs.
const ECI_CACHE_KEY = "epoch-eci-v3";
const TTL_S = 6 * 60 * 60;

/** Epoch Capabilities Index (and stored provisional ECIs) per model from the epoch_scores rows. Throws on failure. */
async function eciFromD1(): Promise<EciData> {
  const rows = await d1Query<{ model_id: string; scores: string }>("select model_id, scores from epoch_scores");
  const out: EciData = { byId: {}, provisional: {} };
  for (const r of rows) {
    const scores = parseEpochScores(r.scores);
    const e = eciOf(scores);
    if (e) out.byId[r.model_id] = e;
    const p = provisionalOf(scores);
    if (p && !e) out.provisional[r.model_id] = p;
  }
  return out;
}

/**
 * Local development only: parse Epoch's archive directly, as the daily sync
 * does, when D1 is not reachable (no credentials), so the ranking can be
 * previewed. It also computes provisional ECIs (Epoch's own results first,
 * then new models' cards), as the sync does. Production pages read the stored rows only.
 */
async function eciFromZip(): Promise<EciData> {
  const [res, or] = await Promise.all([
    fetch(EPOCH_ZIP_URL, { headers: { Accept: "application/zip" } }),
    loadOpenRouterModels(),
  ]);
  if (!res.ok) throw new Error(`${EPOCH_ZIP_URL} returned ${res.status}`);
  if (!or.ok) throw new Error(`OpenRouter model list unavailable: ${or.error}`);
  const { files, snap } = await epochFromZip(
    await res.arrayBuffer(),
    buildMatchIndex(or.models.map((m) => ({ id: m.id, name: m.name })))
  );
  const out: EciData = { byId: {}, provisional: {} };
  for (const [id, scores] of Object.entries(snap.byModel)) {
    const e = eciOf(scores);
    if (e) out.byId[id] = e;
  }
  try {
    const eci = new Map(Object.entries(out.byId).map(([id, e]) => [id, e.value]));
    const now = new Date();
    const fromEpoch = computeEpochProvisionals({ files, snap, models: or.models, eci, now });
    const run = await computeProvisionals({
      models: or.models,
      eci,
      now,
      fetchText: fetchReadme,
      skip: new Set(Object.keys(fromEpoch.scores)),
    });
    out.provisional = pickProvisionals(fromEpoch.scores, run.scores);
  } catch (err) {
    console.error("provisional eci: dev fallback failed:", err instanceof Error ? err.message : err);
  }
  return out;
}

/** How often an isolate asks D1 whether the sync has written new rows. */
const VERSION_CHECK_S = 5 * 60;

let memory: { data: EciData; source: "d1" | "zip"; ts: number; version: string | null } | null = null;
let lastVersion: { value: string | null; ts: number } | null = null;

export function resetEpochEciMemoryCache() {
  memory = null;
  lastVersion = null;
}

/**
 * The newest epoch_scores write, checked at most every few minutes per isolate.
 * The sync rewrites every row in one pass, so this changes whenever it runs.
 */
async function storedVersion(): Promise<string | null> {
  if (lastVersion && Date.now() - lastVersion.ts < VERSION_CHECK_S * 1000) return lastVersion.value;
  const rows = await d1Query<{ v: string | null }>("select max(updated_at) as v from epoch_scores");
  lastVersion = { value: rows[0]?.v ?? null, ts: Date.now() };
  return lastVersion.value;
}

/**
 * Epoch Capabilities Index for every matched model, from D1. Cached per isolate
 * and per colo under a key that includes the latest sync time, so a sync shows
 * within minutes instead of after the 6h TTL. Under `next dev` only, a missing,
 * failing or empty D1 falls back to Epoch's archive. Never throws; an empty
 * table is a failure because nothing can be ranked without it.
 */
export async function loadEpochEci(): Promise<EciLoad> {
  let error = "D1 is not configured";
  if (d1Available()) {
    try {
      const version = await storedVersion();
      if (memory?.source === "d1" && memory.version === version && Date.now() - memory.ts < TTL_S * 1000) {
        return { ok: true, ...memory.data, source: "d1" };
      }
      // An empty table (sync not run yet) is cached briefly so it is retried soon.
      const data = await cachedJson(
        `${ECI_CACHE_KEY}:${version ?? "none"}`,
        (d) => (Object.keys(d.byId).length ? TTL_S : 300),
        eciFromD1
      );
      if (Object.keys(data.byId).length > 0) {
        memory = { data, source: "d1", ts: Date.now(), version };
        return { ok: true, ...data, source: "d1" };
      }
      error = "no Epoch Capabilities Index scores stored yet";
    } catch (err) {
      unstable_rethrow(err);
      error = err instanceof Error ? err.message : String(err);
      console.error("epoch eci: unavailable:", error);
    }
  }
  if (process.env.NODE_ENV === "development") {
    if (memory?.source === "zip" && Date.now() - memory.ts < TTL_S * 1000) {
      return { ok: true, ...memory.data, source: "zip" };
    }
    try {
      const data = await eciFromZip();
      memory = { data, source: "zip", ts: Date.now(), version: null };
      return { ok: true, ...data, source: "zip" };
    } catch (err) {
      unstable_rethrow(err);
      error = err instanceof Error ? err.message : String(err);
      console.error("epoch eci: dev archive fallback failed:", error);
    }
  }
  return { ok: false, error };
}
