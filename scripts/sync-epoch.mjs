// Store Epoch AI benchmark scores per model in D1, so pages read small rows
// instead of downloading and unzipping Epoch's 2.3 MB archive on a Worker
// request (the unzip and parse alone took 30-60 ms of CPU locally). Each row's
// scores include the Epoch Capabilities Index (value and interval), which is
// the value ranking's quality measure; the rest are shown on model pages.
// Runs every 6 hours from GitHub Actions.
//
// It also stores a provisional ECI for catalog models Epoch has not put in
// its index yet (src/lib/provisional.ts). The first choice is Epoch's own
// results: a model Epoch has already run on its index benchmarks is placed on
// a per-benchmark line from score to ECI over the models Epoch has scored.
// Failing that, for a model released in the last 30 days, the benchmark table
// on its Hugging Face card is fitted against the models it compares itself to. That entry ("Provisional ECI", with a
// `provisional` object naming the source and the rows used) sits in the same
// epoch_scores row, written in the same pass, so the stale-row cleanup below
// never removes a fresh one and drops it once Epoch scores the model or it
// ages out. Pages ignore it once OpenRouter benchmarks the model. When a card
// cannot be fetched, the previously stored provisional entry is kept.
//
// Uses the same parser and model matcher as the site (src/lib/epoch.ts and
// src/lib/modelMatch.ts), bundled in memory with esbuild, which `npm ci`
// already installs for the OpenNext build.
//
// Usage: node scripts/sync-epoch.mjs [--dry-run] [--zip path/to/benchmark_data.zip]
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID
// --dry-run parses and matches but writes nothing (no credentials needed).
// --zip reads a saved copy of Epoch's archive instead of downloading it (dry runs only).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { build } from "esbuild";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
try {
  for (const line of readFileSync(path.join(root, ".env.local"), "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
} catch {}

const DRY_RUN = process.argv.includes("--dry-run");
const zipArg = process.argv.indexOf("--zip");
const ZIP_PATH = zipArg >= 0 ? process.argv[zipArg + 1] : null;
if (ZIP_PATH != null && !DRY_RUN) {
  console.error("--zip is for dry runs only");
  process.exit(1);
}
const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID } = process.env;
if (!DRY_RUN && (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_D1_DATABASE_ID)) {
  console.error("Missing Cloudflare credentials");
  process.exit(1);
}

async function d1(sql, params = []) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database/${CLOUDFLARE_D1_DATABASE_ID}/query`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
    }
  );
  const data = await res.json();
  if (!data.success) throw new Error(`D1: ${JSON.stringify(data.errors)}`);
  return data.result[0]?.results ?? [];
}

async function loadLib() {
  const out = await build({
    stdin: {
      contents: `
        export * from "./src/lib/epoch.ts";
        export { buildMatchIndex } from "./src/lib/modelMatch.ts";
        export { computeEpochProvisionals, computeProvisionals, fetchReadme, pickProvisionals, provisionalEntry, provisionalOf, provisionalCandidates } from "./src/lib/provisional.ts";
      `,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "warning",
  });
  const code = out.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

const {
  EPOCH_ZIP_URL,
  buildMatchIndex,
  epochFromZip,
  epochRows,
  eciOf,
  parseEpochScores,
  computeEpochProvisionals,
  computeProvisionals,
  fetchReadme,
  pickProvisionals,
  provisionalEntry,
  provisionalOf,
} = await loadLib();

console.log("Fetching the OpenRouter model list…");
const orRes = await fetch("https://openrouter.ai/api/v1/models", { headers: { Accept: "application/json" } });
if (!orRes.ok) {
  console.error(`OpenRouter returned ${orRes.status}`);
  process.exit(1);
}
const orModels = ((await orRes.json()).data ?? []).filter((m) => typeof m?.id === "string");
const candidates = orModels.map((m) => ({ id: m.id, name: typeof m.name === "string" ? m.name : undefined }));
if (candidates.length === 0) {
  console.error("OpenRouter model list is empty");
  process.exit(1);
}

let zipBuf;
if (ZIP_PATH) {
  console.log(`Reading ${ZIP_PATH}…`);
  const b = readFileSync(ZIP_PATH);
  zipBuf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
} else {
  console.log(`Fetching ${EPOCH_ZIP_URL}…`);
  const zipRes = await fetch(EPOCH_ZIP_URL, { headers: { Accept: "application/zip" } });
  if (!zipRes.ok) {
    console.error(`${EPOCH_ZIP_URL} returned ${zipRes.status}`);
    process.exit(1);
  }
  zipBuf = await zipRes.arrayBuffer();
}
const t0 = performance.now();
const { files, snap } = await epochFromZip(zipBuf, buildMatchIndex(candidates));
console.log(`Parsed and matched ${Object.keys(snap.byModel).length} models in ${Math.round(performance.now() - t0)} ms.`);
for (const [name, c] of Object.entries(snap.coverage)) {
  console.log(`  ${name}: ${c.matchedModels} of ${c.models} matched${c.unmatched.length ? `, ${c.unmatched.length} unmatched` : ""}`);
}

// Provisional ECIs for new models Epoch has not scored, from their model cards.
const eciById = new Map();
for (const [id, scores] of Object.entries(snap.byModel)) {
  const e = eciOf(scores);
  if (e) eciById.set(id, e.value);
}
console.log("Fitting provisional ECIs from Epoch's own results for models it has run but not indexed…");
const fromEpoch = computeEpochProvisionals({
  files,
  snap,
  models: orModels.map((m) => ({ id: m.id, created: Number(m.created) })),
  eci: eciById,
  now: new Date(),
});
for (const line of fromEpoch.log) console.log(`  ${line}`);
console.log("Fitting provisional ECIs from new models' Hugging Face cards…");
const prov = await computeProvisionals({
  models: orModels.map((m) => ({
    id: m.id,
    name: typeof m.name === "string" ? m.name : m.id,
    created: Number(m.created),
    hugging_face_id: typeof m.hugging_face_id === "string" ? m.hugging_face_id : null,
  })),
  eci: eciById,
  now: new Date(),
  fetchText: fetchReadme,
  skip: new Set(Object.keys(fromEpoch.scores)),
});
for (const line of prov.log) console.log(`  ${line}`);
if (prov.failed.length && !DRY_RUN) {
  // A card that could not be fetched keeps its previous provisional ECI, so a
  // Hugging Face outage does not drop new models from the ranking.
  const prev = await d1(
    `select model_id, scores from epoch_scores where model_id in (${prov.failed.map(() => "?").join(", ")})`,
    prov.failed
  );
  for (const r of prev) {
    const p = provisionalOf(parseEpochScores(r.scores));
    if (p) {
      prov.scores[r.model_id] = p;
      console.log(`  ${r.model_id}: kept the stored provisional ECI ${p.value.toFixed(1)}`);
    }
  }
}
// Epoch's own results beat a model card.
const provisional = pickProvisionals(fromEpoch.scores, prov.scores);
for (const [id, score] of Object.entries(provisional)) {
  (snap.byModel[id] ??= []).push(provisionalEntry(score));
}
console.log(
  `Provisional ECIs: ${Object.keys(provisional).length} ` +
    `(${Object.keys(fromEpoch.scores).length} from Epoch's results, ${Object.keys(provisional).length - Object.keys(fromEpoch.scores).length} from cards).`
);
const rows = epochRows(snap);

if (DRY_RUN) {
  console.log("Dry run: nothing written.");
  process.exit(0);
}

const updatedAt = new Date().toISOString();
const BATCH = 10; // rows carry a few KB of JSON each; keep statements small
for (let i = 0; i < rows.length; i += BATCH) {
  const batch = rows.slice(i, i + BATCH);
  await d1(
    `insert into epoch_scores (model_id, scores, updated_at)
     values ${batch.map(() => "(?, ?, ?)").join(", ")}
     on conflict (model_id) do update set scores = excluded.scores, updated_at = excluded.updated_at`,
    batch.flatMap((r) => [r.model_id, r.scores, updatedAt])
  );
}
// Models that no longer match anything keep no stale scores.
await d1("delete from epoch_scores where updated_at < ?", [updatedAt]);
console.log("Epoch sync complete.");
