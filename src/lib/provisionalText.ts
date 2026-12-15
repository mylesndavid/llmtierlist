import type { ProvisionalInfo } from "./provisional";

// The provisional method's constants live here so the methodology text can
// show them without bundling provisional.ts; provisional.ts re-exports them.
/** card-based provisional ECIs only for models released this many days ago or less */
export const PROVISIONAL_DAYS = 30;
/** compared models with an ECI a benchmark row needs to be fitted */
export const MIN_PROVISIONAL_ROW_MODELS = 3;
/** usable benchmark rows needed for a provisional ECI */
export const MIN_PROVISIONAL_ROWS = 2;
/** the estimate stays within this many ECI points of the compared models' range */
export const CLAMP_MARGIN_POINTS = 3;
/** models with an Epoch ECI a benchmark needs to be fitted, for estimates from Epoch's own results */
export const MIN_EPOCH_ROW_MODELS = 5;

/**
 * Display text for provisional ECIs (see provisional.ts). Kept apart from
 * provisional.ts so client components do not bundle the card parser and the
 * model matcher.
 */

/** One-line explanation for the "provisional" badge. */
export function provisionalSummary(lab: string, info: Pick<ProvisionalInfo, "method" | "note" | "rows">): string {
  if (info.method === "epoch-benchmarks") {
    const n = info.rows.length;
    return `Estimated from Epoch's results on ${n} benchmark${n === 1 ? "" : "s"} until Epoch publishes its index`;
  }
  if (info.method === "override") {
    return (
      `Entered by hand from ${lab}'s own reported results${info.note ? ` (${info.note})` : ""}; ` +
      "replaced when Epoch or OpenRouter score it"
    );
  }
  return `Estimated from ${lab}'s own benchmark table vs. models it compares itself to; replaced when Epoch or OpenRouter score it`;
}

/**
 * The model page's sentence: "Provisional: estimated from Epoch's results on
 * 9 benchmarks until Epoch publishes its index." Other sources keep the summary.
 */
export function provisionalLine(lab: string, info: Pick<ProvisionalInfo, "method" | "note" | "rows">): string {
  const s = provisionalSummary(lab, info);
  return info.method === "epoch-benchmarks" ? `Provisional: ${s[0].toLowerCase()}${s.slice(1)}.` : `${s}.`;
}

const round1 = (v: number) => v.toFixed(1);

/** Full tooltip: the summary, then how the number was fitted (rows and compared models). */
export function provisionalTitle(lab: string, eci: number, info: ProvisionalInfo): string {
  const head = `Provisional ECI ${round1(eci)}. ${provisionalSummary(lab, info)}.`;
  if (info.method === "override" || info.rows.length === 0) return `${head} Source: ${provisionalLink(info)}`;
  if (info.method === "epoch-benchmarks") return `${head} ${provisionalMethodText(eci, info)}`;
  const rows = info.rows.map((r) => `${r.benchmark} ${r.target} → ${round1(r.predicted)}`).join("; ");
  const compared = info.compared.map((c) => `${c.column} ${round1(c.eci)}`).join(", ");
  const clamp = info.clamped && info.raw != null ? ` (median ${round1(info.raw)}, kept within ${CLAMP_MARGIN_POINTS} points of the compared range)` : "";
  return (
    `${head} Each benchmark row is a straight-line fit from score to Epoch's ECI over the compared models; ` +
    `the estimate is the median of the rows' predictions${clamp}. Rows: ${rows}. Compared: ${compared}.`
  );
}

/** Where a reader can check the numbers: the model card, or the override's source. */
export function provisionalLink(info: Pick<ProvisionalInfo, "page" | "source">): string {
  return info.page ?? info.source;
}

/**
 * How an estimate from Epoch's own results was made, in one or two plain
 * sentences: the fit, the median, and each benchmark's prediction.
 */
export function provisionalMethodText(eci: number, info: ProvisionalInfo): string {
  const rows = info.rows
    .map((r) => `${r.benchmark} ${round1(r.target * 100)}% → ${round1(r.predicted)}`)
    .join("; ");
  const n = info.comparedCount ?? info.compared.length;
  const clamp = info.clamped && info.raw != null ? ` (median ${round1(info.raw)}, kept within ${CLAMP_MARGIN_POINTS} points of their range)` : "";
  return (
    `ECI ${round1(eci)} is the median of ${info.rows.length} predictions, one per benchmark, each a straight-line fit ` +
    `from Epoch's score to ECI over the models with an ECI that Epoch ran on it (${n} models in all)${clamp}. ` +
    `Scores are scaled as Epoch scales them for the index (0% = random guessing, 100% = the benchmark's ceiling): ${rows}.` +
    (info.atCeiling?.length
      ? ` Left out because it scored at the ceiling, which only shows a lower bound: ${info.atCeiling.join(", ")}.`
      : "")
  );
}
