import { expect, test } from "bun:test";
import {
  DEFAULT_ROUTER_HTTPS_PORTS,
  DEFAULT_ROUTER_HTTP_PORTS,
  ROUTER_LAST_RESORT_HTTPS_PORT,
  ROUTER_LAST_RESORT_HTTP_PORT,
  RouterPortPair,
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
