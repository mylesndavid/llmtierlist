import { BENCHMARKS } from "@/lib/value";
import { ECI_URL } from "@/lib/eci";
import { ARENA_DATASET_URL } from "@/lib/arena";
import type { BenchmarkLoad, UsageLoad } from "@/lib/valueData";

const CC_BY = "https://creativecommons.org/licenses/by/4.0/";

/**
 * CC BY attribution for the quality inputs (Epoch AI's Capabilities Index,
 * LMArena) and the OpenRouter benchmark and rankings datasets.
 */
export default function ValueCredits({
  bench,
  usage,
  eci = false,
  arenaDate = null,
}: {
  bench: BenchmarkLoad;
  usage: UsageLoad;
  /** the ranking (quality partly from Epoch AI's ECI) is shown */
  eci?: boolean;
  /** LMArena text leaderboard date, when Arena ratings were loaded */
  arenaDate?: string | null;
}) {
  return (
    <p className="text-xs text-muted">
      {eci && (
        <>
          Quality:{" "}
          <a href={ECI_URL} className="underline hover:text-foreground">
            Epoch Capabilities Index by Epoch AI (epoch.ai)
          </a>
          ,{" "}
          <a href={CC_BY} className="underline hover:text-foreground">
            CC BY 4.0
          </a>
          ; estimated from OpenRouter&apos;s GPQA Diamond and τ²-bench airline results where Epoch
          has no score.{" "}
        </>
      )}
      {arenaDate && (
        <>
          Human preference ratings:{" "}
          <a href={ARENA_DATASET_URL} className="underline hover:text-foreground">
            LMArena (lmarena-ai/leaderboard-dataset)
          </a>
          ,{" "}
          <a href={CC_BY} className="underline hover:text-foreground">
            CC BY 4.0
          </a>
          , text leaderboard {arenaDate}.{" "}
        </>
      )}
      Benchmark data (τ², cost and time per task):{" "}
      <a href="https://openrouter.ai" className="underline hover:text-foreground">
        OpenRouter (openrouter.ai)
      </a>
      ,{" "}
      <a href={CC_BY} className="underline hover:text-foreground">
        CC BY 4.0
      </a>
      {bench.ok && <>, snapshot {bench.snapshotDate}</>}. Benchmarks:{" "}
      {BENCHMARKS.map((b, i) => (
        <span key={b.key}>
          {i > 0 && ", "}
          <a href={b.url} className="underline hover:text-foreground">
            {b.label}
          </a>
        </span>
      ))}
      .
      {usage.ok && (
        <>
          {" "}Usage (part of quality):{" "}
          <a href="https://openrouter.ai/rankings" className="underline hover:text-foreground">
            OpenRouter rankings
          </a>
          ,{" "}
          <a href={CC_BY} className="underline hover:text-foreground">
            CC BY 4.0
          </a>
          , snapshot {usage.snapshotDate}.
        </>
      )}
    </p>
  );
}
