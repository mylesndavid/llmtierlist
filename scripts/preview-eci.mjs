// Preview the value ranking: quality (Q) is a weighted mean of percentile
// ranks of 7-day OpenRouter usage, Epoch AI's Capabilities Index (estimated
// from OpenRouter's GPQA and τ² where Epoch has no ECI), OpenRouter's
// τ²-bench airline and the LMArena text rating (missing τ²/Arena percentiles
// estimated from the others); cost and time from OpenRouter's benchmark runs
// (estimated from list prices for models OpenRouter has not benchmarked).
// New models neither Epoch nor OpenRouter has scored get a provisional ECI
// fitted from their Hugging Face card's benchmark table (as
// scripts/sync-epoch.mjs stores it) or from src/data/provisional.json, and a
// model released less than 7 days before the usage data has its usage left
// out of Q; both are listed at the end.
// Read-only and needs no secrets: it downloads OpenRouter's benchmark and
// rankings exports and model list, Epoch AI's archive and LMArena's
// leaderboard (Hugging Face datasets-server, as the site does) and new models'
// Hugging Face cards, then runs the site's own code (src/lib/valueData.ts,
// arenaData.ts, openrouterCatalog.ts, epoch.ts, modelMatch.ts, estimates.ts,
// eci.ts, provisional.ts, valueRows.ts, value.ts),
// bundled in memory with esbuild as scripts/sync-epoch.mjs does.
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
const TOP = topArg > 0 ? Number(process.argv[topArg + 1]) || 30 : 30;
const WATCH = ["openai/gpt-6.1-terra", "google/gemini-4-neon", "anthropic/claude-haiku-5.5", "meta/muse-ember", "openai/gpt-6.2-sol"];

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
        export { loadBenchmarks, loadUsage } from "./src/lib/valueData.ts";
        export { loadArena } from "./src/lib/arenaData.ts";
        export { bestRatings } from "./src/lib/arena.ts";
        export { loadOpenRouterModels, catalogFromOpenRouter } from "./src/lib/openrouterCatalog.ts";
        export { EPOCH_ZIP_URL, epochSnapshotFromZip, eciOf } from "./src/lib/epoch.ts";
        export { buildMatchIndex } from "./src/lib/modelMatch.ts";
        export { buildEstimates, estimateInput } from "./src/lib/estimates.ts";
        export { eciFitFormula, eciFitDroppedNote, fitEci } from "./src/lib/eci.ts";
        export { joinValueModels, withArena, withEci } from "./src/lib/valueRows.ts";
        export { PRESETS, QUALITY_INPUTS, formatCost, formatSeconds, presetWeights, rankUsage, scoreModels } from "./src/lib/value.ts";
        export { computeProvisionals, fetchReadme, mergeEci, overrideScores } from "./src/lib/provisional.ts";
        export { default as provisionalOverrides } from "./src/data/provisional.json";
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

console.error("Loading OpenRouter benchmarks, usage and model list, Epoch AI archive and LMArena…");
const [bench, usageLoad, or, zip, arena] = await Promise.all([
  lib.loadBenchmarks(),
  lib.loadUsage(),
  lib.loadOpenRouterModels(),
  fetch(lib.EPOCH_ZIP_URL, { headers: { Accept: "application/zip" } }).then(async (r) => {
    if (!r.ok) throw new Error(`${lib.EPOCH_ZIP_URL} returned ${r.status}`);
    return r.arrayBuffer();
  }),
  lib.loadArena(),
]);
if (!bench.ok) throw new Error(`benchmarks: ${bench.error}`);
if (!or.ok) throw new Error(`OpenRouter models: ${or.error}`);
if (!usageLoad.ok) console.error(`usage unavailable (${usageLoad.error}): left out of Q`);
if (!arena.ok) console.error(`LMArena unavailable (${arena.error}): left out of Q`);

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
// Same as valueLoad.ts: best LMArena text rating per OpenRouter id.
let ratings = null;
if (arena.ok) {
  ratings = new Map();
  for (const [id, entries] of Object.entries(arena.byModel)) {
    const r = lib.bestRatings(entries).text;
    if (r != null) ratings.set(id, r);
  }
}
const usage = usageLoad.ok ? lib.rankUsage(usageLoad.rows, bench.permaslugs) : null;
const usageDate = usageLoad.ok ? usageLoad.snapshotDate : null;

// Provisional ECIs, as scripts/sync-epoch.mjs computes and stores them.
console.error("Fetching new models' Hugging Face cards for provisional ECIs…");
const prov = await lib.computeProvisionals({
  models: or.models,
  eci: new Map(Object.entries(eci).map(([id, e]) => [id, e.value])),
  now: new Date(),
  fetchText: lib.fetchReadme,
});
const overrides = lib.overrideScores(lib.provisionalOverrides);

