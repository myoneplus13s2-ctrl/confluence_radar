import { NextResponse } from "next/server";
import { cached } from "@/lib/cache";
import { db } from "@/lib/db";
import { trackedSymbols } from "@/lib/radar";
import { fail } from "@/lib/http";

export const dynamic = "force-dynamic";

/** Every symbol the periodic check covers (watchlist, earlier screener uploads, fibs entered by hand), as [{symbol}]. */
export async function GET() {
  try {
    return NextResponse.json(await cached(["symbols"], async () => (await trackedSymbols(await db())).map((symbol) => ({ symbol }))));
  } catch (e) {
    return fail(e);
  }
}
