"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import VendorLogo from "./VendorLogo";
import { DEFAULT_TIERS } from "@/lib/types";
import {
  SHRINK_TASKS,
  formatCost,
  formatTokenCount,
  formatUsage,
  isThin,
  sampleLabel,
  formatPct,
  formatSeconds,
  qualityBreakdown,
  DEFAULT_QUALITY_WEIGHTS,
  USAGE_DAYS,
  USAGE_NEW_LABEL,
  USAGE_NEW_NOTE,
  type BenchmarkKey,
  type QualityWeights,
} from "@/lib/value";
import { provisionalLink, provisionalSummary, provisionalTitle } from "@/lib/provisionalText";
import { estimateCostTitle } from "@/lib/estimates";
import { eciTitle, estimatedEciTitle, type EciFit } from "@/lib/eci";
import { formatPrice } from "@/lib/tiers";
import { UNSCORED_NEW_DAYS, type UnscoredModel } from "@/lib/valueRows";
import {
  CHEAP_COST,
  DEFAULT_SORT,
  EMPTY_FILTERS,
  PAGE_SIZE,
  filterRows,
  filterUnscored,
  hasActiveFilters,
  labOptions,
  nextSort,
  pageList,
  paginate,
  sortRows,
  tableLines,
  type SortKey,
  type SortState,
  type TableFilters,
  type ValueRow,
} from "@/lib/valueTable";

type Row = ValueRow;

const TIER_COLOR = new Map(DEFAULT_TIERS.map((t) => [t.key, t.color]));

type ColumnKey = SortKey;

const COLUMNS: Array<{ key: ColumnKey; label: string; title?: string; align?: "right" }> = [
  { key: "rank", label: "#", title: "Rank by value score", align: "right" },
  { key: "tier", label: "Tier" },
  { key: "name", label: "Model" },
  { key: "score", label: "Score", title: "Value score", align: "right" },
  {
    key: "quality",
    label: "Q",
    title: "Quality, 0–100: weighted mean of the Usage, ECI, τ² and Arena percentile ranks (hover a value for its mix)",
    align: "right",
  },
  {
    key: "usage",
    label: "Usage (7d)",
    title:
      "Rank by tokens on OpenRouter over the last 7 days: what developers actually pay to run (revealed preference). Counts toward Q; outside the top list counts as lowest",
    align: "right",
  },
  { key: "eci", label: "ECI", title: "Epoch Capabilities Index (est. = estimated from GPQA and τ²)", align: "right" },
  {
    key: "tau",
    label: "τ²",
    title: "OpenRouter τ²-bench airline accuracy; counts toward Q (est. = percentile estimated, no OpenRouter run)",
    align: "right",
  },
  {
    key: "arena",
    label: "Arena",
    title: "LMArena text rating from human votes; counts toward Q when its weight is above 0 (est. = percentile estimated, not rated)",
    align: "right",
  },
  { key: "gpqa", label: "GPQA", title: "OpenRouter GPQA Diamond accuracy (information only)", align: "right" },
  { key: "cost", label: "Cost/task", align: "right" },
  { key: "time", label: "Time/task", align: "right" },
  { key: "sentiment", label: "Sentiment", title: "Share of positive posts on X", align: "right" },
  { key: "status", label: "Status" },
];

/** An estimated percentile: "p62" with an est. mark. */
function EstimatedPct({ pct, title }: { pct: number | null; title: string }) {
  if (pct == null) return <Dash title={title} />;
  return (
    <span className="cursor-help text-muted" title={title}>
      p{Math.round(pct)}
      <sup className="ml-0.5">est.</sup>
    </span>
  );
}

const ordinal = (n: number) => {
  const r = Math.round(n);
  const s = r % 100 >= 11 && r % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][r % 10] ?? "th");
  return `${r}${s}`;
};

const estimatedNote = (what: string, pct: number | null) =>
  pct == null
    ? `No ${what}, and too few models to estimate it`
    : `No ${what}. Estimated at the ${ordinal(pct)} percentile from this model's other capability percentiles (ECI, τ², Arena), by straight-line fits over the models that have both; counts toward Q as that`;

