import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { DEFAULT_PRESET, presetByKey } from "@/lib/value";
import { loadValueData } from "@/lib/valueLoad";
import { withTableSignals } from "@/lib/valueSignals";
import ValueTierList from "@/components/ValueTierList";
import ValueCredits from "@/components/ValueCredits";
import { ECI_URL } from "@/lib/eci";
import { ARENA_DATASET_URL } from "@/lib/arena";
import AccountBanners from "@/components/AccountBanners";
import NewThisWeek from "@/components/NewThisWeek";

const TITLE = "Which LLM is worth it? Quality against cost per task";
const DESCRIPTION =
  "LLMs ranked by quality (OpenRouter usage, Epoch AI's Capabilities Index, τ²-bench and LMArena) against what each task costs and how long it takes, from OpenRouter's benchmark runs.";

export const metadata: Metadata = {
  title: { absolute: `${TITLE} · LLM Tier List` },
  description: DESCRIPTION,
  alternates: { canonical: "/" },
  openGraph: { title: TITLE, description: DESCRIPTION },
  twitter: { title: TITLE, description: DESCRIPTION },
};

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ preset?: string | string[]; error?: string | string[] }>;
}) {
  const [{ preset, error }, value] = await Promise.all([searchParams, loadValueData()]);
  const initialPreset = presetByKey(typeof preset === "string" ? preset : null)?.key ?? DEFAULT_PRESET;
  const { bench, usageLoad } = value;
  const table = value.ok ? await withTableSignals(value.models) : null;
  const models = table?.models ?? [];
  const costEstimated = value.ok ? value.estimates.count : 0;
  const lastRun = value.ok && value.lastRunAt ? new Date(value.lastRunAt) : null;

  return (
    <div className="space-y-6">
      <AccountBanners error={typeof error === "string" ? error : undefined} />
      <header>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
          Which model is worth it?
        </h1>
        <p className="mt-1 max-w-2xl text-muted">
          Quality against what each task costs and how long it takes.
        </p>
        <p className="mt-2 text-xs text-muted">
          {bench.ok ? (
            <>
              Data updated <time dateTime={bench.snapshotDate}>{bench.snapshotDate}</time> · quality from{" "}
              {value.ok && value.showUsage && <>OpenRouter usage, </>}
              <a href={ECI_URL} className="underline hover:text-foreground">
                Epoch AI&apos;s Capabilities Index
              </a>
              {value.ok && (value.quality.estimatedEci > 0 || value.quality.provisionalEci > 0) && (
                <>
                  {" "}(
                  {[
                    value.quality.estimatedEci > 0 && `${value.quality.estimatedEci} estimated from OpenRouter GPQA and τ²`,
                    value.quality.provisionalEci > 0 &&
                      `${value.quality.provisionalEci} provisional from early benchmark results`,
                  ]
                    .filter(Boolean)
                    .join("; ")}
                  )
                </>
              )}
              , OpenRouter τ²-bench
              {value.ok && value.arena.ok && (
                <>
                  {" "}(
                  <a href={ARENA_DATASET_URL} className="underline hover:text-foreground">
                    LMArena
                  </a>{" "}
                  optional)
                </>
              )}
              , cost and time from{" "}
              <a href="https://openrouter.ai" className="underline hover:text-foreground">
                OpenRouter
              </a>{" "}
              benchmarks · {models.length} models
              {lastRun && (
                <>
                  {" "}· OpenRouter last ran benchmarks{" "}
                  <time dateTime={value.ok ? value.lastRunAt! : undefined}>
                    {lastRun.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}
                  </time>
                </>
              )}
              {costEstimated > 0 && (
                <>
                  {lastRun ? "; " : " · "}
                  {costEstimated} newer {costEstimated === 1 ? "model's" : "models'"} cost estimated from
                  list prices
                </>
              )}
            </>
          ) : (
            <>From OpenRouter benchmarks</>
          )}
        </p>
      </header>

      {value.ok ? (
        <ValueTierList
          models={models}
          unscored={value.unscored}
          initialPreset={initialPreset}
          showUsage={value.showUsage}
          showOpenWeights={value.showOpenWeights}
        />
      ) : (
        <div role="status" className="rounded-sm border border-edge bg-surface p-6 text-sm">
          <p className="font-semibold">Benchmark data unavailable</p>
          <p className="mt-1 text-muted">
            {bench.ok
              ? "Epoch AI's Capabilities Index could not be loaded right now."
              : "The OpenRouter benchmark dataset could not be loaded right now."}{" "}
            Try again later. In the
            meantime, see the{" "}
            <Link href="/community" className="underline hover:text-foreground">
              community leaderboard
            </Link>{" "}
            or{" "}
            <Link href="/models" className="underline hover:text-foreground">
              browse models
            </Link>
            .
          </p>
        </div>
      )}

      <Suspense fallback={null}>
        <NewThisWeek value={value} />
      </Suspense>

      <ValueCredits
        bench={bench}
        usage={usageLoad}
        eci={value.ok}
        arenaDate={value.ok ? value.quality.arenaDate : null}
      />
    </div>
  );
}
