import {
  isNewRelease,
  presetWeights,
  scoreModels,
  type BenchModel,
  type BenchmarkKey,
  type ScoreResult,
  type ScoredModel,
  type UsageStat,
  type ValueModel,
} from "./value";
import type { EciScore } from "./eci";

/**
 * Pure helpers shared by every page that shows value numbers, so a model's
 * tier, Q and value score are computed one way everywhere. No I/O here.
 */

/**
 * Attach Epoch's ECI to OpenRouter-benchmarked models by exact id. Variant
 * ids (":batch", "-pro", "~" aliases) never inherit a base model's score:
 * they get one only when the matcher stored a row under that very id.
 */
export function withEci<M extends BenchModel>(models: M[], byId: Record<string, EciScore>): M[] {
  return models.map((m) => ({ ...m, eci: Object.hasOwn(byId, m.id) ? byId[m.id] : null }));
}

/**
 * Attach LMArena text ratings by exact OpenRouter id (null: not rated).
 * With no ratings (Arena unavailable) the field stays undefined, so Arena is
 * left out of Q rather than counted as unrated everywhere.
 */
export function withArena<M extends BenchModel>(models: M[], ratings: Map<string, number> | null): M[] {
  if (!ratings) return models;
  return models.map((m) => ({ ...m, arena: ratings.get(m.id) ?? null }));
}

/** The catalog fields the value join needs. */
export interface CatalogRef {
  id: string;
  slug: string;
  name: string;
  vendor: string;
  vendor_slug: string;
  /** "open-weights" marks an open-weights model; missing means unknown */
  license?: string | null;
  /** YYYY-MM-DD; decides whether usage counts yet (see isNewRelease) */
  release_date?: string | null;
}

/**
 * Join benchmark models with the catalog and usage. Models missing from the
 * catalog keep their benchmark name and get no slug and no license. With a
 * `usageDate` (the usage snapshot day), a catalog model released less than
 * a week before it is flagged usageExcludedNew, so its usage stays out of Q.
 */
export function joinValueModels(
  bench: BenchModel[],
  catalog: Map<string, CatalogRef>,
  usage: Map<string, UsageStat> | null,
  usageDate: string | null = null
): ValueModel[] {
  return bench.map((m) => {
    const c = catalog.get(m.id);
    const u = usage?.get(m.id) ?? null;
    if (!c) return { ...m, slug: null, usage: u, openWeights: null };
    const out: ValueModel = {
      ...m,
      name: c.name,
      vendor: c.vendor,
      vendorSlug: c.vendor_slug,
      slug: c.slug,
      usage: u,
      openWeights: c.license == null ? null : c.license === "open-weights",
    };
    if (usage && isNewRelease(c.release_date, usageDate)) out.usageExcludedNew = true;
    return out;
  });
}

/** Score with the Balanced preset (the default everywhere outside the tier list controls). */
export function scoreBalanced(models: ValueModel[]): ScoreResult<ValueModel> {
  return scoreModels(models, presetWeights("balanced"));
}

/** One row of the value_snapshots table. Column names match db/schema.sql. */
export interface ValueSnapshotRow {
  day: string;
  model_id: string;
  q: number;
  value_score: number;
  tier: string;
  gpqa: number | null;
  tau: number | null;
  cost_per_task: number | null;
  time_per_task_s: number | null;
  usage_rank: number | null;
}

const round = (v: number, places: number) => {
  const f = 10 ** places;
  return Math.round(v * f) / f;
};
const sig = (v: number | null) => (v == null ? null : Number(v.toPrecision(4)));

const acc = (r: ScoredModel<ValueModel>, k: BenchmarkKey) => {
  const m = r.model.metrics[k];
  return m ? round(m.accuracy, 4) : null;
};

/** Map a scored model to its snapshot row for `day` (the benchmark snapshot date). */
export function toSnapshotRow(r: ScoredModel<ValueModel>, day: string): ValueSnapshotRow {
  return {
    day,
    model_id: r.model.id,
    q: round(r.quality, 2),
    value_score: round(r.score, 2),
    tier: r.tier,
    gpqa: acc(r, "gpqa_diamond"),
    tau: acc(r, "tau_bench_verified_airline"),
    cost_per_task: sig(r.cost),
    time_per_task_s: sig(r.timeS),
    usage_rank: r.model.usage?.rank ?? null,
  };
}
