import { buildMatchIndex, matchModel, nameKeys, type MatchCandidate, type MatchIndex } from "./modelMatch";
import { fitLine, median } from "./value";
import { isEstimable } from "./estimates";
import type { EciScore } from "./eci";
import { EPOCH_HUB_URL, benchmarkLabel, csvObjects, type EpochFiles, type EpochScore, type EpochSnapshot } from "./epoch";
import {
  CLAMP_MARGIN_POINTS,
  MIN_EPOCH_ROW_MODELS,
  MIN_PROVISIONAL_ROWS,
  MIN_PROVISIONAL_ROW_MODELS,
  PROVISIONAL_DAYS,
} from "./provisionalText";

/**
 * Provisional ECI for brand-new models that neither Epoch AI nor OpenRouter
 * has scored yet, read from the lab's own benchmark comparison table on the
 * model's Hugging Face card. Labs compare a new model against models Epoch
 * has already scored, so each benchmark row is a small calibration set: a
 * least-squares line from the row's score to ECI over the compared models
 * predicts the new model's ECI. The provisional ECI is the median of those
 * predictions, kept within a few points of the compared models' range.
 *
 * Epoch often runs a new model on its own benchmarks days before it adds the
 * model to the index. Those results give a better estimate with the same
 * machinery: per benchmark, a line from Epoch's score to ECI over every model
 * Epoch has both for (provisionalFromEpoch). That estimate beats the card's.
 *
 * The sync (scripts/sync-epoch.mjs, every 6 hours) computes these and stores them in
 * the model's epoch_scores row; pages only read them. A hand-maintained
 * override list (src/data/provisional.json) covers models without a card
 * table, such as closed models with a launch post. All give way as soon as
 * Epoch publishes an ECI or OpenRouter benchmarks the model.
 */

/** Only models released this many days ago or less get a provisional ECI from their card. */
export const PROVISIONAL_WINDOW_DAYS = PROVISIONAL_DAYS;
/** A benchmark row is fitted only over at least this many compared models with an ECI. */
export const MIN_ROW_MODELS = MIN_PROVISIONAL_ROW_MODELS;
/** The same, for estimates from Epoch's own benchmark results. */
export const MIN_EPOCH_MODELS = MIN_EPOCH_ROW_MODELS;
/** Fewer usable rows than this: no provisional ECI. */
export const MIN_ROWS = MIN_PROVISIONAL_ROWS;
/** The estimate is kept within this many ECI points of the compared models' range. */
export const CLAMP_MARGIN = CLAMP_MARGIN_POINTS;
/** epoch_scores entry name for a stored provisional ECI (never Epoch's own data). */
export const PROVISIONAL_ECI_NAME = "Provisional ECI";
/** `source` of an estimate from Epoch's own benchmark results. */
export const EPOCH_RESULTS_SOURCE = "Epoch benchmark results";

export interface ProvisionalRow {
  /** row label as the card writes it, e.g. "DeepSWE pass@1" */
  benchmark: string;
  /** the table section the row sits in, if any */
  section: string | null;
  /**
   * the new model's score on the row; for Epoch's results, the 0-1 score as
   * Epoch scales it for the index (random baseline 0, ceiling 1)
   */
  target: number;
  /** Epoch's run the score was read from, e.g. "gpt-6.3-astra_max" (Epoch's results only) */
  version?: string;
  /** compared models the row was fitted over, when `models` is not listed */
  n?: number;
  slope: number;
  intercept: number;
  r2: number;
  /** ECI the row's fit predicts for the new model */
  predicted: number;
  /** OpenRouter ids of the compared models the row was fitted over (empty for Epoch's results, see `n`) */
  models: string[];
}

export interface ProvisionalCompared {
  /** column header as the card writes it */
  column: string;
  id: string;
  eci: number;
}

