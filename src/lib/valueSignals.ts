import "server-only";
import { sentimentSummary } from "./xPosts";
import { peekPanels } from "./xPostsData";
import type { ValueModel } from "./value";

/**
 * Adds the optional Sentiment column to the home table's rows. It reads only
 * stored data: X panels from memory and one batched D1 query (never a
 * search). The column is added only when there is data for at least one row;
 * otherwise the field stays undefined and the table hides it. (Arena ratings
 * are part of Q, so loadValueData attaches them.)
 */
export async function withTableSignals(models: ValueModel[]): Promise<{ models: ValueModel[] }> {
  const panels = await peekPanels(
    models.map((m) => m.id),
    { edge: false }
  );

  const sentiment = new Map<string, NonNullable<ValueModel["sentiment"]>>();
  for (const [id, { panel }] of panels) {
    if (!panel.scored) continue;
    const s = sentimentSummary(panel.counts);
    if (s) sentiment.set(id, { positivePct: s.positivePct, negativePct: s.negativePct, n: s.n });
  }

  return {
    models: models.map((m) => ({
      ...m,
      ...(sentiment.size > 0 ? { sentiment: sentiment.get(m.id) ?? null } : {}),
    })),
  };
}
