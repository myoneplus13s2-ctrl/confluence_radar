"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ago, Chips, getJson } from "./ui";
import { Alerts, CheckBar, Fibs } from "./confluence";
import { FibAlarm, FibHits, useAlarm } from "./fib-alarm";
import { PriceAlerts } from "./price-alerts";

// Only the Prime Oscillator and the fibs are kept: the Gold, BOS/CHoCH and trend tabs were removed at the owner's request.
type Tab = "osc" | "hits" | "myalerts" | "fibs" | "symbols" | "watchlist" | "alerts";
const TABS: Array<[Tab, string]> = [
  ["osc", "Prime Osc 🌡️"],
  ["hits", "Fib hits 🔔"],
  ["myalerts", "My alerts ⏰"],
  ["fibs", "Fibs"],
  ["symbols", "Symbols"],
  ["watchlist", "Watchlist ⭐"],
  ["alerts", "Telegram"],
];

const TF_ORDER = ["1m", "3m", "5m", "15m", "30m", "45m", "1h", "2h", "3h", "4h", "6h", "8h", "12h", "1D", "3D", "1W", "1M"];
const tfSort = (a: string, b: string) => (TF_ORDER.indexOf(a) + 1 || 99) - (TF_ORDER.indexOf(b) + 1 || 99);

const DISPLAY_TZS = [
  { v: "Asia/Kolkata", l: "IST (UTC+5:30)" },
  { v: "UTC", l: "UTC" },
  { v: "local", l: "This device" },
];

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {}
}

function useFmt(tz: string) {
  return useMemo(() => {
    const f = new Intl.DateTimeFormat("en-GB", {
      day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
      ...(tz === "local" ? {} : { timeZone: tz }),
    });
    return (iso: string) => f.format(new Date(iso));
  }, [tz]);
}

// ─────────────────────────────── Symbols ───────────────────────────────

interface SymbolFibs {
  symbol: string;
  fibs: Array<{
    id: number; tf: string; direction: "bull" | "bear"; source: "manual" | "auto"; forming: boolean; note: string | null;
    high: number; low: number; price: number | null;
    levels: Array<{ ratio: number; price: number; hit_at: string | null }>;
  }>;
}

const tfLabel = (tf: string) => tf.replace(/h$/, "H");

function fmtPrice(p: number | null | undefined): string {
  if (p == null || !Number.isFinite(p)) return "–";
  const abs = Math.abs(p);
  return String(Number(p.toFixed(abs >= 1000 ? 1 : abs >= 1 ? 4 : abs >= 0.01 ? 6 : 8)));
}

// Which board column each fib timeframe goes in. 5m and 15m fibs aren't shown on the boards (Fibs and Fib hits tabs only).
const FIB_COLUMN: Record<string, string> = { "1h": "1h", "2h": "1h", "4h": "4h", "8h": "8h", "1D": "1D", "1W": "1D" };
const FIB_COLUMNS = ["1h", "4h", "8h", "1D"];

