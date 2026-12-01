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

/**
 * Display text for provisional ECIs (see provisional.ts). Kept apart from
 * provisional.ts so client components do not bundle the card parser and the
 * model matcher.
 */

/** One-line explanation for the "provisional" badge. */
export function provisionalSummary(lab: string, info: Pick<ProvisionalInfo, "method" | "note">): string {
  if (info.method === "override") {
    return (
      `Entered by hand from ${lab}'s own reported results${info.note ? ` (${info.note})` : ""}; ` +
      "replaced when Epoch or OpenRouter score it"
    );
  }
  return `Estimated from ${lab}'s own benchmark table vs. models it compares itself to; replaced when Epoch or OpenRouter score it`;
}

const round1 = (v: number) => v.toFixed(1);

/** Full tooltip: the summary, then how the number was fitted (rows and compared models). */
export function provisionalTitle(lab: string, eci: number, info: ProvisionalInfo): string {
  const head = `Provisional ECI ${round1(eci)}. ${provisionalSummary(lab, info)}.`;
  if (info.method === "override" || info.rows.length === 0) return `${head} Source: ${provisionalLink(info)}`;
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
