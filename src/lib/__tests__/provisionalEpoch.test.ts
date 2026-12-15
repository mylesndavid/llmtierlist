import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLAMP_MARGIN,
  EPOCH_RESULTS_SOURCE,
  MIN_EPOCH_MODELS,
  SATURATED_AT,
  computeEpochProvisionals,
  eciBenchmarks,
  eciByEpochModel,
  fitProvisional,
  mergeEci,
  pickProvisionals,
  preferredRun,
  provisionalEciScore,
  provisionalEntry,
  provisionalFromEpoch,
  provisionalOf,
  scaleForEci,
  type CalibrationRow,
  type EciBenchmark,
  type ProvisionalInfo,
} from "../provisional";
import { benchmarkLabel, buildEpochSnapshot, csvObjects, type EpochRun } from "../epoch";
import { buildMatchIndex } from "../modelMatch";
import { provisionalLine, provisionalSummary, provisionalTitle } from "../provisionalText";
import type { EciScore } from "../eci";

// Trimmed from Epoch's benchmark_data.zip of 2026-12-15, before Epoch added
// GPT-6.3 Astra to its index: the 24 highest-ECI models on seven of Epoch's
// own index benchmarks (plus an external and a superseded benchmark that must
// be ignored), and GPT-6.3 Astra's runs from the benchmark files.
const read = (f: string) => readFileSync(new URL(`./fixtures/epoch-provisional/${f}`, import.meta.url), "utf8");
const METADATA = read("benchmark_metadata.csv");
const PROCESSED = read("epoch_capabilities_index/processed_data_for_eci.csv");
const ECI_CSV = read("epoch_capabilities_index/eci_scores.csv");
const ECI = eciByEpochModel(ECI_CSV);
const BENCHMARKS = eciBenchmarks(METADATA, PROCESSED, ECI);

function astraRuns(): Record<string, EpochRun[]> {
  const out: Record<string, EpochRun[]> = {};
  for (const r of csvObjects(read("gpt-6.3-astra-runs.csv"))) {
    (out[r.benchmark] ??= []).push({ version: r["Model version"], score: Number(r.score) });
  }
  return out;
}

/** Plain least squares, written independently of fitLine. */
function ols(xs: number[], ys: number[]) {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  const slope =
    xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  return { slope, intercept: my - slope * mx };
}

describe("Epoch's index benchmarks", () => {
  it("keeps only benchmarks Epoch runs itself and still uses, with models that have an ECI", () => {
    expect(BENCHMARKS.map((b) => b.name).sort()).toEqual(
      [
        "Chess Puzzles",
        "EBR-bench",
        "Furniture Assembly",
        "FrontierMath-Tiers-1-3-v2-Private",
        "GPQA diamond",
        "Mystery Game Puzzles",
        "OTIS Mock AIME 2024-2025",
      ].sort()
    );
    const gpqa = BENCHMARKS.find((b) => b.name === "GPQA diamond")!;
    expect(gpqa.baseline).toBe(0.25);
    expect(gpqa.ceiling).toBe(0.97);
    expect(gpqa.points.size).toBeGreaterThanOrEqual(20);
    for (const m of gpqa.points.keys()) expect(ECI.has(m)).toBe(true);
    expect(ECI.has("GPT-6.3 Astra")).toBe(false);
  });

  it("scales a raw score the way Epoch scales it for the index", () => {
    const gpqa = BENCHMARKS.find((b) => b.name === "GPQA diamond")!;
    // GPT-6.2 Astra's max run scored 0.96843… on GPQA Diamond; Epoch feeds 0.99782… into the index.
    expect(scaleForEci(0.9684343434343434, gpqa)).toBeCloseTo(gpqa.points.get("GPT-6.2 Astra")!, 9);
    expect(scaleForEci(0.1, gpqa)).toBe(0);
    expect(scaleForEci(0.99, gpqa)).toBe(1);
  });
});