export interface ProvisionalInfo {
  /**
   * "epoch-benchmarks": fitted from Epoch's own benchmark results; "hf-readme":
   * fitted from the card's table; "override": hand-entered (src/data/provisional.json)
   */
  method: "epoch-benchmarks" | "hf-readme" | "override";
  /** where the numbers come from (the README URL, or the lab's post for an override) */
  source: string;
  /** human page for the source (the model card), when different from `source` */
  page?: string | null;
  note?: string | null;
  /** rows used, in table order (empty for an override) */
  rows: ProvisionalRow[];
  /** compared models with an ECI that at least one used row was fitted over (empty for Epoch's results, see `comparedCount`) */
  compared: ProvisionalCompared[];
  /** how many models with an ECI the used rows were fitted over, when `compared` is not listed */
  comparedCount?: number;
  /** benchmarks left out because the model scored at their ceiling (Epoch's results only) */
  atCeiling?: string[];
  /** median of the row predictions before clamping */
  raw?: number;
  /** the clamp moved the estimate */
  clamped?: boolean;
  /** YYYY-MM-DD the estimate was computed (or the override entered) */
  date: string | null;
}

// ---------------------------------------------------------------- tables

export interface ReadmeRow {
  label: string;
  section: string | null;
  /** the row, or the section it sits in, is marked internal (the lab's own unpublished benchmark) */
  internal: boolean;
  /** one per header column; index 0 (the label column) is always null */
  cells: Array<number | null>;
}

