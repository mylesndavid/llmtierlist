import "server-only";
import { unstable_rethrow } from "next/navigation";
import { cachedJson } from "./edgeCache";
import {
  BENCHMARKS,
  aggregateRows,
  isEligible,
  latestUsageRows,
  type BenchModel,
  type BenchRow,
  type UsageRow,
} from "./value";

/**
 * OpenRouter's daily benchmark-leaderboard export (CC BY 4.0, no auth).
 * The manifest points at the dated JSON file for the latest snapshot.
 */
export const MANIFEST_URL =
  "https://openrouter.ai/api/v1/datasets/exports/benchmark-leaderboard/latest.manifest.json";

// v2: metrics carry runs/tasks and the snapshot carries permaslugs.
// v3: the snapshot carries partial models and OpenRouter's last run date.
const CACHE_KEY = "value-benchmarks-v3";
const TTL_S = 6 * 60 * 60;

export interface BenchmarkSnapshot {
  snapshotDate: string;
  retrievedAt: string | null;
  /** models with results on both benchmarks */
  models: BenchModel[];
  /** models with a result on only one benchmark: not ranked, but never estimated either */
  partial: BenchModel[];
  /**
   * When OpenRouter last ran its benchmarks (the older of the per-benchmark
   * times in the manifest's benchmark_provenance); null when not published
   */
  lastRunAt: string | null;
  /** model_permaslug -> model_slug pairs from every row, for mapping usage data */
  permaslugs: Record<string, string>;
}

export type BenchmarkLoad =
  | ({ ok: true } & BenchmarkSnapshot)
  | { ok: false; error: string };

interface Provenance {
  last_run_by_benchmark?: Record<string, string | null | undefined>;
}

interface Manifest {
  files?: { json?: { url?: string } };
  benchmark_provenance?: Provenance;
}

interface Export {
  snapshot_date?: string;
  retrieved_at?: string;
  rows?: BenchRow[];
  benchmark_provenance?: Provenance;
}

/** The older of the per-benchmark last-run times we use, as an ISO string; null if none parse. */
export function lastRunOf(p: Provenance | undefined): string | null {
  const times = BENCHMARKS.map((b) => p?.last_run_by_benchmark?.[b.key])
    .filter((t): t is string => typeof t === "string" && Number.isFinite(Date.parse(t)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return times[0] ?? null;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    next: { revalidate: TTL_S },
  });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return (await res.json()) as T;
}

async function fetchSnapshot(): Promise<BenchmarkSnapshot> {
  const manifest = await getJson<Manifest>(MANIFEST_URL);
  const url = manifest.files?.json?.url;
  if (!url) throw new Error("manifest has no files.json.url");
  const data = await getJson<Export>(url);
  if (!Array.isArray(data.rows) || !data.snapshot_date) {
    throw new Error("benchmark export is missing rows or snapshot_date");
  }
  const all = aggregateRows(data.rows);
  const models = all.filter(isEligible);
  const partial = all.filter((m) => !isEligible(m));
  if (models.length === 0) throw new Error("benchmark export has no models with both benchmarks");
  const permaslugs: Record<string, string> = {};
  for (const r of data.rows) {
    if (r.model_permaslug && r.model_slug) permaslugs[r.model_permaslug] = r.model_slug;
  }
  return {
    snapshotDate: data.snapshot_date,
    retrievedAt: data.retrieved_at ?? null,
    models,
    partial,
    lastRunAt: lastRunOf(manifest.benchmark_provenance) ?? lastRunOf(data.benchmark_provenance),
    permaslugs,
  };
}

// Per-isolate memory first, then the colo-wide cache (which only stores
// successful loads, since a failed load throws before it is written).
let memory: { data: BenchmarkSnapshot; ts: number } | null = null;

export function resetBenchmarkMemoryCache() {
  memory = null;
}

/** Load and aggregate the latest snapshot. Never throws. */
export async function loadBenchmarks(): Promise<BenchmarkLoad> {
  if (memory && Date.now() - memory.ts < TTL_S * 1000) return { ok: true, ...memory.data };
  try {
    const data = await cachedJson(CACHE_KEY, TTL_S, fetchSnapshot);
    memory = { data, ts: Date.now() };
    return { ok: true, ...data };
  } catch (err) {
    unstable_rethrow(err); // let Next's own control-flow errors through
    const error = err instanceof Error ? err.message : String(err);
    console.error("value tier list: benchmark data unavailable:", error);
    return { ok: false, error };
  }
}

/**
 * OpenRouter's daily rankings export (CC BY 4.0, no auth): tokens per model
 * per day for the top models over the trailing 30 days.
 */
export const USAGE_MANIFEST_URL =
  "https://openrouter.ai/api/v1/datasets/exports/rankings-daily/latest.manifest.json";

const USAGE_CACHE_KEY = "value-usage-v1";

export interface UsageSnapshot {
  snapshotDate: string;
  /** rows from the latest 7 dates only */
  rows: UsageRow[];
}

export type UsageLoad = ({ ok: true } & UsageSnapshot) | { ok: false; error: string };

async function fetchUsage(): Promise<UsageSnapshot> {
  const manifest = await getJson<Manifest>(USAGE_MANIFEST_URL);
  const url = manifest.files?.json?.url;
  if (!url) throw new Error("usage manifest has no files.json.url");
  const data = await getJson<{ snapshot_date?: string; rows?: UsageRow[] }>(url);
  if (!Array.isArray(data.rows) || !data.snapshot_date) {
    throw new Error("usage export is missing rows or snapshot_date");
  }
  const rows = latestUsageRows(data.rows);
  if (rows.length === 0) throw new Error("usage export has no model rows");
  return { snapshotDate: data.snapshot_date, rows };
}

let usageMemory: { data: UsageSnapshot; ts: number } | null = null;

export function resetUsageMemoryCache() {
  usageMemory = null;
}

/** Load the latest 7 days of usage rankings. Never throws. */
export async function loadUsage(): Promise<UsageLoad> {
  if (usageMemory && Date.now() - usageMemory.ts < TTL_S * 1000) {
    return { ok: true, ...usageMemory.data };
  }
  try {
    const data = await cachedJson(USAGE_CACHE_KEY, TTL_S, fetchUsage);
    usageMemory = { data, ts: Date.now() };
    return { ok: true, ...data };
  } catch (err) {
    unstable_rethrow(err);
    const error = err instanceof Error ? err.message : String(err);
    console.error("value tier list: usage data unavailable:", error);
    return { ok: false, error };
  }
}
