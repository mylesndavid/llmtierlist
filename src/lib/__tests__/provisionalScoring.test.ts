import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/data", () => ({ getBaseModelsWithStats: vi.fn(), getModelBySlug: vi.fn() }));
vi.mock("@/lib/epochData", () => ({ loadEpochEci: vi.fn() }));
vi.mock("@/lib/xPanelStore", () => ({ d1Available: vi.fn(() => true) }));

import benchFixture from "./fixtures/or-bench-sample.json";
import orCatalog from "./fixtures/or-catalog-sample.json";
import { getBaseModelsWithStats, getModelBySlug } from "@/lib/data";
import { loadEpochEci } from "@/lib/epochData";
import {
  USAGE_NEW_NOTE,
  aggregateRows,
  isEligible,
  isNewRelease,
  presetWeights,
  qualityBreakdown,
  scoreModels,
  type BenchMetric,
  type BenchModel,
  type BenchRow,
} from "../value";
import { joinValueModels } from "../valueRows";
import { MAX_REFERENCE_MIX_RATIO, estimateCost, medianMix, type CostContext, type PriceRef } from "../estimates";
import { provisionalEciScore, type ProvisionalInfo } from "../provisional";
import { MANIFEST_URL, USAGE_MANIFEST_URL, resetBenchmarkMemoryCache, resetUsageMemoryCache } from "../valueData";
import { resetCatalogMemoryCache } from "../openrouterCatalog";
import { loadValueData } from "../valueLoad";
import { loadModelForPage } from "../modelPage";
import { d1Available } from "@/lib/xPanelStore";
import type { ModelWithStats } from "../types";

// ---------------------------------------------------------------- usage for new models

function metric(accuracy: number, cost: number): BenchMetric {
  return { accuracy, cost, durationMs: 10_000, outputTokens: 1000, pinned: false, runs: 5, tasks: 1000 };
}

function model(id: string, eci: number, tau: number, tokens: number | null, extra: Partial<BenchModel> = {}): BenchModel {
  return {
    id,
    name: id,
    vendor: "lab",
    vendorSlug: "lab",
    metrics: { gpqa_diamond: metric(0.8, 0.01), tau_bench_verified_airline: metric(tau, 0.01) },
    eci: { value: eci, ciLow: null, ciHigh: null, version: id, date: null },
    usage: tokens == null ? null : { rank: 1, tokens },
    ...extra,
  };
}

describe("isNewRelease", () => {
  it("is true for fewer than 7 days before the usage snapshot", () => {
    expect(isNewRelease("2026-12-01", "2026-12-01")).toBe(true);
    expect(isNewRelease("2026-11-25", "2026-12-01")).toBe(true);
    expect(isNewRelease("2026-11-24", "2026-12-01")).toBe(false);
    expect(isNewRelease(null, "2026-12-01")).toBe(false);
    expect(isNewRelease("2026-12-01", null)).toBe(false);
  });
});

describe("usage for models out less than a week", () => {
  const base = [
    model("a/top", 160, 0.8, 1e12),
    model("b/mid", 155, 0.6, 1e10),
    model("c/low", 150, 0.4, null),
    model("d/old", 145, 0.3, 1e9),
  ];
  const weights = presetWeights("balanced");

  it("leaves usage out of a new model's Q and renormalizes the other weights", () => {
    const fresh = model("n/new", 158, 0.7, null, { usageExcludedNew: true });
    const res = scoreModels([...base, fresh], weights);
    const r = res.models.find((x) => x.model.id === "n/new")!;
    expect(r.percentiles.usage).toBeNull();
    // ECI and τ² weigh 1 each: Q is their plain mean
    expect(r.quality).toBeCloseTo((r.percentiles.eci! + r.percentiles.tau!) / 2, 9);
    expect(qualityBreakdown(r, res.qualityWeights)).toContain(USAGE_NEW_NOTE);
    // and it is not in the usage ranking: the others' usage percentiles are as without it
    const without = scoreModels(base, weights);
    for (const id of ["a/top", "b/mid", "c/low", "d/old"]) {
      expect(res.models.find((x) => x.model.id === id)!.percentiles.usage).toBe(
        without.models.find((x) => x.model.id === id)!.percentiles.usage
      );
    }
  });

  it("counts usage again once the model is a week old", () => {
    const week = model("n/new", 158, 0.7, null);
    const r = scoreModels([...base, week], weights).models.find((x) => x.model.id === "n/new")!;
    expect(r.percentiles.usage).toBe(0); // outside the top list: lowest
    expect(r.quality).toBeLessThan((r.percentiles.eci! + r.percentiles.tau!) / 2);
  });

  it("is flagged at join time from the catalog release date and the usage snapshot date", () => {
    const cat = new Map(
      [
        ["n/new", "2026-11-30"],
        ["n/week", "2026-11-24"],
      ].map(([id, release_date]) => [
        id,
        { id, slug: id.replace("/", "-"), name: id, vendor: "N", vendor_slug: "n", release_date },
      ])
    );
    const usage = new Map([["n/week", { rank: 9, tokens: 1e9 }]]);
    const joined = joinValueModels([model("n/new", 150, 0.5, null), model("n/week", 150, 0.5, null)], cat, usage, "2026-12-01");
    expect(joined.map((m) => [m.id, m.usageExcludedNew ?? false])).toEqual([
      ["n/new", true],
      ["n/week", false],
    ]);
    // without usage data nothing is flagged (usage is left out of Q for everyone anyway)
    expect(joinValueModels([model("n/new", 150, 0.5, null)], cat, null, "2026-12-01")[0].usageExcludedNew).toBeUndefined();
  });
});

