import { bucketByScore } from "./tiers";
import type { Tier } from "./types";
import { fitEci, predictEci, type EciFit, type EciScore } from "./eci";

/**
 * Value tier list scoring. Pure functions only (no I/O), shared by the server
 * loader and the client controls that recompute tiers when weights change.
 *
 * Quality (Q) is a weighted mean of percentile ranks of four inputs: 7-day
 * OpenRouter usage, the Epoch Capabilities Index (see eci.ts), OpenRouter's
 * τ²-bench airline accuracy and the LMArena text rating. Cost and time per
 * task come from OpenRouter's GPQA Diamond and τ²-bench airline runs.
 */

export const BENCHMARKS = [
  {
    key: "gpqa_diamond",
    label: "GPQA Diamond",
    short: "GPQA",
    url: "https://openrouter.ai/benchmarks/gpqa-diamond",
  },
  {
    key: "tau_bench_verified_airline",
    label: "τ²-bench airline",
    short: "τ²",
    url: "https://openrouter.ai/benchmarks/tau2-bench-airline",
  },
] as const;

export type BenchmarkKey = (typeof BENCHMARKS)[number]["key"];
const BENCHMARK_KEYS: BenchmarkKey[] = BENCHMARKS.map((b) => b.key);

/** One row of the OpenRouter benchmark-leaderboard dataset. */
export interface BenchRow {
  benchmark: string;
  benchmark_page_url?: string;
  model_permaslug?: string;
  model_slug: string | null;
  model_name: string;
  provider_name: string;
  accuracy: number;
  accuracy_std_dev?: number | null;
  run_count?: number;
  total_questions: number;
  avg_cost_per_task_usd: number | null;
  avg_duration_per_task_ms: number | null;
  avg_output_tokens_per_task: number | null;
  last_run_timestamp?: string;
}

/** A model's result on one benchmark. */
export interface BenchMetric {
  accuracy: number; // 0–1
  cost: number | null; // USD per task
  durationMs: number | null; // per task
  outputTokens: number | null; // per task
  /** true when no auto-routing row existed and this is a mean over pinned providers */
  pinned: boolean;
  /** sum of run_count over the rows used */
  runs: number;
  /** sum of total_questions over the rows used */
  tasks: number;
}

/**
 * Shrinkage strength: each result is blended with the benchmark average as if
 * that average had been measured on this many extra tasks.
 */
export const SHRINK_TASKS = 100;

/** A result is thin when its 95% interval half-width is over this (5 percentage points). */
export const THIN_HALF_WIDTH = 0.05;

/** 95% interval half-width of an accuracy over `tasks` tasks, with a floor on the variance. */
export function halfWidth(m: Pick<BenchMetric, "accuracy" | "tasks">): number {
  if (!(m.tasks > 0)) return Infinity;
  const p = m.accuracy;
  return 1.96 * Math.sqrt(Math.max(p * (1 - p), 0.0025) / m.tasks);
}

export function isThin(m: Pick<BenchMetric, "accuracy" | "tasks">): boolean {
  return halfWidth(m) > THIN_HALF_WIDTH;
}

/** "4 runs, 196 tasks · ±5.7 pts" */
export function sampleLabel(m: Pick<BenchMetric, "accuracy" | "runs" | "tasks">): string {
  const hw = halfWidth(m);
  const runs = `${m.runs} run${m.runs === 1 ? "" : "s"}, ${m.tasks} task${m.tasks === 1 ? "" : "s"}`;
  return Number.isFinite(hw) ? `${runs} · ±${(hw * 100).toFixed(1)} pts` : runs;
}

/** (accuracy·tasks + μ·K) / (tasks + K): few-task results move toward the benchmark mean μ. */
export function shrinkAccuracy(accuracy: number, tasks: number, mean: number, k = SHRINK_TASKS): number {
  const t = Math.max(0, tasks);
  return (accuracy * t + mean * k) / (t + k);
}

/** Task-weighted mean accuracy; a plain mean when no result has tasks. */
export function benchmarkMean(ms: Array<Pick<BenchMetric, "accuracy" | "tasks">>): number {
  let sum = 0;
  let w = 0;
  for (const m of ms) {
    const t = Math.max(0, m.tasks);
    sum += m.accuracy * t;
    w += t;
  }
  if (w > 0) return sum / w;
  return ms.length ? ms.reduce((a, m) => a + m.accuracy, 0) / ms.length : 0;
}

