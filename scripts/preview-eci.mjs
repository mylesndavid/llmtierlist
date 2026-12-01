// Preview the ECI-based ranking: quality from Epoch AI's Capabilities Index
// (estimated from OpenRouter's GPQA and τ² where Epoch has no ECI), cost and
// time from OpenRouter's benchmark runs (estimated from list prices for
// models OpenRouter has not benchmarked). Read-only and needs no secrets: it
// downloads OpenRouter's benchmark export and model list and Epoch AI's
// archive, then runs the site's own code (src/lib/valueData.ts,
// openrouterCatalog.ts, epoch.ts, modelMatch.ts, estimates.ts, eci.ts,
// valueRows.ts, value.ts), bundled in memory with esbuild as
// scripts/sync-epoch.mjs does.
//
// The catalog here is the OpenRouter list (the site's D1-less fallback);
// production uses the D1 catalog synced from the same list, so release dates
// used to pick reference models can differ slightly. Production reads the ECI
// from D1 rows written by scripts/sync-epoch.mjs with this same parser.
//
// Usage: node scripts/preview-eci.mjs [--json] [--top N]

import { fileURLToPath } from "node:url";
import path from "node:path";
import { build } from "esbuild";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const JSON_OUT = process.argv.includes("--json");
const topArg = process.argv.indexOf("--top");
const TOP = topArg > 0 ? Number(process.argv[topArg + 1]) || 25 : 25;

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
        export { EPOCH_ZIP_URL, epochSnapshotFromZip, eciOf } from "./src/lib/epoch.ts";
        export { buildMatchIndex } from "./src/lib/modelMatch.ts";
        export { buildEstimates, estimateInput } from "./src/lib/estimates.ts";
        export { eciFitFormula, eciFitDroppedNote, fitEci } from "./src/lib/eci.ts";
        export { joinValueModels, withEci } from "./src/lib/valueRows.ts";
        export { formatCost, formatSeconds, presetWeights, scoreModels } from "./src/lib/value.ts";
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
const eci = {};
for (const [id, scores] of Object.entries(snap.byModel)) {
  const e = lib.eciOf(scores);
  if (e) eci[id] = e;
}

const catalog = lib.catalogFromOpenRouter(or.models);
const byId = new Map(catalog.map((m) => [m.id, m]));
const input = lib.estimateInput(bench, catalog, eci);
const est = lib.buildEstimates(input);
const models = lib.joinValueModels([...lib.withEci(bench.models, eci), ...est], byId, null);
const balanced = lib.scoreModels(models, lib.presetWeights("balanced"));
const raw = lib.scoreModels(models, lib.presetWeights("raw"));

const unranked = bench.models.filter((m) => !balanced.models.some((r) => r.model.id === m.id)).map((m) => m.id);
const row = (r) => ({
  rank: r.rank,
  id: r.model.id,
  quality: r.quality,
  eci: r.eci,
  eciEstimated: r.eciEstimated,
  cost: r.cost,
  costEstimated: r.costEstimated,
  timeS: r.timeS,
  score: r.score,
  tier: r.tier,
  frontier: r.frontier,
});

const result = {
  snapshotDate: bench.snapshotDate,
  lastRunAt: bench.lastRunAt,
  orModels: bench.models.length,
  partialModels: bench.partial.length,
  eciMatched: Object.keys(eci).length,
  eciRows: snap.coverage["Epoch Capabilities Index"]?.rows ?? null,
  releasedSince: input.releasedSince,
  ranked: balanced.models.length,
  realEci: balanced.models.filter((r) => !r.eciEstimated).length,
  estimatedEci: balanced.models.filter((r) => r.eciEstimated).map((r) => ({ id: r.model.id, eci: r.eci })),
  costEstimated: balanced.models.filter((r) => r.costEstimated).map((r) => r.model.id),
  unranked,
  fit: balanced.eciFit,
  top: balanced.models.slice(0, TOP).map(row),
  frontier: balanced.models.filter((r) => r.frontier).sort((a, b) => a.cost - b.cost).map(row),
  rawTop10: raw.models.slice(0, 10).map(row),
  medianCost: balanced.medianCost,
  medianTimeS: balanced.medianTimeS,
};

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

const num = (v, d = 1) => (v == null ? "—" : v.toFixed(d));
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

console.log(`OpenRouter snapshot ${result.snapshotDate}; last benchmark run ${result.lastRunAt ?? "unknown"}`);
console.log(
  `Epoch ECI: ${result.eciRows ?? "?"} rows, ${result.eciMatched} matched to OpenRouter ids. ` +
    `${result.orModels} models with both OpenRouter benchmarks, ${result.partialModels} with one only (not ranked).`
);