// ---------------------------------------------------------------- estimate reference guard

describe("estimateCost reference guard", () => {
  const price = (id: string, i: number, o: number, release = "2026-10-01"): PriceRef => ({
    id,
    name: id,
    vendor: id.split("/")[0],
    vendor_slug: id.split("/")[0],
    release_date: release,
    price_in: i,
    price_out: o,
  });
  const bench = (id: string, cost: number, out = 1000): BenchModel => ({
    id,
    name: id,
    vendor: id.split("/")[0],
    vendorSlug: id.split("/")[0],
    metrics: {
      gpqa_diamond: { ...metric(0.7, cost), outputTokens: out },
      tau_bench_verified_airline: { ...metric(0.5, cost), outputTokens: out },
    },
  });

  it("skips a same-lab reference whose cost implies far more tokens than OpenRouter's median", () => {
    // normal models: ~2000 input + 1000 output tokens per task
    const normal = ["x/a", "x/b", "y/c"].map((id) => bench(id, 0.006));
    // amazon/micro: $0.52 per task at $0.035 / $0.14 per 1M implies ~15M input tokens
    const micro = bench("amazon/micro", 0.52);
    const ctx: CostContext = {
      measured: [...normal, micro],
      prices: new Map([
        ...normal.map((m) => [m.id, price(m.id, 1, 4)] as const),
        ["amazon/micro", price("amazon/micro", 0.035, 0.14, "2024-12-05")],
      ]),
    };
    const mix = medianMix(ctx)!;
    expect(mix.input).toBeCloseTo(2000, 3);
    const e = estimateCost(price("amazon/ergo", 1, 3), ctx);
    expect(e.basis).toEqual({ kind: "median" });
    expect(e.cost).toBeCloseTo((mix.input * 1 + mix.output * 3) / 1e6, 12);
    expect(MAX_REFERENCE_MIX_RATIO).toBe(20);
  });
});

// ---------------------------------------------------------------- loader

const getCatalog = vi.mocked(getBaseModelsWithStats);
const getEci = vi.mocked(loadEpochEci);
const getBySlug = vi.mocked(getModelBySlug);

const BENCH_DATA_URL = "https://openrouter.ai/api/v1/datasets/exports/benchmark-leaderboard/2026-10-28.json";
const USAGE_DATA_URL = "https://openrouter.ai/api/v1/datasets/exports/rankings-daily/2026-10-28.json";
const benchModels = aggregateRows(benchFixture.rows as BenchRow[]).filter(isEligible);
const eciById = Object.fromEntries(
  benchModels.slice(0, -1).map((m, i) => [m.id, { value: 150 + i, ciLow: null, ciHigh: null, version: null, date: null }])
);
const unscored = benchModels[benchModels.length - 1];
const usageRows = Array.from({ length: 7 }, (_, i) => [
  { date: `2026-10-${22 + i}`, model_permaslug: benchModels[0].id, rank: 1, total_tokens: 1e12 },
  { date: `2026-10-${22 + i}`, model_permaslug: "acme/newbie", rank: 2, total_tokens: 1e11 },
]).flat();

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === MANIFEST_URL) return jsonResponse({ files: { json: { url: BENCH_DATA_URL } } });
      if (url === BENCH_DATA_URL) return jsonResponse(benchFixture);
      if (url === USAGE_MANIFEST_URL) return jsonResponse({ files: { json: { url: USAGE_DATA_URL } } });
      if (url === USAGE_DATA_URL) return jsonResponse({ snapshot_date: "2026-10-28", rows: usageRows });
      if (url.startsWith("https://openrouter.ai/api/v1/models")) return jsonResponse(orCatalog);
      throw new Error(`unexpected fetch ${url}`);
    })
  );
}

