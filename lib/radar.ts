// The periodic check: refreshes the auto fibs and the Prime Oscillator from live candles, records every fib level
// price reaches, checks the user's own price alerts, and sends the Telegram digest. Gold, BOS/CHoCH and trend
// signals are no longer used (the owner asked to keep only the oscillator and the fibs).
import type postgres from "postgres";
import { AUTO_FIB_TFS, legFibs } from "./autofib";
import { eightHourFrom4h, storedCandles, weeklyFromDaily } from "./candle-store";
import { fibLevels, firstTouch, type Fib } from "./fibs";
import { candlesSince, planCandles, recentCandles, shareCandles, TF_MS } from "./market";
import { findLevelHits, sendDigest } from "./digest";
import { checkOscillator, oscDue } from "./osc-check";
import { checkPriceAlerts, sendPriceAlerts } from "./price-alerts";
import { alertSettings } from "./telegram";
import { analyzeTrend, type Candle } from "./trend";

// Only the 15m row is kept: its price is the "price now" shown beside fib levels and price alerts.
export const TREND_TFS = ["15m"];
const WEEKLY_DAYS = 2100; // daily candles kept per symbol: 300 weeks for the 1W structure

export interface TickSummary {
  symbols: number;
  trendsUpdated: number;
  fibsRedrawn: number; // symbol and timeframe pairs whose auto fibs were worked out again
  levelHits: number; // fib levels price reached since the last run
  priceAlerts: number; // the user's own alerts that price reached
  oscChecked: number; // symbol and timeframe pairs whose Prime Oscillator was worked out after a new close
  manualFibsRemoved: number; // fibs entered by hand that price closed beyond
  alertsSent: number;
  errors: string[];
  ms: number;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift()!);
  }));
}

export interface TickOptions {
  // Run right after an upload: when the last check refreshed the trends under 10 minutes ago, only symbols without
  // any trend yet get theirs (the next scheduled check refreshes the rest). Everything else runs as usual.
  light?: boolean;
}

export async function tick(sql: postgres.Sql, opts: TickOptions = {}): Promise<TickSummary> {
  const stopSharing = shareCandles();
  try {
    return await runTick(sql, opts);
  } finally {
    stopSharing();
  }
}