/** Fibs for one column, each level marked hit (✅) or waiting (⏳). */
function CellFibs({ fibs, fmt }: { fibs: SymbolFibs["fibs"]; fmt: (s: string) => string }) {
  if (!fibs.length) return null;
  return (
    <div className="cellfibs">
      {fibs.map((f) => (
        <div key={f.id} className="small">
          <span className={`sig ${f.direction}`}>{tfLabel(f.tf)} {f.direction === "bull" ? "🟢" : "🔴"}</span>
          <span className="muted"> {f.source === "auto" ? (f.forming ? "forming" : "") : "mine"}{f.note ? ` ${f.note}` : ""}</span>
          {f.levels.map((l) => {
            const dist = f.price ? ((f.price - l.price) / l.price) * 100 : null;
            return (
              <div key={l.ratio} className="nowrap" title={l.hit_at ? `Hit ${fmt(l.hit_at)}` : "Not hit yet"}>
                {l.hit_at ? "✅" : "⏳"} {l.ratio} {fmtPrice(l.price)}
                <span className="muted">{l.hit_at ? ` hit ${ago(l.hit_at)}` : dist != null ? ` (${dist > 0 ? "+" : ""}${dist.toFixed(2)}%)` : ""}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

type BoardOrder = "osc" | "name" | "added";

/** Symbols with the oscillator beyond the level first (most timeframes, then the newest run), then A–Z. */
function oscFirst(symbols: string[], openOsc: Map<string, OscSignal>) {
  const rank = new Map(symbols.map((s) => {
    const runs = OSC_TFS.map((tf) => openOsc.get(`${s}|${tf}`)).filter(Boolean) as OscSignal[];
    return [s, { n: runs.length, t: Math.max(0, ...runs.map((o) => new Date(o.started_t).getTime())) }];
  }));
  return [...symbols].sort((a, b) => rank.get(b)!.n - rank.get(a)!.n || rank.get(b)!.t - rank.get(a)!.t || a.localeCompare(b));
}

/**
 * The board shared by the Symbols and Watchlist tabs: per symbol, the Prime Oscillator at the last closed candle on
 * 1H, 2H (in the 1H column), 4H and 1D (🌡️/🧊 when beyond the level), and the fibs in their timeframe columns.
 */
function OscFibBoard({ symbols, osc, board, showFibs, fmt, action }: {
  symbols: string[]; osc: OscData | null; board: SymbolFibs[]; showFibs: boolean; fmt: (s: string) => string;
  action: (symbol: string) => React.ReactNode;
}) {
  const boardBySymbol = useMemo(() => new Map(board.map((b) => [b.symbol, b])), [board]);
  const reading = useMemo(() => new Map((osc?.readings ?? []).map((r) => [`${r.symbol}|${r.tf}`, r])), [osc]);
  const openOsc = useMemo(() => openRuns(osc), [osc]);
  return (
    <table className="board">
      <thead><tr><th>Symbol</th>{FIB_COLUMNS.map((t) => <th key={t}>{tfLabel(t)}</th>)}</tr></thead>
      <tbody>
        {symbols.map((s) => {
          const info = boardBySymbol.get(s);
          return (
            <tr key={s}>
              <td className="nowrap"><strong>{s}</strong> {action(s)}</td>
              {FIB_COLUMNS.map((t) => (
                <td key={t}>
                  {OSC_TFS.filter((o) => OSC_COLUMN[o] === t).map((o) => {
                    const run = openOsc.get(`${s}|${o}`);
                    if (run) return <OscLine key={o} o={run} fmt={fmt} withTf />;
                    const r = reading.get(`${s}|${o}`);
                    return (
                      <span key={o} className="line small" title={r ? `Last closed candle ${fmt(r.candle_t)}` : "Worked out at the next check"}>
                        {tfLabel(o)} Osc {r ? <b>{signed(r.value)}</b> : <span className="muted">…</span>}
                        {r?.prev_value != null && <span className="muted"> (was {signed(r.prev_value)})</span>}
                      </span>
                    );
                  })}
                  {showFibs && <CellFibs fibs={(info?.fibs ?? []).filter((f) => FIB_COLUMN[f.tf] === t)} fmt={fmt} />}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function openRuns(osc: OscData | null) {
  const m = new Map<string, OscSignal>();
  for (const o of osc?.signals ?? []) if (!o.ended_t) m.set(`${o.symbol}|${o.tf}`, o);
  return m;
}

function boardNote(level: number, showFibs: boolean) {
  return " Prime Oscillator at the last closed candle on 1H, 2H (in the 1H column), 4H, 8H and 1D; 🌡️/🧊 = above +" + level + " / below -" + level + "." +
    (showFibs ? " Fibs sit in their column: 1H/2H → 1H, 4H → 4H, 8H → 8H, 1D/1W → 1D. ✅ = level already hit, ⏳ = waiting, with the distance from the price now." : "");
}

/** Every symbol the site covers. */
function Symbols({ fmt, refresh }: { fmt: (s: string) => string; refresh: number }) {
  const [list, setList] = useState<string[] | null>(null);
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  const [order, setOrder] = useState<BoardOrder>("osc");
  const [showFibs, setShowFibs] = useState(true);
  const [board, setBoard] = useState<SymbolFibs[]>([]);
  const [osc, setOsc] = useState<OscData | null>(null);
  const [watched, setWatched] = useState<Set<string>>(new Set());
  const toggleWatch = async (symbol: string) => {
    try {
      const l = watched.has(symbol)
        ? await sendJson<WatchItem[]>(`/api/watchlist?symbol=${encodeURIComponent(symbol)}`, "DELETE")
        : (await sendJson<{ list: WatchItem[] }>("/api/watchlist", "POST", { symbol })).list;
      setWatched(new Set(l.map((w) => w.symbol)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    const o = load<string>("symbols.order", "osc");
    setOrder(o === "name" ? "name" : "osc");
    setShowFibs(load("symbols.showFibs", true));
  }, []);
  useEffect(() => {
    getJson<Array<{ symbol: string }>>("/api/symbols").then((r) => setList(r.map((x) => x.symbol))).catch((e) => setErr(e.message));
    getJson<SymbolFibs[]>("/api/symbol-fibs").then(setBoard).catch(() => {});
    getJson<OscData>("/api/osc?days=0").then(setOsc).catch(() => {});
    getJson<WatchItem[]>("/api/watchlist").then((l) => setWatched(new Set(l.map((w) => w.symbol)))).catch(() => {});
  }, [refresh]);
  const symbols = useMemo(() => {
    const shown = (list ?? []).filter((s) => s.includes(q.toUpperCase())).sort();
    return order === "osc" ? oscFirst(shown, openRuns(osc)) : shown;
  }, [list, q, order, osc]);
  const level = osc?.level ?? 70;

  return (
    <>
      <div className="panel row">
        <input type="text" placeholder="Filter symbols" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={order} onChange={(e) => { const v = e.target.value as BoardOrder; setOrder(v); save("symbols.order", v); }}>
          <option value="osc">Oscillator beyond ±{level} first</option>
          <option value="name">A–Z</option>
        </select>
        <label className="small nowrap">
          <input type="checkbox" checked={showFibs} onChange={(e) => { setShowFibs(e.target.checked); save("symbols.showFibs", e.target.checked); }} /> Show fibs (hit / waiting)
        </label>
        <span className="small muted">{symbols.length} symbols.{boardNote(level, showFibs)}</span>
      </div>
      {err && <div className="panel status-err">{err}</div>}
      <div className="panel tablewrap">
        {list && list.length === 0 ? <div className="empty">No symbols yet. Add one on the Watchlist tab.</div> : (
          <OscFibBoard symbols={symbols} osc={osc} board={board} showFibs={showFibs} fmt={fmt} action={(s) => (
            <button className="btn small" title={watched.has(s) ? "Remove from watchlist" : "Add to watchlist"} onClick={() => toggleWatch(s)}>
              {watched.has(s) ? "★" : "☆"}
            </button>
          )} />
        )}
      </div>
    </>
  );
}

// ─────────────────────────────── Prime Oscillator ───────────────────────────────

interface OscSignal {
  id: number; symbol: string; tf: string; side: "ob" | "os"; level: number; started_t: string; last_t: string;
  last_value: number; peak: number; ended_t: string | null; detected_at: string;
}
interface OscData {
  level: number;
  readings: Array<{ symbol: string; tf: string; candle_t: string; value: number; prev_value: number | null }>;
  signals: OscSignal[];
}
const OSC_TFS = ["1h", "2h", "4h", "8h", "1D"];
// Which Symbols-tab column each oscillator timeframe goes in (2H sits with 1H, like its fibs).
const OSC_COLUMN: Record<string, string> = { "1h": "1h", "2h": "1h", "4h": "4h", "8h": "8h", "1D": "1D" };
const OSC_FIB_TFS = ["1h", "2h", "4h", "8h", "1D", "1W"];
const signed = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v)}`;

function OscLine({ o, fmt, withTf }: { o: OscSignal; fmt: (s: string) => string; withTf?: boolean }) {
  return (
    <span className={`line ${o.ended_t ? "old" : ""}`} title={`Peak ${signed(o.peak)}. Value at the last closed candle (${fmt(o.last_t)}).`}>
      <span className={`sig ${o.side === "ob" ? "bear" : "bull"}`}>
        {o.side === "ob" ? "🌡️" : "🧊"} {withTf ? `${tfLabel(o.tf)} ` : ""}Osc {signed(o.last_value)}
      </span>
      <span className="muted small"> {o.ended_t ? `${fmt(o.started_t)} → back inside ${fmt(o.ended_t)}` : `since ${fmt(o.started_t)}`}</span>
    </span>
  );
}

/** Every fib level on 1H–1W, split into already hit and still waiting. */
function fibStatus(info: SymbolFibs | undefined) {
  const fibs = (info?.fibs ?? []).filter((f) => OSC_FIB_TFS.includes(f.tf));
  const levels = fibs.flatMap((f) => f.levels.map((l) => ({
    f, l, dist: f.price ? ((f.price - l.price) / l.price) * 100 : null,
  })));
  const hit = levels.filter((x) => x.l.hit_at).sort((a, b) => b.l.hit_at!.localeCompare(a.l.hit_at!));
  const waiting = levels.filter((x) => !x.l.hit_at).sort((a, b) => Math.abs(a.dist ?? 1e9) - Math.abs(b.dist ?? 1e9));
  return { fibs, hit, waiting };
}

function PrimeOsc({ fmt, refresh }: { fmt: (s: string) => string; refresh: number }) {
  const [data, setData] = useState<OscData | null>(null);
  const [board, setBoard] = useState<SymbolFibs[]>([]);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [tfs, setTfs] = useState<string[]>(OSC_TFS);
  const [side, setSide] = useState<"all" | "ob" | "os">("all");
  const [days, setDays] = useState(0);
  const [n, setN] = useState(0);
  useEffect(() => {
    setTfs(load("osc.tfs2", OSC_TFS)); // a new key, so 8H shows for everyone once
    setSide(load("osc.side", "all"));
    setDays(load("osc.days", 0));
  }, []);
  useEffect(() => {
    getJson<OscData>(`/api/osc?days=${Math.max(days, 0)}`).then(setData).catch((e) => setErr(e.message));
    getJson<SymbolFibs[]>("/api/symbol-fibs").then(setBoard).catch(() => {});
  }, [refresh, days, n]);
  const boardBySymbol = useMemo(() => new Map(board.map((b) => [b.symbol, b])), [board]);

  const rows = useMemo(() => {
    const by = new Map<string, OscSignal[]>();
    for (const o of data?.signals ?? []) {
      if (!tfs.includes(o.tf) || (side !== "all" && o.side !== side) || !o.symbol.includes(q.toUpperCase())) continue;
      if (o.ended_t && days === 0) continue;
      by.set(o.symbol, [...(by.get(o.symbol) ?? []), o]);
    }
    const reading = new Map((data?.readings ?? []).map((r) => [`${r.symbol}|${r.tf}`, r]));
    const newest = (list: OscSignal[]) => Math.max(...list.filter((o) => !o.ended_t).map((o) => new Date(o.started_t).getTime()), 0);
    return [...by.entries()]
      .map(([symbol, list]) => ({ symbol, list, reading: (tf: string) => reading.get(`${symbol}|${tf}`) }))
      .sort((a, b) => newest(b.list) - newest(a.list) || a.symbol.localeCompare(b.symbol));
  }, [data, tfs, side, q, days]);

  const level = data?.level ?? 70;
  return (
    <>
      <div className="panel row">
        <input type="text" placeholder="Filter symbols" value={q} onChange={(e) => setQ(e.target.value)} />
        <Chips options={OSC_TFS} value={tfs} onChange={(v) => { setTfs(v); save("osc.tfs2", v); }} render={tfLabel} />
        <select value={side} onChange={(e) => { const v = e.target.value as "all" | "ob" | "os"; setSide(v); save("osc.side", v); }}>
          <option value="all">Above +{level} and below -{level}</option>
          <option value="ob">🌡️ Above +{level} only</option>
          <option value="os">🧊 Below -{level} only</option>
        </select>
        <select value={days} onChange={(e) => { const v = Number(e.target.value); setDays(v); save("osc.days", v); }}>
          <option value={0}>Only what&apos;s beyond the level now</option>
          <option value={1}>Also ones that ended in the last day</option>
          <option value={3}>… last 3 days</option>
          <option value={7}>… last 7 days</option>
        </select>
        <span className="small muted">
          {rows.length} symbols. The Prime Oscillator+ main line, worked out from Bitget candles at each candle close (same formula and default
          settings as your TradingView script: length 14, smoothing 3, sensitivity 1.1). The level is set on the Telegram tab.
          Fibs: every fib on 1H, 2H, 4H, 8H, 1D and 1W; ✅ = level already hit, ⏳ = waiting, with the distance from the price now.
        </span>
      </div>
      {err && <div className="panel status-err">{err}</div>}
      <div className="panel tablewrap">
        <CheckBar fmt={fmt} onDone={() => setN((x) => x + 1)} />
        {data && rows.length === 0 ? (
          <div className="empty">
            {data.readings.length ? `No symbol has the oscillator beyond ±${level} on these timeframes right now.` : "No oscillator values yet. They appear after the next check (every 15 minutes)."}
          </div>
        ) : (
          <table className="board">
            <thead><tr><th>Symbol</th>{OSC_TFS.filter((t) => tfs.includes(t)).map((t) => <th key={t}>{tfLabel(t)}</th>)}<th>Fibs 1H–1W</th></tr></thead>
            <tbody>
              {rows.map(({ symbol, list, reading }) => {
                const st = fibStatus(boardBySymbol.get(symbol));
                const latestHit = st.hit[0];
                const nearest = st.waiting[0];
                return (
                  <tr key={symbol}>
                    <td><strong>{symbol}</strong></td>
                    {OSC_TFS.filter((t) => tfs.includes(t)).map((t) => {
                      const here = list.filter((o) => o.tf === t);
                      const r = reading(t);
                      return (
                        <td key={t}>
                          {here.map((o) => <OscLine key={o.id} o={o} fmt={fmt} />)}
                          {!here.some((o) => !o.ended_t) && r && <span className="line old small">now {signed(r.value)}</span>}
                        </td>
                      );
                    })}
                    <td>
                      {!st.fibs.length ? <span className="muted small">No fibs on 1H–1W</span> : (
                        <>
                          <div className="small">
                            {latestHit ? (
                              <div>✅ <b>Hit</b> {st.hit.length} level{st.hit.length === 1 ? "" : "s"} · latest {tfLabel(latestHit.f.tf)} {latestHit.f.direction === "bull" ? "🟢" : "🔴"} {latestHit.l.ratio} {fmtPrice(latestHit.l.price)} <span className="muted">{ago(latestHit.l.hit_at!)}</span></div>
                            ) : <div className="muted">✅ No level hit yet</div>}
                            {nearest ? (
                              <div>⏳ <b>Waiting</b> {st.waiting.length} level{st.waiting.length === 1 ? "" : "s"} · nearest {tfLabel(nearest.f.tf)} {nearest.f.direction === "bull" ? "🟢" : "🔴"} {nearest.l.ratio} {fmtPrice(nearest.l.price)}
                                {nearest.dist != null && <span className="muted"> ({nearest.dist > 0 ? "+" : ""}{nearest.dist.toFixed(2)}%)</span>}</div>
                            ) : <div className="muted">⏳ Nothing left waiting</div>}
                          </div>
                          <details>
                            <summary className="small muted">All {st.fibs.length} fibs</summary>
                            <CellFibs fibs={st.fibs} fmt={fmt} />
                          </details>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

// ─────────────────────────────── Watchlist ───────────────────────────────

async function sendJson<T>(url: string, method: string, body?: unknown): Promise<T> {
  const r = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j as T;
}

interface WatchItem { symbol: string; added_at: string }

/** The board for the symbols the user added: the Prime Oscillator on 1H, 2H, 4H, 8H and 1D at all times, and the fibs. */
function Watchlist({ fmt, refresh }: { fmt: (s: string) => string; refresh: number }) {
  const [list, setList] = useState<WatchItem[] | null>(null);
  const [known, setKnown] = useState<string[]>([]);
  const [board, setBoard] = useState<SymbolFibs[]>([]);
  const [osc, setOsc] = useState<OscData | null>(null);
  const [err, setErr] = useState("");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [order, setOrder] = useState<BoardOrder>("osc");
  const [showFibs, setShowFibs] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const o = load<string>("watch.order", "osc");
    setOrder(o === "name" || o === "added" ? o : "osc");
    setShowFibs(load("watch.showFibs", true));
  }, []);
  useEffect(() => {
    getJson<WatchItem[]>("/api/watchlist").then(setList).catch((e) => setErr(e.message));
    getJson<Array<{ symbol: string }>>("/api/symbols").then((r) => setKnown(r.map((x) => x.symbol))).catch(() => {});
    getJson<SymbolFibs[]>("/api/symbol-fibs").then(setBoard).catch(() => {});
    getJson<OscData>("/api/osc?days=0").then(setOsc).catch(() => {});
  }, [refresh, tick]);

  const add = async () => {
    if (!input.trim()) return;
    setBusy(true);
    setErr("");
    try {
      const r = await sendJson<{ symbol: string; list: WatchItem[] }>("/api/watchlist", "POST", { symbol: input });
      setList(r.list);
      setInput("");
      // The check started by the add fills in the oscillator and fibs; look again once it has had time to run.
      setTimeout(() => setTick((n) => n + 1), 60_000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (symbol: string) => {
    try {
      setList(await sendJson<WatchItem[]>(`/api/watchlist?symbol=${encodeURIComponent(symbol)}`, "DELETE"));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const symbols = useMemo(() => {
    const s = (list ?? []).map((w) => w.symbol);
    if (order === "name") return s.sort();
    if (order === "osc") return oscFirst(s, openRuns(osc));
    return s;
  }, [list, order, osc]);
  const level = osc?.level ?? 70;

  return (
    <>
      <div className="panel row">
        <input type="text" list="watch-known" placeholder="Add a symbol, e.g. BTCUSDT.P or BTC" value={input}
          onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
        <datalist id="watch-known">{known.map((s) => <option key={s} value={s} />)}</datalist>
        <button className="btn" onClick={add} disabled={busy || !input.trim()}>{busy ? "Adding…" : "Add"}</button>
        <select value={order} onChange={(e) => { const v = e.target.value as BoardOrder; setOrder(v); save("watch.order", v); }}>
          <option value="osc">Oscillator beyond ±{level} first</option>
          <option value="name">A–Z</option>
          <option value="added">Order added</option>
        </select>
        <label className="small nowrap">
          <input type="checkbox" checked={showFibs} onChange={(e) => { setShowFibs(e.target.checked); save("watch.showFibs", e.target.checked); }} /> Show fibs (hit / waiting)
        </label>
        <span className="small muted">
          {symbols.length} symbols.{boardNote(level, showFibs)} A symbol just added gets its oscillator and fibs within a minute or two.
        </span>
      </div>
      {err && <div className="panel status-err">{err}</div>}
      <div className="panel tablewrap">
        {list && list.length === 0 ? <div className="empty">Your watchlist is empty. Add a symbol above, or with ☆ on the Symbols tab.</div> : (
          <OscFibBoard symbols={symbols} osc={osc} board={board} showFibs={showFibs} fmt={fmt} action={(s) => (
            <button className="btn small" title="Remove from watchlist" onClick={() => remove(s)}>✕</button>
          )} />
        )}
      </div>
    </>
  );
}

// ─────────────────────────────── Page ───────────────────────────────

export default function Page() {
  const [tab, setTab] = useState<Tab>("osc");
  const [tz, setTz] = useState("Asia/Kolkata");
  const [refresh, setRefresh] = useState(0);
  const fmt = useFmt(tz);
  const bump = useCallback(() => setRefresh((n) => n + 1), []);
  const [alarm, setAlarm] = useAlarm();

  useEffect(() => {
    const saved = load<string>("tab", "osc");
    setTab(TABS.some(([k]) => k === saved) ? (saved as Tab) : "osc"); // a removed tab falls back to Prime Osc
    setTz(load("tz", "Asia/Kolkata"));
  }, []);

  return (
    <div className="wrap">
      <header className="top">
        <h1>Confluence Radar</h1>
        <span className="spacer" />
        <FibAlarm alarm={alarm} setAlarm={setAlarm} onHits={bump} />
        <label className="small muted">Show times in&nbsp;
          <select value={tz} onChange={(e) => { setTz(e.target.value); save("tz", e.target.value); }}>
            {DISPLAY_TZS.map((t) => <option key={t.v} value={t.v}>{t.l}</option>)}
          </select>
        </label>
      </header>
      <nav className="tabs">
        {TABS.map(([k, l]) => (
          <button key={k} className={tab === k ? "on" : ""} onClick={() => { setTab(k); save("tab", k); }}>{l}</button>
        ))}
      </nav>
      {tab === "osc" && <PrimeOsc fmt={fmt} refresh={refresh} />}
      {tab === "hits" && <FibHits fmt={fmt} refresh={refresh} alarm={alarm} setAlarm={setAlarm} />}
      {tab === "myalerts" && <PriceAlerts fmt={fmt} refresh={refresh} alarm={alarm} setAlarm={setAlarm} />}
      {tab === "fibs" && <Fibs fmt={fmt} refresh={refresh} />}
      {tab === "symbols" && <Symbols fmt={fmt} refresh={refresh} />}
      {tab === "watchlist" && <Watchlist fmt={fmt} refresh={refresh} />}
      {tab === "alerts" && <Alerts fmt={fmt} />}
    </div>
  );
}
