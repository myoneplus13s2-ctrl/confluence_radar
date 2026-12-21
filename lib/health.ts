// What the hourly capture reports (capture.mjs): a chart that failed or read far fewer signals than usual. The
// capture is switched off now (only the Prime Oscillator and fibs are kept), so this only records a run if one comes
// in; it no longer sends Telegram warnings.
import type postgres from "postgres";
import { z } from "zod";
import { esc, getSetting, setSetting } from "./telegram";

export const CaptureReport = z.object({
  charts: z.array(z.object({
    name: z.string().trim().min(1).max(100),
    ok: z.boolean(),
    signals: z.number().int().min(0).default(0),
    error: z.string().max(2000).optional(),
  })).min(1).max(50),
});
export type CaptureReport = z.infer<typeof CaptureReport>;

const HISTORY = 24; // successful counts kept per chart
const SHORT = 0.8; // fewer than this share of the usual count is reported as short

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** Records a capture run and warns about charts that failed or came back short. Returns the problems found. */
export async function captureReport(sql: postgres.Sql, report: CaptureReport, now = new Date()): Promise<string[]> {
  const problems: string[] = [];
  for (const c of report.charts) {
    const key = `capture:${c.name}`;
    const counts = (await getSetting<number[]>(sql, key)) ?? [];
    if (!c.ok) {
      problems.push(`<b>${esc(c.name)}</b> failed: ${esc((c.error ?? "no reason given").slice(0, 300))}`);
      continue;
    }
    const usual = counts.length >= 3 ? median(counts) : null;
    if (usual && c.signals < usual * SHORT) problems.push(`<b>${esc(c.name)}</b> read only ${c.signals} signals (usually ${Math.round(usual)})`);
    else await setSetting(sql, key, [...counts, c.signals].slice(-HISTORY)); // a short read doesn't lower the norm
  }
  await setSetting(sql, "capture_last", { at: now.toISOString(), charts: report.charts });
  return problems;
}