describe("preferredRun", () => {
  const run = (version: string, score: number) => ({ version, score });
  it("prefers max, then xhigh, then high, whatever the scores", () => {
    expect(preferredRun([run("m_high", 0.9), run("m_xhigh", 0.5), run("m_max", 0.4)])!.version).toBe("m_max");
    expect(preferredRun([run("m_high", 0.9), run("m_xhigh", 0.5), run("m_low", 1)])!.version).toBe("m_xhigh");
    expect(preferredRun([run("m_medium", 0.95), run("m_high", 0.9)])!.version).toBe("m_high");
  });
  it("falls back to the best run, and is null without runs", () => {
    expect(preferredRun([run("m_low", 0.2), run("m", 0.6), run("m_medium", 0.4)])!.version).toBe("m");
    expect(preferredRun([])).toBeNull();
  });
});

describe("provisionalFromEpoch on GPT-6.3 Astra", () => {
  const r = provisionalFromEpoch(astraRuns(), BENCHMARKS, ECI, "2026-12-15");
  if (!r.ok) throw new Error(r.reason);

  it("lands among the frontier models it was fitted against", () => {
    // Neighbours in Epoch's index: GPT-6 Astra 168.5, GPT-6.2 Astra 170.77, Claude Fable 5.2 172.35.
    expect(r.value).toBeGreaterThan(165);
    expect(r.value).toBeLessThan(178);
    expect(r.info.method).toBe("epoch-benchmarks");
    expect(r.info.source).toBe(EPOCH_RESULTS_SOURCE);
    expect(r.info.page).toBe("https://epoch.ai/benchmarks");
    expect(r.info.date).toBe("2026-12-15");
    expect(r.info.rows.every((x) => x.version === "gpt-6.3-astra_max")).toBe(true);
  });

  it("fits each benchmark by least squares over the models with an ECI and takes the median", () => {
    for (const row of r.info.rows) {
      const b = BENCHMARKS.find((x) => benchmarkLabel(x.name) === row.benchmark)!;
      const pts = [...b.points];
      const fit = ols(
        pts.map(([, s]) => s),
        pts.map(([m]) => ECI.get(m)!)
      );
      expect(row.n).toBe(pts.length);
      expect(row.n!).toBeGreaterThanOrEqual(MIN_EPOCH_MODELS);
      expect(row.slope).toBeGreaterThan(0);
      expect(row.predicted).toBeCloseTo(fit.intercept + fit.slope * row.target, 6);
    }
    const sorted = r.info.rows.map((x) => x.predicted).sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    expect(r.info.raw).toBeCloseTo(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, 9);
  });

  it("leaves out benchmarks where it scored at the ceiling", () => {
    expect(r.info.rows.map((x) => x.benchmark)).toEqual(["Chess Puzzles", "Mystery Game Puzzles", "Furniture Assembly"]);
    expect(r.info.rows.every((x) => x.target < SATURATED_AT)).toBe(true);
    expect(r.info.atCeiling).toEqual(["GPQA Diamond", "FrontierMath Tiers 1-3", "OTIS Mock AIME 2024-2025", "EBR-bench"]);
  });

  it("uses the ceiling benchmarks when too few others are left", () => {
    const runs = astraRuns();
    const fewer = { ...runs, "Chess Puzzles": [], "Mystery Game Puzzles": [] };
    const f = provisionalFromEpoch(fewer, BENCHMARKS, ECI, null);
    if (!f.ok) throw new Error(f.reason);
    expect(f.info.rows.length).toBe(5);
    expect(f.info.atCeiling).toBeUndefined();
  });

  it("counts the benchmarks and compared models instead of listing hundreds of names", () => {
    expect(r.info.rows.length).toBeGreaterThanOrEqual(2);
    expect(r.info.rows.every((x) => x.models.length === 0)).toBe(true);
    expect(r.info.compared).toEqual([]);
    expect(r.info.comparedCount).toBe(24);
  });
});

