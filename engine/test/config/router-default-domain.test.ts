import { describe, expect, test } from "bun:test";
import { GlobalConfig } from "@lando/sdk/schema";
import { Schema } from "effect";

import { readRouterDefaultDomain } from "../../src/config/router-default-domain.ts";
import { DEFAULT_ROUTER_DOMAIN } from "../../src/planner/naming.ts";

const decodeGlobal = Schema.decodeUnknownSync(GlobalConfig);

describe("readRouterDefaultDomain", () => {
  test("returns lndo.site when global config has no router block", () => {
    // Given
    const config = decodeGlobal({});
    // When / Then
    expect(readRouterDefaultDomain(config)).toBe("lndo.site");
    expect(readRouterDefaultDomain(config)).toBe(DEFAULT_ROUTER_DOMAIN);
  });

  test("returns lndo.site when router is present without defaultDomain", () => {
    // Given
    const config = decodeGlobal({ router: {} });
    // When / Then
    expect(readRouterDefaultDomain(config)).toBe(DEFAULT_ROUTER_DOMAIN);
  });

  test("passes through an explicit defaultDomain", () => {
    // Given
    const config = decodeGlobal({ router: { defaultDomain: "example.test" } });
    // When / Then
    expect(readRouterDefaultDomain(config)).toBe("example.test");
  });
});
