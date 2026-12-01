import { ALIAS_RE } from "./newReleases";
import {
  BENCHMARKS,
  geometricMean,
  isEligible,
  median,
  type BenchModel,
  type CostBasis,
  type ModelEstimate,
} from "./value";
import type { EciScore } from "./eci";

/**
 * Entries for models OpenRouter lists but has not benchmarked. Pure functions
 * only (no I/O); valueLoad.ts feeds them.
 *
 * Quality for these comes from Epoch AI's Capabilities Index, so only models
 * Epoch has scored under that exact id are added. Cost per task is scaled
 * from the same lab's most recent benchmarked model by list price. Time per
 * task, GPQA and τ² are unknown. Nothing is invented: no price means no cost.
 */

/**
 * Only models released at most this many days before OpenRouter's last
 * benchmark run (or any time after it) are added. A model released well
 * before the last run that OpenRouter still has no results for was left out
 * on purpose (mostly older models it never added to its benchmark set), not
 * missed because the runs stopped, so it is not filled in.
 */
export const ESTIMATE_WINDOW_DAYS = 60;

/** Earliest release date (YYYY-MM-DD) that may be estimated, given OpenRouter's last run time or snapshot date. */
export function estimateCutoff(anchor: string | null, days = ESTIMATE_WINDOW_DAYS): string | null {
  const t = anchor ? Date.parse(anchor.length === 10 ? `${anchor}T00:00:00Z` : anchor) : NaN;
  if (!Number.isFinite(t)) return null;
  return new Date(t - days * 86_400_000).toISOString().slice(0, 10);
}

/** Catalog fields the estimates need. Prices are USD per 1M tokens. */
export interface PriceRef {
  id: string;
  name: string;
  vendor: string;
  vendor_slug: string;
  release_date: string | null;
  price_in: number | null;
  price_out: number | null;
}

export interface TokenMix {
  /** input tokens per task */
  input: number;
  /** output tokens per task */
  output: number;
}

const hasPrices = (p: PriceRef | undefined): p is PriceRef & { price_in: number; price_out: number } =>
  p != null && p.price_in != null && p.price_in > 0 && p.price_out != null && p.price_out > 0;

const vendorOf = (id: string) => id.slice(0, Math.max(0, id.indexOf("/"))).replace(/^~/, "");

/**
 * Tokens per task for a benchmarked model. The export reports cost and output
 * tokens per task but not input tokens, so input tokens are solved from
 * cost = (input × price_in + output × price_out) / 1M at the model's list
 * prices, per benchmark, then averaged geometrically like cost. Null when a
 * benchmark lacks cost or output tokens, or the solve is not positive (the
 * price changed since the run, or the run used discounted tokens).
 */
export function tokenMixOf(m: BenchModel, prices: PriceRef | undefined): TokenMix | null {
  if (!hasPrices(prices)) return null;
  const inputs: number[] = [];
  const outputs: number[] = [];
  for (const b of BENCHMARKS) {
    const x = m.metrics[b.key];
    if (!x || x.cost == null || x.outputTokens == null || !(x.outputTokens > 0)) return null;
    const input = (x.cost * 1e6 - x.outputTokens * prices.price_out) / prices.price_in;
    if (!(input > 0) || !Number.isFinite(input)) return null;
    inputs.push(input);
    outputs.push(x.outputTokens);
  }
  const input = geometricMean(inputs);
  const output = geometricMean(outputs);
  return input != null && output != null ? { input, output } : null;
}

/** Cost per task of a benchmarked model, as scoreModels computes it. */
export function measuredCost(m: BenchModel): number | null {
  return geometricMean(BENCHMARKS.map((b) => m.metrics[b.key]?.cost));
}

/** Blended USD per 1M tokens for a share of input tokens. */
export function blendedPrice(inputShare: number, priceIn: number, priceOut: number): number {
  return inputShare * priceIn + (1 - inputShare) * priceOut;
}