describe("fitProvisional (shared by both sources)", () => {
  const pts = (n: number, f: (i: number) => [number, number]) =>
    Array.from({ length: n }, (_, i) => {
      const [score, eci] = f(i);
      return { id: `m${i}`, column: `m${i}`, score, eci };
    });
  const row = (benchmark: string, target: number, points: CalibrationRow["points"]): CalibrationRow => ({
    benchmark,
    section: null,
    target,
    points,
  });
  const line = (i: number): [number, number] => [0.1 * i, 150 + 4 * i];

  it(`needs ${MIN_EPOCH_MODELS} models per benchmark and 2 benchmarks`, () => {
    const four = row("A", 0.3, pts(4, line));
    const five = row("B", 0.3, pts(5, line));
    expect(fitProvisional([four, five], MIN_EPOCH_MODELS)).toMatchObject({ ok: false });
    const r = fitProvisional([four, five, row("C", 0.2, pts(5, line))], MIN_EPOCH_MODELS);
    expect(r.ok && r.rows.map((x) => x.benchmark)).toEqual(["B", "C"]);
    expect(r.ok && r.value).toBeCloseTo((162 + 158) / 2, 9);
  });

  it("skips a benchmark whose line does not rise", () => {
    const falling = row("F", 0.3, pts(5, (i) => [0.1 * i, 170 - 4 * i]));
    const r = fitProvisional([falling, row("B", 0.3, pts(5, line))], MIN_EPOCH_MODELS);
    expect(r).toMatchObject({ ok: false, reason: "1 usable benchmark row (need 2)" });
  });

  it(`clamps to the compared range ± ${CLAMP_MARGIN}`, () => {
    // ECIs span 150-166; a perfect score predicts 190.
    const r = fitProvisional([row("A", 1, pts(5, line)), row("B", 1, pts(5, line))], MIN_EPOCH_MODELS);
    if (!r.ok) throw new Error(r.reason);
    expect(r.raw).toBeCloseTo(190, 9);
    expect(r.value).toBe(166 + CLAMP_MARGIN);
    expect(r.clamped).toBe(true);
  });
});