async function runTick(sql: postgres.Sql, opts: TickOptions): Promise<TickSummary> {
  const started = Date.now();
  const settings = await alertSettings(sql);
  const errors: string[] = [];
  let alertsSent = 0, priceAlerts = 0, oscChecked = 0, trendsUpdated = 0, fibsRedrawn = 0, levelHits = 0, manualFibsRemoved = 0;

  // ── The user's own price alerts: first, so a slow run doesn't hold them up ──
  try {
    priceAlerts = await checkPriceAlerts(sql, errors);
    alertsSent += await sendPriceAlerts(sql, settings, errors);
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }

  // ── The symbols covered: every symbol the site has seen, from the watchlist, the earlier screener uploads and
  // fibs entered by hand. Watchlist symbols first, so a symbol just added gets its fibs and oscillator in the next run.
  const symbols = await trackedSymbols(sql);
  const previous = new Map<string, postgres.Row>();
  for (const r of await sql`SELECT * FROM trends`) previous.set(`${r.symbol}|${r.tf}`, r);
  const trendsFresh = opts.light && [...previous.values()].some((r) => Date.now() - new Date(r.updated_at).getTime() < 10 * 60_000);

  // What the later steps will fetch, so each symbol and timeframe is fetched once at the longest length needed
  const lastRun = new Map<string, number>();
  for (const r of await sql`SELECT * FROM fib_runs`) lastRun.set(`${r.symbol}|${r.tf}`, new Date(r.last_closed).getTime());
  const due = symbols.flatMap((s) => AUTO_FIB_TFS.map((tf) => [s, tf] as const)).filter(([s, tf]) => {
    const last = lastRun.get(`${s}|${tf}`);
    return last == null || Date.now() >= last + 2 * TF_MS[tf]; // the candle after the last closed one has closed
  });
  const osc = await oscDue(sql, symbols);
  const hasTrend = new Set([...previous.values()].map((r) => r.symbol as string));
  const trendSymbols = trendsFresh ? symbols.filter((s) => !hasTrend.has(s)) : symbols;
  for (const s of trendSymbols) for (const tf of TREND_TFS) planCandles(s, tf, 300);
  for (const [s, tf] of due) planCandles(s, tf === "8h" ? "4h" : tf === "1W" ? "1D" : tf, 1000);
  for (const [s, tf] of osc.due) planCandles(s, tf === "8h" ? "4h" : tf, 1000);

  const trendRows: Array<Record<string, unknown>> = [];
  await pool(trendSymbols.flatMap((s) => TREND_TFS.map((tf) => [s, tf] as const)), 4, async ([symbol, tf]) => {
    let candles: Candle[];
    try {
      candles = await recentCandles(symbol, tf, 300);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return;
    }
    if (candles.length < 20) return;
    const r = analyzeTrend(candles);
    trendRows.push({
      symbol, tf, trend: r.trend, potential: r.potential, since: r.since ? new Date(r.since) : null,
      last_high: r.lastHigh ? sql.json({ ...r.lastHigh }) : null, last_low: r.lastLow ? sql.json({ ...r.lastLow }) : null,
      price: r.price, note: r.note || null,
    });
    trendsUpdated++;
  });
  // All trends in one statement instead of one per symbol and timeframe
  for (let i = 0; i < trendRows.length; i += 500) {
    await sql`
      INSERT INTO trends ${sql(trendRows.slice(i, i + 500) as never, "symbol", "tf", "trend", "potential", "since", "last_high", "last_low", "price", "note")}
      ON CONFLICT (symbol, tf) DO UPDATE SET trend = EXCLUDED.trend, potential = EXCLUDED.potential,
        since = EXCLUDED.since, last_high = EXCLUDED.last_high, last_low = EXCLUDED.last_low,
        price = EXCLUDED.price, note = EXCLUDED.note, updated_at = now()`;
  }

  // ── Fibs from each timeframe's swing structure, redone after each new candle close (`due`, worked out above) ──
  const drawFibs = async ([symbol, tf]: readonly [string, string]) => {
    let candles: Candle[];
    try {
      if (["5m", "15m", "1h", "2h"].includes(tf)) candles = (await recentCandles(symbol, tf, 1000)).slice(0, -1); // the last one is still forming
      else {
        // Bitget serves about 90 days per call, so these are built up over a few runs; 1W comes from the daily
        // candles and 8H from the 4H ones.
        const base = tf === "4h" || tf === "8h" ? "4h" : "1D";
        const got = await storedCandles(sql, symbol, base, base === "4h" ? 1000 : WEEKLY_DAYS, tf === "1W" || tf === "8h" ? 0 : 8);
        if (!got.complete) return; // older history still coming: draw once it's all there
        candles = tf === "1W" ? weeklyFromDaily(got.candles) : tf === "8h" ? eightHourFrom4h(got.candles)
          : tf === "1D" ? got.candles.slice(-1000) : got.candles;
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return;
    }
    if (!candles.length) return;
    const legs = legFibs(candles).map((f) => ({
      symbol, tf, direction: f.direction, high: f.high, low: f.low, source: "auto", anchor_t: new Date(f.anchorT),
      high_t: new Date(f.highT), low_t: new Date(f.lowT), forming: f.forming,
    }));
    // All of this symbol and timeframe's legs in one statement (legFibs keeps one leg per direction and start)
    const ids: number[] = legs.length ? (await sql`
      INSERT INTO fibs ${sql(legs, "symbol", "tf", "direction", "high", "low", "source", "anchor_t", "high_t", "low_t", "forming")}
      ON CONFLICT (symbol, tf, direction, anchor_t) WHERE source = 'auto' DO UPDATE SET high = EXCLUDED.high,
        low = EXCLUDED.low, high_t = EXCLUDED.high_t, low_t = EXCLUDED.low_t, forming = EXCLUDED.forming,
        active = true, ended_at = NULL
      RETURNING id`).map((r) => r.id as number) : [];
    drawn.push({ key: `${symbol}|${tf}`, ids, symbol, tf, last_closed: new Date(candles[candles.length - 1].t) });
    fibsRedrawn++;
  };
  const drawn: Array<{ key: string; ids: number[]; symbol: string; tf: string; last_closed: Date }> = [];
  // 1W and 8H are built from the daily and 4H candles, so they go after 1D and 4H have fetched them
  const derived = (tf: string) => tf === "1W" || tf === "8h";
  await pool(due.filter(([, tf]) => !derived(tf)), 4, drawFibs);
  await pool(due.filter(([, tf]) => derived(tf)), 4, drawFibs);
  if (drawn.length) {
    // Price has closed beyond them since, or a later leg took over: every redrawn timeframe's other auto fibs end
    const kept = drawn.flatMap((d) => d.ids);
    await sql`
      UPDATE fibs SET active = false, forming = false, ended_at = now()
      WHERE source = 'auto' AND active AND symbol || '|' || tf IN ${sql(drawn.map((d) => d.key))}
        ${kept.length ? sql`AND id NOT IN ${sql(kept)}` : sql``}`;
    await sql`
      INSERT INTO fib_runs ${sql(drawn as never, "symbol", "tf", "last_closed")}
      ON CONFLICT (symbol, tf) DO UPDATE SET last_closed = EXCLUDED.last_closed`;
  }
  // 5m and 15m fibs come and go every few runs: drop the broken ones after 3 days so they don't pile up
  await sql`DELETE FROM fibs WHERE source = 'auto' AND tf IN ('5m', '15m') AND NOT active AND ended_at < now() - interval '3 days'`;

  // ── Fibs entered by hand go once a candle on their timeframe closes beyond the swing they start from (below a
  // green fib's low, above a red fib's high), counting candles that closed after the fib was added ──
  const manual = (await sql`
    SELECT id, symbol, tf, direction, high, low, created_at FROM fibs WHERE source = 'manual' AND active`) as unknown as Array<
    Fib & { created_at: Date }>;
  const manualBy = new Map<string, typeof manual>();
  for (const f of manual) manualBy.set(`${f.symbol}|${f.tf}`, [...(manualBy.get(`${f.symbol}|${f.tf}`) ?? []), f]);
  await pool([...manualBy.values()], 4, async (list) => {
    const { symbol, tf } = list[0];
    const ms = TF_MS[tf];
    if (!ms) return;
    const since = Math.min(...list.map((f) => new Date(f.created_at).getTime()));
    let candles: Candle[];
    try {
      candles = await recentCandles(symbol, tf, Math.min(1000, Math.ceil((Date.now() - since) / ms) + 2));
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return;
    }
    for (const f of list) {
      const added = new Date(f.created_at).getTime();
      const broken = candles.some((c) => c.t + ms > added && c.t + ms <= Date.now() &&
        (f.direction === "bull" ? c.c < Number(f.low) : c.c > Number(f.high)));
      if (broken) {
        await sql`DELETE FROM fibs WHERE id = ${f.id}`;
        manualFibsRemoved++;
      }
    }
  });

  // ── Prime Oscillator above +level / below -level on 1H, 2H, 4H, 8H, 1D ──
  try {
    oscChecked = await checkOscillator(sql, symbols, settings.oscLevel, errors, osc);
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }

  // ── Every fib level price reached ──
  try {
    levelHits = await findLevelHits(sql, settings.fibTolerancePct, errors);
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }

  // ── The Telegram digest: fib hits and the Prime Oscillator ──
  try {
    alertsSent += await sendDigest(sql, settings, errors);
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }

  const summary: TickSummary = {
    symbols: symbols.length, trendsUpdated, fibsRedrawn, levelHits, priceAlerts, oscChecked, manualFibsRemoved, alertsSent,
    errors: [...new Set(errors)].slice(0, 20), ms: Date.now() - started,
  };
  await sql`INSERT INTO ticks (summary) VALUES (${sql.json({ ...summary })})`;
  await sql`DELETE FROM ticks WHERE id < (SELECT max(id) - 200 FROM ticks)`;
  return summary;
}

/** Every symbol the periodic check covers: the watchlist first, then any symbol from the earlier screener uploads
 * or with a fib entered by hand. */
export async function trackedSymbols(sql: postgres.Sql): Promise<string[]> {
  return [...new Set((await sql`
    SELECT symbol, 0 AS k FROM watchlist
    UNION SELECT DISTINCT symbol, 1 FROM signals
    UNION SELECT symbol, 1 FROM fibs WHERE active AND source = 'manual'
    ORDER BY k, symbol`).map((r) => r.symbol as string))];
}
