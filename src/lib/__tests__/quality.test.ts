import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUALITY_WEIGHTS,
  compositeQuality,
  effectiveQualityWeights,
  fitLine,
  imputePercentiles,
  presetWeights,
  qualityBreakdown,
  scoreModels,
  valueScore,
  type BenchModel,
  type QualityWeights,
} from "../value";

/** OpenRouter-benchmarked model; tau null = no τ² run (only possible with an estimate in practice, so built by hand). */
function model(
  id: string,
  o: { eci: number; tau: number; cost: number; timeS?: number; arena?: number | null; tokens?: number | null }
): BenchModel {
  const metric = (accuracy: number) => ({
    accuracy,
    cost: o.cost,
    durationMs: (o.timeS ?? 10) * 1000,
    outputTokens: 1000,
    pinned: false,
    runs: 5,
    tasks: 1000,
  });
  return {
    id,
    name: id,
    vendor: "lab",
    vendorSlug: "lab",
    metrics: { gpqa_diamond: metric(0.8), tau_bench_verified_airline: metric(o.tau) },
    eci: { value: o.eci, ciLow: null, ciHigh: null, version: id, date: null },
    arena: o.arena,
    usage: o.tokens == null ? null : { rank: 1, tokens: o.tokens },
  };
}

/** A model OpenRouter has not benchmarked: ECI and an estimated cost only. */
function estimated(id: string, eci: number, cost: number, extra: Partial<BenchModel> = {}): BenchModel {
  return {
    id,
    name: id,
    vendor: "lab",
    vendorSlug: "lab",
    metrics: {},
    eci: { value: eci, ciLow: null, ciHigh: null, version: id, date: null },
    estimate: { cost, costBasis: { kind: "median" } },
    ...extra,
  };
}

const ONLY = (k: keyof QualityWeights): QualityWeights => ({ usage: 0, eci: 0, tau: 0, arena: 0, [k]: 1 });

describe("compositeQuality", () => {
  it("is the weighted mean of the percentiles", () => {
    const p = { usage: 90, eci: 60, tau: 30, arena: 10 };
    expect(compositeQuality(p, { usage: 3, eci: 1, tau: 1, arena: 0 })).toBeCloseTo((270 + 60 + 30) / 5);
    expect(compositeQuality(p, { usage: 0, eci: 2, tau: 1, arena: 2 })).toBeCloseTo((120 + 30 + 20) / 5);
  });

  it("leaves out inputs with no value and reweights the rest", () => {
    expect(compositeQuality({ usage: null, eci: 60, tau: 30, arena: null }, DEFAULT_QUALITY_WEIGHTS)).toBeCloseTo(45);
  });

  it("falls back to the available inputs equally when no weighted input has a value", () => {
    expect(compositeQuality({ usage: null, eci: 60, tau: 30, arena: null }, ONLY("arena"))).toBeCloseTo(45);
  });
});

describe("effectiveQualityWeights (the sliders)", () => {
  it("keeps the weights as set", () => {
    expect(effectiveQualityWeights({ usage: 3, eci: 1, tau: 1, arena: 0 })).toEqual({ usage: 3, eci: 1, tau: 1, arena: 0 });
  });

  it("counts every input equally when all sliders are 0", () => {
    expect(effectiveQualityWeights({ usage: 0, eci: 0, tau: 0, arena: 0 })).toEqual({ usage: 1, eci: 1, tau: 1, arena: 1 });
  });

  it("uses the defaults when none are given", () => {
    expect(effectiveQualityWeights(undefined)).toEqual(DEFAULT_QUALITY_WEIGHTS);
  });
});

describe("fitLine", () => {
  it("recovers an exact line and needs enough spread and points", () => {
    const f = fitLine([0, 25, 50, 75, 100], [10, 25, 40, 55, 70])!;
    expect(f.slope).toBeCloseTo(0.6);
    expect(f.intercept).toBeCloseTo(10);
    expect(f.r2).toBeCloseTo(1);
    expect(fitLine([1, 2, 3], [1, 2, 3])).toBeNull();
    expect(fitLine([5, 5, 5, 5, 5], [1, 2, 3, 4, 5])).toBeNull();
  });
});

