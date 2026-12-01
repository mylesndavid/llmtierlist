import { describe, expect, it } from "vitest";
import {
  MIN_ECI_FIT,
  eciFitDroppedNote,
  eciFitFormula,
  eciTitle,
  estimatedEciTitle,
  fitEci,
  predictEci,
  type EciFitPoint,
} from "../eci";
import { ECI_NAME, eciOf, type EpochScore } from "../epoch";

/** Points on ECI = a + b·GPQA + c·τ², with GPQA and τ² varying independently. */
function plane(a: number, b: number, c: number, n = 12, noise: (i: number) => number = () => 0): EciFitPoint[] {
  return Array.from({ length: n }, (_, i) => {
    const gpqa = 0.3 + 0.05 * i;
    const tau = 0.2 + 0.07 * ((i * 5) % n) / 1.5;
    return { gpqa, tau, eci: a + b * gpqa + c * tau + noise(i) };
  });
}

describe("fitEci", () => {
  it("recovers an exact plane with R² 1 and no residual", () => {
    const f = fitEci(plane(70, 80, 30))!;
    expect(f.intercept).toBeCloseTo(70, 8);
    expect(f.gpqa).toBeCloseTo(80, 8);
    expect(f.tau).toBeCloseTo(30, 8);
    expect(f.dropped).toEqual([]);
    expect(f.n).toBe(12);
    expect(f.r2).toBeCloseTo(1, 10);
    expect(f.rmse).toBeCloseTo(0, 8);
    expect(predictEci(f, 0.9, 0.7)).toBeCloseTo(70 + 72 + 21, 8);
  });

  it("is ordinary least squares on noisy data: residuals are orthogonal to the predictors", () => {
    const pts = plane(60, 100, 20, 15, (i) => ((i * 7) % 5) - 2);
    const f = fitEci(pts)!;
    expect(f.dropped).toEqual([]);
    const res = pts.map((p) => p.eci - predictEci(f, p.gpqa, p.tau));
    const dot = (xs: number[]) => xs.reduce((s, x, i) => s + x * res[i], 0);
    expect(dot(pts.map(() => 1))).toBeCloseTo(0, 8);
    expect(dot(pts.map((p) => p.gpqa))).toBeCloseTo(0, 8);
    expect(dot(pts.map((p) => p.tau))).toBeCloseTo(0, 8);
    expect(f.r2).toBeGreaterThan(0.9);
    expect(f.r2).toBeLessThan(1);
    expect(f.rmse).toBeCloseTo(Math.sqrt(res.reduce((s, r) => s + r * r, 0) / pts.length), 10);
  });

  it("drops a predictor the plain fit would weight negatively and refits on the other", () => {
    // ECI rises with GPQA and falls with τ²: a better τ² must not lower the estimate.
    const pts = plane(70, 100, -25);
    const f = fitEci(pts)!;
    expect(f.dropped).toEqual(["tau"]);
    expect(f.tau).toBe(0);
    expect(f.gpqa).toBeGreaterThan(0);
    // the single-predictor least-squares line
    const n = pts.length;
    const mx = pts.reduce((s, p) => s + p.gpqa, 0) / n;
    const my = pts.reduce((s, p) => s + p.eci, 0) / n;
    const sxx = pts.reduce((s, p) => s + (p.gpqa - mx) ** 2, 0);
    const sxy = pts.reduce((s, p) => s + (p.gpqa - mx) * (p.eci - my), 0);
    expect(f.gpqa).toBeCloseTo(sxy / sxx, 10);
    expect(f.intercept).toBeCloseTo(my - (sxy / sxx) * mx, 10);
    expect(eciFitFormula(f)).not.toContain("τ²");
    expect(eciFitDroppedNote(f)).toContain("τ² is left out");
  });

  it("handles perfectly correlated predictors by fitting one of them", () => {
    const pts = Array.from({ length: 12 }, (_, i) => ({ gpqa: 0.4 + 0.04 * i, tau: 0.4 + 0.04 * i, eci: 100 + 50 * (0.4 + 0.04 * i) }));
    const f = fitEci(pts)!;
    expect(f.dropped).toHaveLength(1);
    expect(predictEci(f, 0.6, 0.6)).toBeCloseTo(130, 8);
  });

  it("needs at least MIN_ECI_FIT points, and some positive slope", () => {
    expect(fitEci(plane(70, 80, 30, MIN_ECI_FIT - 1))).toBeNull();
    expect(fitEci(plane(70, 80, 30, MIN_ECI_FIT))).not.toBeNull();
    expect(fitEci([])).toBeNull();
    expect(fitEci(plane(200, -80, -30))).toBeNull();
  });

  it("ignores non-finite points", () => {
    const pts = [...plane(70, 80, 30), { gpqa: NaN, tau: 0.5, eci: 150 }];
    expect(fitEci(pts)!.n).toBe(12);
  });
});

describe("formatting", () => {
  const fit = { intercept: 61.23, gpqa: 52.31, tau: 40.96, dropped: [], n: 95, r2: 0.81, rmse: 4.44 };

  it("writes the fitted formula", () => {
    expect(eciFitFormula(fit)).toBe("ECI ≈ 61.2 + 52.3 × GPQA + 41.0 × τ²");
    expect(eciFitDroppedNote(fit)).toBeNull();
  });

  it("titles Epoch's ECI with its interval, and an estimate with its inputs and fit", () => {
    expect(eciTitle({ value: 166.43, ciLow: 163.1, ciHigh: 169.84, version: "Claude Sonnet 5.5", date: "2026-11-02" })).toBe(
      'Epoch Capabilities Index 166.4 (90% CI 163.1–169.8). Epoch AI\'s "Claude Sonnet 5.5", 2026-11-02'
    );
    expect(eciTitle({ value: 150, ciLow: null, ciHigh: null, version: null, date: null })).toBe(
      "Epoch Capabilities Index 150.0. Epoch AI"
    );
    const t = estimatedEciTitle(150.04, 0.812, 0.633, fit);
    expect(t).toContain("Estimated ECI 150.0");
    expect(t).toContain("GPQA 81.2% and τ² 63.3%");
    expect(t).toContain("95 models");
    expect(t).toContain("R² 0.81");
    expect(estimatedEciTitle(150, 0.8, 0.6, { ...fit, tau: 0, dropped: ["tau"] })).not.toContain("τ² 60.0%");
  });
});

describe("eciOf", () => {
  const s = (over: Partial<EpochScore>): EpochScore => ({
    benchmark: ECI_NAME,
    label: "Epoch Capabilities Index (ECI)",
    score: 162.63,
    kind: "index",
    stderr: null,
    ciLow: 159.2,
    ciHigh: 166.1,
    date: "2026-11-17",
    url: "https://epoch.ai/benchmarks/eci",
    logUrl: null,
    version: "GPT-6.2 Sol",
    ...over,
  });

  it("reads the stored ECI with its interval", () => {
    expect(eciOf([s({ benchmark: "GPQA diamond", kind: "fraction", score: 0.9 }), s({})])).toEqual({
      value: 162.63,
      ciLow: 159.2,
      ciHigh: 166.1,
      version: "GPT-6.2 Sol",
      date: "2026-11-17",
    });
  });

  it("is null without an ECI row, and tolerates a missing interval", () => {
    expect(eciOf([s({ benchmark: "GPQA diamond", kind: "fraction", score: 0.9 })])).toBeNull();
    expect(eciOf([s({ score: NaN })])).toBeNull();
    expect(eciOf([s({ ciLow: null, ciHigh: undefined as unknown as null })])).toMatchObject({ ciLow: null, ciHigh: null });
  });
});
