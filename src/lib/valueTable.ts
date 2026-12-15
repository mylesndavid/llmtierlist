import { DEFAULT_TIERS } from "./types";
import type { BenchmarkKey, ScoredModel, ValueModel } from "./value";
import type { UnscoredModel } from "./valueRows";

/**
 * Pure helpers for the all-models table on the home page: filtering,
 * sorting and pagination. No React, no I/O.
 */

export type ValueRow = ScoredModel<ValueModel>;

export type SortKey =
  | "rank"
  | "tier"
  | "name"
  | "score"
  | "quality"
  | "eci"
  | "gpqa"
  | "tau"
  | "cost"
  | "time"
  | "usage"
  | "sentiment"
  | "arena"
  | "status";

export interface SortState {
  key: SortKey;
  asc: boolean;
}

export const DEFAULT_SORT: SortState = { key: "rank", asc: true };

/** Cost/task threshold for the "cheap" chip, in USD. */
export const CHEAP_COST = 0.02;

export const PAGE_SIZE = 25;

export interface TableFilters {
  query: string;
  openWeights: boolean;
  cheap: boolean;
  fast: boolean;
  frontierOnly: boolean;
  /** vendorSlug, or "" for every lab */
  lab: string;
}

export const EMPTY_FILTERS: TableFilters = {
  query: "",
  openWeights: false,
  cheap: false,
  fast: false,
  frontierOnly: false,
  lab: "",
};

export function hasActiveFilters(f: TableFilters): boolean {
  return (
    f.query.trim() !== "" || f.openWeights || f.cheap || f.fast || f.frontierOnly || f.lab !== ""
  );
}

