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
import { isEstimable } from "./estimates";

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

/** Days after release an unscored model is still listed in the table as "Not scored yet". */
export const UNSCORED_NEW_DAYS = 30;

/** A recent catalog model with no score yet: listed in the table, kept out of the chart and tiers. */
export interface UnscoredModel {
  id: string;
  name: string;
  vendor: string;
  vendorSlug: string;
  slug: string | null;
  /** YYYY-MM-DD */
  releaseDate: string;
  /** USD per 1M tokens */
  priceIn: number | null;
  priceOut: number | null;
  openWeights: boolean | null;
}

/**
 * Catalog models released in the last `days` days (by UTC day) that are not
 * among the scored models, newest first. Variant listings and aliases are
 * skipped, as everywhere else (isEstimable).
 */
export function unscoredNewModels(
  catalog: Array<CatalogRef & { price_in?: number | null; price_out?: number | null }>,
  scored: Set<string>,
  now: Date,
  days = UNSCORED_NEW_DAYS
): UnscoredModel[] {
  const today = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  return catalog
    .filter(
      (c) =>
        isEstimable(c.id) &&
        !scored.has(c.id) &&
        typeof c.release_date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(c.release_date) &&
        c.release_date >= since &&
        c.release_date <= today
    )
    .map((c) => ({
      id: c.id,
      name: c.name,
      vendor: c.vendor,
      vendorSlug: c.vendor_slug,
      slug: c.slug || null,
      releaseDate: c.release_date!,
      priceIn: c.price_in ?? null,
      priceOut: c.price_out ?? null,
      openWeights: c.license == null ? null : c.license === "open-weights",
    }))
    .sort((a, b) => b.releaseDate.localeCompare(a.releaseDate) || a.name.localeCompare(b.name));
}