export interface CostEstimate {
  cost: number | null;
  basis: CostBasis | null;
}

export interface CostContext {
  /** OpenRouter-benchmarked models, both benchmarks */
  measured: BenchModel[];
  prices: Map<string, PriceRef>;
}

/** OpenRouter-wide medians over the benchmarked models whose token mix can be solved. */
export function medianMix(ctx: CostContext): { inputShare: number; input: number; output: number } | null {
  const mixes = ctx.measured.flatMap((m) => {
    const mix = tokenMixOf(m, ctx.prices.get(m.id));
    return mix ? [mix] : [];
  });
  if (mixes.length === 0) return null;
  return {
    inputShare: median(mixes.map((x) => x.input / (x.input + x.output)))!,
    input: median(mixes.map((x) => x.input))!,
    output: median(mixes.map((x) => x.output))!,
  };
}

/**
 * A reference whose tokens per task, solved from its measured cost at its
 * list prices, are more than this many times OpenRouter's median is not used:
 * its cost does not match its prices (the price changed since the run, or
 * the run was billed differently), so scaling it by price would mislead. Seen:
 * a 2024 model whose cost implied 14.8M input tokens per task, which put a
 * new model at about $15 per task.
 */
export const MAX_REFERENCE_MIX_RATIO = 20;

/** The reference's solved token mix is far outside OpenRouter's median (see MAX_REFERENCE_MIX_RATIO). */
function implausibleMix(m: BenchModel, prices: PriceRef, mix: ReturnType<typeof medianMix>): boolean {
  if (!mix) return false;
  const own = tokenMixOf(m, prices);
  if (!own) return false;
  return own.input > MAX_REFERENCE_MIX_RATIO * mix.input || own.output > MAX_REFERENCE_MIX_RATIO * mix.output;
}

/**
 * The same lab's most recent benchmarked model with a cost and list prices
 * (and, given the median mix, a plausible token mix): latest catalog release
 * date, then id. Null when the lab has none.
 */
export function referenceModel(
  vendorSlug: string,
  ctx: CostContext,
  mix: ReturnType<typeof medianMix> = null
): BenchModel | null {
  let best: { m: BenchModel; date: string } | null = null;
  for (const m of ctx.measured) {
    if (vendorOf(m.id) !== vendorSlug) continue;
    const p = ctx.prices.get(m.id);
    if (!hasPrices(p) || !p.release_date || measuredCost(m) == null) continue;
    if (implausibleMix(m, p, mix)) continue;
    if (!best || p.release_date > best.date || (p.release_date === best.date && m.id > best.m.id)) {
      best = { m, date: p.release_date };
    }
  }
  return best?.m ?? null;
}

/**
 * Estimated cost per task for an unbenchmarked model at its list prices.
 * With a reference from the same lab: reference cost × (new blended price ÷
 * reference blended price), blending by the reference's own token mix when
 * it can be solved, else by the OpenRouter-wide median mix. Without one:
 * OpenRouter-wide median tokens per task at the new prices. Null without
 * prices.
 */
export function estimateCost(
  target: PriceRef | undefined,
  ctx: CostContext,
  mix: ReturnType<typeof medianMix> = medianMix(ctx)
): CostEstimate {
  if (!hasPrices(target)) return { cost: null, basis: null };
  const ref = referenceModel(vendorOf(target.id), ctx, mix);
  if (ref) {
    const refPrices = ctx.prices.get(ref.id)! as PriceRef & { price_in: number; price_out: number };
    const refCost = measuredCost(ref)!;
    const own = tokenMixOf(ref, refPrices);
    const share = own ? own.input / (own.input + own.output) : mix?.inputShare;
    if (share != null) {
      const ratio =
        blendedPrice(share, target.price_in, target.price_out) /
        blendedPrice(share, refPrices.price_in, refPrices.price_out);
      return {
        cost: refCost * ratio,
        basis: {
          kind: "reference",
          referenceId: ref.id,
          referenceName: ref.name,
          mix: own ? "reference" : "median",
        },
      };
    }
  }
  if (!mix) return { cost: null, basis: null };
  return {
    cost: (mix.input * target.price_in + mix.output * target.price_out) / 1e6,
    basis: { kind: "median" },
  };
}