export interface BenchModel {
  id: string; // OpenRouter slug, e.g. "z-ai/glm-5.3-flash"
  name: string; // dataset display name, vendor prefix stripped
  vendor: string;
  vendorSlug: string;
  metrics: Partial<Record<BenchmarkKey, BenchMetric>>;
  /**
   * Epoch AI's Capabilities Index for this exact OpenRouter id, when Epoch
   * has scored it. Null or absent: none (an estimate may be fitted instead).
   */
  eci?: EciScore | null;
  /**
   * LMArena text rating (best over the model's arena entries, see arena.ts).
   * Null: not rated. Undefined: Arena data not wired in or unavailable.
   */
  arena?: number | null;
  /**
   * 7-day OpenRouter usage. Null: outside the published top list (counts as
   * the lowest usage), or usage is unavailable (when no model has any).
   */
  usage?: UsageStat | null;
  /**
   * Set when OpenRouter has not benchmarked the model (see estimates.ts): it
   * has no GPQA, τ² or time per task, and its cost per task is estimated from
   * list prices. Such a model is ranked only with an Epoch ECI (or a
   * provisional one, see provisional.ts).
   */
  estimate?: ModelEstimate;
  /**
   * Released less than USAGE_DAYS days before the usage snapshot: it has not
   * had a full week to build usage, so usage is left out of its Q (the other
   * weights are renormalized) and it is left out of the usage ranking.
   */
  usageExcludedNew?: boolean;
}

/** How an estimated model's cost per task was derived. */
export type CostBasis =
  /** scaled from the same lab's most recent OpenRouter-benchmarked model by list price */
  | { kind: "reference"; referenceId: string; referenceName: string; mix: "reference" | "median" }
  /** OpenRouter-wide median tokens per task at the model's list prices (no reference from the lab) */
  | { kind: "median" };

export interface ModelEstimate {
  /** estimated USD per task; null when the catalog has no price, so it cannot be compared on cost */
  cost: number | null;
  /** null when cost is null */
  costBasis: CostBasis | null;
}

export const AUTO_ROUTING = "auto-routing";

/** OpenRouter's own harness test endpoints; their runs are not a real provider's. */
const TEST_PROVIDERS = new Set(["fakeprovider"]);

/** Mean of `value` over rows, weighted by total_questions, skipping null values. */
function weightedMean(rows: BenchRow[], value: (r: BenchRow) => number | null): number | null {
  let sum = 0;
  let weight = 0;
  for (const r of rows) {
    const v = value(r);
    if (v == null || !Number.isFinite(v)) continue;
    const w = r.total_questions > 0 ? r.total_questions : 0;
    sum += v * w;
    weight += w;
  }
  return weight > 0 ? sum / weight : null;
}

/** "Google: Gemini 4 Argon" -> { vendor: "Google", name: "Gemini 4 Argon" } */
function splitName(raw: string): { vendor: string | null; name: string } {
  const i = raw.indexOf(": ");
  if (i > 0) return { vendor: raw.slice(0, i), name: raw.slice(i + 2) };
  return { vendor: null, name: raw };
}

/**
 * Collapse dataset rows (one per model version × provider × benchmark) into one
 * metric per model and benchmark. Auto-routing rows are preferred; without one,
 * the provider rows are averaged weighted by questions and flagged as pinned.
 * Rows without a current model_slug are skipped.
 */