describe("imputePercentiles", () => {
  // arena = 10 + 0.6·eci exactly over the five rated models; tau = 100 − eci
  const eci = [0, 25, 50, 75, 100, 40, 90];
  const arena = [10, 25, 40, 55, 70, null, null];
  const tau = [100, 75, 50, 25, 0, 60, null];
  const usage = [0, 0, 0, 100, 100, 100, 0];

  const out = imputePercentiles({ eci, arena, tau, usage });

  it("predicts a missing percentile from each real one and averages the predictions", () => {
    // model 5: arena from eci → 10 + 0.6·40 = 34; arena from tau (tau = 100 − eci) → 10 + 0.6·(100 − 60) = 34
    expect(out.values.arena[5]).toBeCloseTo(34, 8);
    expect(out.estimated.arena[5]).toBe(true);
    // model 6 has no τ² either: arena from its ECI alone, never from the estimated τ²
    expect(out.values.arena[6]).toBeCloseTo(10 + 0.6 * 90, 8);
    expect(out.values.tau[6]).toBeCloseTo(10, 8);
    expect(out.estimated.tau[6]).toBe(true);
  });

  it("keeps real values, never estimates ECI or usage, and records the fits", () => {
    expect(out.values.arena.slice(0, 5)).toEqual(arena.slice(0, 5));
    expect(out.estimated.arena.slice(0, 5).every((e) => !e)).toBe(true);
    expect(out.values.eci).toEqual(eci);
    expect(out.values.usage).toEqual(usage);
    expect(out.fits.map((f) => `${f.target}<-${f.source}`).sort()).toEqual([
      "arena<-eci",
      "arena<-tau",
      "tau<-arena",
      "tau<-eci",
    ]);
  });

  it("clamps estimates to 0–100", () => {
    const r = imputePercentiles({
      eci: [0, 10, 20, 30, 40, 100],
      arena: [0, 20, 40, 60, 80, null],
      tau: [null, null, null, null, null, null],
      usage: [null, null, null, null, null, null],
    });
    expect(r.values.arena[5]).toBe(100);
  });

  it("estimates nothing when too few models have both", () => {
    const r = imputePercentiles({ eci: [0, 50, 100], arena: [0, 50, null], tau: [null, null, null], usage: [null, null, null] });
    expect(r.values.arena[2]).toBeNull();
    expect(r.estimated.arena[2]).toBe(false);
  });
});

describe("valueScore with an estimated cost", () => {
  it("gives no bonus for an estimated cost below the median", () => {
    expect(valueScore(50, 0.01, null, 0.04, 10, 4, 1)).toBeCloseTo(58); // measured: +4·2
    expect(valueScore(50, 0.01, null, 0.04, 10, 4, 1, { cost: true })).toBe(50);
  });

  it("still takes points off for an estimated cost above the median", () => {
    expect(valueScore(50, 0.16, null, 0.04, 10, 4, 1, { cost: true })).toBeCloseTo(42);
    expect(valueScore(50, 0.16, 20, 0.04, 10, 4, 1, { cost: true, time: true })).toBeCloseTo(41);
    expect(valueScore(50, null, 5, 0.04, 10, 4, 1, { time: true })).toBe(50);
  });
});

// Six OpenRouter models with every input, spread so the fits exist.
const field = [
  model("a/1", { eci: 140, tau: 0.4, cost: 0.01, arena: 1300, tokens: 1e9 }),
  model("a/2", { eci: 145, tau: 0.5, cost: 0.02, arena: 1350, tokens: 5e9 }),
  model("a/3", { eci: 150, tau: 0.55, cost: 0.04, arena: 1400, tokens: 2e10 }),
  model("a/4", { eci: 155, tau: 0.6, cost: 0.08, arena: 1420, tokens: 1e11 }),
  model("a/5", { eci: 160, tau: 0.7, cost: 0.16, arena: 1450, tokens: 3e11 }),
  model("a/6", { eci: 165, tau: 0.75, cost: 0.3, arena: 1500, tokens: 1e12 }),
];

