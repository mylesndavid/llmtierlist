import { loadValueData } from "@/lib/valueLoad";
import { toSnapshotRow } from "@/lib/valueRows";

export const dynamic = "force-dynamic";

const round2 = (v: number) => Math.round(v * 100) / 100;
const pct = (v: number | null) => (v == null ? null : round2(v));

/**
 * Balanced-preset value rows for every ranked model, keyed by the benchmark
 * snapshot date. Read-only; scripts/snapshot-value.mjs stores these daily in
 * value_snapshots. `q` is the weighted mean (`quality.weights`) of the
 * model's percentile ranks in `percentiles`: 7-day OpenRouter usage, Epoch
 * Capabilities Index (`eci`), τ²-bench airline (`tau`) and LMArena (`arena`).
 * `eci_estimated` marks an ECI estimated from OpenRouter's GPQA and τ² (see
 * `quality.eci_fit`); `tau_estimated` and `arena_estimated` mark percentiles
 * estimated from the model's other capability percentiles (see
 * `quality.impute_fits`). Models OpenRouter has not benchmarked carry
 * `cost_estimated: true`: cost per task estimated from list prices (never
 * credited for being below the median), no GPQA, τ² or time.
 * `eci_provisional` marks a new model neither Epoch nor OpenRouter has scored
 * whose ECI is fitted from Epoch's own results on the benchmarks it has run
 * (`eci_source` "Epoch benchmark results"), or from its lab's own benchmark
 * table (or entered by hand; `eci_source` is that table's URL); `provisional`
 * lists the benchmarks used and the compared models (or, for Epoch's results,
 * their count). `usage_excluded_new` marks a model released less than
 * a week before the usage data: usage is left out of its `q`.
 *
 * After the ranked rows come catalog models released in the last 30 days that
 * have no score yet (`scored: false`, `status: "not_scored_yet"`), newest
 * first, with their release date and list prices (USD per 1M tokens). Their
 * `q`, `value_score`, `tier` and `rank` are null. Ranked rows carry
 * `scored: true`.
 */
export async function GET() {
  const data = await loadValueData();
  if (!data.ok) {
    return Response.json(
      { error: "benchmark data unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
  return Response.json(
    {
      preset: "balanced",
      snapshotDate: data.snapshotDate,
      usageDate: data.usageDate,
      source: "OpenRouter benchmark-leaderboard and rankings-daily datasets, CC BY 4.0",
      lastRunAt: data.lastRunAt,
      quality: {
        measure:
          "weighted mean of percentile ranks among ranked models: 7-day OpenRouter usage (outside the top list = lowest), " +
          "Epoch Capabilities Index, OpenRouter τ²-bench airline (sample-size adjusted) and LMArena text rating; " +
          "a missing τ² or Arena percentile is estimated from the model's other capability percentiles",
        weights: data.result.qualityWeights,
        available: data.result.qualityAvailable,
        sources: [
          "OpenRouter rankings-daily and benchmark-leaderboard datasets, CC BY 4.0",
          "Epoch AI, Epoch Capabilities Index (https://epoch.ai/benchmarks/eci), CC BY 4.0",
          "LMArena, lmarena-ai/leaderboard-dataset (https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset), CC BY 4.0",
        ],
        with_eci: data.quality.withEci,
        estimated_eci: data.quality.estimatedEci,
        provisional_eci: data.quality.provisionalEci,
        usage_excluded_new: data.quality.usageExcludedNew,
        eci_fit: data.quality.fit,
        with_arena: data.quality.withArena,
        with_tau: data.quality.withTau,
        with_usage: data.quality.withUsage,
        arena_date: data.quality.arenaDate,
        impute_fits: data.result.imputeFits.map((f) => ({
          ...f,
          intercept: round2(f.intercept),
          slope: Math.round(f.slope * 1e4) / 1e4,
          r2: Math.round(f.r2 * 1e4) / 1e4,
        })),
      },
      cost_estimates: data.estimates.count
        ? { count: data.estimates.count, method: "same lab's most recent OpenRouter-benchmarked cost, scaled by list price" }
        : null,
      unscored_new: data.unscored.length,
      rows: [
        ...data.result.models.map((r) => ({
          ...toSnapshotRow(r, data.snapshotDate),
          scored: true,
          rank: r.rank,
          eci: Math.round(r.eci * 100) / 100,
          eci_estimated: r.eciEstimated,
          eci_provisional: r.eciProvisional,
          eci_source: r.model.eci?.provisional?.source ?? null,
          ...(r.model.eci?.provisional
            ? {
                provisional: {
                  method: r.model.eci.provisional.method,
                  page: r.model.eci.provisional.page ?? null,
                  note: r.model.eci.provisional.note ?? null,
                  date: r.model.eci.provisional.date,
                  raw: r.model.eci.provisional.raw ?? null,
                  clamped: r.model.eci.provisional.clamped ?? false,
                  compared: r.model.eci.provisional.compared,
                  compared_count: r.model.eci.provisional.comparedCount ?? r.model.eci.provisional.compared.length,
                  ...(r.model.eci.provisional.atCeiling ? { at_ceiling: r.model.eci.provisional.atCeiling } : {}),
                  rows: r.model.eci.provisional.rows.map((x) => ({
                    benchmark: x.benchmark,
                    section: x.section,
                    target: x.target,
                    ...(x.version ? { version: x.version } : {}),
                    ...(x.n != null ? { n: x.n } : {}),
                    predicted: round2(x.predicted),
                    slope: Math.round(x.slope * 1e4) / 1e4,
                    r2: Math.round(x.r2 * 1e4) / 1e4,
                    models: x.models,
                  })),
                },
              }
            : {}),
          eci_ci_low: r.model.eci?.ciLow ?? null,
          eci_ci_high: r.model.eci?.ciHigh ?? null,
          arena: r.arena == null ? null : round2(r.arena),
          arena_estimated: r.arenaEstimated,
          tau_estimated: r.tauEstimated,
          percentiles: {
            usage: pct(r.percentiles.usage),
            eci: pct(r.percentiles.eci),
            tau: pct(r.percentiles.tau),
            arena: pct(r.percentiles.arena),
          },
          usage_excluded_new: r.model.usageExcludedNew ?? false,
          cost_estimated: r.costEstimated,
          ...(r.model.estimate ? { cost_basis: r.model.estimate.costBasis } : {}),
        })),
        ...data.unscored.map((u) => ({
          day: data.snapshotDate,
          model_id: u.id,
          name: u.name,
          scored: false,
          status: "not_scored_yet",
          release_date: u.releaseDate,
          price_in: u.priceIn,
          price_out: u.priceOut,
          rank: null,
          q: null,
          value_score: null,
          tier: null,
        })),
      ],
    },
    { headers: { "Cache-Control": "public, max-age=3600" } }
  );
}
