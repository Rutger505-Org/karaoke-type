import { db } from "@/server/db";
import { sql } from "drizzle-orm";

export const dynamic = "force-dynamic";

/** Readiness probe (deploy/main.tf). Importing `db` also validates the env vars. */
export function GET() {
  try {
    db.get(sql`select 1`);
    return Response.json({ status: "ok" });
  } catch (error) {
    console.error("[health] database check failed", error);
    return Response.json({ status: "error" }, { status: 503 });
  }
}
