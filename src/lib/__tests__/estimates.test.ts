import { describe, expect, it } from "vitest";
import {
  buildEstimates,
  estimateCost,
  estimateCutoff,
  estimateInput,
  isEstimable,
  medianMix,
  referenceModel,
  tokenMixOf,
  type CostContext,
  type PriceRef,
} from "../estimates";
import { predictEci, type EciScore } from "../eci";
import { buildMatchIndex, matchModel } from "../modelMatch";
import { lastRunOf } from "../valueData";
import { toSnapshotRow, withEci } from "../valueRows";
import {
  presetWeights,
  scoreModels,
  type BenchMetric,
  type BenchModel,
  type ValueModel,
} from "../value";

// ---------------------------------------------------------------- fixtures

function metric(accuracy: number, cost: number | null, outputTokens: number | null = 1000): BenchMetric {
  return { accuracy, cost, durationMs: 10_000, outputTokens, pinned: false, runs: 5, tasks: 500 };
}

const eciScore = (value: number): EciScore => ({ value, ciLow: value - 3, ciHigh: value + 3, version: "v", date: "2026-11-20" });

/** An OpenRouter-benchmarked model; the same cost and output tokens on both benchmarks. */
function orModel(
  id: string,
  gpqa: number,
  tau: number,
  cost: number | null,
  outputTokens: number | null = 1000,
  eci: number | null = null
): BenchModel {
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
    eci: eci == null ? null : eciScore(eci),
  };
}

/** A catalog model OpenRouter has not benchmarked: Epoch's ECI and an estimated cost, nothing else. */
function estModel(id: string, eci: number | null, cost: number | null): BenchModel {
  const vendorSlug = id.slice(0, id.indexOf("/"));
  return {
    id,
    name: id,
    vendor: vendorSlug,
    vendorSlug,
    metrics: {},
    eci: eci == null ? null : eciScore(eci),
    estimate: { cost, costBasis: cost == null ? null : { kind: "median" } },
  };
}

function price(id: string, priceIn: number | null, priceOut: number | null, release: string | null = "2026-10-01"): PriceRef {
  const vendor = id.slice(0, id.indexOf("/"));
  return { id, name: `Name ${id}`, vendor, vendor_slug: vendor, release_date: release, price_in: priceIn, price_out: priceOut };
}

const weights = (cost = 6, time = 2) => ({ costWeight: cost, timeWeight: time });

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

// ---------------------------------------------------------------- ECI estimated from GPQA and τ²

describe("scoreModels with ECI estimated from OpenRouter results", () => {
  // 12 models with Epoch's ECI on ECI = 60 + 80·GPQA + 40·τ² (on the raw accuracies),
  // and two OpenRouter models Epoch has not scored.
  const train = Array.from({ length: 12 }, (_, i) => {
    const g = 0.4 + 0.045 * i;
    const t = 0.3 + 0.05 * ((i * 5) % 12);
    return orModel(`lab${i}/m`, g, t, 0.01 * (i + 1), 1000, 60 + 80 * g + 40 * t);
  });
  const noEci = [orModel("x/strong", 0.9, 0.8, 0.02), orModel("x/weak", 0.35, 0.25, 0.002)];
  // ECI-only quality, so Q is the ECI percentile and the estimate's place is visible
  const res = scoreModels([...train, ...noEci], {
    ...presetWeights("balanced"),
    quality: { usage: 0, eci: 1, tau: 0, arena: 0 },
  });
  const by = new Map(res.models.map((r) => [r.model.id, r]));

  it("fits ECI on the shrunk accuracies of the models that have all three", () => {
    const f = res.eciFit!;
    expect(f.n).toBe(12);
    expect(f.dropped).toEqual([]);
    expect(f.gpqa).toBeGreaterThan(0);
    expect(f.tau).toBeGreaterThan(0);
    // shrinkage is a linear map of the raw accuracy (same tasks for all), so the fit stays exact
    expect(f.r2).toBeCloseTo(1, 8);
  });

  it("estimates the ECI of OpenRouter models Epoch has not scored, and ranks it with the rest", () => {
    const strong = by.get("x/strong")!;
    expect(strong.eciEstimated).toBe(true);
    expect(strong.costEstimated).toBe(false);
    expect(strong.eci).toBeCloseTo(
      predictEci(res.eciFit!, strong.adjusted.gpqa_diamond!, strong.adjusted.tau_bench_verified_airline!),
      10
    );
    // the plane on raw accuracies, since the fit is exact
    expect(strong.eci).toBeCloseTo(60 + 80 * 0.9 + 40 * 0.8, 6);
    const ecis = res.models.map((r) => r.eci);
    const below = ecis.filter((e) => e < strong.eci).length;
    expect(strong.quality).toBeCloseTo((below / (ecis.length - 1)) * 100, 10);
    expect(by.get("x/weak")!.quality).toBe(0);
    for (const m of train) expect(by.get(m.id)!.eciEstimated).toBe(false);
  });
});

