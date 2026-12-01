import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLAMP_MARGIN,
  MIN_ROWS,
  PROVISIONAL_ECI_NAME,
  computeProvisionals,
  mergeEci,
  overrideScores,
  parseReadmeTables,
  parseScore,
  provisionalCandidates,
  provisionalEciScore,
  provisionalEntry,
  provisionalFromTables,
  provisionalOf,
  readmeUrl,
  targetColumn,
  withoutProvisional,
  type ReadmeTable,
} from "../provisional";
import { eciOf, type EpochScore } from "../epoch";
import type { MatchCandidate } from "../modelMatch";
import overridesFile from "../../data/provisional.json";

const ERGO_MD = readFileSync(new URL("./fixtures/hf-readme-ergo.md", import.meta.url), "utf8");

// Epoch's ECI for the models Ergo's card compares itself to (Inkling 2 Small has none).
const ECI = new Map<string, number>([
  ["moonshotai/kimi-k3.1-pro", 161.11],
  ["z-ai/glm-5.3", 157.03],
  ["meta/muse-spark-open", 155.47],
  ["mistralai/mistral-large-4-0", 154.6],
  ["reflection/beam-1.0-501b-a23b", 150.85],
  ["nvidia/nemotron-3-ultra-550b-a55b", 147],
]);

const CANDIDATES: MatchCandidate[] = [
  { id: "amazon/ergo-1.0", name: "Amazon Ergo" },
  { id: "moonshotai/kimi-k3.1-pro", name: "MoonshotAI: Kimi K3.1 Pro" },
  { id: "moonshotai/kimi-k3", name: "MoonshotAI: Kimi K3" },
  { id: "z-ai/glm-5.3", name: "Z.ai: GLM 5.3" },
  { id: "z-ai/glm-5.3-flash", name: "Z.ai: GLM 5.3 Flash" },
  { id: "mistralai/mistral-large-4-0", name: "Mistral: Mistral Large 4" },
  { id: "meta/muse-spark-open", name: "Meta: Muse Spark Open" },
  { id: "reflection/beam-1.0-501b-a23b", name: "Reflection: Beam 1.0 501B A23B" },
  { id: "thinkingmachines/inkling-2-small", name: "Thinking Machines: Inkling 2 Small" },
  { id: "nvidia/nemotron-3-ultra-550b-a55b", name: "NVIDIA: Nemotron 3 Ultra" },
];

const ERGO = { id: "amazon/ergo-1.0", name: "Amazon Ergo", hfId: "Amazon-FMR/Ergo" };
const SOURCE = { source: readmeUrl("Amazon-FMR/Ergo"), page: "https://huggingface.co/Amazon-FMR/Ergo", date: "2026-12-01" };

describe("parseScore", () => {
  it("reads numbers through bold, footnote marks and percent signs", () => {
    expect(parseScore("74.2")).toBe(74.2);
    expect(parseScore("<b>77.9</b>")).toBe(77.9);
    expect(parseScore("<b>29.6</b>†")).toBe(29.6);
    expect(parseScore("30.2†")).toBe(30.2);
    expect(parseScore("**65.4**")).toBe(65.4);
    expect(parseScore("62.5%")).toBe(62.5);
    expect(parseScore("1,615")).toBe(1615);
    expect(parseScore("71.3 ± 0.4")).toBe(71.3);
    expect(parseScore("12.0*")).toBe(12);
  });

  it("is null for anything that is not a score", () => {
    for (const t of ["—", "–", "-", "n/a", "", "17/594", "626 GB", "Mixture-of-experts"]) expect(parseScore(t)).toBeNull();
  });
});

