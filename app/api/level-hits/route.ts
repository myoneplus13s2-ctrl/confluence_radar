import { NextResponse } from "next/server";
import { cached } from "@/lib/cache";
import { db } from "@/lib/db";
import { fail } from "@/lib/http";

export const dynamic = "force-dynamic";

/**
 * Fib levels price reached, newest first: ?days=3 (default), or ?after=<id> for only the ones newer than that id.
 * `confluence` = the Prime Oscillator was beyond its level when the hit was found (red fib with it above +level, green
 * fib with it below -level, fibs on 1H and up); `osc_note` says which timeframes, e.g. "1H +78, 4H +72".
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 3) || 3, 1), 30);
    return NextResponse.json(await cached(["level-hits", after, days], async () => {
      const sql = await db();
      const rows = await sql`
        SELECT h.id, h.symbol, h.tf, h.direction, h.ratio, h.level, h.hit_at, h.detected_at,
          h.confluence, h.osc_note, f.high, f.low, f.source, f.forming, f.active, t.price
        FROM level_hits h JOIN fibs f ON f.id = h.fib_id
        LEFT JOIN trends t ON t.symbol = h.symbol AND t.tf = '15m'
        WHERE ${after ? sql`h.id > ${after}` : sql`h.hit_at > now() - make_interval(days => ${days})`}
        ORDER BY h.id DESC LIMIT 500`;
      return [...rows];
    }));
  } catch (e) {
    return fail(e);
  }
}