export function aggregateRows(rows: BenchRow[]): BenchModel[] {
  const byModel = new Map<string, Map<BenchmarkKey, BenchRow[]>>();
  for (const r of rows) {
    if (!r.model_slug) continue;
    if (TEST_PROVIDERS.has(r.provider_name.toLowerCase())) continue;
    if (!BENCHMARK_KEYS.includes(r.benchmark as BenchmarkKey)) continue;
    if (!Number.isFinite(r.accuracy)) continue;
    let benches = byModel.get(r.model_slug);
    if (!benches) byModel.set(r.model_slug, (benches = new Map()));
    const key = r.benchmark as BenchmarkKey;
    benches.set(key, [...(benches.get(key) ?? []), r]);
  }

  const out: BenchModel[] = [];
  for (const [id, benches] of byModel) {
    const metrics: BenchModel["metrics"] = {};
    let displayName: string | null = null;
    let vendorName: string | null = null;
    for (const [key, all] of benches) {
      const auto = all.filter((r) => r.provider_name === AUTO_ROUTING);
      const used = auto.length > 0 ? auto : all;
      const accuracy = weightedMean(used, (r) => r.accuracy);
      if (accuracy == null) continue;
      metrics[key] = {
        accuracy,
        cost: weightedMean(used, (r) => r.avg_cost_per_task_usd),
        durationMs: weightedMean(used, (r) => r.avg_duration_per_task_ms),
        outputTokens: weightedMean(used, (r) => r.avg_output_tokens_per_task),
        pinned: auto.length === 0,
        runs: used.reduce((s, r) => s + (Number.isFinite(r.run_count) ? r.run_count! : 0), 0),
        tasks: used.reduce((s, r) => s + (Number.isFinite(r.total_questions) ? r.total_questions : 0), 0),
      };
      for (const r of all) {
        const parts = splitName(r.model_name);
        if (parts.vendor && !vendorName) {
          vendorName = parts.vendor;
          displayName = parts.name;
        }
        if (!displayName) displayName = parts.name;
      }
    }
    const vendorSlug = id.includes("/") ? id.slice(0, id.indexOf("/")) : "";
    out.push({
      id,
      name: displayName ?? id,
      vendor: vendorName ?? vendorSlug,
      vendorSlug,
      metrics,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Percentile rank 0–100 for each value: the share of the other values that are
 * strictly lower. The best value gets 100, the worst 0, and ties share a rank.
 */
export function percentileRanks(values: number[]): number[] {
  const n = values.length;
  if (n === 0) return [];
  if (n === 1) return [100];
  const sorted = [...values].sort((a, b) => a - b);
  return values.map((v) => {
    // count of values strictly below v
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    return (lo / (n - 1)) * 100;
  });
}

/** Geometric mean; null if any value is missing or not positive. */
export function geometricMean(values: Array<number | null | undefined>): number | null {
  if (values.length === 0) return null;
  let logSum = 0;
  for (const v of values) {
    if (v == null || !(v > 0) || !Number.isFinite(v)) return null;
    logSum += Math.log(v);
  }
  return Math.exp(logSum / values.length);
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The inputs Q is built from, in slider order. */
export const QUALITY_INPUTS = [
  {
    key: "usage",
    label: "Usage",
    title: "Tokens on OpenRouter over the last 7 days: what developers actually pay to run",
  },
  { key: "eci", label: "ECI", title: "Epoch Capabilities Index (Epoch AI)" },
  { key: "tau", label: "τ²", title: "OpenRouter's τ²-bench airline accuracy (agentic tool use)" },
  { key: "arena", label: "Arena", title: "LMArena text rating (human preference)" },
] as const;

export type QualityInput = (typeof QUALITY_INPUTS)[number]["key"];
const QUALITY_KEYS: QualityInput[] = QUALITY_INPUTS.map((q) => q.key);

/** Relative weight of each input in Q; only the ratios matter. */
export type QualityWeights = Record<QualityInput, number>;

/** Each quality weight runs 0 to this, in whole steps. */
export const QUALITY_WEIGHT_MAX = 3;

/**
 * Usage counts most: it is revealed preference. Arena starts at 0 (people
 * vote for style as much as substance) but has a slider.
 */
export const DEFAULT_QUALITY_WEIGHTS: QualityWeights = { usage: 3, eci: 1, tau: 1, arena: 0 };

/**
 * Inputs whose missing values are estimated from the model's other quality
 * percentiles. ECI has its own estimate (eci.ts); usage is never estimated,
 * because a model outside the top list really is little used.
 */
export const IMPUTED_INPUTS: QualityInput[] = ["arena", "tau"];
/** Inputs an estimate may be made from: the capability measures, not usage. */
export const IMPUTE_FROM: QualityInput[] = ["eci", "tau", "arena"];
/** A straight-line fit between two percentile columns needs at least this many models with both. */
export const MIN_IMPUTE_FIT = 5;

export interface Weights {
  costWeight: number;
  timeWeight: number;
  /** defaults to DEFAULT_QUALITY_WEIGHTS */
  quality?: QualityWeights;
}

export const PRESETS = [
  { key: "balanced", label: "Balanced", costWeight: 4, timeWeight: 1 },
  { key: "background", label: "Background jobs", costWeight: 7, timeWeight: 0 },
  { key: "interactive", label: "Interactive", costWeight: 3, timeWeight: 4 },
  { key: "raw", label: "Raw intelligence", costWeight: 0, timeWeight: 0 },
] as const;

export type PresetKey = (typeof PRESETS)[number]["key"];
export const DEFAULT_PRESET: PresetKey = "balanced";

export function presetByKey(key: string | null | undefined) {
  return PRESETS.find((p) => p.key === key) ?? null;
}

/** Every preset uses the default quality weights. */
export function presetWeights(key: PresetKey): Required<Weights> {
  const p = presetByKey(key)!;
  return { costWeight: p.costWeight, timeWeight: p.timeWeight, quality: { ...DEFAULT_QUALITY_WEIGHTS } };
}

/** The weights Q uses: all zero falls back to equal weights. */
export function effectiveQualityWeights(w: QualityWeights | undefined): QualityWeights {
  const q = w ?? DEFAULT_QUALITY_WEIGHTS;
  const clean = Object.fromEntries(
    QUALITY_KEYS.map((k) => [k, Number.isFinite(q[k]) && q[k] > 0 ? q[k] : 0])
  ) as QualityWeights;
  return QUALITY_KEYS.some((k) => clean[k] > 0)
    ? clean
    : (Object.fromEntries(QUALITY_KEYS.map((k) => [k, 1])) as QualityWeights);
}

/** Percentile per input; null when the model has none and none could be estimated. */
export type QualityPercentiles = Record<QualityInput, number | null>;

/**
 * Q: weighted mean of the available percentiles. Inputs with no value are
 * left out and the rest reweighted; if none of the weighted inputs has a
 * value, the available ones count equally.
 */
export function compositeQuality(p: QualityPercentiles, weights: QualityWeights): number {
  let sum = 0;
  let w = 0;
  for (const k of QUALITY_KEYS) {
    const v = p[k];
    if (v == null || !(weights[k] > 0)) continue;
    sum += weights[k] * v;
    w += weights[k];
  }
  if (w > 0) return sum / w;
  const avail = QUALITY_KEYS.flatMap((k) => (p[k] == null ? [] : [p[k]!]));
  return avail.length ? avail.reduce((a, b) => a + b, 0) / avail.length : 0;
}

/** target percentile ≈ intercept + slope × source percentile, over models with both. */
export interface PercentileFit {
  target: QualityInput;
  source: QualityInput;
  intercept: number;
  slope: number;
  n: number;
  r2: number;
}

/** Least-squares line y ≈ a + b·x; null with fewer than `min` points or no spread in x. */
export function fitLine(
  xs: number[],
  ys: number[],
  min = MIN_IMPUTE_FIT
): { intercept: number; slope: number; n: number; r2: number } | null {
  const n = Math.min(xs.length, ys.length);
  if (n < Math.max(min, 2)) return null;
  const mx = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const my = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
    syy += (ys[i] - my) ** 2;
  }
  if (sxx < 1e-12) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy > 0 ? (sxy * sxy) / (sxx * syy) : 1;
  return { intercept, slope, n, r2 };
}

/**
 * Fill missing percentiles of the `targets` columns. For each missing value,
 * every `sources` column the model has a real (not estimated) value for gives
 * a prediction from a straight-line fit between the two columns over the
 * models that have both; the predictions are averaged and clamped to 0–100.
 * Returns the filled columns, which cells were estimated, and the fits used.
 */
export function imputePercentiles(
  cols: Record<QualityInput, Array<number | null>>,
  targets: QualityInput[] = IMPUTED_INPUTS,
  sources: QualityInput[] = IMPUTE_FROM,
  min = MIN_IMPUTE_FIT
): {
  values: Record<QualityInput, Array<number | null>>;
  estimated: Record<QualityInput, boolean[]>;
  fits: PercentileFit[];
} {
  const n = Math.max(0, ...QUALITY_KEYS.map((k) => cols[k]?.length ?? 0));
  const values = Object.fromEntries(
    QUALITY_KEYS.map((k) => [k, Array.from({ length: n }, (_, i) => cols[k]?.[i] ?? null)])
  ) as Record<QualityInput, Array<number | null>>;
  const estimated = Object.fromEntries(
    QUALITY_KEYS.map((k) => [k, new Array<boolean>(n).fill(false)])
  ) as Record<QualityInput, boolean[]>;
  const fits: PercentileFit[] = [];
  for (const target of targets) {
    const t = cols[target] ?? [];
    for (const source of sources) {
      if (source === target) continue;
      const s = cols[source] ?? [];
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i < n; i++) {
        if (s[i] != null && t[i] != null) {
          xs.push(s[i]!);
          ys.push(t[i]!);
        }
      }
      const f = fitLine(xs, ys, min);
      if (f) fits.push({ target, source, ...f });
    }
    for (let i = 0; i < n; i++) {
      if (t[i] != null) continue;
      const preds = fits
        .filter((f) => f.target === target && cols[f.source]?.[i] != null)
        .map((f) => f.intercept + f.slope * cols[f.source]![i]!);
      if (preds.length === 0) continue;
      const v = preds.reduce((a, b) => a + b, 0) / preds.length;
      values[target][i] = Math.min(100, Math.max(0, v));
      estimated[target][i] = true;
    }
  }
  return { values, estimated, fits };
}

export interface ScoredModel<M extends BenchModel = BenchModel> {
  model: M;
  /** Epoch Capabilities Index used for Q: Epoch's own, or estimated (eciEstimated) */
  eci: number;
  /** ECI estimated from OpenRouter's GPQA and τ² because Epoch has not scored the model */
  eciEstimated: boolean;
  /**
   * ECI is provisional: fitted from Epoch's own early results or the lab's benchmark table (or entered
   * by hand) for a new model neither Epoch nor OpenRouter has scored yet
   * (model.eci.provisional holds the source and the rows used)
   */
  eciProvisional: boolean;
  /**
   * Q, 0–100: weighted mean of the percentile ranks in `percentiles` among
   * the ranked models (see compositeQuality)
   */
  quality: number;
  /** each input's percentile rank, 0–100, estimated where marked; null when unknown */
  percentiles: QualityPercentiles;
  /** LMArena text rating; null when not rated */
  arena: number | null;
  /** no Arena rating: its percentile is estimated from the model's other quality percentiles */
  arenaEstimated: boolean;
  /** no OpenRouter τ² result: its percentile is estimated from the model's other quality percentiles */
  tauEstimated: boolean;
  cost: number | null; // geometric mean USD per task
  timeS: number | null; // geometric mean seconds per task
  tokens: number | null; // geometric mean output tokens per task
  score: number;
  missingCost: boolean;
  missingTime: boolean;
  /** on the quality/cost Pareto frontier */
  frontier: boolean;
  /** best model that beats this one on quality and cost, if any */
  dominatedBy: M | null;
  /** accuracy after shrinkage toward the benchmark mean; what an estimated ECI is fitted from */
  adjusted: Partial<Record<BenchmarkKey, number>>;
  /**
   * OpenRouter has not benchmarked the model (model.estimate is set): cost per
   * task is estimated from list prices and there is no time per task
   */
  costEstimated: boolean;
  /** benchmarks whose result is thin (display only) */
  thin: BenchmarkKey[];
  tier: Tier;
  rank: number; // 1-based, by score
}

export interface ScoreResult<M extends BenchModel = BenchModel> {
  models: ScoredModel<M>[]; // sorted by rank
  medianCost: number | null;
  medianTimeS: number | null;
  tiers: Map<Tier, ScoredModel<M>[]>;
  /** the GPQA + τ² → ECI fit behind estimated ECIs; null when there were too few models to fit */
  eciFit: EciFit | null;
  /** quality weights actually used (all zero falls back to equal) */
  qualityWeights: QualityWeights;
  /** inputs with at least one real value among the ranked models; the others are left out of Q */
  qualityAvailable: QualityInput[];
  /** the percentile fits behind estimated Arena and τ² percentiles */
  imputeFits: PercentileFit[];
}

export function isEligible(m: BenchModel): boolean {
  return BENCHMARK_KEYS.every((k) => m.metrics[k] != null);
}

/**
 * May be ranked: OpenRouter results on every benchmark (quality from Epoch's
 * ECI or, failing that, an ECI estimated from those results), or a model
 * OpenRouter has not benchmarked that Epoch has an ECI for.
 */
export function isScorable(m: BenchModel): boolean {
  if (m.estimate) return m.eci != null && Number.isFinite(m.eci.value);
  return isEligible(m);
}

/**
 * Score = Q − costWeight·log2(C / median C) − timeWeight·log2(T / median T).
 * A missing term counts as 0. An estimated cost (or time) can only cost
 * points: being cheaper than the median earns no bonus unless measured.
 */
export function valueScore(
  quality: number,
  cost: number | null,
  timeS: number | null,
  medianCost: number | null,
  medianTimeS: number | null,
  costWeight: number,
  timeWeight: number,
  estimated: { cost?: boolean; time?: boolean } = {}
): number {
  let score = quality;
  if (cost != null && medianCost != null && costWeight !== 0) {
    const term = costWeight * Math.log2(cost / medianCost);
    score -= estimated.cost ? Math.max(0, term) : term;
  }
  if (timeS != null && medianTimeS != null && timeWeight !== 0) {
    const term = timeWeight * Math.log2(timeS / medianTimeS);
    score -= estimated.time ? Math.max(0, term) : term;
  }
  return score;
}

/**
 * For each item, the best item that dominates it on (quality higher, cost lower):
 * Q ≥ and C ≤ with at least one strict. "Best" is highest Q, then lowest C.
 * Items without a cost are never compared (null for them and never a dominator).
 */
export function findDominators<T>(
  items: T[],
  qualityOfItem: (t: T) => number,
  costOfItem: (t: T) => number | null
): Array<T | null> {
  return items.map((a) => {
    const qa = qualityOfItem(a);
    const ca = costOfItem(a);
    if (ca == null) return null;
    let best: T | null = null;
    for (const b of items) {
      if (b === a) continue;
      const qb = qualityOfItem(b);
      const cb = costOfItem(b);
      if (cb == null) continue;
      const dominates = qb >= qa && cb <= ca && (qb > qa || cb < ca);
      if (!dominates) continue;
      if (
        best == null ||
        qb > qualityOfItem(best) ||
        (qb === qualityOfItem(best) && cb < costOfItem(best)!)
      ) {
        best = b;
      }
    }
    return best;
  });
}

/**
 * Score every eligible model and bucket them into tiers.
 *
 * Ranked models: each needs an Epoch Capabilities Index, or, for an
 * OpenRouter-benchmarked model Epoch has not scored, an ECI estimated by
 * least squares from its shrunk GPQA and τ² accuracies (fitted over the
 * models that have all three; see eci.ts). A model with no ECI and no
 * estimate (too few models to fit) is left out.
 *
 * Quality: Q is the weighted mean (weights.quality) of four percentile ranks
 * among the ranked models: 7-day OpenRouter usage (outside the top list
 * counts as lowest), the ECI, the shrunk τ² accuracy and the LMArena rating.
 * A missing τ² or Arena percentile is estimated from the model's other
 * capability percentiles (imputePercentiles); an input no ranked model has
 * is left out of Q.
 *
 * Cost and time: geometric means over OpenRouter's two benchmark runs; for a
 * model OpenRouter has not benchmarked (model.estimate), cost is estimated
 * from list prices and time is unknown. The shrinkage means and the median
 * cost and time come from OpenRouter's results alone, so estimates do not
 * move the yardsticks, and an estimated cost earns no below-median bonus.
 */
export function scoreModels<M extends BenchModel>(models: M[], weights: Weights): ScoreResult<M> {
  const eligible = models.filter(isScorable);

  // Shrink each accuracy toward its benchmark's task-weighted mean.
  const adjustedByBench = new Map<BenchmarkKey, Array<number | undefined>>();
  for (const k of BENCHMARK_KEYS) {
    const idx = eligible.flatMap((m, i) => (m.metrics[k] ? [i] : []));
    const ms = idx.map((i) => eligible[i].metrics[k]!);
    const measured = idx.filter((i) => !eligible[i].estimate).map((i) => eligible[i].metrics[k]!);
    const mean = benchmarkMean(measured.length > 0 ? measured : ms);
    const adj: Array<number | undefined> = new Array(eligible.length).fill(undefined);
    idx.forEach((i, j) => (adj[i] = shrinkAccuracy(ms[j].accuracy, ms[j].tasks, mean)));
    adjustedByBench.set(k, adj);
  }
  const adjustedOf = (i: number) => {
    const out: Partial<Record<BenchmarkKey, number>> = {};
    for (const k of BENCHMARK_KEYS) {
      const v = adjustedByBench.get(k)![i];
      if (v != null) out[k] = v;
    }
    return out;
  };

  const withAdjusted = eligible.map((model, i) => ({ model, adjusted: adjustedOf(i) }));
  const eciFit = fitEci(
    withAdjusted.flatMap(({ model, adjusted }) =>
      model.eci && !model.estimate && adjusted.gpqa_diamond != null && adjusted.tau_bench_verified_airline != null
        ? [{ gpqa: adjusted.gpqa_diamond, tau: adjusted.tau_bench_verified_airline, eci: model.eci.value }]
        : []
    )
  );

  const withEci = withAdjusted.flatMap(({ model, adjusted }) => {
    if (model.eci) {
      return [{ model, adjusted, eci: model.eci.value, eciEstimated: false, eciProvisional: !!model.eci.provisional }];
    }
    const g = adjusted.gpqa_diamond;
    const t = adjusted.tau_bench_verified_airline;
    if (!eciFit || g == null || t == null) return [];
    return [{ model, adjusted, eci: predictEci(eciFit, g, t), eciEstimated: true, eciProvisional: false }];
  });

  // Quality inputs as percentile ranks among the models that have them.
  const ranksOf = (vals: Array<number | null>): Array<number | null> => {
    const idx = vals.flatMap((v, i) => (v == null ? [] : [i]));
    const ranks = percentileRanks(idx.map((i) => vals[i]!));
    const out: Array<number | null> = new Array(vals.length).fill(null);
    idx.forEach((i, j) => (out[i] = ranks[j]));
    return out;
  };
  const finite = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? v : null);
  // Usage: a model outside the top list counts as the lowest. Unavailable (no model has any): left out.
  // A model out less than a week has had no time to build usage: left out of the usage ranking and its Q.
  const usageKnown = withEci.some((b) => b.model.usage != null);
  const raw: Record<QualityInput, Array<number | null>> = {
    eci: withEci.map((b) => b.eci),
    tau: withEci.map((b) => b.adjusted.tau_bench_verified_airline ?? null),
    arena: withEci.map((b) => finite(b.model.arena)),
    usage: withEci.map((b) =>
      usageKnown && !b.model.usageExcludedNew
        ? b.model.usage && b.model.usage.tokens > 0
          ? Math.log10(b.model.usage.tokens)
          : -Infinity
        : null
    ),
  };
  const observed = Object.fromEntries(QUALITY_KEYS.map((k) => [k, ranksOf(raw[k])])) as Record<
    QualityInput,
    Array<number | null>
  >;
  const imputed = imputePercentiles(observed);
  const qualityAvailable = QUALITY_KEYS.filter((k) => observed[k].some((v) => v != null));
  const qualityWeights = effectiveQualityWeights(weights.quality);
  const percentilesOf = (i: number) =>
    Object.fromEntries(QUALITY_KEYS.map((k) => [k, imputed.values[k][i]])) as QualityPercentiles;
  const qualities = withEci.map((_, i) => compositeQuality(percentilesOf(i), qualityWeights));

  const base = withEci.map((b, i) => {
    const quality = qualities[i];
    const q = {
      quality,
      percentiles: percentilesOf(i),
      arena: finite(b.model.arena),
      arenaEstimated: imputed.estimated.arena[i],
      tauEstimated: imputed.estimated.tau[i],
    };
    if (b.model.estimate) {
      return { ...b, ...q, cost: b.model.estimate.cost, timeS: null, tokens: null };
    }
    const ms = BENCHMARK_KEYS.map((k) => b.model.metrics[k]!);
    const durations = ms.map((m) => (m.durationMs == null ? null : m.durationMs / 1000));
    return {
      ...b,
      ...q,
      cost: geometricMean(ms.map((m) => m.cost)),
      timeS: geometricMean(durations),
      tokens: geometricMean(ms.map((m) => m.outputTokens)),
    };
  });

  const measuredBase = base.filter((b) => !b.model.estimate);
  const yardstick = measuredBase.length > 0 ? measuredBase : base;
  const medianCost = median(yardstick.flatMap((b) => (b.cost == null ? [] : [b.cost])));
  const medianTimeS = median(yardstick.flatMap((b) => (b.timeS == null ? [] : [b.timeS])));

  const dominators = findDominators(base, (b) => b.quality, (b) => b.cost);

  const scored: ScoredModel<M>[] = base.map((b, i) => ({
    ...b,
    score: valueScore(
      b.quality,
      b.cost,
      b.timeS,
      medianCost,
      medianTimeS,
      weights.costWeight,
      weights.timeWeight,
      { cost: b.model.estimate != null }
    ),
    missingCost: b.cost == null,
    missingTime: b.timeS == null,
    frontier: b.cost != null && dominators[i] == null,
    dominatedBy: dominators[i]?.model ?? null,
    thin: BENCHMARK_KEYS.filter((k) => b.model.metrics[k] != null && isThin(b.model.metrics[k]!)),
    costEstimated: b.model.estimate != null,
    tier: "F" as Tier,
    rank: 0,
  }));

  const tiers = bucketByScore(scored, (s) => s.score, (s) => s.model.name);
  for (const [tier, rows] of tiers) for (const r of rows) r.tier = tier;

  const ranked = [...scored].sort(
    (a, b) => b.score - a.score || a.model.name.localeCompare(b.model.name)
  );
  ranked.forEach((r, i) => (r.rank = i + 1));

  return {
    models: ranked,
    medianCost,
    medianTimeS,
    tiers,
    eciFit,
    qualityWeights,
    qualityAvailable,
    imputeFits: imputed.fits,
  };
}

/** Label of a quality input, e.g. "τ²". */
export function qualityLabel(k: QualityInput): string {
  return QUALITY_INPUTS.find((q) => q.key === k)!.label;
}

/** Whether a scored model's percentile for `k` is estimated rather than measured. */
export function isInputEstimated(
  r: Pick<ScoredModel, "arenaEstimated" | "tauEstimated" | "eciEstimated">,
  k: QualityInput
): boolean {
  return k === "arena" ? r.arenaEstimated : k === "tau" ? r.tauEstimated : k === "eci" ? r.eciEstimated : false;
}

/**
 * How Q was built, for tooltips: "Q 77.6 = weighted mean of percentiles:
 * Usage 86 × 3, ECI 95 × 1, τ² 34 × 1 (Arena 44 est., weight 0)".
 */
export function qualityBreakdown(
  r: Pick<ScoredModel, "quality" | "percentiles" | "arenaEstimated" | "tauEstimated" | "eciEstimated"> & {
    eciProvisional?: boolean;
    model?: Pick<BenchModel, "usageExcludedNew">;
  },
  weights: QualityWeights
): string {
  const cell = (k: QualityInput) => {
    const v = r.percentiles[k];
    const mark = k === "eci" && r.eciProvisional ? " provisional" : isInputEstimated(r, k) ? " est." : "";
    return `${qualityLabel(k)} ${v == null ? "—" : Math.round(v)}${mark}`;
  };
  const used = QUALITY_KEYS.filter((k) => weights[k] > 0 && r.percentiles[k] != null);
  const unused = QUALITY_KEYS.filter((k) => !used.includes(k) && r.percentiles[k] != null);
  return (
    `Q ${r.quality.toFixed(1)} = weighted mean of percentile ranks: ` +
    used.map((k) => `${cell(k)} × ${weights[k]}`).join(", ") +
    (unused.length ? ` (not counted: ${unused.map(cell).join(", ")})` : "") +
    (r.model?.usageExcludedNew && weights.usage > 0 ? `. ${USAGE_NEW_NOTE}` : "")
  );
}

/** Benchmark model joined with the site catalog, as sent to the client. */
export interface ValueModel extends BenchModel {
  /** catalog slug for /models/<slug>; null when the model is not in the catalog */
  slug: string | null;
  /** 7-day OpenRouter usage; null when outside the published top list (or usage is unavailable) */
  usage: UsageStat | null;
  /** from the catalog's license; null when the model is not in the catalog */
  openWeights?: boolean | null;
  /** community sentiment (from getCachedSentiment); undefined until wired in, null when there is none */
  sentiment?: SentimentStat | null;
}

export interface SentimentStat {
  positivePct: number;
  negativePct: number;
  n: number;
}

/** One row of OpenRouter's rankings-daily dataset. */
export interface UsageRow {
  date: string; // YYYY-MM-DD
  model_permaslug: string;
  rank: number;
  total_tokens: number;
  share_of_daily_tokens?: number;
}

export interface UsageStat {
  rank: number; // 1-based, by tokens over the window
  tokens: number; // total tokens over the window
}

export const USAGE_DAYS = 7;

/** Shown wherever a new model's usage is left out of Q. */
export const USAGE_NEW_LABEL = "usage not counted yet (new)";
export const USAGE_NEW_NOTE =
  `Usage not counted yet: released less than ${USAGE_DAYS} days ago, so Q uses its other inputs until it has a week of usage`;

/**
 * Released less than `days` days before `anchorDay` (the usage snapshot date,
 * YYYY-MM-DD): too new to have a full window of usage. False without a date.
 */
export function isNewRelease(releaseDate: string | null | undefined, anchorDay: string | null, days = USAGE_DAYS): boolean {
  if (!releaseDate || !anchorDay) return false;
  const r = Date.parse(`${releaseDate.slice(0, 10)}T00:00:00Z`);
  const a = Date.parse(`${anchorDay.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(r) || !Number.isFinite(a)) return false;
  return (a - r) / 86_400_000 < days;
}

/** Rows from the latest `days` dates, without the aggregate "other" row or malformed rows. */
export function latestUsageRows(rows: UsageRow[], days = USAGE_DAYS): UsageRow[] {
  const valid = rows.filter(
    (r) =>
      r != null &&
      typeof r.date === "string" &&
      typeof r.model_permaslug === "string" &&
      r.model_permaslug !== "other" &&
      Number.isFinite(r.total_tokens)
  );
  const dates = new Set([...new Set(valid.map((r) => r.date))].sort().slice(-days));
  return valid.filter((r) => dates.has(r.date));
}

/**
 * Model slug for a rankings permaslug: the benchmark dataset's own
 * permaslug → slug pair when it has one, else the permaslug without a
 * ":variant" suffix and a trailing -YYYYMMDD version date.
 */
export function usageSlug(permaslug: string, known: Record<string, string>): string {
  const base = permaslug.replace(/:[^/]*$/, "");
  return known[base] ?? known[permaslug] ?? base.replace(/-\d{8}$/, "");
}

/**
 * Sum tokens per model slug (variants such as ":free" fold into their model)
 * and rank by that total, highest first.
 */
export function rankUsage(rows: UsageRow[], known: Record<string, string>): Map<string, UsageStat> {
  const totals = new Map<string, number>();
  for (const r of rows) {
    const slug = usageSlug(r.model_permaslug, known);
    totals.set(slug, (totals.get(slug) ?? 0) + r.total_tokens);
  }
  const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return new Map(ranked.map(([slug, tokens], i) => [slug, { rank: i + 1, tokens }]));
}

/** 14_100_000_000_000 -> "14.1T" */
export function formatTokenCount(n: number): string {
  const units: Array<[number, string]> = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size;
      return `${v >= 100 ? Math.round(v) : v.toFixed(1)}${unit}`;
    }
  }
  return String(Math.round(n));
}

export function formatUsage(u: UsageStat): string {
  return `#${u.rank} · ${formatTokenCount(u.tokens)}`;
}

export function formatCost(usd: number | null): string {
  if (usd == null) return "—";
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(4)}`;
}

export function formatSeconds(s: number | null): string {
  if (s == null) return "—";
  if (s >= 90) return `${(s / 60).toFixed(1)} min`;
  return `${s >= 10 ? Math.round(s) : s.toFixed(1)} s`;
}

export function formatTokens(n: number | null): string {
  if (n == null) return "—";
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function formatPct(accuracy: number): string {
  return `${(accuracy * 100).toFixed(1)}%`;
}
