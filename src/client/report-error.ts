import { type ErrorReport } from "@/lib/error-report";
import { reportClientError } from "@/server/report-client-error";

/** Sends a report when there is one; a failing report never throws. */
export function reportError(report: ErrorReport | null) {
  if (!report) return;
  reportClientError(report).catch((error: unknown) =>
    console.warn("[client-error] report failed", error),
  );
}