/** Lower-case, accent-free text for matching. */
function norm(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** True when every whitespace-separated term appears in the name, vendor or id. */
export function matchesQuery(m: Pick<ValueModel, "name" | "vendor" | "id">, query: string): boolean {
  const terms = norm(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const hay = norm(`${m.name} ${m.vendor} ${m.id}`);
  return terms.every((t) => hay.includes(t));
}

/**
 * Apply the table filters. "Fast" means time per task below `medianTimeS`;
 * with no median, or for models without time data, it excludes them.
 */
export function filterRows<R extends ValueRow>(
  rows: R[],
  f: TableFilters,
  medianTimeS: number | null
): R[] {
  return rows.filter((r) => {
    if (!matchesQuery(r.model, f.query)) return false;
    if (f.openWeights && r.model.openWeights !== true) return false;
    if (f.cheap && !(r.cost != null && r.cost < CHEAP_COST)) return false;
    if (f.fast && !(r.timeS != null && medianTimeS != null && r.timeS < medianTimeS)) return false;
    if (f.frontierOnly && !r.frontier) return false;
    if (f.lab && r.model.vendorSlug !== f.lab) return false;
    return true;
  });
}

/**
 * Apply the table filters to unscored new models. Search, lab and open
 * weights apply; the cost, speed and frontier chips need numbers these models
 * do not have yet, so any of them hides them.
 */
export function filterUnscored(rows: UnscoredModel[], f: TableFilters): UnscoredModel[] {
  if (f.cheap || f.fast || f.frontierOnly) return [];
  return rows.filter((u) => {
    if (!matchesQuery(u, f.query)) return false;
    if (f.openWeights && u.openWeights !== true) return false;
    if (f.lab && u.vendorSlug !== f.lab) return false;
    return true;
  });
}

/** A table line: a ranked model, or an unscored new one (always after the ranked ones). */
export type TableLine = { kind: "scored"; row: ValueRow } | { kind: "unscored"; model: UnscoredModel };

/** Sorted ranked rows, then the unscored new models in their own order (newest first). */
export function tableLines(sorted: ValueRow[], unscored: UnscoredModel[]): TableLine[] {
  return [
    ...sorted.map((row) => ({ kind: "scored" as const, row })),
    ...unscored.map((model) => ({ kind: "unscored" as const, model })),
  ];
}

export interface LabOption {
  slug: string;
  name: string;
  count: number;
}

/** Labs present in the rows (and unscored new models), most models first, then by name. */
export function labOptions(rows: ValueRow[], unscored: UnscoredModel[] = []): LabOption[] {
  const by = new Map<string, LabOption>();
  for (const m of [...rows.map((r) => r.model), ...unscored]) {
    const slug = m.vendorSlug;
    if (!slug) continue;
    const cur = by.get(slug);
    if (cur) cur.count++;
    else by.set(slug, { slug, name: m.vendor || slug, count: 1 });
  }
  return [...by.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

const TIER_INDEX = new Map(DEFAULT_TIERS.map((t, i) => [t.key, i]));

const acc = (r: ValueRow, k: BenchmarkKey) => r.model.metrics[k]?.accuracy ?? null;

export const SORT_VALUE: Record<SortKey, (r: ValueRow) => number | string | null> = {
  rank: (r) => r.rank,
  tier: (r) => TIER_INDEX.get(r.tier) ?? DEFAULT_TIERS.length,
  name: (r) => r.model.name.toLowerCase(),
  score: (r) => r.score,
  quality: (r) => r.quality,
  eci: (r) => r.eci,
  gpqa: (r) => acc(r, "gpqa_diamond"),
  // τ² and Arena sort by the percentile Q uses, so estimated values sort among measured ones.
  tau: (r) => r.percentiles.tau,
  cost: (r) => r.cost,
  time: (r) => r.timeS,
  usage: (r) => r.model.usage?.rank ?? null,
  sentiment: (r) => r.model.sentiment?.positivePct ?? null,
  arena: (r) => r.percentiles.arena,
  status: (r) => (r.frontier ? 0 : r.dominatedBy ? 1 : 2),
};

/** Lower-is-better columns sort ascending first; everything else descending. */
export const ASC_FIRST = new Set<SortKey>(["rank", "tier", "name", "cost", "time", "usage", "status"]);

/** Clicking a column: flip direction if it is already the sort, else start in its natural direction. */
export function nextSort(cur: SortState, key: SortKey): SortState {
  return cur.key === key ? { key, asc: !cur.asc } : { key, asc: ASC_FIRST.has(key) };
}

/** Sort a copy of the rows. Missing values always sink to the bottom; ties fall back to rank. */
export function sortRows<R extends ValueRow>(rows: R[], sort: SortState): R[] {
  const get = SORT_VALUE[sort.key];
  return [...rows].sort((a, b) => {
    const va = get(a);
    const vb = get(b);
    if (va == null && vb == null) return a.rank - b.rank;
    if (va == null) return 1;
    if (vb == null) return -1;
    const cmp = va < vb ? -1 : va > vb ? 1 : 0;
    return (sort.asc ? cmp : -cmp) || a.rank - b.rank;
  });
}

export interface Page<T> {
  items: T[];
  /** 1-based, clamped to the valid range */
  page: number;
  pageCount: number;
  total: number;
  /** 1-based index of the first item shown; 0 when empty */
  from: number;
  /** 1-based index of the last item shown; 0 when empty */
  to: number;
}

export function paginate<T>(items: T[], page: number, size = PAGE_SIZE): Page<T> {
  const total = items.length;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pageCount);
  const start = (p - 1) * size;
  const slice = items.slice(start, start + size);
  return {
    items: slice,
    page: p,
    pageCount,
    total,
    from: slice.length ? start + 1 : 0,
    to: start + slice.length,
  };
}

/**
 * Page numbers to show in the pager: first, last, and a window around the
 * current page, with null marking a gap. e.g. [1, null, 4, 5, 6, null, 10].
 */
export function pageList(page: number, pageCount: number, around = 1): Array<number | null> {
  const keep = new Set<number>([1, pageCount]);
  for (let p = page - around; p <= page + around; p++) if (p >= 1 && p <= pageCount) keep.add(p);
  const sorted = [...keep].sort((a, b) => a - b);
  const out: Array<number | null> = [];
  for (const p of sorted) {
    const prev = out[out.length - 1];
    if (typeof prev === "number" && p - prev === 2) out.push(p - 1);
    else if (typeof prev === "number" && p - prev > 2) out.push(null);
    out.push(p);
  }
  return out;
}
