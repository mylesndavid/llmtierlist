import { describe, expect, it } from "vitest";
import {
  EPOCH_GPQA_QUESTIONS,
  applyCalibration,
  buildEstimates,
  estimateCost,
  estimateCutoff,
  estimateInput,
  fitCalibration,
  isEstimable,
  medianMix,
  referenceModel,
  tokenMixOf,
  type CostContext,
  type EpochGpqa,
  type PriceRef,
} from "../estimates";
import { epochGpqaOf, type EpochScore } from "../epoch";
import { buildMatchIndex, matchModel } from "../modelMatch";
import { lastRunOf } from "../valueData";
import { toSnapshotRow } from "../valueRows";
import {
  presetWeights,
  qualityOfAvailable,
  scoreModels,
  type BenchMetric,
  type BenchModel,
  type ValueModel,
  type Weights,
} from "../value";

// ---------------------------------------------------------------- fixtures

function metric(accuracy: number, cost: number | null, outputTokens: number | null = 1000): BenchMetric {
  return { accuracy, cost, durationMs: 10_000, outputTokens, pinned: false, runs: 5, tasks: 500 };
}

/** An OpenRouter-benchmarked model; the same cost and output tokens on both benchmarks. */
function orModel(id: string, gpqa: number, tau: number, cost: number | null, outputTokens: number | null = 1000): BenchModel {
  const vendorSlug = id.slice(0, id.indexOf("/"));
  return {
    id,
    name: id,
    vendor: vendorSlug,
    vendorSlug,
    metrics: {
      gpqa_diamond: metric(gpqa, cost, outputTokens),
      tau_bench_verified_airline: metric(tau, cost, outputTokens),
    },
  };
}

function estModel(id: string, gpqa: number, cost: number | null): BenchModel {
  const vendorSlug = id.slice(0, id.indexOf("/"));
  return {
    id,
    name: id,
    vendor: vendorSlug,
    vendorSlug,
    metrics: {
      gpqa_diamond: {
        accuracy: gpqa,
        cost: null,
        durationMs: null,
        outputTokens: null,
        pinned: false,
        runs: 1,
        tasks: EPOCH_GPQA_QUESTIONS,
      },
    },
    estimate: {
      source: "epoch",
      epochGpqa: gpqa,
      epochVersion: null,
      epochDate: null,
      cost,
      costBasis: cost == null ? null : { kind: "median" },
    },
  };
}

function price(id: string, priceIn: number | null, priceOut: number | null, release: string | null = "2026-10-01"): PriceRef {
  const vendor = id.slice(0, id.indexOf("/"));
  return { id, name: `Name ${id}`, vendor, vendor_slug: vendor, release_date: release, price_in: priceIn, price_out: priceOut };
}

const weights = (gpqa: number, tau: number, cost = 6, time = 2): Weights => ({
  costWeight: cost,
  timeWeight: time,
  benchmarkWeights: { gpqa_diamond: gpqa, tau_bench_verified_airline: tau },
});

// ---------------------------------------------------------------- calibration

describe("fitCalibration", () => {
  const line = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const epoch = 0.3 + (0.65 * i) / (n - 1);
      return { epoch, or: 0.02 + 0.95 * epoch };
    });

  it("fits a least-squares line with 20 or more pairs", () => {
    const c = fitCalibration(line(25))!;
    expect(c.kind).toBe("linear");
    expect(c.n).toBe(25);
    expect(c.slope).toBeCloseTo(0.95, 10);
    expect(c.intercept).toBeCloseTo(0.02, 10);
    expect(c.rmse).toBeCloseTo(0, 10);
  });

  it("matches the textbook solution on noisy data", () => {
    const pairs = [
      { epoch: 0.5, or: 0.52 },
      { epoch: 0.6, or: 0.6 },
      { epoch: 0.7, or: 0.71 },
      { epoch: 0.8, or: 0.79 },
      { epoch: 0.9, or: 0.86 },
    ];
    const c = fitCalibration(pairs, 3)!;
    // x̄ = 0.7, ȳ = 0.696, Sxx = 0.1, Sxy = 0.087 -> slope 0.87
    expect(c.slope).toBeCloseTo(0.87, 10);
    expect(c.intercept).toBeCloseTo(0.696 - 0.87 * 0.7, 10);
  });

  it("falls back to a mean offset under 20 pairs", () => {
    const c = fitCalibration([
      { epoch: 0.8, or: 0.81 },
      { epoch: 0.6, or: 0.63 },
    ])!;
    expect(c.kind).toBe("offset");
    expect(c.slope).toBe(1);
    expect(c.intercept).toBeCloseTo(0.02, 10);
  });

  it("returns null without any pairs", () => {
    expect(fitCalibration([])).toBeNull();
  });

  it("clamps mapped scores to 0–1", () => {
    const c = { kind: "linear" as const, slope: 1.2, intercept: 0.05, n: 30, rmse: 0 };
    expect(applyCalibration(c, 0.95)).toBe(1);
    expect(applyCalibration({ ...c, intercept: -0.2, slope: 1 }, 0.1)).toBe(0);
    expect(applyCalibration(c, 0.5)).toBeCloseTo(0.65, 10);
  });
});