describe("parseReadmeTables on Ergo's real model card", () => {
  const tables = parseReadmeTables(ERGO_MD);
  const evals = tables.find((t) => t.headers.includes("Kimi K3.1 Pro"))!;

  it("reads the HTML comparison table with model names from the header row", () => {
    expect(evals).toBeDefined();
    expect(evals.headers).toEqual([
      "Benchmark",
      "Ergo",
      "Kimi K3.1 Pro",
      "GLM 5.3",
      "Mistral Large 4",
      "Muse Spark Open",
      "Beam",
      "Inkling 2 Small",
      "Nemotron 3 Ultra",
    ]);
    expect(evals.rows).toHaveLength(12);
  });

  it("strips footnote marks and bold from cells", () => {
    const fswe = evals.rows.find((r) => r.label.startsWith("FrontierSWE v2"))!;
    expect(fswe.cells).toEqual([null, 31.5, 29.3, 30.2, 15.8, 11.1, 9.0, 25.9, 3.6]);
    const deepswe = evals.rows.find((r) => r.label.startsWith("DeepSWE"))!;
    expect(deepswe.cells[2]).toBe(77.9);
    const brief = evals.rows.find((r) => r.label.startsWith("Briefcase-AA"))!;
    expect(brief.cells.slice(1)).toEqual([1615, 1672, 1498, 1347, 1281, 976, 1527, 879]);
  });

  it("carries section headers onto rows and marks the internal section", () => {
    const internal = evals.rows.filter((r) => r.internal).map((r) => r.label);
    expect(internal).toEqual(["AI SWE pass@1", "Ultra Long Horizon pass@1", "Code Quality Rubric score"]);
    expect(evals.rows.find((r) => r.label.startsWith("DeepSWE"))!.section).toBe("Agentic coding (public)");
  });

  it("also reads the markdown tables, whose text cells parse as null", () => {
    const precision = tables.find((t) => t.headers[0] === "Precision")!;
    expect(precision.headers).toEqual(["Precision", "Repository", "Download size"]);
    expect(precision.rows.map((r) => r.label)).toEqual(["MXFP4", "MXFP8", "BF16"]);
    expect(precision.rows.every((r) => r.cells.every((c) => c == null))).toBe(true);
  });

  it("finds the target column from the model's id, name or repo", () => {
    expect(targetColumn(evals, ERGO)).toBe(1);
    expect(targetColumn(evals, { id: "acme/other", name: "Other" })).toBe(-1);
  });
});

describe("parseReadmeTables on a markdown table", () => {
  const md = [
    "# Model",
    "",
    "| Benchmark | **Nova 2**<br><sup>300B-A20B</sup> | Kimi K3.1 Pro | GLM 5.3 | Muse Spark Open |",
    "|:---|:---:|:---:|---:|---|",
    "| **Coding** | | | | |",
    "| SWE-bench Verified | **80.1** | 79.0† | 76.4 | 70.2* |",
    "| Terminal-Bench 2.1 | 60.0 | — | 55.5 | 41.0 |",
    "| **Internal evals** | | | | |",
    "| HouseBench | 90.0 | 80.0 | 70.0 | 60.0 |",
    "",
    "Text after.",
  ].join("\n");
  const [t] = parseReadmeTables(md);

  it("reads headers (with and without superscripts), sections and cells", () => {
    expect(t.headers).toEqual(["Benchmark", "Nova 2 300B-A20B", "Kimi K3.1 Pro", "GLM 5.3", "Muse Spark Open"]);
    expect(t.shortHeaders[1]).toBe("Nova 2");
    expect(t.rows.map((r) => [r.label, r.section, r.internal])).toEqual([
      ["SWE-bench Verified", "Coding", false],
      ["Terminal-Bench 2.1", "Coding", false],
      ["HouseBench", "Internal evals", true],
    ]);
    expect(t.rows[0].cells).toEqual([null, 80.1, 79.0, 76.4, 70.2]);
    expect(t.rows[1].cells).toEqual([null, 60.0, null, 55.5, 41.0]);
  });

  it("matches a target column by its name without the superscript", () => {
    expect(targetColumn(t, { id: "acme/nova-2", name: "Acme: Nova 2" })).toBe(1);
  });
});

