import type { ProvisionalInfo } from "./provisional";

/**
 * Epoch Capabilities Index (ECI): Epoch AI's single capability score, built
 * from dozens of benchmarks (reasoning, maths, coding, agentic tasks). It is
 * the site's quality measure. Pure functions only (no I/O), shared by the
 * server loader and the client controls.
 *
 * Models OpenRouter has benchmarked but Epoch has not scored get an estimated
 * ECI from a least-squares fit on OpenRouter's GPQA Diamond and τ²-bench
 * airline results (the shrunk accuracies, see value.ts), fitted over the
 * models that have all three.
 */

export const ECI_URL = "https://epoch.ai/benchmarks/eci";

/** A model's ECI as Epoch publishes it. */
export interface EciScore {
  value: number;
  /** Epoch's 90% interval; null when not published */
  ciLow: number | null;
  ciHigh: number | null;
  /** Epoch's model name the score was matched from, e.g. "GPT-6.2 Sol" */
  version: string | null;
  /** YYYY-MM-DD */
  date: string | null;
  /**
   * Set when this is not Epoch's score but a provisional one: fitted from the
   * Epoch's own early benchmark results or the lab's benchmark table (or hand-entered) for a new model nobody has
   * scored yet (see provisional.ts)
   */
  provisional?: ProvisionalInfo | null;
}

/** ECI ≈ intercept + gpqa × GPQA + tau × τ², with accuracies as 0–1 fractions. */
export interface EciFit {
  intercept: number;
  gpqa: number;
  tau: number;
  /**
   * Predictors left out (coefficient 0) because the unconstrained fit gave
   * them a negative weight: a better benchmark result must never lower the
   * estimate. GPQA and τ² are strongly correlated, so this can happen.
   */
  dropped: Array<"gpqa" | "tau">;
  /** models with ECI and both OpenRouter results the fit was computed over */
  n: number;
  /** coefficient of determination over those models */
  r2: number;
  /** root-mean-square residual, in ECI points */
  rmse: number;
}

/** Below this many models with all three numbers there is no fit, so no estimates. */
export const MIN_ECI_FIT = 10;

export interface EciFitPoint {
  gpqa: number;
  tau: number;
  eci: number;
}

/** Solve a 3×3 linear system by Gaussian elimination with partial pivoting; null when singular. */
function solve3(a: number[][], b: number[]): [number, number, number] | null {
  const m = a.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-12) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = c + 1; r < 3; r++) {
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k];
    }
  }
  const x = [0, 0, 0];
  for (let r = 2; r >= 0; r--) {
    let s = m[r][3];
    for (let k = r + 1; k < 3; k++) s -= m[r][k] * x[k];
    x[r] = s / m[r][r];
  }
  return [x[0], x[1], x[2]];
}

type Coefs = { intercept: number; gpqa: number; tau: number };

/** R² and RMSE of a fit over the points. */
function fitStats(ps: EciFitPoint[], c: Coefs): { r2: number; rmse: number } {
  const my = ps.reduce((s, p) => s + p.eci, 0) / ps.length;
  let ssRes = 0;
  let ssTot = 0;
  for (const p of ps) {
    ssRes += (p.eci - (c.intercept + c.gpqa * p.gpqa + c.tau * p.tau)) ** 2;
    ssTot += (p.eci - my) ** 2;
  }
  return { r2: ssTot > 0 ? 1 - ssRes / ssTot : 1, rmse: Math.sqrt(ssRes / ps.length) };
}

/** Least squares on both predictors; null when they are collinear. */
function olsBoth(ps: EciFitPoint[]): Coefs | null {
  const n = ps.length;
  // Centre the predictors so the normal equations stay well conditioned.
  const mg = ps.reduce((s, p) => s + p.gpqa, 0) / n;
  const mt = ps.reduce((s, p) => s + p.tau, 0) / n;
  const my = ps.reduce((s, p) => s + p.eci, 0) / n;
  let sgg = 0;
  let stt = 0;
  let sgt = 0;
  let sgy = 0;
  let sty = 0;
  for (const p of ps) {
    const g = p.gpqa - mg;
    const t = p.tau - mt;
    const y = p.eci - my;
    sgg += g * g;
    stt += t * t;
    sgt += g * t;
    sgy += g * y;
    sty += t * y;
  }
  const sol = solve3(
    [
      [n, 0, 0],
      [0, sgg, sgt],
      [0, sgt, stt],
    ],
    [0, sgy, sty]
  );
  if (!sol) return null;
  const [, gpqa, tau] = sol;
  return { intercept: my - gpqa * mg - tau * mt, gpqa, tau };
}