function entry(id: string, o: Partial<ModelWithStats> = {}): ModelWithStats {
  return {
    id,
    slug: id.replace(/[^a-z0-9]+/g, "-"),
    name: id,
    vendor: "Acme",
    vendor_slug: id.split("/")[0],
    license: "open-weights",
    release_date: "2026-06-01",
    price_in: 1,
    price_out: 3,
    ...o,
  } as ModelWithStats;
}

const INFO: ProvisionalInfo = {
  method: "hf-readme",
  source: "https://huggingface.co/acme/Newbie/raw/main/README.md",
  page: "https://huggingface.co/acme/Newbie",
  rows: [],
  compared: [],
  date: "2026-10-28",
};

describe("loadValueData with provisional ECIs", () => {
  beforeEach(() => {
    resetBenchmarkMemoryCache();
    resetUsageMemoryCache();
    resetCatalogMemoryCache();
    getCatalog.mockReset();
    getEci.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ranks a new unbenchmarked model on its provisional ECI, without usage, and ignores one for a benchmarked model", async () => {
    stubFetch();
    getCatalog.mockResolvedValueOnce([
      ...benchModels.map((m) => entry(m.id)),
      entry("acme/newbie", { release_date: "2026-10-27" }),
    ]);
    getEci.mockResolvedValueOnce({
      ok: true,
      byId: eciById,
      provisional: {
        "acme/newbie": provisionalEciScore(158, INFO),
        // OpenRouter has benchmarked this one: its provisional score must not be used
        [unscored.id]: provisionalEciScore(170, INFO),
      },
      source: "d1",
    });
    const v = await loadValueData();
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const r = v.byId.get("acme/newbie")!;
    expect(r).toBeDefined();
    expect(r).toMatchObject({ eci: 158, eciProvisional: true, eciEstimated: false, costEstimated: true });
    expect(r.model.eci?.provisional?.source).toBe(INFO.source);
    expect(r.cost).not.toBeNull();
    expect(r.timeS).toBeNull();
    // released a day before the usage snapshot: usage (rank 2 in the top list) is not counted
    expect(r.model.usageExcludedNew).toBe(true);
    expect(r.model.usage?.rank).toBe(2);
    expect(r.percentiles.usage).toBeNull();
    // ranked on its ECI (τ² is imputed when enough models allow a fit; this fixture is too small)
    expect(r.percentiles.eci).not.toBeNull();
    expect(v.byId.get(unscored.id)?.eciProvisional ?? false).toBe(false);
    expect(v.quality).toMatchObject({ provisionalEci: 1, usageExcludedNew: 1 });
    expect(v.quality.withEci).toBe(benchModels.length - 1);
  });
});

// ---------------------------------------------------------------- model page

describe("loadModelForPage", () => {
  beforeEach(() => {
    resetCatalogMemoryCache();
    getBySlug.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses the D1 catalog row when there is one", async () => {
    stubFetch();
    getBySlug.mockResolvedValueOnce(entry("acme/in-d1"));
    expect(await loadModelForPage("acme-in-d1")).toMatchObject({ source: "d1", model: { id: "acme/in-d1" } });
  });

  it("falls back to the live OpenRouter list for a model D1 does not have yet", async () => {
    stubFetch();
    getBySlug.mockResolvedValueOnce(null);
    const found = await loadModelForPage("openai-gpt-5");
    expect(found).toMatchObject({
      source: "openrouter",
      reason: "not-in-catalog",
      model: { id: "openai/gpt-5", slug: "openai-gpt-5" },
    });
    expect(found!.model.is_custom).toBeFalsy();
    expect(found!.model.stats.net_score).toBe(0);
  });

  it("falls back when D1 is unreachable or not configured, and is null for a slug neither has", async () => {
    stubFetch();
    getBySlug.mockRejectedValueOnce(new Error("D1 down"));
    expect(await loadModelForPage("openai-gpt-5")).toMatchObject({ source: "openrouter", reason: "catalog-unavailable" });
    getBySlug.mockResolvedValueOnce(null);
    expect(await loadModelForPage("nobody-nothing")).toBeNull();
    vi.mocked(d1Available).mockReturnValueOnce(false);
    getBySlug.mockClear();
    expect((await loadModelForPage("openai-gpt-5"))?.source).toBe("openrouter");
    expect(getBySlug).not.toHaveBeenCalled();
  });
});
