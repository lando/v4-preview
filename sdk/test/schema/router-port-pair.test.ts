import { expect, test } from "bun:test";
import {
  DEFAULT_ROUTER_HTTPS_PORTS,
  DEFAULT_ROUTER_HTTP_PORTS,
  ROUTER_LAST_RESORT_HTTPS_PORT,
  ROUTER_LAST_RESORT_HTTP_PORT,
  RouterPortPair,
  routerPortPairIssues,
} from "@lando/sdk/schema";
import { Schema } from "effect";

test("last-resort ports match the final router candidates", () => {
  // Given: the ordered router candidates.
  const expected = {
    httpPort: DEFAULT_ROUTER_HTTP_PORTS.at(-1),
    httpsPort: DEFAULT_ROUTER_HTTPS_PORTS.at(-1),
  };
  // When
  const pair = { httpPort: ROUTER_LAST_RESORT_HTTP_PORT, httpsPort: ROUTER_LAST_RESORT_HTTPS_PORT };
  // Then
  expect<number | undefined>(pair.httpPort).toBe(expected.httpPort);
  expect<number | undefined>(pair.httpsPort).toBe(expected.httpsPort);
});

test.each([
  [{ httpPort: 1, httpsPort: 65535 }, true],
  [{ httpPort: 0, httpsPort: 443 }, false],
  [{ httpPort: 80, httpsPort: 65536 }, false],
  [{ httpPort: 80.5, httpsPort: 443 }, false],
  [{ httpPort: 80, httpsPort: "443" }, false],
  [{ httpPort: 80 }, false],
] as const)("RouterPortPair checks %j", (input, expected) => {
  // Given: both inclusive bounds and malformed pairs.
  // When
  const valid = Schema.is(RouterPortPair)(input);
  // Then
  expect(valid).toBe(expected);
});

test.each([
  { label: "defaults", pair: {} },
  { label: "explicit defaults", pair: { httpPort: 80, httpsPort: 443 } },
  { label: "distinct high ports", pair: { httpPort: 8080, httpsPort: 8443 } },
  { label: "httpPort only (non-443)", pair: { httpPort: 8080 } },
  { label: "httpsPort only (non-80)", pair: { httpsPort: 8080 } },
])("routerPortPairIssues accepts valid pair: $label", ({ pair }) => {
  expect(routerPortPairIssues(pair)).toEqual([]);
});

test.each([
  { label: "httpPort 443 with default httpsPort", pair: { httpPort: 443 }, paths: ["router.httpPort"] },
  {
    label: "httpPort 443 with custom httpsPort",
    pair: { httpPort: 443, httpsPort: 8443 },
    paths: ["router.httpPort"],
  },
  { label: "httpsPort 80 with default httpPort", pair: { httpsPort: 80 }, paths: ["router.httpsPort"] },
  {
    label: "httpsPort 80 with custom httpPort",
    pair: { httpPort: 8080, httpsPort: 80 },
    paths: ["router.httpsPort"],
  },
  {
    label: "swapped 443/80",
    pair: { httpPort: 443, httpsPort: 80 },
    paths: ["router.httpPort", "router.httpsPort"],
  },
  { label: "equal high ports", pair: { httpPort: 8080, httpsPort: 8080 }, paths: ["router.httpsPort"] },
])("routerPortPairIssues refuses $label and names both keys", ({ pair, paths }) => {
  const issues = routerPortPairIssues(pair);
  expect(issues.map((issue) => issue.path.join("."))).toEqual([...paths]);
  for (const issue of issues) {
    expect(issue.message).toContain("router.httpPort");
    expect(issue.message).toContain("router.httpsPort");
    expect(issue.suggestion).toBeDefined();
  }
});