/** Least squares on one predictor; null when it does not vary. */
function olsOne(ps: EciFitPoint[], key: "gpqa" | "tau"): Coefs | null {
  const n = ps.length;
  const mx = ps.reduce((s, p) => s + p[key], 0) / n;
  const my = ps.reduce((s, p) => s + p.eci, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const p of ps) {
    sxx += (p[key] - mx) ** 2;
    sxy += (p[key] - mx) * (p.eci - my);
  }
  if (sxx < 1e-12) return null;
  const slope = sxy / sxx;
  return { intercept: my - slope * mx, gpqa: key === "gpqa" ? slope : 0, tau: key === "tau" ? slope : 0 };
}

/**
 * Least squares ECI ≈ a + b·GPQA + c·τ² with b, c ≥ 0. When the plain fit
 * gives a predictor a negative weight, that predictor is dropped and the
 * other is fitted alone (the better of the two if both qualify). Null with
 * fewer than `min` usable points, or when no fit has a positive slope.
 */
export function fitEci(points: EciFitPoint[], min = MIN_ECI_FIT): EciFit | null {
  const ps = points.filter((p) => Number.isFinite(p.gpqa) && Number.isFinite(p.tau) && Number.isFinite(p.eci));
  const n = ps.length;
  if (n < Math.max(min, 3)) return null;
  const both = olsBoth(ps);
  if (both && both.gpqa >= 0 && both.tau >= 0) return { ...both, dropped: [], n, ...fitStats(ps, both) };
  const singles = (["gpqa", "tau"] as const).flatMap((key) => {
    const c = olsOne(ps, key);
    return c && c[key] > 0 ? [{ c, key, q: fitStats(ps, c) }] : [];
  });
  if (singles.length === 0) return null;
  const best = singles.reduce((a, b) => (b.q.r2 > a.q.r2 ? b : a));
  return {
    ...best.c,
    dropped: [best.key === "gpqa" ? "tau" : "gpqa"],
    n,
    ...best.q,
  };
}

export function predictEci(fit: EciFit, gpqa: number, tau: number): number {
  return fit.intercept + fit.gpqa * gpqa + fit.tau * tau;
}

/** "ECI ≈ 61.2 + 52.3 × GPQA + 41.0 × τ²" with accuracies as fractions; dropped terms are left out. */
export function eciFitFormula(fit: EciFit): string {
  const term = (coef: number, name: string) =>
    ` ${coef < 0 ? "−" : "+"} ${Math.abs(coef).toFixed(1)} × ${name}`;
  return (
    `ECI ≈ ${fit.intercept.toFixed(1)}` +
    (fit.dropped.includes("gpqa") ? "" : term(fit.gpqa, "GPQA")) +
    (fit.dropped.includes("tau") ? "" : term(fit.tau, "τ²"))
  );
}

/** Why a predictor is missing from the formula, for the methodology text; null when none is. */
export function eciFitDroppedNote(fit: EciFit): string | null {
  if (fit.dropped.length === 0) return null;
  const name = (k: "gpqa" | "tau") => (k === "gpqa" ? "GPQA" : "τ²");
  const kept = fit.dropped.includes("gpqa") ? "τ²" : "GPQA";
  return (
    `${fit.dropped.map(name).join(" and ")} is left out: it is so closely tied to ${kept} that, ` +
    `fitted together, it would get a negative weight, and a better result must never lower the estimate`
  );
}

/** "Epoch Capabilities Index 166.4 (90% CI 163.1–169.8), Epoch AI, 2026-11-18" */
export function eciTitle(e: EciScore): string {
  const ci = e.ciLow != null && e.ciHigh != null ? ` (90% CI ${e.ciLow.toFixed(1)}–${e.ciHigh.toFixed(1)})` : "";
  const src = [e.version ? `Epoch AI's "${e.version}"` : "Epoch AI", e.date].filter(Boolean).join(", ");
  return `Epoch Capabilities Index ${e.value.toFixed(1)}${ci}. ${src}`;
}

/** Tooltip for an ECI estimated from OpenRouter's results (shrunk accuracies as fractions). */
export function estimatedEciTitle(eci: number, gpqa: number | undefined, tau: number | undefined, fit: EciFit | null): string {
  const pct = (v: number | undefined) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
  const used = [
    !fit?.dropped.includes("gpqa") && `GPQA ${pct(gpqa)}`,
    !fit?.dropped.includes("tau") && `τ² ${pct(tau)}`,
  ].filter(Boolean);
  const how = fit
    ? ` with ${eciFitFormula(fit)}, fitted over the ${fit.n} models that have an ECI and both OpenRouter results (R² ${fit.r2.toFixed(2)}, typical miss ±${fit.rmse.toFixed(1)})`
    : "";
  return (
    `Estimated ECI ${eci.toFixed(1)}: Epoch AI has not scored this model, so it is estimated from ` +
    `OpenRouter's ${used.join(" and ")} (adjusted for sample size)${how}`
  );
}