// ---------------------------------------------------------------- cost

describe("estimateCost", () => {
  // acme/old: in 2000, out 1000 tokens at $1 / $4 per 1M -> $0.006 per task
  const old = orModel("acme/old", 0.7, 0.5, 0.006, 1000);
  // acme/older: released earlier, so not the reference
  const older = orModel("acme/older", 0.6, 0.4, 0.001, 500);
  const ctx: CostContext = {
    measured: [old, older],
    prices: new Map([
      ["acme/old", price("acme/old", 1, 4, "2026-10-01")],
      ["acme/older", price("acme/older", 1, 1, "2026-01-01")],
    ]),
  };

  it("solves the reference's input tokens from its cost and list prices", () => {
    const mix = tokenMixOf(old, ctx.prices.get("acme/old"))!;
    expect(mix.input).toBeCloseTo(2000, 6);
    expect(mix.output).toBeCloseTo(1000, 6);
  });

  it("picks the lab's most recent benchmarked model as the reference", () => {
    expect(referenceModel("acme", ctx)?.id).toBe("acme/old");
    expect(referenceModel("other", ctx)).toBeNull();
  });

  it("scales the reference cost by the blended price ratio at the reference's token mix", () => {
    const e = estimateCost(price("acme/new", 2, 10), ctx);
    // share = 2/3 input: blended new = 2/3·2 + 1/3·10 = 14/3; ref = 2/3·1 + 1/3·4 = 2
    expect(e.cost).toBeCloseTo(0.006 * (14 / 3 / 2), 12);
    // the same as the reference's tokens at the new prices
    expect(e.cost).toBeCloseTo((2000 * 2 + 1000 * 10) / 1e6, 12);
    expect(e.basis).toEqual({ kind: "reference", referenceId: "acme/old", referenceName: "acme/old", mix: "reference" });
  });

  it("uses the OpenRouter-wide median mix when the reference's mix cannot be solved", () => {
    // cost below what its output tokens alone would cost: no positive input solve
    const odd = orModel("lab/odd", 0.7, 0.5, 0.001, 1000);
    const c2: CostContext = {
      measured: [odd, old],
      prices: new Map([
        ["lab/odd", price("lab/odd", 1, 4, "2026-10-01")],
        ["acme/old", price("acme/old", 1, 4)],
      ]),
    };
    const e = estimateCost(price("lab/new", 2, 8), c2);
    expect(e.basis).toMatchObject({ kind: "reference", referenceId: "lab/odd", mix: "median" });
    // median share comes from acme/old only: 2/3 input
    const share = 2 / 3;
    expect(e.cost).toBeCloseTo(0.001 * ((share * 2 + (1 - share) * 8) / (share * 1 + (1 - share) * 4)), 12);
  });

  it("uses OpenRouter-wide median tokens per task when the lab has no reference", () => {
    const e = estimateCost(price("newlab/model", 3, 15), ctx);
    const mix = medianMix(ctx)!;
    expect(e.basis).toEqual({ kind: "median" });
    expect(e.cost).toBeCloseTo((mix.input * 3 + mix.output * 15) / 1e6, 12);
  });

  it("never invents a cost without both list prices", () => {
    expect(estimateCost(price("acme/new", null, 10), ctx)).toEqual({ cost: null, basis: null });
    expect(estimateCost(price("acme/new", 1, null), ctx)).toEqual({ cost: null, basis: null });
    expect(estimateCost(undefined, ctx)).toEqual({ cost: null, basis: null });
  });
});