describe("provisionalFromTables", () => {
  const ctx = { eci: ECI, candidates: CANDIDATES };

  it("puts Ergo between GLM 5.3 and Kimi K3.1 Pro, from the public rows only", () => {
    const r = provisionalFromTables(parseReadmeTables(ERGO_MD), ERGO, ctx, SOURCE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toBeGreaterThan(157.03);
    expect(r.value).toBeLessThan(161.11);
    expect(r.value).toBeCloseTo(158.39, 1);
    expect(r.info.method).toBe("hf-readme");
    expect(r.info.source).toBe("https://huggingface.co/Amazon-FMR/Ergo/raw/main/README.md");
    expect(r.info.rows.map((x) => x.benchmark.split(" ")[0])).toEqual([
      "DeepSWE",
      "FrontierSWE",
      "Terminal-Bench",
      "ProgramBench",
      "Terminal-Bench",
      "FrontierML",
      "AutomationBench-AA",
      "GDPval-AA",
      "Briefcase-AA",
    ]);
    // "Beam" is matched by prefix; Inkling 2 Small has no ECI and is left out
    expect(r.info.compared.map((c) => c.id)).toEqual([
      "moonshotai/kimi-k3.1-pro",
      "z-ai/glm-5.3",
      "meta/muse-spark-open",
      "mistralai/mistral-large-4-0",
      "reflection/beam-1.0-501b-a23b",
      "nvidia/nemotron-3-ultra-550b-a55b",
    ]);
    expect(r.info.rows.every((x) => x.models.length === 6)).toBe(true);
    expect(r.info.clamped).toBe(false);
  });

  const table = (rows: Array<[string, Array<number | null>]>, headers = ["Benchmark", "Ergo", "Kimi K3.1 Pro", "GLM 5.3", "Beam"]): ReadmeTable => ({
    headers,
    shortHeaders: headers,
    rows: rows.map(([label, cells]) => ({ label, section: null, internal: false, cells: [null, ...cells] })),
  });

  it("fits each row by least squares and takes the median of the predictions", () => {
    // Kimi 161.11, GLM 157.03, Beam 150.85. Row A is exactly linear: eci = 140 + 0.2·score.
    const a = (eci: number) => (eci - 140) / 0.2;
    const r = provisionalFromTables(
      [
        table([
          ["A", [a(158), a(161.11), a(157.03), a(150.85)]],
          ["B", [a(156), a(161.11), a(157.03), a(150.85)]],
          ["C", [a(160), a(161.11), a(157.03), a(150.85)]],
        ]),
      ],
      ERGO,
      ctx,
      SOURCE
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.rows.map((x) => x.predicted)).toEqual([
      expect.closeTo(158, 6),
      expect.closeTo(156, 6),
      expect.closeTo(160, 6),
    ]);
    expect(r.info.rows[0]).toMatchObject({ slope: expect.closeTo(0.2, 6), r2: expect.closeTo(1, 6) });
    expect(r.value).toBeCloseTo(158, 6);
  });

  it("clamps to the compared models' range ± the margin", () => {
    const r = provisionalFromTables(
      [table([["A", [100, 3, 2, 1]], ["B", [200, 3, 2, 1]]])],
      ERGO,
      ctx,
      SOURCE
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info.raw!).toBeGreaterThan(161.11 + CLAMP_MARGIN);
    expect(r.value).toBeCloseTo(161.11 + CLAMP_MARGIN, 6);
    expect(r.info.clamped).toBe(true);
    const low = provisionalFromTables([table([["A", [-100, 3, 2, 1]], ["B", [-50, 3, 2, 1]]])], ERGO, ctx, SOURCE);
    expect(low.ok && low.value).toBeCloseTo(150.85 - CLAMP_MARGIN, 6);
  });

  it(`needs at least ${MIN_ROWS} usable rows, each with 3 compared models and a target score`, () => {
    const one = provisionalFromTables([table([["A", [50, 60, 50, 40]]])], ERGO, ctx, SOURCE);
    expect(one).toEqual({ ok: false, reason: "1 usable benchmark row (need 2)" });
    const thin = provisionalFromTables(
      [
        table([
          ["A", [50, 60, 50, 40]],
          ["two models only", [50, 60, null, 40]],
          ["no target", [null, 60, 50, 40]],
          ["falling", [50, 40, 50, 60]],
        ]),
      ],
      ERGO,
      ctx,
      SOURCE
    );
    expect(thin.ok).toBe(false);
    const two = provisionalFromTables([table([["A", [50, 60, 50, 40]], ["B", [5, 6, 5, 4]]])], ERGO, ctx, SOURCE);
    expect(two.ok).toBe(true);
  });

  it("skips rows marked internal and tables that do not name the model", () => {
    const t = table([["A", [50, 60, 50, 40]], ["B", [5, 6, 5, 4]]]);
    t.rows[1].internal = true;
    expect(provisionalFromTables([t], ERGO, ctx, SOURCE).ok).toBe(false);
    const other = table([["A", [50, 60, 50, 40]], ["B", [5, 6, 5, 4]]], ["Benchmark", "Zeta", "Kimi K3.1 Pro", "GLM 5.3", "Beam"]);
    expect(provisionalFromTables([other], ERGO, ctx, SOURCE)).toEqual({
      ok: false,
      reason: "no table names the model in its header",
    });
  });
});

describe("stored provisional entries", () => {
  it("round-trips through the epoch_scores entry and stays out of Epoch's own ECI and benchmarks", () => {
    const r = provisionalFromTables(parseReadmeTables(ERGO_MD), ERGO, { eci: ECI, candidates: CANDIDATES }, SOURCE);
    if (!r.ok) throw new Error(r.reason);
    const entry = provisionalEntry(provisionalEciScore(r.value, r.info));
    expect(entry.benchmark).toBe(PROVISIONAL_ECI_NAME);
    const stored: EpochScore[] = JSON.parse(JSON.stringify([entry]));
    expect(eciOf(stored)).toBeNull();
    const back = provisionalOf(stored)!;
    expect(back.value).toBeCloseTo(r.value, 9);
    expect(back.provisional).toMatchObject({ method: "hf-readme", source: SOURCE.source });
    expect(withoutProvisional(stored)).toEqual([]);
  });
});

describe("override file", () => {
  it("ships as an empty list", () => {
    expect(overridesFile).toEqual([]);
    expect(overrideScores(overridesFile)).toEqual({});
  });

  it("turns valid entries into provisional scores and skips malformed ones", () => {
    const out = overrideScores([
      { id: "acme/closed-1", eci: 155.5, source: "https://acme.example/blog/closed-1", note: "launch post table" },
      { id: "acme/no-source", eci: 150 },
      { id: "acme/bad-eci", eci: "160", source: "https://x.example" },
      { id: "noslash", eci: 150, source: "https://x.example" },
      null,
    ]);
    expect(Object.keys(out)).toEqual(["acme/closed-1"]);
    expect(out["acme/closed-1"]).toMatchObject({
      value: 155.5,
      provisional: { method: "override", source: "https://acme.example/blog/closed-1", note: "launch post table", rows: [] },
    });
  });

  it("ranks Epoch's ECI over an override over a card estimate", () => {
    const epoch = { "a/x": { value: 150, ciLow: null, ciHigh: null, version: null, date: null } };
    const card = { "a/x": provisionalEciScore(140, { method: "hf-readme", source: "s", rows: [], compared: [], date: null }), "a/y": provisionalEciScore(141, { method: "hf-readme", source: "s", rows: [], compared: [], date: null }) };
    const over = overrideScores([{ id: "a/y", eci: 145, source: "https://o.example" }]);
    const merged = mergeEci(epoch, card, over);
    expect(merged["a/x"].value).toBe(150);
    expect(merged["a/x"].provisional).toBeUndefined();
    expect(merged["a/y"]).toMatchObject({ value: 145, provisional: { method: "override" } });
  });
});

describe("computeProvisionals", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const day = 86_400;
  const t = now.getTime() / 1000;
  const models = [
    { id: "amazon/ergo-1.0", name: "Amazon Ergo", created: t - 3600, hugging_face_id: "Amazon-FMR/Ergo" },
    { id: "amazon/ergo-1.0:free", name: "Amazon Ergo (free)", created: t - 3600, hugging_face_id: "Amazon-FMR/Ergo" },
    { id: "acme/old", name: "Old", created: t - 40 * day, hugging_face_id: "acme/Old" },
    { id: "acme/closed", name: "Closed", created: t - day, hugging_face_id: null },
    { id: "acme/flaky", name: "Flaky", created: t - day, hugging_face_id: "acme/Flaky" },
    { id: "acme/gone", name: "Gone", created: t - day, hugging_face_id: "acme/Gone" },
    { id: "z-ai/glm-5.3", name: "Z.ai: GLM 5.3", created: t - day, hugging_face_id: "zai-org/GLM-5.3" },
    ...CANDIDATES.filter((c) => c.id !== "amazon/ergo-1.0" && c.id !== "z-ai/glm-5.3").map((c) => ({
      id: c.id,
      name: c.name!,
      created: t - 100 * day,
      hugging_face_id: null,
    })),
  ];

  it("keeps recent catalog models with a card and no Epoch ECI", () => {
    expect(provisionalCandidates(models, ECI, now).map((m) => m.id)).toEqual(["amazon/ergo-1.0", "acme/flaky", "acme/gone"]);
  });

  it("fetches cards, records failures for the caller and logs every candidate", async () => {
    const run = await computeProvisionals({
      models,
      eci: ECI,
      now,
      fetchText: async (url) => {
        if (url.includes("Amazon-FMR/Ergo")) return ERGO_MD;
        if (url.includes("acme/Flaky")) throw new Error("503");
        return null;
      },
    });
    expect(Object.keys(run.scores)).toEqual(["amazon/ergo-1.0"]);
    expect(run.scores["amazon/ergo-1.0"].value).toBeCloseTo(158.39, 1);
    expect(run.scores["amazon/ergo-1.0"].provisional?.date).toBe("2026-12-01");
    expect(run.failed).toEqual(["acme/flaky"]);
    expect(run.log).toHaveLength(3);
  });
});