describe("computeEpochProvisionals", () => {
  const files = { metadata: METADATA, eci: ECI_CSV, processedEci: PROCESSED };
  const now = new Date("2026-12-15T12:00:00Z");
  const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000;
  const runs = astraRuns();

  it("estimates catalog models released in the window that Epoch has run but not indexed", () => {
    const r = computeEpochProvisionals({
      files,
      snap: {
        runs: {
          "openai/gpt-6.3-astra": runs,
          "openai/gpt-6.3-astra:batch": runs,
          "openai/gpt-6.2-astra": runs,
          "openai/gpt-4o-mini-2024-07-18": runs,
          "lab/not-in-catalog": runs,
        },
      },
      models: [
        { id: "openai/gpt-6.3-astra", created: day("2026-12-11") },
        { id: "openai/gpt-6.3-astra:batch", created: day("2026-12-11") },
        { id: "openai/gpt-6.2-astra", created: day("2026-11-17") },
        { id: "openai/gpt-4o-mini-2024-07-18", created: day("2024-07-18") },
      ],
      eci: new Map([["openai/gpt-6.2-astra", 170.77]]),
      now,
    });
    expect(Object.keys(r.scores)).toEqual(["openai/gpt-6.3-astra"]);
    expect(r.scores["openai/gpt-6.3-astra"].provisional?.method).toBe("epoch-benchmarks");
    expect(r.log[0]).toMatch(/^openai\/gpt-6\.3-astra: provisional ECI 1\d\d\.\d\d from Epoch's results on \d benchmarks/);
  });

  it("does nothing without the index files", () => {
    const r = computeEpochProvisionals({
      files: { metadata: METADATA },
      snap: { runs: { "openai/gpt-6.3-astra": runs } },
      models: [{ id: "openai/gpt-6.3-astra", created: day("2026-12-11") }],
      eci: new Map(),
      now,
    });
    expect(r.scores).toEqual({});
  });
});

describe("buildEpochSnapshot runs", () => {
  it("keeps every run per model and benchmark for the provisional fit", () => {
    const metadata =
      "benchmark,in_eci,source_file,score_column,scale,random_baseline,score_ceiling,release_date,superseded_by\n" +
      "GPQA diamond,True,gpqa_diamond.csv,Best score (across scorers),1.0,0.25,0.97,2023-11-20,\n";
    const gpqa =
      "Model version,Best score (across scorers),Release date,Organization,stderr,Log viewer,Started at\n" +
      "gpt-6.3-astra_max,0.96,2026-12-11,OpenAI,,,2026-12-11T00:00:00Z\n" +
      "gpt-6.3-astra_high,0.97,2026-12-11,OpenAI,,,2026-12-11T00:00:00Z\n";
    const snap = buildEpochSnapshot(
      { metadata, files: new Map([["gpqa_diamond.csv", gpqa]]) },
      buildMatchIndex([{ id: "openai/gpt-6.3-astra", name: "OpenAI: GPT-6.3 Astra" }])
    );
    expect(snap.runs!["openai/gpt-6.3-astra"]["GPQA diamond"]).toEqual([
      { version: "gpt-6.3-astra_max", score: 0.96 },
      { version: "gpt-6.3-astra_high", score: 0.97 },
    ]);
    // The page still shows the best run.
    expect(snap.byModel["openai/gpt-6.3-astra"][0].score).toBe(0.97);
  });
});

describe("precedence", () => {
  const info = (method: ProvisionalInfo["method"]): ProvisionalInfo => ({
    method,
    source: method === "epoch-benchmarks" ? EPOCH_RESULTS_SOURCE : "https://example.com",
    rows: [],
    compared: [],
    date: null,
  });
  const real: EciScore = { value: 174.91, ciLow: 170.94, ciHigh: 179.3, version: "GPT-6.3 Astra", date: "2026-12-11" };
  const fromEpoch = provisionalEciScore(172, info("epoch-benchmarks"));
  const fromCard = provisionalEciScore(160, info("hf-readme"));
  const override = provisionalEciScore(165, info("override"));

  it("stores Epoch's results over a model card", () => {
    expect(pickProvisionals({ a: fromEpoch }, { a: fromCard, b: fromCard })).toEqual({ a: fromEpoch, b: fromCard });
  });

  it("ranks Epoch's ECI over Epoch's results over a hand override over a card", () => {
    const merged = mergeEci(
      { real },
      { real: fromEpoch, e: fromEpoch, c: fromCard, o: fromCard },
      { e: override, o: override }
    );
    expect(merged.real).toBe(real);
    expect(merged.e).toBe(fromEpoch);
    expect(merged.o).toBe(override);
    expect(merged.c).toBe(fromCard);
  });

  it("round-trips the stored entry with its own label", () => {
    const entry = provisionalEntry(fromEpoch);
    expect(entry.label).toBe("Provisional ECI (Epoch benchmark results)");
    expect(provisionalOf([entry])?.provisional?.method).toBe("epoch-benchmarks");
  });
});

describe("display text", () => {
  const r = provisionalFromEpoch(astraRuns(), BENCHMARKS, ECI, "2026-12-15");
  if (!r.ok) throw new Error(r.reason);
  const n = r.info.rows.length;

  it("says plainly what the estimate is based on", () => {
    expect(provisionalSummary("OpenAI", r.info)).toBe(
      `Estimated from Epoch's results on ${n} benchmarks until Epoch publishes its index`
    );
  });

  it("gives the model page one plain sentence", () => {
    expect(provisionalLine("OpenAI", r.info)).toBe(
      `Provisional: estimated from Epoch's results on ${n} benchmarks until Epoch publishes its index.`
    );
  });

  it("explains the fit in the tooltip", () => {
    const t = provisionalTitle("OpenAI", r.value, r.info);
    expect(t).toContain(`median of ${n} predictions`);
    expect(t).toContain("GPQA Diamond");
    expect(t).toContain("24 models in all");
    expect(t).toContain("Left out because it scored at the ceiling");
  });
});

// Keeps the fixture's benchmark list honest if someone edits it.
it("fixture benchmarks have their scaling", () => {
  for (const b of BENCHMARKS as EciBenchmark[]) expect(b.ceiling).toBeGreaterThan(b.baseline);
});