// ---------------------------------------------------------------- quality with τ² missing

describe("qualityOfAvailable", () => {
  it("is qualityOf when every benchmark is present", () => {
    expect(qualityOfAvailable({ gpqa_diamond: 80, tau_bench_verified_airline: 40 }, { gpqa_diamond: 1, tau_bench_verified_airline: 3 })).toBe(
      0.25 * 80 + 0.75 * 40
    );
  });

  it("renormalizes the weights over the available benchmarks", () => {
    expect(qualityOfAvailable({ gpqa_diamond: 80 }, { gpqa_diamond: 1, tau_bench_verified_airline: 3 })).toBe(80);
    // all-zero weights mean equal weights, so GPQA alone still counts
    expect(qualityOfAvailable({ gpqa_diamond: 80 }, { gpqa_diamond: 0, tau_bench_verified_airline: 0 })).toBe(80);
  });

  it("is null when every available benchmark has weight zero", () => {
    expect(qualityOfAvailable({ gpqa_diamond: 80 }, { gpqa_diamond: 0, tau_bench_verified_airline: 1 })).toBeNull();
  });
});

describe("scoreModels with estimated models", () => {
  const or = [
    orModel("a/one", 0.5, 0.3, 0.01),
    orModel("b/two", 0.6, 0.6, 0.02),
    orModel("c/three", 0.7, 0.4, 0.04),
    orModel("d/four", 0.8, 0.7, 0.08),
  ];
  const est = estModel("e/new", 0.75, 0.03);

  it("ranks GPQA against every model and τ² against OpenRouter models only", () => {
    const res = scoreModels([...or, est], weights(1, 1));
    const e = res.models.find((r) => r.model.id === "e/new")!;
    expect(e.estimated).toBe(true);
    // GPQA adjusted order: 0.5, 0.6, 0.7, 0.75, 0.8 -> 3 of 4 others below
    expect(e.percentiles.gpqa_diamond).toBe(75);
    expect(e.percentiles.tau_bench_verified_airline).toBeUndefined();
    expect(e.quality).toBe(75);
    expect(e.timeS).toBeNull();
    expect(e.cost).toBe(0.03);

    const without = scoreModels(or, weights(1, 1));
    for (const id of ["a/one", "b/two", "c/three", "d/four"]) {
      const a = res.models.find((r) => r.model.id === id)!;
      const b = without.models.find((r) => r.model.id === id)!;
      expect(a.estimated).toBe(false);
      // τ² percentiles, shrinkage means and the yardstick medians ignore the estimate
      expect(a.percentiles.tau_bench_verified_airline).toBe(b.percentiles.tau_bench_verified_airline);
      expect(a.adjusted).toEqual(b.adjusted);
    }
    expect(res.medianCost).toBe(without.medianCost);
    expect(res.medianTimeS).toBe(without.medianTimeS);
  });

  it("leaves an estimated model out when GPQA has weight zero", () => {
    const res = scoreModels([...or, est], weights(0, 1));
    expect(res.models.map((r) => r.model.id)).not.toContain("e/new");
    expect(res.models).toHaveLength(4);
  });

  it("puts an estimated model on the frontier when nothing beats it", () => {
    const res = scoreModels([...or, est], weights(1, 0));
    const e = res.models.find((r) => r.model.id === "e/new")!;
    expect(e.frontier).toBe(true);
    // c/three (Q lower, cost higher) is now beaten by the estimate
    const c = res.models.find((r) => r.model.id === "c/three")!;
    expect(c.frontier).toBe(false);
    expect(c.dominatedBy?.id).toBe("e/new");
  });

  it("keeps an estimated model without a price off the frontier but in the ranking", () => {
    const res = scoreModels([...or, estModel("e/free", 0.9, null)], presetWeights("balanced"));
    const e = res.models.find((r) => r.model.id === "e/free")!;
    expect(e.cost).toBeNull();
    expect(e.frontier).toBe(false);
    expect(e.missingCost).toBe(true);
  });

  it("ignores an estimate-less model with one benchmark, as before", () => {
    const partial: BenchModel = { ...orModel("p/partial", 0.9, 0.9, 0.01), metrics: { gpqa_diamond: metric(0.9, 0.01) } };
    expect(scoreModels([...or, partial], weights(1, 1)).models).toHaveLength(4);
  });

  it("writes a null τ² in the snapshot row", () => {
    const res = scoreModels([...or, est] as ValueModel[], weights(1, 1));
    const row = toSnapshotRow(res.models.find((r) => r.model.id === "e/new")!, "2026-12-01");
    expect(row.tau).toBeNull();
    expect(row.gpqa).toBe(0.75);
    expect(row.time_per_task_s).toBeNull();
  });
});