// ---------------------------------------------------------------- models OpenRouter has not benchmarked

describe("scoreModels with models OpenRouter has not benchmarked", () => {
  const or = [
    orModel("a/one", 0.5, 0.3, 0.01, 1000, 130),
    orModel("b/two", 0.6, 0.6, 0.02, 1000, 140),
    orModel("c/three", 0.7, 0.4, 0.04, 1000, 150),
    orModel("d/four", 0.8, 0.7, 0.08, 1000, 160),
  ];
  const est = estModel("e/new", 155, 0.03);

  it("ranks its ECI against every model, with the estimated cost and no time", () => {
    const res = scoreModels([...or, est], weights());
    const e = res.models.find((r) => r.model.id === "e/new")!;
    expect(e.costEstimated).toBe(true);
    expect(e.eciEstimated).toBe(false);
    // ECI order: 130, 140, 150, 155, 160 -> 3 of 4 others below
    expect(e.quality).toBe(75);
    expect(e.timeS).toBeNull();
    expect(e.cost).toBe(0.03);
    expect(e.adjusted).toEqual({});

    const without = scoreModels(or, weights());
    for (const id of ["a/one", "b/two", "c/three", "d/four"]) {
      const a = res.models.find((r) => r.model.id === id)!;
      const b = without.models.find((r) => r.model.id === id)!;
      expect(a.costEstimated).toBe(false);
      // shrinkage means and the yardstick medians ignore the estimate
      expect(a.adjusted).toEqual(b.adjusted);
    }
    expect(res.medianCost).toBe(without.medianCost);
    expect(res.medianTimeS).toBe(without.medianTimeS);
  });

  it("is not ranked without an ECI", () => {
    const res = scoreModels([...or, estModel("e/unscored", null, 0.03)], weights());
    expect(res.models.map((r) => r.model.id)).not.toContain("e/unscored");
    expect(res.models).toHaveLength(4);
  });

  it("puts it on the frontier when nothing beats it", () => {
    const res = scoreModels([...or, est], weights(6, 0));
    const e = res.models.find((r) => r.model.id === "e/new")!;
    expect(e.frontier).toBe(true);
    // c/three (Q lower, cost higher) is now beaten by the estimate
    const c = res.models.find((r) => r.model.id === "c/three")!;
    expect(c.frontier).toBe(false);
    expect(c.dominatedBy?.id).toBe("e/new");
  });

  it("keeps one without a price off the frontier but in the ranking", () => {
    const res = scoreModels([...or, estModel("e/free", 170, null)], presetWeights("balanced"));
    const e = res.models.find((r) => r.model.id === "e/free")!;
    expect(e.cost).toBeNull();
    expect(e.frontier).toBe(false);
    expect(e.missingCost).toBe(true);
  });

  it("ignores an OpenRouter model with one benchmark, even with an ECI", () => {
    const partial: BenchModel = { ...orModel("p/partial", 0.9, 0.9, 0.01, 1000, 165), metrics: { gpqa_diamond: metric(0.9, 0.01) } };
    expect(scoreModels([...or, partial], weights()).models).toHaveLength(4);
  });

  it("writes null GPQA, τ² and time in the snapshot row", () => {
    const res = scoreModels([...or, est] as ValueModel[], weights());
    const row = toSnapshotRow(res.models.find((r) => r.model.id === "e/new")!, "2026-12-01");
    expect(row.tau).toBeNull();
    expect(row.gpqa).toBeNull();
    expect(row.time_per_task_s).toBeNull();
    expect(row.q).toBe(75);
  });
});

// ---------------------------------------------------------------- building estimates

