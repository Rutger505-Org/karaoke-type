"use server";

import { type ErrorReport } from "@/lib/error-report";
import { appRouter } from "@/server/api/root";
import { auth } from "@/server/auth";
import { sendDiscordMessage } from "@/server/discord";
import { z } from "zod";

const authPaths = new Set(
  Object.values(auth.api).map((endpoint) => endpoint.path),
);

// Any visitor can call this, so it only accepts known values: no free text
// (or user input) can reach the Discord webhook through it.
const reportSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(["query", "mutation"]),
    path: z
      .string()
      .refine((path) => Object.hasOwn(appRouter._def.procedures, path)),
    code: z.string().regex(/^[A-Z_]{1,40}$/),
  }),
  z.object({
    type: z.literal("auth"),
    path: z.string().refine((path) => authPaths.has(path)),
    status: z.number().int().min(0).max(599),
  }),
]);

/** Forwards an error caught in the browser to Discord for debugging. */
export async function reportClientError(report: ErrorReport) {
  const parsed = reportSchema.safeParse(report);
  if (!parsed.success) {
    console.warn("[client-error] rejected invalid report");
    return;
  }

  const { data } = parsed;
  console.warn("[client-error] reported", data);
  const reason = data.type === "auth" ? data.status : data.code;
  await sendDiscordMessage(
    `Client error: ${data.type} \`${data.path}\` failed: ${reason}`,
  );
}
