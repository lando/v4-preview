import { expect, test } from "bun:test";
import { CheckResult } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

test.each(["ready", "expected", "app-error", "service-error", "lando-error"] as const)(
  "round-trips HTTP check verdict %s",
  (verdict) => {
    const input: typeof CheckResult.Encoded = {
      id: "http:web:http://localhost/",
      kind: "http",
      service: "web",
      url: "http://localhost/",
      verdict,
      statusCode: 500,
      message: "answer",
      detail: "HTTP 500",
    };
    const decoded = Schema.decodeUnknownSync(CheckResult)(input);
    expect(Schema.encodeSync(CheckResult)(decoded)).toEqual(input);
  },
);

test.each([
  { kind: "tcp" },
  { verdict: "pending" },
  { statusCode: "500" },
  { service: 5 },
  { cause: "other" },
  { next: 5 },
])("rejects invalid check fields %j", (fields) => {
  const input = {
    id: "http:web:http://localhost/",
    kind: "http",
    service: "web",
    url: "http://localhost/",
    verdict: "ready",
    ...fields,
  };
  expect(Result.isFailure(Schema.decodeUnknownResult(CheckResult)(input))).toBe(true);
});

test("round-trips the cause and next step of an unreachable check", () => {
  // Given an unreachable check that says why and what to do.
  const input: typeof CheckResult.Encoded = {
    id: "http:web:http://localhost/",
    kind: "http",
    service: "web",
    url: "http://localhost/",
    verdict: "lando-error",
    cause: "dns",
    message: "unreachable",
    detail: "getaddrinfo ENOTFOUND",
    next: "Add a hosts-file entry for localhost.",
  };
  // When / Then both survive the round trip.
  const decoded = Schema.decodeUnknownSync(CheckResult)(input);
  expect(decoded.cause).toBe("dns");
  expect(decoded.next).toBe(input.next);
  expect(Schema.encodeSync(CheckResult)(decoded)).toEqual(input);
});
