import { describe, expect, test } from "bun:test";

import { envOverlay, envOverlayWithVariables } from "../src/overlay.ts";

test("more specific generic settings override JSON parents independent of enumeration order", () => {
  const entries = [
    ["LANDO_CONFIG__ROUTER", '{"httpPort":8080,"httpsPort":443}'],
    ["LANDO_CONFIG__ROUTER__HTTPS_PORT", "8443"],
  ] as const;
  for (const pairs of [entries, [...entries].reverse()]) {
    const overlay = envOverlayWithVariables(Object.fromEntries(pairs));
    expect(overlay.tree).toEqual({ router: { httpPort: 8080, httpsPort: 8443 } });
    expect(overlay.variables).toEqual(
      new Map([
        ['["router"]', "LANDO_CONFIG__ROUTER"],
        ['["router","httpsPort"]', "LANDO_CONFIG__ROUTER__HTTPS_PORT"],
      ]),
    );
    expect(overlay.rejected).toEqual([]);
  }
});

test("equivalent JSON spellings use ordinal provenance regardless of member order", () => {
  const overlay = envOverlayWithVariables({
    LANDO_CONFIG__router: '{"httpsPort":8443,"httpPort":8080}',
    LANDO_CONFIG__ROUTER: '{"httpPort":8080,"httpsPort":8443}',
  });
  expect(overlay.tree).toEqual({ router: { httpPort: 8080, httpsPort: 8443 } });
  expect(overlay.variables.get('["router"]')).toBe("LANDO_CONFIG__ROUTER");
  expect(overlay.rejected).toEqual([]);
});

test("conflicting parent spellings withhold descendants and identify all declarations", () => {
  const env = {
    LANDO_CONFIG__ROUTER: '{"httpPort":8080}',
    LANDO_CONFIG__router: '{"httpPort":8081}',
    LANDO_CONFIG____ROUTER: '{"httpPort":8082}',
    LANDO_CONFIG__ROUTER__HTTPS_PORT: "8443",
    LANDO_ROUTER_HTTP_PORT: "9090",
  };
  const overlay = envOverlayWithVariables(env);
  expect(overlay.tree).toEqual({});
  expect(overlay.variables.size).toBe(0);
  expect(
    overlay.rejected.map(({ variable, related }) => [
      variable,
      ...(related?.map((entry) => entry.variable) ?? []),
    ]),
  ).toEqual([
    ["LANDO_CONFIG__ROUTER", "LANDO_CONFIG____ROUTER", "LANDO_CONFIG__router"],
    [
      "LANDO_CONFIG__ROUTER__HTTPS_PORT",
      "LANDO_CONFIG__ROUTER",
      "LANDO_CONFIG____ROUTER",
      "LANDO_CONFIG__router",
    ],
  ]);
  expect(JSON.stringify(overlay.rejected)).not.toContain("8080");
  expect(envOverlayWithVariables(Object.fromEntries(Object.entries(env).reverse()))).toEqual(overlay);
});

test.each(["null", "false", "7", '["value"]'])("refuses child below JSON intermediate %s", (value) => {
  const overlay = envOverlayWithVariables({
    LANDO_CONFIG__NETWORK__CA__TRUST_HOST: "true",
    LANDO_CONFIG__NETWORK: `{"ca":${value},"proxy":{"injectIntoServices":false}}`,
  });
  expect(overlay.tree).toEqual({ network: { proxy: { injectIntoServices: false } } });
  expect(overlay.rejected).toMatchObject([
    {
      reason: "env-conflict",
      variable: "LANDO_CONFIG__NETWORK__CA__TRUST_HOST",
      path: ["network", "ca", "trustHost"],
      related: [{ variable: "LANDO_CONFIG__NETWORK", path: ["network"] }],
    },
  ]);
});

test("friendly aliases keep precedence over valid generic settings", () => {
  const overlay = envOverlayWithVariables({
    LANDO_CONFIG__ROUTER__HTTP_PORT: "8080",
    LANDO_ROUTER_HTTP_PORT: "8081",
  });
  expect(overlay.tree).toEqual({ router: { httpPort: 8081 } });
  expect(overlay.variables.get('["router","httpPort"]')).toBe("LANDO_ROUTER_HTTP_PORT");
  expect(overlay.rejected).toEqual([]);
});

test("environment overlays cannot supply installation port-helper policy", () => {
  expect(
    envOverlay({
      LANDO_ROUTER_PORT_HELPER: "false",
      LANDO_CONFIG__ROUTER__PORT_HELPER: "false",
      LANDO_CONFIG__ROUTER: '{"portHelper":false,"httpPort":8080}',
    }),
  ).toEqual({ router: { httpPort: 8080 } });
});

describe("envOverlay hostEvents drop", () => {
  test("drops LANDO_CONFIG__HOST_EVENTS at path length 1", () => {
    const overlay = envOverlay({
      LANDO_CONFIG__HOST_EVENTS: JSON.stringify({ "pre-start": ["echo host"] }),
      LANDO_CONFIG__DEFAULT_PROVIDER_ID: "podman",
    });
    expect(overlay).not.toHaveProperty("hostEvents");
    expect(overlay.defaultProviderId).toBe("podman");
  });

  test("drops a nested hostEvents env path", () => {
    const overlay = envOverlay({
      LANDO_CONFIG__HOST_EVENTS__PRE_START: JSON.stringify(["echo host"]),
    });
    expect(overlay).not.toHaveProperty("hostEvents");
  });

  test("drops whole-value JSON assigned at hostEvents", () => {
    const overlay = envOverlay({
      LANDO_CONFIG__HOST_EVENTS: '{"pre-start":[{"cmd":"echo host","service":":host"}]}',
    });
    expect(overlay).toEqual({});
  });
});
