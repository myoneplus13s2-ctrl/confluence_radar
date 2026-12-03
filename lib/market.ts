// Candles from Bitget's public USDT perpetual futures market data (no API key needed).
// The screeners run on BITGET:xxxUSDT.P charts, so "BTCUSDT.P" here is Bitget's "BTCUSDT".
import type { Candle } from "./trend";

const BASE = process.env.BITGET_API_URL || "https://api.bitget.com";

// Bitget's daily candles default to UTC+8; the "utc" variants match TradingView's UTC daily bars.
const GRANULARITY: Record<string, { g: string; ms: number }> = {
  "1m": { g: "1m", ms: 60_000 },
  "5m": { g: "5m", ms: 5 * 60_000 },
  "15m": { g: "15m", ms: 15 * 60_000 },
  "30m": { g: "30m", ms: 30 * 60_000 },
  "1h": { g: "1H", ms: 3600_000 },
  "2h": { g: "2H", ms: 2 * 3600_000 },
  "4h": { g: "4H", ms: 4 * 3600_000 },
  "1D": { g: "1Dutc", ms: 86400_000 },
  "1W": { g: "1Wutc", ms: 7 * 86400_000 },
};

// 8H isn't served by Bitget; it's built from 4H candles (candle-store.ts), so it only has a length here.
export const TF_MS: Record<string, number> = {
  ...Object.fromEntries(Object.entries(GRANULARITY).map(([k, v]) => [k, v.ms])),
  "8h": 8 * 3600_000,
};

export function bitgetSymbol(symbol: string): string {
  const s = symbol.toUpperCase().replace(/\.P$/, "").replace(/[^A-Z0-9]/g, "");
  return /(USDT|USDC)$/.test(s) ? s : s + "USDT"; // a bare "JUP" is Bitget's "JUPUSDT"
}

async function call(path: string, params: Record<string, string | number>): Promise<string[][]> {
  const url = new URL(path, BASE);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    const json = (await res.json().catch(() => null)) as { code?: string; msg?: string; data?: string[][] } | null;
    if (res.ok && json?.code === "00000") return json.data ?? [];
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    throw new Error(`Bitget ${params.symbol} ${params.granularity}: ${json?.msg ?? `HTTP ${res.status}`}`);
  }
}

const toCandles = (rows: string[][]): Candle[] =>
  rows.map((r) => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] || 0 })).filter((c) => Number.isFinite(c.c));

// One check (tick) asks for the same symbol and timeframe several times: trends, fibs, the oscillator and fib
// hits. While a check runs, each is fetched once, at the most candles any step planned to use, and shared.
interface Memo { limit: number; candles: Promise<Candle[]> }
let memo: Map<string, Memo> | null = null;
let planned: Map<string, number> | null = null;

/** Starts sharing candles between the steps of one check. Returns the function that stops it. */
export function shareCandles(): () => void {
  const mine = new Map<string, Memo>();
  memo = mine;
  planned = new Map();
  return () => {
    if (memo === mine) { memo = null; planned = null; }
  };
}

/** Tells the shared fetch that a later step of this check wants `limit` candles of this symbol and timeframe. */
export function planCandles(symbol: string, tf: string, limit: number) {
  if (!planned) return;
  const k = `${symbol}|${tf}`;
  planned.set(k, Math.max(planned.get(k) ?? 0, Math.min(limit, 1000)));
}

/** The latest `limit` candles straight from Bitget, never shared: for the few newest ones, where the very latest price matters. */
export async function fetchRecent(symbol: string, tf: string, limit: number): Promise<Candle[]> {
  const g = GRANULARITY[tf];
  if (!g) throw new Error(`No candles for timeframe ${tf}.`);
  const rows = await call("/api/v2/mix/market/candles", {
    symbol: bitgetSymbol(symbol), productType: "USDT-FUTURES", granularity: g.g, limit: Math.min(limit, 1000),
  });
  return toCandles(rows).sort((a, b) => a.t - b.t);
}

/** The latest `limit` candles (max 1000), oldest first. The last one is still forming. */
export async function recentCandles(symbol: string, tf: string, limit = 300): Promise<Candle[]> {
  limit = Math.min(limit, 1000);
  if (!memo) return fetchRecent(symbol, tf, limit);
  const k = `${symbol}|${tf}`;
  const shared = memo;
  let m = shared.get(k);
  if (!m || m.limit < limit) {
    const want = Math.max(limit, planned?.get(k) ?? 0);
    const fresh: Memo = { limit: want, candles: fetchRecent(symbol, tf, want) };
    shared.set(k, fresh);
    fresh.candles.catch(() => { if (shared.get(k) === fresh) shared.delete(k); }); // a failed fetch is tried again by the next step
    m = fresh;
  }
  const all = await m.candles;
  // Bitget returns fewer when the symbol is younger than that; a shorter request then gets the same newest ones
  return all.slice(-limit);
}

/** Up to 200 closed candles before `before`, oldest first (Bitget gives at most about 90 days per call). */
export async function historyPage(symbol: string, tf: string, before: number): Promise<Candle[]> {
  const g = GRANULARITY[tf];
  if (!g) throw new Error(`No candles for timeframe ${tf}.`);
  const rows = await call("/api/v2/mix/market/history-candles", {
    symbol: bitgetSymbol(symbol), productType: "USDT-FUTURES", granularity: g.g, endTime: before - 1, limit: 200,
  });
  return toCandles(rows).filter((c) => c.t < before).sort((a, b) => a.t - b.t);
}

/** Candles from `start` to now, oldest first, fetched in pages of up to 1000. */
export async function candlesSince(symbol: string, tf: string, start: number, maxPages = 4): Promise<Candle[]> {
  const g = GRANULARITY[tf];
  if (!g) throw new Error(`No candles for timeframe ${tf}.`);
  const byTime = new Map<number, Candle>();
  let end = Date.now();
  for (let page = 0; page < maxPages && end > start; page++) {
    const from = Math.max(start, end - 1000 * g.ms);
    const rows = await call("/api/v2/mix/market/candles", {
      symbol: bitgetSymbol(symbol), productType: "USDT-FUTURES", granularity: g.g,
      startTime: from, endTime: end, limit: 1000,
    });
    const got = toCandles(rows);
    if (!got.length) break;
    for (const c of got) byTime.set(c.t, c);
    end = Math.min(...got.map((c) => c.t)) - 1;
    if (end <= from) end = from - 1;
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/** The last traded price of every USDT perpetual, keyed by Bitget symbol ("BTCUSDT"). One call for all of them. */
export async function lastPrices(): Promise<Map<string, number>> {
  const url = new URL("/api/v2/mix/market/tickers", BASE);
  url.searchParams.set("productType", "USDT-FUTURES");
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  const json = (await res.json().catch(() => null)) as { code?: string; msg?: string; data?: Array<Record<string, string>> } | null;
  if (!res.ok || json?.code !== "00000") throw new Error(`Bitget tickers: ${json?.msg ?? `HTTP ${res.status}`}`);
  const out = new Map<string, number>();
  for (const t of json.data ?? []) {
    const p = Number(t.lastPr ?? t.last ?? t.close);
    if (t.symbol && Number.isFinite(p) && p > 0) out.set(t.symbol, p);
  }
  return out;
}