function Tau({ r }: { r: Row }) {
  if (r.tauEstimated || !r.model.metrics.tau_bench_verified_airline) {
    return <EstimatedPct pct={r.percentiles.tau} title={estimatedNote("OpenRouter τ²-bench result", r.percentiles.tau)} />;
  }
  return <Accuracy r={r} k="tau_bench_verified_airline" />;
}

function Arena({ r }: { r: Row }) {
  if (r.arena != null) {
    const p = r.percentiles.arena;
    return (
      <span className="cursor-help" title={`LMArena text rating${p != null ? `, ${ordinal(p)} percentile among ranked models` : ""}`}>
        {Math.round(r.arena)}
      </span>
    );
  }
  return <EstimatedPct pct={r.percentiles.arena} title={estimatedNote("LMArena rating", r.percentiles.arena)} />;
}

function Pinned({ show }: { show: boolean }) {
  return show ? (
    <sup className="text-muted" title="Average of pinned providers (no default-routing run)">
      *
    </sup>
  ) : null;
}

/** "provisional" badge for a model whose ECI is estimated from early benchmark results; links to the source. */
export function ProvisionalBadge({ r }: { r: Row }) {
  const info = r.model.eci?.provisional;
  if (!info) return null;
  return (
    <a
      href={provisionalLink(info)}
      target="_blank"
      rel="noopener noreferrer"
      title={provisionalSummary(r.model.vendor, info)}
      className="rounded-sm border border-amber-400/60 px-1 py-px text-[10px] font-medium uppercase tracking-wide text-amber-300 hover:border-amber-300"
    >
      provisional
    </a>
  );
}

/** The ECI behind Q: Epoch's own (CI in the tooltip), provisional, or estimated from GPQA and τ². */
function Eci({ r, fit }: { r: Row; fit: EciFit | null }) {
  const info = r.model.eci?.provisional;
  if (info) {
    return (
      <span className="cursor-help" title={provisionalTitle(r.model.vendor, r.eci, info)}>
        {r.eci.toFixed(1)}
        <sup className="ml-0.5 text-amber-300">prov.</sup>
      </span>
    );
  }
  if (r.eciEstimated) {
    const title = estimatedEciTitle(r.eci, r.adjusted.gpqa_diamond, r.adjusted.tau_bench_verified_airline, fit);
    return (
      <span className="cursor-help" title={title}>
        {r.eci.toFixed(1)}
        <sup className="ml-0.5 text-muted">est.</sup>
      </span>
    );
  }
  return (
    <span className="cursor-help" title={r.model.eci ? eciTitle(r.model.eci) : undefined}>
      {r.eci.toFixed(1)}
    </span>
  );
}

/** Raw accuracy, with the sample and the adjusted value used for ranking in the tooltip. */
function Accuracy({ r, k }: { r: Row; k: BenchmarkKey }) {
  const m = r.model.metrics[k];
  if (!m) {
    return (
      <Dash
        title={
          r.costEstimated
            ? "OpenRouter has not benchmarked this model yet"
            : "OpenRouter has not run this benchmark on this model"
        }
      />
    );
  }
  const thin = isThin(m);
  const adjusted = formatPct(r.adjusted[k] ?? m.accuracy);
  const title =
    k === "tau_bench_verified_airline"
      ? `${sampleLabel(m)}. Adjusted for sample size: ${adjusted}, the ${ordinal(r.percentiles.tau ?? 0)} percentile, which counts toward Q`
      : r.eciEstimated
        ? `${sampleLabel(m)}. Adjusted for sample size, as used for the ECI estimate: ${adjusted}`
        : `${sampleLabel(m)}. Information only: not part of Q`;
  return (
    <span className="cursor-help" title={title}>
      {formatPct(m.accuracy)}
      <Pinned show={m.pinned} />
      {thin && (
        <sup className="text-muted" aria-label={`Thin sample: ${sampleLabel(m)}`}>
          †
        </sup>
      )}
    </span>
  );
}