export interface ReadmeTable {
  headers: string[];
  /** the headers without superscripts and subscripts ("Motif 3<sup>314B-A13B</sup>" -> "Motif 3") */
  shortHeaders: string[];
  rows: ReadmeRow[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Visible text of a table cell: line breaks become spaces, tags and markdown emphasis go. */
export function cellText(raw: string): string {
  return decodeEntities(
    raw
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|`/g, "")
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A numeric cell: "74.2", "<b>77.9</b>", "30.2†", "**65.4**", "62.5%", "1,615".
 * Footnote marks are dropped; a trailing "± x" or "(…)" is allowed. Anything
 * else (dashes, "n/a", text) is null.
 */
export function parseScore(text: string): number | null {
  const t = cellText(text)
    .replace(/[†‡§¶*^]+/g, "")
    .replace(/%/g, "")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/^−/, "-")
    .trim();
  const m = t.match(/^[-+]?\d+(?:\.\d+)?(?=\s*(?:±.*|\(.*\))?$)/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

const isInternal = (text: string) => /\binternal\b/i.test(text);

interface RawCell {
  text: string;
  span: number;
  header: boolean;
}

const stripSup = (raw: string) => raw.replace(/<(sup|sub)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");

/**
 * Build a table from raw rows. The header is the last of the leading rows
 * made of header cells (group rows such as "Open weights" sit above the model
 * names), or the first row when there are none.
 */
function toTable(rows: RawCell[][]): ReadmeTable | null {
  let headerAt = rows.findIndex((r) => r.some((c) => c.header));
  if (headerAt < 0) headerAt = 0;
  while (headerAt + 1 < rows.length && rows[headerAt + 1].length > 0 && rows[headerAt + 1].every((c) => c.header)) {
    headerAt++;
  }
  const head = rows[headerAt];
  if (!head) return null;
  const spread = (f: (c: RawCell) => string) => head.flatMap((c) => Array.from({ length: c.span }, () => f(c)));
  const headers = spread((c) => cellText(c.text));
  if (headers.length < 3) return null;
  const out: ReadmeTable = { headers, shortHeaders: spread((c) => cellText(stripSup(c.text))), rows: [] };
  let section: string | null = null;
  for (const r of rows.slice(headerAt + 1)) {
    if (r.length === 0) continue;
    const label = cellText(r[0].text);
    const rest = r.slice(1);
    // A section row: one cell across the table, or a label with every other cell empty.
    if (rest.length === 0 || rest.every((c) => cellText(c.text) === "")) {
      if (label) section = label;
      continue;
    }
    const cells: Array<number | null> = [null];
    for (let i = 1; i < r.length; i++) {
      for (let k = 0; k < r[i].span; k++) cells.push(parseScore(r[i].text));
    }
    while (cells.length < headers.length) cells.push(null);
    out.rows.push({
      label,
      section,
      internal: isInternal(label) || (section != null && isInternal(section)),
      cells: cells.slice(0, headers.length),
    });
  }
  return out;
}

function parseHtmlTables(md: string): ReadmeTable[] {
  const out: ReadmeTable[] = [];
  for (const t of md.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows: RawCell[][] = [];
    for (const tr of t[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells: RawCell[] = [];
      for (const c of tr[1].matchAll(/<(t[hd])\b([^>]*)>([\s\S]*?)<\/t[hd]>/gi)) {
        const span = Number(c[2].match(/colspan\s*=\s*["']?(\d+)/i)?.[1] ?? 1);
        cells.push({ text: c[3], span: Number.isFinite(span) && span > 0 ? span : 1, header: c[1].toLowerCase() === "th" });
      }
      rows.push(cells);
    }
    const table = toTable(rows);
    if (table) out.push(table);
  }
  return out;
}

/** Split a markdown table line into cells, honouring escaped pipes. */
function mdCells(line: string): string[] {
  const s = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}

const MD_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function parseMarkdownTables(md: string): ReadmeTable[] {
  const lines = md.split(/\r?\n/);
  const out: ReadmeTable[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes("|") || !MD_SEPARATOR.test(lines[i + 1])) continue;
    const rows: RawCell[][] = [mdCells(lines[i]).map((text) => ({ text, span: 1, header: true }))];
    let j = i + 2;
    for (; j < lines.length && lines[j].trim().startsWith("|"); j++) {
      rows.push(mdCells(lines[j]).map((text) => ({ text, span: 1, header: false })));
    }
    const table = toTable(rows);
    if (table) out.push(table);
    i = j - 1;
  }
  return out;
}

/** Every HTML and markdown table in a model card, in that order. */
export function parseReadmeTables(md: string): ReadmeTable[] {
  // Drop HTML comments so commented-out tables are not read.
  const text = md.replace(/<!--[\s\S]*?-->/g, "");
  return [...parseHtmlTables(text), ...parseMarkdownTables(text.replace(/<table\b[\s\S]*?<\/table>/gi, ""))];
}

// ---------------------------------------------------------------- columns

function tokens(s: string): string[] {
  return nameKeys(s).base.split("-").filter(Boolean);
}

export interface ProvisionalTarget {
  id: string;
  /** OpenRouter display name, e.g. "Amazon Ergo" */
  name: string;
  /** Hugging Face repo, e.g. "Amazon-FMR/Ergo" */
  hfId?: string | null;
}

/**
 * The header column naming the new model: every word of the header (with or
 * without its superscripts) appears in the model's id, name or repo.
 */
export function targetColumn(table: Pick<ReadmeTable, "headers" | "shortHeaders">, target: ProvisionalTarget): number {
  const known = new Set(
    [target.id, target.name, target.hfId ? target.hfId.slice(target.hfId.indexOf("/") + 1) : ""].flatMap((s) =>
      s ? tokens(s) : []
    )
  );
  for (let i = 1; i < table.headers.length; i++) {
    for (const h of [table.headers[i], table.shortHeaders[i]]) {
      const t = h ? tokens(h) : [];
      if (t.length > 0 && t.every((w) => known.has(w))) return i;
    }
  }
  return -1;
}

/**
 * The model a comparison column names, among models with an ECI: the site's
 * matcher first; failing that, the one ECI model whose name starts with the
 * column's words (cards shorten names, e.g. "Beam" for "Beam 1.0 501B A23B").
 */
export function matchColumn(
  header: string,
  index: MatchIndex,
  withEci: Array<{ id: string; keys: string[] }>,
  eci: Map<string, number>
): string | null {
  const m = matchModel(header, null, index);
  if (m.id !== null) return eci.has(m.id) ? m.id : null;
  if (m.reason === "ambiguous") return null;
  const base = nameKeys(header).base;
  if (!base) return null;
  const hits = withEci.filter((c) => c.keys.some((k) => k.startsWith(`${base}-`)));
  return hits.length === 1 ? hits[0].id : null;
}

// ---------------------------------------------------------------- estimate

export type ProvisionalResult =
  | { ok: true; value: number; info: ProvisionalInfo }
  | { ok: false; reason: string };

export interface ProvisionalContext {
  /** Epoch's ECI by OpenRouter id */
  eci: Map<string, number>;
  /** the OpenRouter list as match candidates */
  candidates: MatchCandidate[];
  index?: MatchIndex;
}

/**
 * Provisional ECI from a model card's tables. For each table naming the
 * target model in its header, the other columns are mapped to models with an
 * ECI. Every row not marked internal with at least MIN_ROW_MODELS compared
 * models scored (and a score for the target) gets a least-squares line score →
 * ECI; a row whose line does not rise is skipped (a better score must not
 * mean a lower ECI). The estimate is the median of the rows' predictions,
 * clamped to the compared models' ECI range ± CLAMP_MARGIN. Needs MIN_ROWS
 * usable rows.
 */
export function provisionalFromTables(
  tables: ReadmeTable[],
  target: ProvisionalTarget,
  ctx: ProvisionalContext,
  source: { source: string; page?: string | null; date: string | null }
): ProvisionalResult {
  const index = ctx.index ?? buildMatchIndex(ctx.candidates);
  const withEci = ctx.candidates
    .filter((c) => ctx.eci.has(c.id) && c.id !== target.id)
    .map((c) => ({ id: c.id, keys: [c.id, c.name ?? ""].filter(Boolean).map((s) => nameKeys(s).base) }));

  const calib: CalibrationRow[] = [];
  let sawTarget = false;

  for (const table of tables) {
    const ti = targetColumn(table, target);
    if (ti < 0) continue;
    sawTarget = true;
    const cols = table.headers.flatMap((h, i) => {
      if (i === 0 || i === ti) return [];
      const short = table.shortHeaders[i];
      const id =
        (short && short !== h ? matchColumn(short, index, withEci, ctx.eci) : null) ??
        matchColumn(h, index, withEci, ctx.eci);
      return id && id !== target.id ? [{ i, id, column: short || h }] : [];
    });
    for (const row of table.rows) {
      if (row.internal) continue;
      const t = row.cells[ti];
      if (t == null) continue;
      calib.push({
        benchmark: row.label,
        section: row.section,
        target: t,
        points: cols
          .filter((c) => row.cells[c.i] != null)
          .map((c) => ({ id: c.id, column: c.column, score: row.cells[c.i]!, eci: ctx.eci.get(c.id)! })),
      });
    }
  }

  if (!sawTarget) return { ok: false, reason: "no table names the model in its header" };
  const fit = fitProvisional(calib, MIN_ROW_MODELS);
  if (!fit.ok) return fit;
  return {
    ok: true,
    value: fit.value,
    info: {
      method: "hf-readme",
      source: source.source,
      page: source.page ?? null,
      rows: fit.rows,
      compared: fit.compared,
      raw: fit.raw,
      clamped: fit.clamped,
      date: source.date,
    },
  };
}

// ---------------------------------------------------------------- fit

/** One benchmark's calibration set: the new model's score and the compared models' scores and ECIs. */
export interface CalibrationRow {
  benchmark: string;
  section: string | null;
  target: number;
  /** Epoch's run the target score was read from (Epoch's results only) */
  version?: string;
  points: Array<{ id: string; column: string; score: number; eci: number }>;
}

export type ProvisionalFit =
  | {
      ok: true;
      value: number;
      raw: number;
      clamped: boolean;
      rows: ProvisionalRow[];
      /** every compared model a used row was fitted over, highest ECI first */
      compared: ProvisionalCompared[];
    }
  | { ok: false; reason: string };

/**
 * The provisional fit both sources share. Every row with at least `minModels`
 * compared models gets a least-squares line score → ECI; a row whose line does
 * not rise is skipped (a better score must not mean a lower ECI), and so is a
 * repeat of a benchmark already used. The estimate is the median of the rows'
 * predictions, clamped to the compared models' ECI range ± CLAMP_MARGIN.
 * Needs MIN_ROWS usable rows.
 */
export function fitProvisional(calib: CalibrationRow[], minModels: number): ProvisionalFit {
  const rows: ProvisionalRow[] = [];
  const compared = new Map<string, ProvisionalCompared>();
  const seen = new Set<string>();
  for (const row of calib) {
    const key = row.benchmark.toLowerCase();
    if (seen.has(key) || !Number.isFinite(row.target)) continue;
    const pts = row.points.filter((p) => Number.isFinite(p.score) && Number.isFinite(p.eci));
    if (pts.length < minModels) continue;
    const fit = fitLine(
      pts.map((p) => p.score),
      pts.map((p) => p.eci),
      minModels
    );
    if (!fit || !(fit.slope > 0)) continue;
    seen.add(key);
    rows.push({
      benchmark: row.benchmark,
      section: row.section,
      target: row.target,
      ...(row.version ? { version: row.version } : {}),
      slope: fit.slope,
      intercept: fit.intercept,
      r2: fit.r2,
      predicted: fit.intercept + fit.slope * row.target,
      models: pts.map((p) => p.id),
    });
    for (const p of pts) compared.set(p.id, { column: p.column, id: p.id, eci: p.eci });
  }
  if (rows.length < MIN_ROWS) {
    return { ok: false, reason: `${rows.length} usable benchmark row${rows.length === 1 ? "" : "s"} (need ${MIN_ROWS})` };
  }
  const raw = median(rows.map((r) => r.predicted))!;
  const ecis = [...compared.values()].map((c) => c.eci);
  const lo = Math.min(...ecis) - CLAMP_MARGIN;
  const hi = Math.max(...ecis) + CLAMP_MARGIN;
  const value = Math.min(hi, Math.max(lo, raw));
  return { ok: true, value, raw, clamped: value !== raw, rows, compared: [...compared.values()].sort((a, b) => b.eci - a.eci) };
}

// ---------------------------------------------------------------- Epoch's own results

/**
 * A scaled score at or above this is at the benchmark's ceiling. Leaving those
 * benchmarks out cut the leave-one-out error for models with ECI 160+ from
 * 1.65 to 1.16 points (bias −1.52 to −0.99) on Epoch's 2026-12-15 data.
 */
export const SATURATED_AT = 0.99;

/** Reasoning settings to read a new model's score from, in order; failing all, its best run. */
export const EPOCH_RUN_PREFERENCE = ["max", "xhigh", "high"] as const;

/** The run to read a new model's score from: `_max`, then `_xhigh`, then `_high`, else the best-scoring run. */
export function preferredRun<R extends { version: string; score: number }>(runs: R[]): R | null {
  for (const effort of EPOCH_RUN_PREFERENCE) {
    const hit = runs.filter((r) => r.version.toLowerCase().endsWith(`_${effort}`));
    if (hit.length) return hit.reduce((a, b) => (b.score > a.score ? b : a));
  }
  return runs.length ? runs.reduce((a, b) => (b.score > a.score ? b : a)) : null;
}

/** A benchmark Epoch runs itself and feeds into the index, with the scaling the index uses. */
export interface EciBenchmark {
  name: string;
  /** score Epoch counts as random guessing (0 after scaling) */
  baseline: number;
  /** score Epoch counts as the benchmark's ceiling (1 after scaling) */
  ceiling: number;
  /** Epoch's scaled score per model with an ECI, by Epoch's model name, at the run Epoch used */
  points: Map<string, number>;
}

/**
 * Epoch's own benchmarks as its index sees them. processed_data_for_eci.csv
 * holds the score Epoch feeds into the index per model and benchmark, already
 * scaled ((score − baseline) / (ceiling − baseline), clipped to 0-1) and read
 * from the run (reasoning setting) Epoch picked for that model. Only
 * benchmarks Epoch runs itself (a non-"_external" file in
 * benchmark_metadata.csv) count, and only models with a published ECI.
 */
export function eciBenchmarks(metadataCsv: string, processedCsv: string, eciByModel: Map<string, number>): EciBenchmark[] {
  const own = new Map<string, EciBenchmark>();
  for (const r of csvObjects(metadataCsv)) {
    const file = r.source_file;
    if (!r.benchmark || !file || /_external\.csv$/.test(file) || r.superseded_by) continue;
    const baseline = Number(r.random_baseline || 0);
    const ceiling = Number(r.score_ceiling || 1);
    if (!Number.isFinite(baseline) || !Number.isFinite(ceiling) || !(ceiling > baseline)) continue;
    own.set(r.benchmark, { name: r.benchmark, baseline, ceiling, points: new Map() });
  }
  for (const r of csvObjects(processedCsv)) {
    const b = own.get(r.benchmark);
    const eci = eciByModel.get(r.Model);
    const perf = r.performance === "" ? NaN : Number(r.performance);
    if (!b || eci == null || !Number.isFinite(perf)) continue;
    b.points.set(r.Model, perf);
  }
  return [...own.values()].filter((b) => b.points.size > 0);
}

/** A raw Epoch score (0-1, after the file's scale) as the index scales it. */
export function scaleForEci(score: number, b: Pick<EciBenchmark, "baseline" | "ceiling">): number {
  return Math.min(1, Math.max(0, (score - b.baseline) / (b.ceiling - b.baseline)));
}

/** Epoch's ECI per Epoch model name, from eci_scores.csv. */
export function eciByEpochModel(eciCsv: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of csvObjects(eciCsv)) {
    const v = r.eci === "" ? NaN : Number(r.eci);
    if (r.Model && Number.isFinite(v)) out.set(r.Model, v);
  }
  return out;
}

/**
 * Provisional ECI from Epoch's own results for a model it has run but not yet
 * put in its index. For each of Epoch's index benchmarks the model has a run
 * on, its score (from preferredRun, scaled as the index scales it) is placed
 * on a line from score to ECI fitted over every model with an ECI on that
 * benchmark (at least MIN_EPOCH_MODELS). Benchmarks where the model scored at
 * the ceiling are left out unless fewer than MIN_ROWS others remain. Then the
 * shared median and clamp.
 */
export function provisionalFromEpoch(
  runs: Record<string, Array<{ version: string; score: number }>>,
  benchmarks: EciBenchmark[],
  eciByModel: Map<string, number>,
  date: string | null
): ProvisionalResult {
  const calib: CalibrationRow[] = [];
  for (const b of benchmarks) {
    const run = preferredRun(runs[b.name] ?? []);
    if (!run) continue;
    calib.push({
      benchmark: benchmarkLabel(b.name),
      section: null,
      target: scaleForEci(run.score, b),
      version: run.version,
      points: [...b.points].map(([model, score]) => ({ id: model, column: model, score, eci: eciByModel.get(model)! })),
    });
  }
  if (calib.length === 0) return { ok: false, reason: "no runs on Epoch's index benchmarks" };
  // A score at the ceiling only says "at least this good": the line puts it
  // where the models that merely reached the ceiling sit, so it pulls a new
  // frontier model down. Leave those benchmarks out while enough others remain.
  const open = calib.filter((c) => c.target < SATURATED_AT);
  const openFit = fitProvisional(open, MIN_EPOCH_MODELS);
  const fit = openFit.ok ? openFit : fitProvisional(calib, MIN_EPOCH_MODELS);
  if (!fit.ok) return fit;
  const used = new Set(fit.rows.map((r) => r.benchmark));
  const atCeiling = openFit.ok ? calib.filter((c) => c.target >= SATURATED_AT && !used.has(c.benchmark)).map((c) => c.benchmark) : [];
  return {
    ok: true,
    value: fit.value,
    info: {
      method: "epoch-benchmarks",
      source: EPOCH_RESULTS_SOURCE,
      page: EPOCH_HUB_URL,
      // Rows and compared models are counted, not listed: each benchmark has dozens to hundreds.
      rows: fit.rows.map((r) => ({ ...r, n: r.models.length, models: [] })),
      compared: [],
      comparedCount: fit.compared.length,
      ...(atCeiling.length ? { atCeiling } : {}),
      raw: fit.raw,
      clamped: fit.clamped,
      date,
    },
  };
}

/**
 * Provisional ECIs from Epoch's own results for every catalog model released
 * in the window (as isEstimable allows) that has runs on Epoch's index
 * benchmarks but no ECI.
 */
export function computeEpochProvisionals(opts: {
  files: Pick<EpochFiles, "metadata" | "eci" | "processedEci">;
  snap: Pick<EpochSnapshot, "runs">;
  /** the catalog; only models released in the last PROVISIONAL_WINDOW_DAYS get one */
  models: Array<Pick<ProvisionalModel, "id" | "created">>;
  /** Epoch's ECI by OpenRouter id */
  eci: Map<string, number>;
  now: Date;
  days?: number;
}): ProvisionalRun {
  const run: ProvisionalRun = { scores: {}, failed: [], log: [] };
  if (!opts.files.eci || !opts.files.processedEci) {
    run.log.push("Epoch archive has no ECI inputs; no estimates from Epoch's results");
    return run;
  }
  const eciByModel = eciByEpochModel(opts.files.eci);
  const benchmarks = eciBenchmarks(opts.files.metadata, opts.files.processedEci, eciByModel);
  const date = opts.now.toISOString().slice(0, 10);
  const since = opts.now.getTime() / 1000 - (opts.days ?? PROVISIONAL_WINDOW_DAYS) * 86_400;
  // Older models Epoch ran but left out of its index stay out: that was Epoch's call.
  const catalog = new Set(opts.models.filter((m) => Number.isFinite(m.created) && m.created >= since).map((m) => m.id));
  for (const [id, runs] of Object.entries(opts.snap.runs ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!catalog.has(id) || !isEstimable(id) || opts.eci.has(id)) continue;
    const r = provisionalFromEpoch(runs, benchmarks, eciByModel, date);
    if (!r.ok) {
      run.log.push(`${id}: no provisional ECI from Epoch's results (${r.reason})`);
      continue;
    }
    run.scores[id] = provisionalEciScore(r.value, r.info);
    run.log.push(
      `${id}: provisional ECI ${r.value.toFixed(2)} from Epoch's results on ${r.info.rows.length} benchmarks ` +
        `(${r.info.rows.map((x) => `${x.benchmark} ${x.predicted.toFixed(1)}`).join(", ")}) over ${r.info.comparedCount} models` +
        (r.info.clamped ? ` (clamped from ${r.info.raw!.toFixed(1)})` : "")
    );
  }
  return run;
}

// ---------------------------------------------------------------- scores

/** A provisional ECI as the scoring reads it (an EciScore with `provisional` set). */
export function provisionalEciScore(value: number, info: ProvisionalInfo): EciScore {
  return { value, ciLow: null, ciHigh: null, version: null, date: info.date, provisional: info };
}

/** The epoch_scores entry that stores a provisional ECI next to a model's Epoch benchmarks. */
export function provisionalEntry(score: EciScore): EpochScore {
  const info = score.provisional!;
  return {
    benchmark: PROVISIONAL_ECI_NAME,
    label: info.method === "epoch-benchmarks" ? "Provisional ECI (Epoch benchmark results)" : "Provisional ECI (lab-reported benchmarks)",
    score: score.value,
    kind: "index",
    stderr: null,
    ciLow: null,
    ciHigh: null,
    date: info.date,
    url: info.page ?? info.source,
    logUrl: null,
    version: "",
    provisional: info,
  };
}

/** A stored provisional ECI, if the model's epoch_scores row has one. */
export function provisionalOf(scores: EpochScore[]): EciScore | null {
  const s = scores.find((x) => x.benchmark === PROVISIONAL_ECI_NAME && x.kind === "index");
  if (!s || !Number.isFinite(s.score) || !s.provisional || typeof s.provisional !== "object") return null;
  const info = s.provisional;
  if (typeof info.source !== "string" || !Array.isArray(info.rows) || !Array.isArray(info.compared)) return null;
  return provisionalEciScore(s.score, info);
}

/** A model's Epoch scores without the stored provisional entry (which is not Epoch's data). */
export function withoutProvisional(scores: EpochScore[]): EpochScore[] {
  return scores.filter((s) => s.benchmark !== PROVISIONAL_ECI_NAME);
}

/** One entry of the hand-maintained override list (src/data/provisional.json). */
export interface ProvisionalOverride {
  id: string;
  eci: number;
  source: string;
  note?: string | null;
}

/** Valid override entries as provisional ECI scores by id; malformed entries are skipped. */
export function overrideScores(list: unknown): Record<string, EciScore> {
  const out: Record<string, EciScore> = {};
  if (!Array.isArray(list)) return out;
  for (const o of list as Array<Partial<ProvisionalOverride>>) {
    if (!o || typeof o.id !== "string" || !o.id.includes("/")) continue;
    if (typeof o.eci !== "number" || !Number.isFinite(o.eci)) continue;
    if (typeof o.source !== "string" || !/^https?:\/\//.test(o.source)) continue;
    out[o.id] = provisionalEciScore(o.eci, {
      method: "override",
      source: o.source,
      note: typeof o.note === "string" ? o.note : null,
      rows: [],
      compared: [],
      date: null,
    });
  }
  return out;
}

/**
 * The ECI map buildEstimates reads: Epoch's own scores, then estimates from
 * Epoch's own benchmark results, then hand overrides, then card-derived
 * provisional scores. Models OpenRouter has benchmarked never reach
 * buildEstimates, so a provisional score only applies while a model has
 * neither an Epoch ECI nor OpenRouter results.
 */
export function mergeEci(
  epoch: Record<string, EciScore>,
  provisional: Record<string, EciScore>,
  overrides: Record<string, EciScore>
): Record<string, EciScore> {
  const fromEpoch = Object.fromEntries(
    Object.entries(provisional).filter(([, e]) => e.provisional?.method === "epoch-benchmarks")
  );
  return { ...provisional, ...overrides, ...fromEpoch, ...epoch };
}

/**
 * The one provisional ECI the sync stores per model: an estimate from Epoch's
 * own results beats one from the model card. Models with Epoch's ECI are never
 * in either map.
 */
export function pickProvisionals(
  fromEpoch: Record<string, EciScore>,
  fromCards: Record<string, EciScore>
): Record<string, EciScore> {
  return { ...fromCards, ...fromEpoch };
}

// ---------------------------------------------------------------- fetch

/** The OpenRouter list fields the provisional step reads. */
export interface ProvisionalModel {
  id: string;
  name: string;
  created: number;
  hugging_face_id?: string | null;
}

export const readmeUrl = (repo: string) => `https://huggingface.co/${repo}/raw/main/README.md`;

/** Catalog models that may get a provisional ECI: released in the window, with a card, without Epoch's ECI. */
export function provisionalCandidates(
  models: ProvisionalModel[],
  eci: Map<string, number>,
  now: Date,
  days = PROVISIONAL_WINDOW_DAYS
): ProvisionalModel[] {
  const since = now.getTime() / 1000 - days * 86_400;
  return models.filter(
    (m) =>
      isEstimable(m.id) &&
      !eci.has(m.id) &&
      typeof m.hugging_face_id === "string" &&
      /^[\w.-]+\/[\w.-]+$/.test(m.hugging_face_id) &&
      Number.isFinite(m.created) &&
      m.created >= since
  );
}

export interface ProvisionalRun {
  /** provisional ECI scores by OpenRouter id */
  scores: Record<string, EciScore>;
  /** ids whose card could not be fetched (network error or a non-404 failure); callers may keep an older value */
  failed: string[];
  /** one line per candidate, for sync logs */
  log: string[];
}

/**
 * Fetch the cards of every candidate and compute their provisional ECIs.
 * `fetchText` returns the body, null for a missing card (404), or throws.
 */
export async function computeProvisionals(opts: {
  models: ProvisionalModel[];
  eci: Map<string, number>;
  now: Date;
  fetchText: (url: string) => Promise<string | null>;
  /** ids that already have a better provisional ECI (from Epoch's results); their cards are not fetched */
  skip?: Set<string>;
}): Promise<ProvisionalRun> {
  const candidates: MatchCandidate[] = opts.models.map((m) => ({ id: m.id, name: m.name }));
  const index = buildMatchIndex(candidates);
  const date = opts.now.toISOString().slice(0, 10);
  const run: ProvisionalRun = { scores: {}, failed: [], log: [] };
  for (const m of provisionalCandidates(opts.models, opts.eci, opts.now)) {
    if (opts.skip?.has(m.id)) continue;
    const url = readmeUrl(m.hugging_face_id!);
    let md: string | null;
    try {
      md = await opts.fetchText(url);
    } catch (err) {
      run.failed.push(m.id);
      run.log.push(`${m.id}: card fetch failed (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (md == null) {
      run.log.push(`${m.id}: no README`);
      continue;
    }
    const r = provisionalFromTables(
      parseReadmeTables(md),
      { id: m.id, name: m.name, hfId: m.hugging_face_id },
      { eci: opts.eci, candidates, index },
      { source: url, page: `https://huggingface.co/${m.hugging_face_id}`, date }
    );
    if (!r.ok) {
      run.log.push(`${m.id}: no provisional ECI (${r.reason})`);
      continue;
    }
    run.scores[m.id] = provisionalEciScore(r.value, r.info);
    run.log.push(
      `${m.id}: provisional ECI ${r.value.toFixed(1)} from ${r.info.rows.length} rows over ${r.info.compared.length} compared models` +
        (r.info.clamped ? ` (clamped from ${r.info.raw!.toFixed(1)})` : "")
    );
  }
  return run;
}

/** A plain fetchText for computeProvisionals: body on 200, null on 404, throws otherwise. */
export async function fetchReadme(url: string): Promise<string | null> {
  const res = await fetch(url, { headers: { "User-Agent": "llmtierlist.com sync", Accept: "text/plain" } });
  if (res.status === 404 || res.status === 401) return null;
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.text();
}