// ---------------------------------------------------------------- building estimates

describe("buildEstimates", () => {
  // 20 overlapping models so the fit is linear: OR = 0.02 + 0.95·Epoch
  const measured = Array.from({ length: 20 }, (_, i) => orModel(`lab${i}/m`, 0.02 + 0.95 * (0.4 + i * 0.02), 0.5, 0.01));
  const epoch = new Map<string, EpochGpqa>(measured.map((m, i) => [m.id, { score: 0.4 + i * 0.02, version: null, date: null }]));
  const catalog: PriceRef[] = measured.map((m) => price(m.id, 1, 4, "2026-06-01"));

  const input = (extra: PriceRef[], scores: Record<string, number>, since: string | null = "2026-09-01") => ({
    measured,
    benchmarkedIds: new Set(measured.map((m) => m.id)),
    orGpqa: new Map(measured.map((m) => [m.id, m.metrics.gpqa_diamond!.accuracy])),
    catalog: [...catalog, ...extra],
    epoch: new Map([...epoch, ...Object.entries(scores).map(([id, score]) => [id, { score, version: "v", date: "2026-11-20" }] as const)]),
    releasedSince: since,
  });

  it("estimates catalog models without OpenRouter results, mapping Epoch onto OpenRouter's scale", () => {
    const res = buildEstimates(input([price("openai/gpt-x", 2, 8, "2026-11-17")], { "openai/gpt-x": 0.9 }));
    expect(res.calibration?.kind).toBe("linear");
    expect(res.models.map((m) => m.id)).toEqual(["openai/gpt-x"]);
    const m = res.models[0];
    expect(m.metrics.gpqa_diamond!.accuracy).toBeCloseTo(0.02 + 0.95 * 0.9, 10);
    expect(m.metrics.gpqa_diamond!.tasks).toBe(198);
    expect(m.metrics.tau_bench_verified_airline).toBeUndefined();
    expect(m.estimate).toMatchObject({ source: "epoch", epochGpqa: 0.9, costBasis: { kind: "median" } });
    expect(m.estimate!.cost).toBeGreaterThan(0);
  });

  it("does not let variant or alias slugs inherit the base model's score", () => {
    const res = buildEstimates(
      input(
        [
          price("openai/gpt-x", 2, 8, "2026-11-17"),
          price("openai/gpt-x-pro", 20, 80, "2026-11-17"),
          price("openai/gpt-x:batch", 1, 4, "2026-11-17"),
          price("~openai/gpt-latest", 2, 8, "2026-11-17"),
          price("openai/gpt-x-latest", 2, 8, "2026-11-17"),
        ],
        // even if a stored row exists for an alias, it is skipped
        { "openai/gpt-x": 0.9, "~openai/gpt-latest": 0.9, "openai/gpt-x:batch": 0.9 }
      )
    );
    expect(res.models.map((m) => m.id)).toEqual(["openai/gpt-x"]);
    expect(isEstimable("openai/gpt-x-pro")).toBe(true); // a distinct model, estimated only with its own score
    expect(isEstimable("openai/gpt-x:batch")).toBe(false);
    expect(isEstimable("~openai/gpt-latest")).toBe(false);
    expect(isEstimable("openai/gpt-x-latest")).toBe(false);
  });

  it("skips models with any OpenRouter result, and models released before the window", () => {
    const res = buildEstimates({
      ...input(
        [price("x/partial", 1, 1, "2026-11-01"), price("x/old", 1, 1, "2025-01-01"), price("x/undated", 1, 1, null)],
        { "x/partial": 0.8, "x/old": 0.8, "x/undated": 0.8 }
      ),
      benchmarkedIds: new Set([...measured.map((m) => m.id), "x/partial"]),
    });
    expect(res.models).toEqual([]);
  });

  it("estimates any age without a cutoff", () => {
    const res = buildEstimates(input([price("x/old", 1, 1, "2025-01-01")], { "x/old": 0.8 }, null));
    expect(res.models.map((m) => m.id)).toEqual(["x/old"]);
  });

  it("assembles its input from the benchmark snapshot", () => {
    const partial: BenchModel = { ...orModel("p/one", 0.5, 0.5, 0.01), metrics: { gpqa_diamond: metric(0.5, 0.01) } };
    const inp = estimateInput(
      { models: measured, partial: [partial], snapshotDate: "2026-12-01", lastRunAt: "2026-11-20T18:05:59Z" },
      catalog,
      {}
    );
    expect(inp.benchmarkedIds.has("p/one")).toBe(true);
    expect(inp.orGpqa.get("p/one")).toBe(0.5);
    expect(inp.releasedSince).toBe("2026-09-21");
    expect(estimateCutoff("2026-12-01")).toBe("2026-10-02");
    expect(estimateCutoff(null)).toBeNull();
  });
});