describe("scoreModels quality composite", () => {
  it("ranks each input by percentile and combines them with the weights", () => {
    const res = scoreModels(field, presetWeights("raw"));
    expect(res.qualityWeights).toEqual(DEFAULT_QUALITY_WEIGHTS);
    expect(res.qualityAvailable.sort()).toEqual(["arena", "eci", "tau", "usage"]);
    const top = res.models.find((r) => r.model.id === "a/6")!;
    expect(top.percentiles).toEqual({ usage: 100, eci: 100, tau: 100, arena: 100 });
    const mid = res.models.find((r) => r.model.id === "a/3")!;
    expect(mid.percentiles).toEqual({ usage: 40, eci: 40, tau: 40, arena: 40 });
    expect(mid.quality).toBeCloseTo(40);
    expect(qualityBreakdown(mid, res.qualityWeights)).toBe(
      "Q 40.0 = weighted mean of percentile ranks: Usage 40 × 3, ECI 40 × 1, τ² 40 × 1 (not counted: Arena 40)"
    );
  });

  it("gives models outside the usage top list the lowest usage percentile, never an estimate", () => {
    const res = scoreModels([...field, model("x/unlisted", { eci: 170, tau: 0.9, cost: 0.05, arena: 1550, tokens: null })], presetWeights("raw"));
    const x = res.models.find((r) => r.model.id === "x/unlisted")!;
    expect(x.percentiles.usage).toBe(0);
    expect(x.percentiles.eci).toBe(100);
  });

  it("leaves usage out of Q when no model has usage data", () => {
    const noUsage = field.map((m) => ({ ...m, usage: null }));
    const res = scoreModels(noUsage, presetWeights("raw"));
    expect(res.qualityAvailable).not.toContain("usage");
    expect(res.models.every((r) => r.percentiles.usage == null)).toBe(true);
    const a3 = res.models.find((r) => r.model.id === "a/3")!;
    expect(a3.quality).toBeCloseTo(40); // ECI 40 and τ² 40, weights 1:1
  });

  it("estimates a missing Arena percentile and marks it", () => {
    const unrated = model("x/unrated", { eci: 162, tau: 0.72, cost: 0.1, arena: null, tokens: 5e11 });
    const res = scoreModels([...field, unrated], { ...presetWeights("raw"), quality: ONLY("arena") });
    const x = res.models.find((r) => r.model.id === "x/unrated")!;
    expect(x.arena).toBeNull();
    expect(x.arenaEstimated).toBe(true);
    expect(x.tauEstimated).toBe(false);
    expect(x.percentiles.arena).not.toBeNull();
    expect(x.quality).toBeCloseTo(x.percentiles.arena!);
    // its ECI and τ² sit between a/5 and a/6, so the estimate does too
    const pa5 = res.models.find((r) => r.model.id === "a/5")!.percentiles.arena!;
    expect(x.percentiles.arena!).toBeGreaterThan(pa5 - 1);
    expect(res.imputeFits.some((f) => f.target === "arena" && f.source === "eci")).toBe(true);
  });

  it("estimates a missing τ² percentile for a model OpenRouter has not benchmarked", () => {
    const res = scoreModels([...field, estimated("e/new", 158, 0.05, { arena: 1440, usage: null })], presetWeights("balanced"));
    const e = res.models.find((r) => r.model.id === "e/new")!;
    expect(e.costEstimated).toBe(true);
    expect(e.tauEstimated).toBe(true);
    expect(e.arenaEstimated).toBe(false);
    expect(e.percentiles.tau).toBeGreaterThan(0);
    expect(e.percentiles.usage).toBe(0);
  });

  it("moves Q and the frontier when a quality weight changes", () => {
    // b/arena: modest ECI but loved on Arena; cheaper than a/6
    const fans = model("b/arena", { eci: 147, tau: 0.45, cost: 0.12, arena: 1600, tokens: 2e9 });
    const eciOnly = scoreModels([...field, fans], { ...presetWeights("raw"), quality: ONLY("eci") });
    const arenaOnly = scoreModels([...field, fans], { ...presetWeights("raw"), quality: ONLY("arena") });
    const q = (res: typeof eciOnly, id: string) => res.models.find((r) => r.model.id === id)!;
    expect(q(arenaOnly, "b/arena").quality).toBeGreaterThan(q(eciOnly, "b/arena").quality);
    expect(q(eciOnly, "b/arena").frontier).toBe(false);
    expect(q(arenaOnly, "b/arena").frontier).toBe(true);
    expect(q(arenaOnly, "a/6").frontier).toBe(false);
  });

  it("treats all quality weights at 0 as equal weights", () => {
    const zero = scoreModels(field, { ...presetWeights("balanced"), quality: { usage: 0, eci: 0, tau: 0, arena: 0 } });
    const equal = scoreModels(field, { ...presetWeights("balanced"), quality: { usage: 1, eci: 1, tau: 1, arena: 1 } });
    expect(zero.qualityWeights).toEqual({ usage: 1, eci: 1, tau: 1, arena: 1 });
    expect(zero.models.map((r) => [r.model.id, r.quality, r.score])).toEqual(
      equal.models.map((r) => [r.model.id, r.quality, r.score])
    );
  });
});

