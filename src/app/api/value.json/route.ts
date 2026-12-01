import { loadValueData } from "@/lib/valueLoad";
import { toSnapshotRow } from "@/lib/valueRows";

export const dynamic = "force-dynamic";

/**
 * Balanced-preset value rows for every ranked model, keyed by the benchmark
 * snapshot date. Read-only; scripts/snapshot-value.mjs stores these daily in
 * value_snapshots. `q` is the percentile rank of the model's Epoch
 * Capabilities Index (`eci`); `eci_estimated` marks an ECI estimated from
 * OpenRouter's GPQA and τ² (see `quality.eci_fit`). Models OpenRouter has not
 * benchmarked carry `cost_estimated: true`: cost per task estimated from list
 * prices, no GPQA, τ² or time.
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
        measure: "percentile rank of the Epoch Capabilities Index among ranked models",
        source: "Epoch AI, Epoch Capabilities Index (https://epoch.ai/benchmarks/eci), CC BY 4.0",
        with_eci: data.quality.withEci,
        estimated_eci: data.quality.estimatedEci,
        eci_fit: data.quality.fit,
      },
      cost_estimates: data.estimates.count
        ? { count: data.estimates.count, method: "same lab's most recent OpenRouter-benchmarked cost, scaled by list price" }
        : null,
      rows: data.result.models.map((r) => ({
        ...toSnapshotRow(r, data.snapshotDate),
        eci: Math.round(r.eci * 100) / 100,
        eci_estimated: r.eciEstimated,
        eci_ci_low: r.model.eci?.ciLow ?? null,
        eci_ci_high: r.model.eci?.ciHigh ?? null,
        cost_estimated: r.costEstimated,
        ...(r.model.estimate ? { cost_basis: r.model.estimate.costBasis } : {}),
      })),
    },
    { headers: { "Cache-Control": "public, max-age=3600" } }
  );
}