console.log(`\nECI coverage of the ${result.ranked} ranked models:`);
console.log(`  Epoch's own ECI:   ${result.realEci}`);
console.log(`  estimated ECI:     ${result.estimatedEci.length}`);
console.log(
  `  of which OpenRouter has not benchmarked (cost from list prices, released since ${result.releasedSince ?? "any date"}): ${result.costEstimated.length}` +
    (result.costEstimated.length ? `\n    ${result.costEstimated.join(", ")}` : "")
);
if (result.unranked.length) console.log(`  OpenRouter-benchmarked but unranked (no ECI and no fit): ${result.unranked.join(", ")}`);
console.log(`\nEstimated ECI (${result.estimatedEci.length}):`);
for (const e of [...result.estimatedEci].sort((a, b) => b.eci - a.eci)) console.log(`  ${pad(e.id, 44)} ${num(e.eci)}`);

const f = result.fit;
console.log(
  f
    ? `\nFit over ${f.n} models with ECI and both OpenRouter results (shrunk accuracies as fractions):\n  ${lib.eciFitFormula(f)}\n  R² ${f.r2.toFixed(3)}, RMSE ${f.rmse.toFixed(2)} ECI points` +
        (f.dropped.length ? `\n  ${lib.eciFitDroppedNote(f)}.` : "")
    : "\nFit: none (too few models with ECI and both OpenRouter results)"
);
if (f?.dropped.length) {
  // For reference: the plain two-predictor fit the constraint replaced.
  const pts = balanced.models
    .filter((r) => !r.eciEstimated && !r.costEstimated)
    .map((r) => ({ gpqa: r.adjusted.gpqa_diamond, tau: r.adjusted.tau_bench_verified_airline, eci: r.eci }));
  const n = pts.length;
  const solve = (xs) => {
    // normal equations for [1, gpqa, tau]
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const b = [0, 0, 0];
    for (const p of xs) {
      const v = [1, p.gpqa, p.tau];
      for (let i = 0; i < 3; i++) {
        b[i] += v[i] * p.eci;
        for (let j = 0; j < 3; j++) A[i][j] += v[i] * v[j];
      }
    }
    for (let c = 0; c < 3; c++) {
      for (let r = c + 1; r < 3; r++) {
        const k = A[r][c] / A[c][c];
        for (let j = c; j < 3; j++) A[r][j] -= k * A[c][j];
        b[r] -= k * b[c];
      }
    }
    const x = [0, 0, 0];
    for (let r = 2; r >= 0; r--) x[r] = (b[r] - A[r].slice(r + 1).reduce((s, a, j) => s + a * x[r + 1 + j], 0)) / A[r][r];
    return x;
  };
  const [a, g, t] = solve(pts);
  const my = pts.reduce((s, p) => s + p.eci, 0) / n;
  const ssRes = pts.reduce((s, p) => s + (p.eci - (a + g * p.gpqa + t * p.tau)) ** 2, 0);
  const ssTot = pts.reduce((s, p) => s + (p.eci - my) ** 2, 0);
  console.log(
    `  Unconstrained for reference: ECI ≈ ${a.toFixed(1)} + ${g.toFixed(1)} × GPQA ${t < 0 ? "−" : "+"} ${Math.abs(t).toFixed(1)} × τ², ` +
      `R² ${(1 - ssRes / ssTot).toFixed(3)}, RMSE ${Math.sqrt(ssRes / n).toFixed(2)}`
  );
}

const header = [lpad("#", 3), pad("model", 42), lpad("Q", 5), lpad("ECI", 10), lpad("cost", 9), lpad("time", 8), lpad("score", 6), " tier", " frontier"].join(" ");
const line = (r) =>
  [
    lpad(r.rank, 3),
    pad(r.id, 42),
    lpad(num(r.quality), 5),
    lpad(`${num(r.eci)}${r.eciEstimated ? " est" : ""}`, 10),
    lpad(`${r.costEstimated ? "~" : ""}${lib.formatCost(r.cost)}`, 9),
    lpad(lib.formatSeconds(r.timeS), 8),
    lpad(num(r.score), 6),
    `  ${pad(r.tier, 3)}`,
    r.frontier ? " yes" : "",
  ].join(" ");

console.log(`\nTop ${TOP} by value score (Balanced: cost weight 6, time weight 2; median ${lib.formatCost(result.medianCost)}, ${lib.formatSeconds(result.medianTimeS)} per task):`);
console.log(header);
for (const r of result.top) console.log(line(r));

console.log(`\nFrontier, quality (Q) against cost (${result.frontier.length} models, cheapest first):`);
console.log(header);
for (const r of result.frontier) console.log(line(r));

console.log(`\nTop 10 under "Raw intelligence" (cost 0, time 0):`);
console.log(header);
for (const r of result.rawTop10) console.log(line(r));