describe("scoreModels with an estimated cost", () => {
  it("gives a cheap estimated model no below-median bonus, but a measured one keeps it", () => {
    const cheap = estimated("e/cheap", 150, 0.005, { usage: null });
    const res = scoreModels([...field, cheap], presetWeights("background"));
    const e = res.models.find((r) => r.model.id === "e/cheap")!;
    expect(e.cost! < res.medianCost!).toBe(true);
    expect(e.score).toBeCloseTo(e.quality, 10);
    const a1 = res.models.find((r) => r.model.id === "a/1")!;
    expect(a1.score).toBeGreaterThan(a1.quality); // measured and below the median
  });

  it("still charges an expensive estimate for its cost", () => {
    const pricey = estimated("e/pricey", 150, 1, { usage: null });
    const w = presetWeights("balanced");
    const res = scoreModels([...field, pricey], w);
    const e = res.models.find((r) => r.model.id === "e/pricey")!;
    expect(e.score).toBeCloseTo(e.quality - w.costWeight * Math.log2(1 / res.medianCost!), 10);
  });
});

describe("a Terra-like model", () => {
  // terra: near-top ECI (measured at max reasoning) but weak τ², Arena and usage.
  // rival: lower ECI, but strong τ², higher Arena, used far more, and cheaper.
  const terra = model("o/terra", { eci: 164, tau: 0.42, cost: 0.06, timeS: 10, arena: 1330, tokens: 2e9 });
  const rival = model("c/rival", { eci: 156, tau: 0.72, cost: 0.03, timeS: 10, arena: 1470, tokens: 6e11 });

  it("ranks below a cheaper rival that people prefer and use more", () => {
    for (const quality of [DEFAULT_QUALITY_WEIGHTS, { usage: 0, eci: 2, tau: 1, arena: 2 }]) {
      const res = scoreModels([...field, terra, rival], { ...presetWeights("balanced"), quality });
      const t = res.models.find((r) => r.model.id === "o/terra")!;
      const r = res.models.find((x) => x.model.id === "c/rival")!;
      expect(t.eci).toBeGreaterThan(r.eci);
      expect(t.rank).toBeGreaterThan(r.rank);
      expect(t.dominatedBy?.id).toBe("c/rival");
    }
  });

  it("would rank above it on ECI alone", () => {
    const res = scoreModels([...field, terra, rival], { ...presetWeights("raw"), quality: ONLY("eci") });
    const t = res.models.find((r) => r.model.id === "o/terra")!;
    const r = res.models.find((x) => x.model.id === "c/rival")!;
    expect(t.rank).toBeLessThan(r.rank);
  });
});