describe("buildEstimates", () => {
  const measured = Array.from({ length: 5 }, (_, i) => orModel(`lab${i}/m`, 0.5 + i * 0.05, 0.5, 0.01));
  const catalog: PriceRef[] = measured.map((m) => price(m.id, 1, 4, "2026-06-01"));

  const input = (extra: PriceRef[], scores: Record<string, number>, since: string | null = "2026-09-01") => ({
    measured,
    benchmarkedIds: new Set(measured.map((m) => m.id)),
    catalog: [...catalog, ...extra],
    eci: new Map(Object.entries(scores).map(([id, v]) => [id, eciScore(v)] as const)),
    releasedSince: since,
  });

  it("adds catalog models without OpenRouter results that have an ECI, with an estimated cost", () => {
    const res = buildEstimates(input([price("openai/gpt-x", 2, 8, "2026-11-17")], { "openai/gpt-x": 171.6 }));
    expect(res.map((m) => m.id)).toEqual(["openai/gpt-x"]);
    const m = res[0];
    expect(m.eci).toEqual(eciScore(171.6));
    expect(m.metrics).toEqual({});
    expect(m.estimate).toMatchObject({ costBasis: { kind: "median" } });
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
        { "openai/gpt-x": 170, "~openai/gpt-latest": 170, "openai/gpt-x:batch": 170 }
      )
    );
    expect(res.map((m) => m.id)).toEqual(["openai/gpt-x"]);
    expect(isEstimable("openai/gpt-x-pro")).toBe(true); // a distinct model, added only with its own ECI
    expect(isEstimable("openai/gpt-x:batch")).toBe(false);
    expect(isEstimable("~openai/gpt-latest")).toBe(false);
    expect(isEstimable("openai/gpt-x-latest")).toBe(false);
  });

  it("skips models with any OpenRouter result, and models released before the window", () => {
    const res = buildEstimates({
      ...input(
        [price("x/partial", 1, 1, "2026-11-01"), price("x/old", 1, 1, "2025-01-01"), price("x/undated", 1, 1, null)],
        { "x/partial": 150, "x/old": 150, "x/undated": 150 }
      ),
      benchmarkedIds: new Set([...measured.map((m) => m.id), "x/partial"]),
    });
    expect(res).toEqual([]);
  });

  it("adds any age without a cutoff", () => {
    const res = buildEstimates(input([price("x/old", 1, 1, "2025-01-01")], { "x/old": 150 }, null));
    expect(res.map((m) => m.id)).toEqual(["x/old"]);
  });

  it("assembles its input from the benchmark snapshot", () => {
    const partial: BenchModel = { ...orModel("p/one", 0.5, 0.5, 0.01), metrics: { gpqa_diamond: metric(0.5, 0.01) } };
    const inp = estimateInput(
      { models: measured, partial: [partial], snapshotDate: "2026-12-01", lastRunAt: "2026-11-20T18:05:59Z" },
      catalog,
      { "p/one": eciScore(150) }
    );
    expect(inp.benchmarkedIds.has("p/one")).toBe(true);
    expect(inp.eci.get("p/one")?.value).toBe(150);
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
    { id: "~openai/gpt-astra-latest", name: "OpenAI: GPT Astra Latest" },
    { id: "qwen/qwen3.8-27b", name: "Qwen: Qwen3.8 27B" },
  ]);

  it("maps the base model's Epoch row to the base id only", () => {
    expect(matchModel("gpt-6.2-astra_max", "OpenAI", index).id).toBe("openai/gpt-6.2-astra");
    expect(matchModel("gpt-6.2-astra-pro_max", "OpenAI", index).id).toBe("openai/gpt-6.2-astra-pro");
  });

  it("maps ECI display names the same way, and never to a variant or alias", () => {
    expect(matchModel("GPT-6.2 Astra", "OpenAI", index).id).toBe("openai/gpt-6.2-astra");
    expect(matchModel("GPT-6.2 Astra Pro", "OpenAI", index).id).toBe("openai/gpt-6.2-astra-pro");
    // "Qwen 3.8 27B" (a space OpenRouter does not have) resolves through the alias table
    expect(matchModel("Qwen 3.8 27B", "Alibaba", index).id).toBe("qwen/qwen3.8-27b");
  });

  it("gives benchmarked variants an ECI only under their own id", () => {
    const models = [
      orModel("openai/gpt-6.2-astra", 0.9, 0.7, 0.2),
      orModel("openai/gpt-6.2-astra-pro", 0.92, 0.72, 2),
      orModel("openai/gpt-6.2-astra:batch", 0.9, 0.7, 0.1),
    ];
    const joined = withEci(models, { "openai/gpt-6.2-astra": eciScore(171.6) });
    expect(joined.map((m) => m.eci?.value ?? null)).toEqual([171.6, null, null]);
  });
});

// ---------------------------------------------------------------- OpenRouter metadata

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
