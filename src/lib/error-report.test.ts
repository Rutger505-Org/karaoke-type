import {
  authErrorReport,
  rootCause,
  trpcErrorReport,
} from "@/lib/error-report";
import { describe, expect, test } from "bun:test";

const browserError = (code: string) =>
  Object.assign(new Error("failed for someone@example.com"), {
    data: { code },
  });

describe("trpcErrorReport", () => {
  test("reports path and code, never the message or input", () => {
    expect(
      trpcErrorReport(
        "query",
        [["score", "top"], { input: { songSlug: "secret" } }],
        browserError("SERVICE_UNAVAILABLE"),
      ),
    ).toEqual({
      type: "query",
      path: "score.top",
      code: "SERVICE_UNAVAILABLE",
    });
  });

  test.each([
    "BAD_REQUEST",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "INTERNAL_SERVER_ERROR",
  ])("skips %s from the browser", (code) => {
    expect(
      trpcErrorReport("mutation", [["account", "setName"]], browserError(code)),
    ).toBeNull();
  });

  test("reports internal errors from server-side callers", () => {
    const error = Object.assign(new Error("boom"), {
      code: "INTERNAL_SERVER_ERROR",
    });
    expect(trpcErrorReport("query", [["score", "top"]], error)).toEqual({
      type: "query",
      path: "score.top",
      code: "INTERNAL_SERVER_ERROR",
    });
  });

  test("reports a missing response", () => {
    expect(
      trpcErrorReport("query", [["score", "top"]], new Error("fetch failed")),
    ).toEqual({ type: "query", path: "score.top", code: "NO_RESPONSE" });
  });

  test("skips failures without a procedure, such as the sign-in form", () => {
    const error = new Error("Invalid email or password");
    expect(trpcErrorReport("mutation", undefined, error)).toBeNull();
  });
});

describe("authErrorReport", () => {
  test.each([400, 401, 409, 422, 429])("skips status %i", (status) => {
    expect(authErrorReport("/api/auth/sign-in/email", status)).toBeNull();
  });

  test.each([403, 500])("reports status %i", (status) => {
    expect(authErrorReport("/api/auth/sign-in/email", status)).toEqual({
      type: "auth",
      path: "/sign-in/email",
      status,
    });
  });
});

test("rootCause returns the deepest cause", () => {
  const driver = new Error("UNIQUE constraint failed");
  const query = new Error("Failed query, params: a@b.nl", { cause: driver });
  expect(rootCause(new Error("wrapped", { cause: query }))).toBe(driver);
  expect(rootCause(driver)).toBe(driver);
  expect(rootCause("text")).toBe("text");
});