/**
 * Ids that may get an estimate: real catalog models only. ":variant" listings
 * (":batch", ":free", …), "~vendor/x" mirrors and "…-latest" pointers are
 * skipped, as everywhere else on the site; they never inherit a score.
 */
export function isEstimable(id: string): boolean {
  return id.includes("/") && !id.includes(":") && !ALIAS_RE.test(id);
}

export interface EstimateInput {
  /** OpenRouter-benchmarked models with both benchmarks */
  measured: BenchModel[];
  /** every model with any OpenRouter result, including partial ones; these never get estimates */
  benchmarkedIds: Set<string>;
  /** the site catalog (OpenRouter's list) with prices */
  catalog: PriceRef[];
  /** Epoch Capabilities Index by OpenRouter id, as the matcher stored it */
  eci: Map<string, EciScore>;
  /**
   * Earliest catalog release date (YYYY-MM-DD) to estimate; models released
   * before it, or without a release date, are skipped. Null estimates any age.
   */
  releasedSince: string | null;
}

/**
 * Build entries for every catalog model released since `releasedSince`,
 * without any OpenRouter result, that Epoch has an ECI for under that exact
 * id. Each carries its ECI and an estimated cost per task.
 */
export function buildEstimates(input: EstimateInput): BenchModel[] {
  const prices = new Map(input.catalog.map((c) => [c.id, c]));
  const ctx: CostContext = { measured: input.measured.filter(isEligible), prices };
  const mix = medianMix(ctx);

  const models: BenchModel[] = [];
  for (const c of input.catalog) {
    if (!isEstimable(c.id) || input.benchmarkedIds.has(c.id)) continue;
    if (input.releasedSince && !(c.release_date && c.release_date >= input.releasedSince)) continue;
    const eci = input.eci.get(c.id);
    if (!eci || !Number.isFinite(eci.value)) continue;
    const { cost, basis } = estimateCost(c, ctx, mix);
    models.push({
      id: c.id,
      name: c.name,
      vendor: c.vendor,
      vendorSlug: c.vendor_slug,
      metrics: {},
      eci,
      estimate: { cost, costBasis: basis },
    });
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

/** Tooltip text explaining how an estimated cost per task was derived. */
export function estimateCostTitle(e: ModelEstimate): string {
  const b = e.costBasis;
  if (!b) return "No list price on OpenRouter, so no cost estimate";
  if (b.kind === "median") {
    return "Cost per task estimated: OpenRouter's median tokens per task at this model's list prices";
  }
  const mix = b.mix === "reference" ? `${b.referenceName}'s` : "OpenRouter's median";
  return `Cost per task estimated from ${b.referenceName}'s measured cost, scaled by list price (input and output blended by ${mix} token mix)`;
}

/** The benchmark snapshot fields buildEstimates reads. */
export interface SnapshotForEstimates {
  models: BenchModel[];
  partial?: BenchModel[];
  snapshotDate: string;
  lastRunAt?: string | null;
}

/** Assemble buildEstimates' input from the benchmark snapshot, catalog and Epoch ECI scores. */
export function estimateInput(
  snap: SnapshotForEstimates,
  catalog: PriceRef[],
  eci: Record<string, EciScore>
): EstimateInput {
  const all = [...snap.models, ...(snap.partial ?? [])];
  return {
    measured: snap.models,
    benchmarkedIds: new Set(all.map((m) => m.id)),
    catalog,
    eci: new Map(Object.entries(eci)),
    releasedSince: estimateCutoff(snap.lastRunAt ?? snap.snapshotDate),
  };
}