const catalog = lib.catalogFromOpenRouter(or.models);
const byId = new Map(catalog.map((m) => [m.id, m]));
// Same as valueLoad.ts: provisional ECIs only reach buildEstimates (models without any OpenRouter result).
const input = lib.estimateInput(bench, catalog, lib.mergeEci(eci, prov.scores, overrides));
const est = lib.buildEstimates(input);
const models = lib.withArena(
  lib.joinValueModels([...lib.withEci(bench.models, eci), ...est], byId, usage, usageDate),
  ratings
);
const scored = Object.fromEntries(lib.PRESETS.map((p) => [p.key, lib.scoreModels(models, lib.presetWeights(p.key))]));
const balanced = scored.balanced;

const unranked = bench.models.filter((m) => !balanced.models.some((r) => r.model.id === m.id)).map((m) => m.id);
const row = (r) => ({
  rank: r.rank,
  id: r.model.id,
  quality: r.quality,
  percentiles: r.percentiles,
  arenaEstimated: r.arenaEstimated,
  tauEstimated: r.tauEstimated,
  eci: r.eci,
  eciEstimated: r.eciEstimated,
  eciProvisional: r.eciProvisional,
  usageExcludedNew: r.model.usageExcludedNew ?? false,
  arena: r.arena,
  usage: r.model.usage,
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
  usageDate: usageLoad.ok ? usageLoad.snapshotDate : null,
  arenaDate: arena.ok ? arena.dates.text ?? null : null,
  orModels: bench.models.length,
  partialModels: bench.partial.length,
  eciMatched: Object.keys(eci).length,
  eciRows: snap.coverage["Epoch Capabilities Index"]?.rows ?? null,
  releasedSince: input.releasedSince,
  ranked: balanced.models.length,
  realEci: balanced.models.filter((r) => !r.eciEstimated).length,
  withArena: balanced.models.filter((r) => r.arena != null).length,
  withTau: balanced.models.filter((r) => !r.tauEstimated && r.percentiles.tau != null).length,
  withUsage: balanced.models.filter((r) => r.model.usage != null).length,
  qualityWeights: balanced.qualityWeights,
  qualityAvailable: balanced.qualityAvailable,
  imputeFits: balanced.imputeFits,
  estimatedEci: balanced.models.filter((r) => r.eciEstimated).map((r) => ({ id: r.model.id, eci: r.eci })),
  costEstimated: balanced.models.filter((r) => r.costEstimated).map((r) => r.model.id),
  unranked,
  fit: balanced.eciFit,
  top: balanced.models.slice(0, TOP).map(row),
  watch: WATCH.map((id) => balanced.models.find((r) => r.model.id === id)).filter(Boolean).map(row),
  frontier: balanced.models.filter((r) => r.frontier).sort((a, b) => a.cost - b.cost).map(row),
  presets: Object.fromEntries(
    lib.PRESETS.filter((p) => p.key !== "balanced").map((p) => [p.key, scored[p.key].models.slice(0, 10).map(row)])
  ),
  medianCost: balanced.medianCost,
  medianTimeS: balanced.medianTimeS,
  provisionalLog: prov.log,
  provisional: balanced.models
    .filter((r) => r.eciProvisional)
    .map((r) => ({
      ...row(r),
      method: r.model.eci.provisional.method,
      source: r.model.eci.provisional.source,
      raw: r.model.eci.provisional.raw ?? null,
      clamped: r.model.eci.provisional.clamped ?? false,
      compared: r.model.eci.provisional.compared,
      rows: r.model.eci.provisional.rows,
    })),
  // computed but not ranked: OpenRouter has results for them (or they are outside the estimate window)
  provisionalUnused: Object.keys({ ...prov.scores, ...overrides }).filter(
    (id) => !balanced.models.some((r) => r.model.id === id && r.eciProvisional)
  ),
  usageExcludedNew: balanced.models.filter((r) => r.model.usageExcludedNew).map(row),
};

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

const num = (v, d = 1) => (v == null ? "—" : v.toFixed(d));
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

console.log(`OpenRouter snapshot ${result.snapshotDate}; last benchmark run ${result.lastRunAt ?? "unknown"}; usage ${result.usageDate ?? "unavailable"}; LMArena text ${result.arenaDate ?? "unavailable"}`);
console.log(
  `Epoch ECI: ${result.eciRows ?? "?"} rows, ${result.eciMatched} matched to OpenRouter ids. ` +
    `${result.orModels} models with both OpenRouter benchmarks, ${result.partialModels} with one only (not ranked).`
);

console.log(`\nQuality inputs over the ${result.ranked} ranked models:`);
console.log(`  Epoch's own ECI:   ${result.realEci} (estimated: ${result.estimatedEci.length})`);
console.log(`  LMArena rating:    ${result.withArena} (rest estimated)`);
console.log(`  OpenRouter τ²:     ${result.withTau} (rest estimated)`);
console.log(`  in usage top list: ${result.withUsage} (rest count as lowest usage)`);
console.log(`  weights: ${lib.QUALITY_INPUTS.map((q) => `${q.label} ${result.qualityWeights[q.key]}`).join(", ")}; available: ${result.qualityAvailable.join(", ")}`);
console.log(`  percentile fits behind estimates (target ≈ a + b × source):`);
for (const f of result.imputeFits) {
  console.log(`    ${pad(f.target, 6)} from ${pad(f.source, 6)} a ${lpad(num(f.intercept), 6)}  b ${lpad(num(f.slope, 3), 6)}  n ${lpad(f.n, 3)}  R² ${f.r2.toFixed(2)}`);
}
console.log(
  `  OpenRouter has not benchmarked (cost from list prices, released since ${result.releasedSince ?? "any date"}): ${result.costEstimated.length}` +
    (result.costEstimated.length ? `\n    ${result.costEstimated.join(", ")}` : "")
);
if (result.unranked.length) console.log(`  OpenRouter-benchmarked but unranked (no ECI and no fit): ${result.unranked.join(", ")}`);

const f = result.fit;
console.log(
  f
    ? `\nECI fit over ${f.n} models with ECI and both OpenRouter results: ${lib.eciFitFormula(f)}, R² ${f.r2.toFixed(3)}, RMSE ${f.rmse.toFixed(2)}` +
        (f.dropped.length ? `\n  ${lib.eciFitDroppedNote(f)}.` : "")
    : "\nECI fit: none (too few models with ECI and both OpenRouter results)"
);

const pctCell = (r, k) => {
  const v = r.percentiles[k];
  const e = (k === "arena" && r.arenaEstimated) || (k === "tau" && r.tauEstimated);
  return v == null ? "—" : `${v.toFixed(0)}${e ? "e" : ""}`;
};
const header = [
  lpad("#", 3), pad("model", 40), lpad("Q", 5), lpad("use%", 5), lpad("eci%", 5), lpad("tau%", 5), lpad("are%", 5),
  lpad("ECI", 9), lpad("Arena", 6), lpad("cost", 9), lpad("time", 8), lpad("score", 6), " tier", " frontier",
].join(" ");
const line = (r) =>
  [
    lpad(r.rank, 3),
    pad(r.id, 40),
    lpad(num(r.quality), 5),
    lpad(r.usageExcludedNew ? "new" : pctCell(r, "usage"), 5),
    lpad(pctCell(r, "eci"), 5),
    lpad(pctCell(r, "tau"), 5),
    lpad(pctCell(r, "arena"), 5),
    lpad(`${num(r.eci)}${r.eciEstimated ? "e" : r.eciProvisional ? "p" : ""}`, 9),
    lpad(r.arena == null ? "—" : Math.round(r.arena), 6),
    lpad(`${r.costEstimated ? "~" : ""}${lib.formatCost(r.cost)}`, 9),
    lpad(lib.formatSeconds(r.timeS), 8),
    lpad(num(r.score), 6),
    `  ${pad(r.tier, 3)}`,
    r.frontier ? " yes" : "",
  ].join(" ");

const presetLabel = (key) => {
  const p = lib.PRESETS.find((x) => x.key === key);
  return `${p.label}: cost weight ${p.costWeight}, time weight ${p.timeWeight}`;
};

console.log(`\nTop ${TOP} by value score (${presetLabel("balanced")}; median ${lib.formatCost(result.medianCost)}, ${lib.formatSeconds(result.medianTimeS)} per task). e = estimated:`);
console.log(header);
for (const r of result.top) console.log(line(r));

console.log(`\nWatched models (Balanced):`);
console.log(header);
for (const r of result.watch) console.log(line(r));

console.log(`\nFrontier, quality (Q) against cost (${result.frontier.length} models, cheapest first):`);
console.log(header);
for (const r of result.frontier) console.log(line(r));

for (const [key, rows] of Object.entries(result.presets)) {
  console.log(`\nTop 10 under "${presetLabel(key)}":`);
  console.log(header);
  for (const r of rows) console.log(line(r));
}

console.log(`\nProvisional ECIs from new models' Hugging Face cards (p = provisional; ranked of ${result.ranked}):`);
for (const line of result.provisionalLog) console.log(`  ${line}`);
if (result.provisionalUnused.length) {
  console.log(`  computed but not used (OpenRouter has results, or outside the estimate window): ${result.provisionalUnused.join(", ")}`);
}
console.log(header);
for (const r of result.provisional) console.log(line(r));
for (const r of result.provisional) {
  console.log(
    `\n  ${r.id}: provisional ECI ${num(r.eci)} (${r.method}${r.clamped ? `, clamped from ${num(r.raw)}` : ""}) — rank ${r.rank}, tier ${r.tier}, Q ${num(r.quality)}, score ${num(r.score)}, frontier ${r.frontier ? "yes" : "no"}`
  );
  console.log(`    source: ${r.source}`);
  console.log(`    compared: ${r.compared.map((c) => `${c.column} → ${c.id} (${num(c.eci)})`).join(", ")}`);
  for (const x of r.rows) {
    console.log(`    ${pad(x.benchmark.slice(0, 44), 44)} ${lpad(x.target, 7)} → ${lpad(num(x.predicted), 6)}  R² ${x.r2.toFixed(2)}  n ${x.models.length}`);
  }
}

console.log(`\nUsage not counted yet (released < 7 days before the ${result.usageDate ?? "usage"} snapshot):`);
console.log(header);
for (const r of result.usageExcludedNew) console.log(line(r));
