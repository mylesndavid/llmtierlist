import "server-only";
import { unstable_rethrow } from "next/navigation";
import { getBaseModelsWithStats } from "./data";
import { loadBenchmarks, loadUsage, type BenchmarkLoad, type UsageLoad } from "./valueData";
import { rankUsage, type ScoreResult, type ScoredModel, type UsageStat, type ValueModel } from "./value";
import { joinValueModels, scoreBalanced, unscoredNewModels, withArena, withEci, type UnscoredModel } from "./valueRows";
import { catalogFromOpenRouter, loadOpenRouterModels } from "./openrouterCatalog";
import type { ModelWithStats } from "./types";
import { loadEpochEci, type EciLoad } from "./epochData";
import { loadArena, type ArenaLoad } from "./arenaData";
import { bestRatings } from "./arena";
import { buildEstimates, estimateInput } from "./estimates";
import type { EciFit } from "./eci";
import { mergeEci, overrideScores } from "./provisional";
import provisionalOverrides from "../data/provisional.json";

/** Hand-entered provisional ECIs (src/data/provisional.json), for new models without a card table. */
const OVERRIDES = overrideScores(provisionalOverrides);

export interface Catalog {
  /** "d1" is the real catalog with community stats; "openrouter" is the fallback without them */
  source: "d1" | "openrouter" | "none";
  models: ModelWithStats[];
  byId: Map<string, ModelWithStats>;
  bySlug: Map<string, ModelWithStats>;
}

function catalogOf(source: Catalog["source"], models: ModelWithStats[]): Catalog {
  return {
    source,
    models,
    byId: new Map(models.map((m) => [m.id, m])),
    bySlug: new Map(models.map((m) => [m.slug, m])),
  };
}

/** Base-model catalog from D1, falling back to the OpenRouter list when D1 is unreachable. Never throws. */
export async function loadCatalog(): Promise<Catalog> {
  try {
    return catalogOf("d1", await getBaseModelsWithStats());
  } catch (err) {
    unstable_rethrow(err);
    console.error("catalog unavailable, using OpenRouter list:", err instanceof Error ? err.message : err);
  }
  const or = await loadOpenRouterModels();
  return or.ok ? catalogOf("openrouter", catalogFromOpenRouter(or.models)) : catalogOf("none", []);
}

interface ValueDataCommon {
  bench: BenchmarkLoad;
  usageLoad: UsageLoad;
  catalog: Catalog;
  /**
   * 7-day usage rank for every model in OpenRouter's published top list, not
   * only benchmarked ones; null when usage is unavailable.
   */
  usage: Map<string, UsageStat> | null;
  eci: EciLoad;
  /** LMArena leaderboards; when unavailable, Arena is left out of Q */
  arena: ArenaLoad;
}

export type ValueData = ValueDataCommon &
  (
    | {
        ok: true;
        snapshotDate: string;
        usageDate: string | null;
        /** benchmarked models joined with the catalog and usage, unscored (the home page scores them per preset) */
        models: ValueModel[];
        /** `models` scored with the Balanced preset */
        result: ScoreResult<ValueModel>;
        byId: Map<string, ScoredModel<ValueModel>>;
        /**
         * catalog models released in the last 30 days that are not ranked yet,
         * newest first: listed in the table as "Not scored yet", never ranked
         */
        unscored: UnscoredModel[];
        showUsage: boolean;
        /** at least one model has license data from the catalog */
        showOpenWeights: boolean;
        /** OpenRouter's last benchmark run (older of the two benchmarks), ISO time; null if unpublished */
        lastRunAt: string | null;
        /** models OpenRouter has not benchmarked, included in `models` with an Epoch ECI and an estimated cost (see estimates.ts) */
        estimates: { count: number };
        /** how quality was sourced for the ranked models (Balanced preset; the same for every preset) */
        quality: {
          /** ranked models with Epoch's own ECI */
          withEci: number;
          /** ranked models whose ECI is estimated from OpenRouter's GPQA and τ² */
          estimatedEci: number;
          /** ranked models with a provisional ECI from early benchmark results, Epoch's or the lab's (see provisional.ts) */
          provisionalEci: number;
          /** ranked models released too recently for usage to count in Q */
          usageExcludedNew: number;
          fit: EciFit | null;
          /** ranked models with an LMArena rating */
          withArena: number;
          /** ranked models with an OpenRouter τ² result */
          withTau: number;
          /** ranked models in OpenRouter's 7-day usage top list */
          withUsage: number;
          /** LMArena text leaderboard publish date; null when Arena is unavailable */
          arenaDate: string | null;
        };
      }
    | { ok: false; error: string }
  );

