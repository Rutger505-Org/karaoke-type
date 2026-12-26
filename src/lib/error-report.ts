/**
 * Decides which browser errors are worth a Discord message. Reports never
 * contain user input or error messages: those can hold private data.
 */
export type ErrorReport =
  | { type: "query" | "mutation"; path: string; code: string }
  | { type: "auth"; path: string; status: number };

/** Normal outcomes of invalid input or an expired session. */
const EXPECTED_CODES = new Set(["BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN"]);

/**
 * Invalid input, wrong password, email already in use, rate limited. Not 403:
 * that means a misconfigured origin.
 */
const EXPECTED_AUTH_STATUSES = new Set([400, 401, 409, 422, 429]);

/** React Query failure; `key` is the tRPC key (`[["score", "top"], …]`). */
export function trpcErrorReport(
  type: "query" | "mutation",
  key: readonly unknown[] | undefined,
  error: Error,
): ErrorReport | null {
  const path = key?.[0];
  // No procedure path: an auth form, reported by the auth client itself.
  if (!Array.isArray(path)) return null;

  // Browser errors carry data.code, server-side callers throw with code.
  const { code, data } = error as {
    code?: unknown;
    data?: { code?: unknown } | null;
  };
  // The tRPC route handler already reports its internal errors.
  if (data?.code === "INTERNAL_SERVER_ERROR") return null;

  const value = data?.code ?? code;
  const reported = typeof value === "string" ? value : "NO_RESPONSE";
  if (EXPECTED_CODES.has(reported)) return null;
  return { type, path: path.join("."), code: reported };
}

/** Failed Better Auth request; `pathname` is e.g. `/api/auth/sign-in/email`. */
export function authErrorReport(
  pathname: string,
  status: number,
): ErrorReport | null {
  if (EXPECTED_AUTH_STATUSES.has(status)) return null;
  return { type: "auth", path: pathname.replace(/^\/api\/auth/, ""), status };
}

/**
 * Deepest cause of an error. Database errors put the query params in their own
 * message; the driver error below them only says what went wrong.
 */
export function rootCause(error: unknown): unknown {
  let current = error;
  while (current instanceof Error && current.cause) current = current.cause;
  return current;
}