describe("matching Epoch rows to variant ids", () => {
  const index = buildMatchIndex([
    { id: "openai/gpt-6.2-astra", name: "OpenAI: GPT-6.2 Astra" },
    { id: "openai/gpt-6.2-astra-pro", name: "OpenAI: GPT-6.2 Astra Pro" },
    { id: "openai/gpt-6.2-astra:batch", name: "OpenAI: GPT-6.2 Astra (batch)" },
  ]);

  it("maps the base model's Epoch row to the base id only", () => {
    expect(matchModel("gpt-6.2-astra_max", "OpenAI", index).id).toBe("openai/gpt-6.2-astra");
    expect(matchModel("gpt-6.2-astra-pro_max", "OpenAI", index).id).toBe("openai/gpt-6.2-astra-pro");
  });
});

// ---------------------------------------------------------------- Epoch and OpenRouter metadata

describe("epochGpqaOf", () => {
  const s = (over: Partial<EpochScore>): EpochScore => ({
    benchmark: "GPQA diamond",
    label: "GPQA Diamond",
    score: 0.9,
    kind: "fraction",
    stderr: 0.01,
    ciLow: null,
    ciHigh: null,
    date: "2026-11-27",
    url: "https://epoch.ai/benchmarks/gpqa-diamond",
    logUrl: null,
    version: "gpt-6.2-sol_max",
    ...over,
  });

  it("reads the stored GPQA Diamond score", () => {
    expect(epochGpqaOf([s({ benchmark: "Epoch Capabilities Index", kind: "index", score: 160 }), s({})])).toEqual({
      score: 0.9,
      version: "gpt-6.2-sol_max",
      date: "2026-11-27",
    });
    expect(epochGpqaOf([s({ benchmark: "SWE-Bench verified" })])).toBeNull();
    expect(epochGpqaOf([s({ score: 1.5 })])).toBeNull();
  });
});

describe("lastRunOf", () => {
  it("takes the older of the two benchmarks' last runs", () => {
    expect(
      lastRunOf({
        last_run_by_benchmark: {
          gpqa_diamond: "2026-11-20T18:05:59.353Z",
          tau_bench_verified_airline: "2026-11-21T18:40:53.826Z",
          other: "2020-01-01T00:00:00Z",
        },
      })
    ).toBe("2026-11-20T18:05:59.353Z");
    expect(lastRunOf({ last_run_by_benchmark: { gpqa_diamond: "nope" } })).toBeNull();
    expect(lastRunOf(undefined)).toBeNull();
  });
});