/** Best LMArena text rating per OpenRouter id; null when Arena is unavailable. */
function arenaTextRatings(arena: ArenaLoad): Map<string, number> | null {
  if (!arena.ok) return null;
  const out = new Map<string, number>();
  for (const [id, entries] of Object.entries(arena.byModel)) {
    const r = bestRatings(entries).text;
    if (r != null) out.set(id, r);
  }
  return out;
}

/**
 * The one value loader. Benchmarks, Epoch Capabilities Index, LMArena
 * ratings, 7-day usage and the catalog, joined once and scored with the
 * Balanced preset. Catalog models
 * OpenRouter has not benchmarked but Epoch AI has an ECI for join as entries
 * with an estimated cost (model.estimate). The home page, /compare, /new,
 * /buzz and /api/value.json all read from here, so a model's tier, Q and
 * value score are the same on every page. Without the ECI nothing can be
 * ranked, so that is reported like missing benchmarks (ok: false). Pass
 * `catalog` when the caller already loaded it. Never throws.
 */
export async function loadValueData(catalog?: Catalog): Promise<ValueData> {
  const [bench, usageLoad, cat, eci, arena] = await Promise.all([
    loadBenchmarks(),
    loadUsage(),
    catalog ?? loadCatalog(),
    loadEpochEci(),
    loadArena(),
  ]);
  const usage = usageLoad.ok ? rankUsage(usageLoad.rows, bench.ok ? bench.permaslugs : {}) : null;
  const common: ValueDataCommon = { bench, usageLoad, catalog: cat, usage, eci, arena };
  if (!bench.ok) return { ...common, ok: false, error: bench.error };
  if (!eci.ok) return { ...common, ok: false, error: `Epoch Capabilities Index unavailable: ${eci.error}` };

  // Provisional ECIs reach only buildEstimates, which skips every model with
  // an OpenRouter result; Epoch's own ECI always wins.
  const est = buildEstimates(estimateInput(bench, cat.models, mergeEci(eci.byId, eci.provisional, OVERRIDES)));
  const usageDate = usageLoad.ok ? usageLoad.snapshotDate : null;
  const models = withArena(
    joinValueModels([...withEci(bench.models, eci.byId), ...est], cat.byId, usage, usageDate),
    arenaTextRatings(arena)
  );
  const result = scoreBalanced(models);
  const estimatedEci = result.models.filter((r) => r.eciEstimated).length;
  const provisionalEci = result.models.filter((r) => r.eciProvisional).length;
  return {
    ...common,
    ok: true,
    snapshotDate: bench.snapshotDate,
    usageDate,
    models,
    result,
    byId: new Map(result.models.map((r) => [r.model.id, r])),
    unscored: unscoredNewModels(cat.models, new Set(result.models.map((r) => r.model.id)), new Date()),
    showUsage: usage != null,
    showOpenWeights: models.some((m) => m.openWeights != null),
    lastRunAt: bench.lastRunAt ?? null,
    estimates: { count: est.length },
    quality: {
      withEci: result.models.length - estimatedEci - provisionalEci,
      estimatedEci,
      provisionalEci,
      usageExcludedNew: result.models.filter((r) => r.model.usageExcludedNew).length,
      fit: result.eciFit,
      withArena: result.models.filter((r) => r.arena != null).length,
      withTau: result.models.filter((r) => r.model.metrics.tau_bench_verified_airline != null).length,
      withUsage: result.models.filter((r) => r.model.usage != null).length,
      arenaDate: arena.ok ? (arena.dates.text ?? null) : null,
    },
  };
}
