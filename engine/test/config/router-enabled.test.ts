import { describe, expect, test } from "bun:test";

import type { InstallationRouterConfig } from "@lando/sdk/schema";

import { routerEnabledFrom } from "../../src/config/router-config.ts";

const machine = (enabled: boolean): InstallationRouterConfig => ({
  defaultDomain: "lndo.site",
  portHelper: true,
  enabled,
});

describe("routerEnabledFrom", () => {
  test("defaults to enabled when nothing is configured", () => {
    expect(routerEnabledFrom(undefined, undefined)).toBe(true);
  });

  test("global config can disable the router", () => {
    expect(routerEnabledFrom(machine(false), undefined)).toBe(false);
  });

  test("landofile can disable a globally enabled router", () => {
    expect(routerEnabledFrom(machine(true), { enabled: false })).toBe(false);
  });

  test("landofile can re-enable a globally disabled router", () => {
    expect(routerEnabledFrom(machine(false), { enabled: true })).toBe(true);
  });

  test("a landofile that only pins ports inherits global enablement", () => {
    expect(routerEnabledFrom(machine(false), { httpPort: 8080 })).toBe(false);
  });
});
