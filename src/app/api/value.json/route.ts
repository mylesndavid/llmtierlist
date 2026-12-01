import { loadValueData } from "@/lib/valueLoad";
import { toSnapshotRow } from "@/lib/valueRows";

export const dynamic = "force-dynamic";

/**
 * Balanced-preset value rows for every benchmarked model, keyed by the
 * benchmark snapshot date. Read-only; scripts/snapshot-value.mjs stores these
 * daily in value_snapshots. Models OpenRouter has not benchmarked carry
 * `estimated: true`: GPQA from Epoch AI adjusted to OpenRouter's scale, no τ²,
 * cost per task estimated from list prices, no time.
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
      estimates: data.estimates.count
        ? {
            count: data.estimates.count,
            source: "Epoch AI benchmarking hub (GPQA Diamond), CC BY 4.0",
            calibration: data.estimates.calibration,
          }
        : null,
      rows: data.result.models.map((r) => ({
        ...toSnapshotRow(r, data.snapshotDate),
        estimated: r.estimated,
        source: r.estimated ? "epoch-ai-estimate" : "openrouter",
        ...(r.model.estimate
          ? {
              epoch_gpqa: r.model.estimate.epochGpqa,
              cost_basis: r.model.estimate.costBasis,
            }
          : {}),
      })),
    },
    { headers: { "Cache-Control": "public, max-age=3600" } }
  );
}
