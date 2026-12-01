// Preview the Epoch-based estimates the home page adds for models OpenRouter
// has not benchmarked. Read-only and needs no secrets: it downloads
// OpenRouter's benchmark export and model list and Epoch AI's archive, then
// runs the site's own code (src/lib/valueData.ts, openrouterCatalog.ts,
// epoch.ts, modelMatch.ts, estimates.ts, valueRows.ts, value.ts), bundled in
// memory with esbuild as scripts/sync-epoch.mjs does.
//
// The catalog here is the OpenRouter list (the site's D1-less fallback);
// production uses the D1 catalog synced from the same list, so release dates
// used to pick reference models can differ slightly.
//
// Usage: node scripts/preview-estimates.mjs [--json]

import { fileURLToPath } from "node:url";
import path from "node:path";
import { build } from "esbuild";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const JSON_OUT = process.argv.includes("--json");

// Next-only modules the loaders import; outside Next they are no-ops.
const stubs = {
  name: "stubs",
  setup(b) {
    b.onResolve({ filter: /^(server-only|next\/navigation)$/ }, (a) => ({ path: a.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({
      contents: a.path === "next/navigation" ? "export function unstable_rethrow() {}" : "",
      loader: "js",
    }));
  },
};

async function loadLib() {
  const out = await build({
    stdin: {
      contents: `
        export { loadBenchmarks } from "./src/lib/valueData.ts";
        export { loadOpenRouterModels, catalogFromOpenRouter } from "./src/lib/openrouterCatalog.ts";
        export { EPOCH_ZIP_URL, epochSnapshotFromZip, epochGpqaOf } from "./src/lib/epoch.ts";
        export { buildMatchIndex } from "./src/lib/modelMatch.ts";
        export { buildEstimates, estimateInput } from "./src/lib/estimates.ts";
        export { joinValueModels, scoreBalanced } from "./src/lib/valueRows.ts";
        export { formatCost, formatPct } from "./src/lib/value.ts";
      `,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "warning",
    plugins: [stubs],
  });
  const code = out.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

const lib = await loadLib();

console.error("Loading OpenRouter benchmarks, model list and Epoch AI archive…");
const [bench, or, zip] = await Promise.all([
  lib.loadBenchmarks(),
  lib.loadOpenRouterModels(),
  fetch(lib.EPOCH_ZIP_URL, { headers: { Accept: "application/zip" } }).then(async (r) => {
    if (!r.ok) throw new Error(`${lib.EPOCH_ZIP_URL} returned ${r.status}`);
    return r.arrayBuffer();
  }),
]);
if (!bench.ok) throw new Error(`benchmarks: ${bench.error}`);
if (!or.ok) throw new Error(`OpenRouter models: ${or.error}`);

// Same parse and match as scripts/sync-epoch.mjs; the site reads the result from D1.
const snap = await lib.epochSnapshotFromZip(
  zip,
  lib.buildMatchIndex(or.models.map((m) => ({ id: m.id, name: m.name })))
);
const epoch = {};
for (const [id, scores] of Object.entries(snap.byModel)) {
  const g = lib.epochGpqaOf(scores);
  if (g) epoch[id] = g;
}

const catalog = lib.catalogFromOpenRouter(or.models);
const byId = new Map(catalog.map((m) => [m.id, m]));
const input = lib.estimateInput(bench, catalog, epoch);
const est = lib.buildEstimates(input);
// What the release window leaves out: unbenchmarked catalog models with Epoch GPQA released earlier.
const older = lib
  .buildEstimates({ ...input, releasedSince: null })
  .models.filter((m) => !est.models.some((e) => e.id === m.id))
  .map((m) => `${m.id} (${byId.get(m.id)?.release_date ?? "no date"})`);

const before = lib.scoreBalanced(lib.joinValueModels(bench.models, byId, null));
const after = lib.scoreBalanced(lib.joinValueModels([...bench.models, ...est.models], byId, null));
const scoredAfter = new Map(after.models.map((r) => [r.model.id, r]));

const frontierOf = (res) =>
  res.models
    .filter((r) => r.frontier)
    .sort((a, b) => a.cost - b.cost)
    .map((r) => ({ id: r.model.id, quality: r.quality, cost: r.cost, estimated: r.estimated }));

const estimated = est.models.map((m) => {
  const r = scoredAfter.get(m.id);
  const basis = m.estimate.costBasis;
  return {
    id: m.id,
    epochVersion: m.estimate.epochVersion,
    epochDate: m.estimate.epochDate,
    rawEpoch: m.estimate.epochGpqa,
    adjustedGpqa: m.metrics.gpqa_diamond.accuracy,
    cost: m.estimate.cost,
    reference:
      basis == null ? null : basis.kind === "median" ? "OpenRouter median tokens" : `${basis.referenceId} (${basis.mix} mix)`,
    releaseDate: byId.get(m.id)?.release_date ?? null,
    quality: r?.quality ?? null,
    score: r?.score ?? null,
    rank: r?.rank ?? null,
    tier: r?.tier ?? null,
    frontier: r?.frontier ?? false,
    thin: r ? r.thin.length > 0 : false,
  };
});

const result = {
  snapshotDate: bench.snapshotDate,
  lastRunAt: bench.lastRunAt,
  orModels: bench.models.length,
  partialModels: bench.partial.length,
  epochGpqaModels: Object.keys(epoch).length,
  calibration: est.calibration,
  releasedSince: input.releasedSince,
  estimated,
  olderNotEstimated: older,
  frontierBefore: frontierOf(before),
  frontierAfter: frontierOf(after),
  totalAfter: after.models.length,
};

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

const pct = (v) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
const num = (v, d = 1) => (v == null ? "—" : v.toFixed(d));
const pad = (s, n) => String(s).padEnd(n);

console.log(`OpenRouter snapshot ${result.snapshotDate}; last benchmark run ${result.lastRunAt ?? "unknown"}`);
console.log(
  `${result.orModels} OpenRouter-ranked models, ${result.partialModels} with one benchmark only, ` +
    `${result.epochGpqaModels} catalog models with Epoch GPQA`
);
const c = result.calibration;
console.log(
  c
    ? `\nCalibration (${c.kind}, n=${c.n}): OR GPQA = ${c.intercept.toFixed(4)} + ${c.slope.toFixed(4)} × Epoch GPQA; RMSE ${(c.rmse * 100).toFixed(2)} pts`
    : "\nCalibration: none (no overlap)"
);

console.log(`\nEstimated models (${estimated.length}, released since ${result.releasedSince ?? "any date"}):`);
console.log(
  [pad("id", 40), pad("released", 10), pad("epoch", 7), pad("adj", 7), pad("est cost", 9), pad("reference", 44), pad("Q", 5), pad("score", 6), pad("rank", 5), pad("tier", 4), pad("frontier", 8), "thin"].join(" ")
);
for (const e of [...estimated].sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9))) {
  console.log(
    [
      pad(e.id, 40),
      pad(e.releaseDate ?? "—", 10),
      pad(pct(e.rawEpoch), 7),
      pad(pct(e.adjustedGpqa), 7),
      pad(lib.formatCost(e.cost), 9),
      pad(e.reference ?? "— (no price)", 44),
      pad(num(e.quality), 5),
      pad(num(e.score), 6),
      pad(e.rank ?? "—", 5),
      pad(e.tier ?? "—", 4),
      pad(e.frontier ? "yes" : "no", 8),
      e.thin ? "†" : "",
    ].join(" ")
  );
}

console.log(
  `\nNot estimated, released before ${result.releasedSince} (${older.length}): ${older.join(", ") || "none"}`
);

const show = (list) =>
  list.map((f) => `  ${f.estimated ? "~" : " "} ${pad(f.id, 40)} Q ${num(f.quality)}  ${lib.formatCost(f.cost)}`).join("\n");
console.log(`\nFrontier now (OpenRouter only, ${result.frontierBefore.length}):\n${show(result.frontierBefore)}`);
console.log(`\nFrontier with estimates (${result.frontierAfter.length}; ~ = estimated):\n${show(result.frontierAfter)}`);
console.log(`\n${result.totalAfter} models ranked with estimates (was ${before.models.length}).`);