const Dash = ({ title }: { title?: string }) => (
  <span className="cursor-help text-muted" title={title}>
    —
  </span>
);

function Cost({ r }: { r: Row }) {
  const e = r.model.estimate;
  if (!e) return <>{formatCost(r.cost)}</>;
  if (r.cost == null) return <Dash title={estimateCostTitle(e)} />;
  return (
    <span className="cursor-help" title={estimateCostTitle(e)}>
      ~{formatCost(r.cost)}
    </span>
  );
}

function Usage({ r }: { r: Row }) {
  const u = r.model.usage;
  const p = r.percentiles.usage;
  if (r.model.usageExcludedNew) {
    return (
      <span className="cursor-help text-muted" title={`${USAGE_NEW_NOTE}.${u ? ` So far: ${formatTokenCount(u.tokens)} tokens (#${u.rank}).` : ""}`}>
        new
        <sup className="ml-0.5">not counted</sup>
      </span>
    );
  }
  if (!u) {
    return (
      <Dash
        title={`Outside OpenRouter's published top list for the last 7 days${p != null ? ", so it gets the lowest usage percentile in Q" : ""}`}
      />
    );
  }
  return (
    <span
      className="cursor-help"
      title={`${formatTokenCount(u.tokens)} tokens on OpenRouter in the last 7 days (#${u.rank} in OpenRouter's top list)${
        p != null ? `; ${ordinal(p)} percentile among ranked models, which counts toward Q` : ""
      }. Usage is revealed preference: what developers actually pay to run`}
    >
      {formatUsage(u)}
    </span>
  );
}

function Sentiment({ r }: { r: Row }) {
  const s = r.model.sentiment;
  if (!s) return <Dash title="No sentiment data" />;
  return (
    <span title={`${s.positivePct}% positive, ${s.negativePct}% negative across ${s.n} posts`}>
      {Math.round(s.positivePct)}%
    </span>
  );
}

function Status({ r, byId }: { r: Row; byId: Map<string, Row> }) {
  if (r.frontier) return <span className="font-semibold text-foreground">Frontier</span>;
  if (!r.dominatedBy) return <span className="text-muted">No cost data</span>;
  const better = (byId.get(r.dominatedBy.id)?.quality ?? 0) > r.quality ? "higher" : "same";
  const full = `Dominated by ${r.dominatedBy.name}: ${better} quality for less`;
  return (
    <span className="block max-w-[14rem] truncate text-muted" title={full}>
      Beaten by {r.dominatedBy.name}
    </span>
  );
}

function fmtDay(day: string) {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** A recent model with no score yet: name, then one cell with its release date and price. */
function UnscoredRow({ u, span }: { u: UnscoredModel; span: number }) {
  const price =
    u.priceIn == null && u.priceOut == null ? "no price listed" : `${formatPrice(u.priceIn)} / ${formatPrice(u.priceOut)} per 1M tokens`;
  return (
    <tr className="border-t border-edge text-muted hover:bg-surface">
      <td className="px-2 py-1.5 text-right font-mono">—</td>
      <td className="px-2 py-1.5" />
      <td className="px-2 py-1.5">
        <span className="flex items-center gap-2">
          <VendorLogo vendorSlug={u.vendorSlug} className="h-4 w-4 shrink-0" />
          {u.slug ? (
            <Link href={`/models/${u.slug}`} className="whitespace-nowrap text-foreground hover:underline">
              {u.name}
            </Link>
          ) : (
            <span className="whitespace-nowrap text-foreground">{u.name}</span>
          )}
        </span>
      </td>
      <td colSpan={span} className="whitespace-nowrap px-2 py-1.5 text-xs">
        <span className="font-medium">Not scored yet</span> · released{" "}
        <time dateTime={u.releaseDate}>{fmtDay(u.releaseDate)}</time> · {price}
      </td>
    </tr>
  );
}

function Chip({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-xs ${
        on
          ? "border-foreground bg-foreground font-semibold text-black"
          : "border-edge text-muted hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

export default function ValueTable({
  rows,
  unscored = [],
  showUsage,
  medianTimeS,
  showOpenWeights = false,
  eciFit = null,
  qualityWeights = DEFAULT_QUALITY_WEIGHTS,
}: {
  rows: Row[];
  /** recent models with no score yet, listed after the ranked rows */
  unscored?: UnscoredModel[];
  showUsage: boolean;
  /** the quality weights behind Q, for its tooltip */
  qualityWeights?: QualityWeights;
  /** the GPQA + τ² → ECI fit, for the tooltips of estimated ECIs */
  eciFit?: EciFit | null;
  /** median time per task, for the "Fast" filter */
  medianTimeS: number | null;
  /** show the open-weights chip (only when license data was available) */
  showOpenWeights?: boolean;
}) {
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT);
  const [filters, setFilters] = useState<TableFilters>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);

  // Optional columns appear once their data is wired in (field present on any row).
  const showSentiment = rows.some((r) => r.model.sentiment !== undefined);
  const showArena = rows.some((r) => r.percentiles.arena != null);
  const anyQualityEstimated = rows.some((r) => r.tauEstimated || r.arenaEstimated);
  const anyCostEstimated = rows.some((r) => r.costEstimated);
  const anyEciEstimated = rows.some((r) => r.eciEstimated);
  const anyProvisional = rows.some((r) => r.eciProvisional);
  const anyUsageNew = showUsage && rows.some((r) => r.model.usageExcludedNew);
  const columns = COLUMNS.filter(
    (c) =>
      (c.key !== "usage" || showUsage) &&
      (c.key !== "sentiment" || showSentiment) &&
      (c.key !== "arena" || showArena)
  );

  const byId = useMemo(() => new Map(rows.map((r) => [r.model.id, r])), [rows]);
  const labs = useMemo(() => labOptions(rows, unscored), [rows, unscored]);
  const filtered = useMemo(() => filterRows(rows, filters, medianTimeS), [rows, filters, medianTimeS]);
  const sorted = useMemo(() => sortRows(filtered, sort), [filtered, sort]);
  const lines = useMemo(() => tableLines(sorted, filterUnscored(unscored, filters)), [sorted, unscored, filters]);
  const view = paginate(lines, page, PAGE_SIZE);

  function update(patch: Partial<TableFilters>) {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  }

  function toggle(key: SortKey) {
    setSort((s) => nextSort(s, key));
    setPage(1);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <label className="sm:w-64">
          <span className="sr-only">Search models</span>
          <input
            type="search"
            value={filters.query}
            onChange={(e) => update({ query: e.target.value })}
            placeholder="Search models or labs"
            className="w-full rounded-sm border border-edge bg-surface px-3 py-1.5 text-sm placeholder:text-muted focus:border-foreground focus:outline-none"
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-muted">
          <span>Lab</span>
          <select
            value={filters.lab}
            onChange={(e) => update({ lab: e.target.value })}
            className="min-w-0 flex-1 rounded-sm border border-edge bg-surface px-2 py-1.5 text-sm text-foreground sm:flex-none"
          >
            <option value="">All labs</option>
            {labs.map((l) => (
              <option key={l.slug} value={l.slug}>
                {l.name} ({l.count})
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filters">
        {showOpenWeights && (
          <Chip on={filters.openWeights} onClick={() => update({ openWeights: !filters.openWeights })}>
            Open weights
          </Chip>
        )}
        <Chip on={filters.cheap} onClick={() => update({ cheap: !filters.cheap })}>
          Under ${CHEAP_COST}/task
        </Chip>
        <Chip on={filters.fast} onClick={() => update({ fast: !filters.fast })}>
          <span title={medianTimeS != null ? `Under the median ${formatSeconds(medianTimeS)} per task` : undefined}>
            Fast
          </span>
        </Chip>
        <Chip on={filters.frontierOnly} onClick={() => update({ frontierOnly: !filters.frontierOnly })}>
          Frontier only
        </Chip>
        {hasActiveFilters(filters) && (
          <button
            type="button"
            onClick={() => update(EMPTY_FILTERS)}
            className="px-1 text-xs text-muted underline hover:text-foreground"
          >
            Clear
          </button>
        )}
        <span className="ml-auto text-xs text-muted" aria-live="polite">
          {view.total === 0
            ? "No models match"
            : `${view.from}–${view.to} of ${view.total} models`}
        </span>
      </div>

      <div className="overflow-x-auto rounded-sm border border-edge">
        <table className="w-full min-w-[56rem] text-sm">
          <caption className="sr-only">
            Models ranked by value score. Column headers sort the table.
          </caption>
          <thead className="bg-surface-2 text-left text-xs text-muted">
            <tr>
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  title={c.title}
                  aria-sort={sort.key === c.key ? (sort.asc ? "ascending" : "descending") : undefined}
                  className={`whitespace-nowrap px-2 py-2 font-medium ${c.align === "right" ? "text-right" : ""}`}
                >
                  <button
                    type="button"
                    onClick={() => toggle(c.key)}
                    className="inline-flex items-center gap-1 hover:text-foreground"
                  >
                    {c.label}
                    {sort.key === c.key && <span aria-hidden>{sort.asc ? "↑" : "↓"}</span>}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.items.map((line) => {
              if (line.kind === "unscored") {
                return <UnscoredRow key={line.model.id} u={line.model} span={columns.length - 3} />;
              }
              const r = line.row;
              return (
                <tr key={r.model.id} className="border-t border-edge hover:bg-surface">
                  <td className="px-2 py-1.5 text-right font-mono text-muted">{r.rank}</td>
                  <td className="px-2 py-1.5">
                    <span
                      className="inline-block w-6 rounded-sm text-center text-xs font-bold text-black"
                      style={{ backgroundColor: TIER_COLOR.get(r.tier) }}
                      aria-label={`Tier ${r.tier}`}
                    >
                      {r.tier}
                    </span>
                  </td>
                  <td className="px-2 py-1.5">
                    <span className="flex items-center gap-2">
                      <VendorLogo vendorSlug={r.model.vendorSlug} className="h-4 w-4 shrink-0" />
                      {r.model.slug ? (
                        <Link href={`/models/${r.model.slug}`} className="whitespace-nowrap hover:underline">
                          {r.model.name}
                        </Link>
                      ) : (
                        <span className="whitespace-nowrap">{r.model.name}</span>
                      )}
                      <ProvisionalBadge r={r} />
                    </span>
                  </td>
                  <td className="px-2 py-1.5 text-right font-mono">{r.score.toFixed(1)}</td>
                  <td className="px-2 py-1.5 text-right font-mono">
                    <span className="cursor-help" title={qualityBreakdown(r, qualityWeights)}>
                      {r.quality.toFixed(1)}
                    </span>
                  </td>
                  {showUsage && (
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                      <Usage r={r} />
                    </td>
                  )}
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                    <Eci r={r} fit={eciFit} />
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                    <Tau r={r} />
                  </td>
                  {showArena && (
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                      <Arena r={r} />
                    </td>
                  )}
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                    <Accuracy r={r} k="gpqa_diamond" />
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                    <Cost r={r} />
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono">
                    {r.costEstimated ? <Dash title="Not measured: OpenRouter has not benchmarked this model yet" /> : formatSeconds(r.timeS)}
                  </td>
                  {showSentiment && (
                    <td className="px-2 py-1.5 text-right font-mono">
                      <Sentiment r={r} />
                    </td>
                  )}
                  <td className="px-2 py-1.5 text-xs">
                    <Status r={r} byId={byId} />
                  </td>
                </tr>
              );
            })}
            {view.total === 0 && (
              <tr>
                <td colSpan={columns.length} className="px-2 py-6 text-center text-sm text-muted">
                  No models match these filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {view.pageCount > 1 && (
        <nav className="flex flex-wrap items-center justify-center gap-1 text-sm" aria-label="Table pages">
          <button
            type="button"
            onClick={() => setPage(view.page - 1)}
            disabled={view.page === 1}
            className="rounded-sm border border-edge px-2.5 py-1 text-muted hover:text-foreground disabled:opacity-40"
          >
            Prev
          </button>
          {pageList(view.page, view.pageCount).map((p, i) =>
            p == null ? (
              <span key={`gap-${i}`} className="px-1 text-muted" aria-hidden>
                …
              </span>
            ) : (
              <button
                key={p}
                type="button"
                onClick={() => setPage(p)}
                aria-current={p === view.page ? "page" : undefined}
                aria-label={`Page ${p}`}
                className={`min-w-8 rounded-sm border px-2 py-1 font-mono ${
                  p === view.page
                    ? "border-foreground bg-foreground font-semibold text-black"
                    : "border-edge text-muted hover:text-foreground"
                }`}
              >
                {p}
              </button>
            )
          )}
          <button
            type="button"
            onClick={() => setPage(view.page + 1)}
            disabled={view.page === view.pageCount}
            className="rounded-sm border border-edge px-2.5 py-1 text-muted hover:text-foreground disabled:opacity-40"
          >
            Next
          </button>
        </nav>
      )}

      <p className="text-xs text-muted">
        Q is a weighted mean of percentile ranks
        {showUsage ? " of usage, ECI, τ²" : " of ECI, τ²"}
        {showArena ? " and Arena" : ""}; hover a Q for its mix and an ECI for Epoch&apos;s
        interval.
        {anyEciEstimated && (
          <>
            {" "}
            <span className="font-mono">est.</span> on an ECI marks one estimated from OpenRouter&apos;s
            GPQA and τ² because Epoch has not scored the model; hover for the fit.
          </>
        )}
        {anyProvisional && (
          <>
            {" "}
            A <span className="text-amber-300">provisional</span> badge (and{" "}
            <span className="font-mono">prov.</span> on the ECI) marks a new model neither Epoch nor
            OpenRouter has scored yet: its ECI is estimated from Epoch&apos;s own results on the
            benchmarks it has already run, or failing that from its lab&apos;s benchmark table against
            the models it compares itself to, and is replaced as soon as Epoch or OpenRouter score
            it. Hover the ECI for the benchmarks used; the badge links to the source.
          </>
        )}
        {unscored.length > 0 && (
          <>
            {" "}
            Models marked <span className="font-medium">Not scored yet</span> came out in the last{" "}
            {UNSCORED_NEW_DAYS} days and have no quality score so far; they are listed here but not
            ranked, charted or placed in a tier.
          </>
        )}
        {anyUsageNew && (
          <>
            {" "}
            Usage shown as <span className="font-mono">new</span> is {USAGE_NEW_LABEL}: a model
            released less than {USAGE_DAYS} days ago is ranked on its other inputs until it has a
            full week of usage.
          </>
        )}
        {anyQualityEstimated && (
          <>
            {" "}
            <span className="font-mono">pN est.</span> under τ² or Arena marks a missing result whose
            percentile is estimated from the model&apos;s other capability percentiles.
          </>
        )}{" "}
        GPQA is OpenRouter&apos;s raw result, shown for information. * No default-routing run for
        that benchmark; the figure is an average over the providers OpenRouter pinned, weighted by
        questions. † Thin sample: the 95% interval is wider than ±5 points. Before τ² is ranked or an
        ECI is estimated, results from few tasks are pulled toward the benchmark average (as if that
        average had {SHRINK_TASKS} more tasks). A dash means there is no value.
        {anyCostEstimated && (
          <>
            {" "}
            A cost shown with ~ is estimated from list prices for a model OpenRouter has not
            benchmarked yet; it has no GPQA or time, and its cost never earns a below-median bonus.
          </>
        )}
      </p>
    </div>
  );
}
