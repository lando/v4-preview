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
    [
      "LANDO_CONFIG__ROUTER",
      "LANDO_CONFIG____ROUTER",
      "LANDO_CONFIG__router",
      "LANDO_ROUTER_HTTP_PORT",
      "LANDO_CONFIG__ROUTER__HTTPS_PORT",
    ],
  ]);
  expect(JSON.stringify(overlay.rejected)).not.toContain("8080");
  expect(envOverlayWithVariables(Object.fromEntries(Object.entries(env).reverse()))).toEqual(overlay);
});

test.each(["null", "false", "7", '["value"]'])("refuses child below JSON intermediate %s", (value) => {
  const overlay = envOverlayWithVariables({
    LANDO_CONFIG__TRACING__OTLP__ENDPOINT: "http://collector.test",
    LANDO_CONFIG__TRACING: `{"otlp":${value},"sampling":{"enabled":false}}`,
  });
  expect(overlay.tree).toEqual({ tracing: { sampling: { enabled: false } } });
  expect(overlay.rejected).toMatchObject([
    {
      reason: "env-conflict",
      variable: "LANDO_CONFIG__TRACING",
      path: ["tracing", "otlp"],
      related: [{ variable: "LANDO_CONFIG__TRACING__OTLP__ENDPOINT", path: ["tracing", "otlp", "endpoint"] }],
    },
  ]);
});

test("different router aliases conflict", () => {
  const overlay = envOverlayWithVariables({
    LANDO_CONFIG__ROUTER__HTTP_PORT: "8080",
    LANDO_ROUTER_HTTP_PORT: "8081",
  });
  expect(overlay.tree).toEqual({});
  expect(overlay.rejected).toMatchObject([
    {
      reason: "env-conflict",
      path: ["router", "httpPort"],
      variable: "LANDO_CONFIG__ROUTER__HTTP_PORT",
      related: [{ variable: "LANDO_ROUTER_HTTP_PORT" }],
    },
  ]);
});

test.each([
  [
    { LANDO_ROUTER_HTTP_PORT: "8080", LANDO_CONFIG__ROUTER__HTTP_PORT: "8080" },
    { router: { httpPort: 8080 } },
  ],
  [
    { LANDO_CONFIG__TELEMETRY__ENABLED: "1", LANDO_CONFIG__telemetry__enabled: "true" },
    { telemetry: { enabled: true } },
  ],
  [{ LANDO_USER_DATA_ROOT: "", LANDO_CONFIG__USER_DATA_ROOT: "/data" }, { userDataRoot: "/data" }],
  [{ LANDO_USER_DATA_ROOT: "/data", LANDO_CONFIG__USER_DATA_ROOT: "" }, { userDataRoot: "/data" }],
  [{ LANDO_CONFIG__DEFAULT_PROVIDER: "", LANDO_CONFIG__default_provider: "null" }, { defaultProvider: null }],
  [
    {
      LANDO_CONFIG__ROUTER: '{"httpPort":8080,"portHelper":false}',
      LANDO_CONFIG__router: '{"httpPort":8080}',
    },
    { router: { httpPort: 8080 } },
  ],
] as const)("compares admitted values %#", (env, expected) => {
  const overlay = envOverlayWithVariables(env);
  expect(overlay.tree).toEqual(expected);
  expect(overlay.rejected).toEqual([]);
});

test("different whole-map aliases are refused", () => {
  const overlay = envOverlayWithVariables({
    LANDO_CONFIG__SERVICE_DEFAULTS__LABELS: '{"one":"a"}',
    LANDO_SERVICE_DEFAULTS_LABELS: '{"two":"b"}',
  });
  expect(overlay.tree).toEqual({});
  expect(overlay.rejected).toMatchObject([
    {
      path: ["serviceDefaults", "labels"],
      reason: "env-conflict",
      variable: "LANDO_CONFIG__SERVICE_DEFAULTS__LABELS",
      related: [{ variable: "LANDO_SERVICE_DEFAULTS_LABELS" }],
    },
  ]);
});

test("one structural conflict aggregates sibling and deeper assignments under a scalar", () => {
  const overlay = envOverlayWithVariables({
    LANDO_CONFIG__ROUTER: "false",
    LANDO_ROUTER_HTTP_PORT: "8080",
    LANDO_CONFIG__ROUTER__HTTPS_PORT: "8443",
    LANDO_CONFIG__ROUTER__HTTPS_PORT__EXTRA: "true",
  });
  expect(overlay.tree).toEqual({});
  expect(overlay.rejected).toMatchObject([
    {
      path: ["router"],
      reason: "env-conflict",
      variable: "LANDO_CONFIG__ROUTER",
      related: [
        { variable: "LANDO_ROUTER_HTTP_PORT" },
        { variable: "LANDO_CONFIG__ROUTER__HTTPS_PORT" },
        { variable: "LANDO_CONFIG__ROUTER__HTTPS_PORT__EXTRA" },
      ],
    },
  ]);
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
      LANDO_CONFIG__DEFAULT_PROVIDER: "podman",
    });
    expect(overlay).not.toHaveProperty("hostEvents");
    expect(overlay.defaultProvider).toBe("podman");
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

describe("whole-value and Landofile-only keys", () => {
  test.each([
    {
      variable: "LANDO_CONFIG__COMMAND_ALIASES__CUSTOM__HI",
      path: ["commandAliases", "custom", "hi"],
      whole: "LANDO_CONFIG__COMMAND_ALIASES__CUSTOM",
    },
    {
      variable: "LANDO_CONFIG__COMMAND_ALIASES__EXCLUDES__0",
      path: ["commandAliases", "excludes", "0"],
      whole: "LANDO_CONFIG__COMMAND_ALIASES__EXCLUDES",
    },
    {
      variable: "LANDO_CONFIG__SERVICE_DEFAULTS__ENVIRONMENT__TEAM",
      path: ["serviceDefaults", "environment", "team"],
      whole: "LANDO_SERVICE_DEFAULTS_ENVIRONMENT",
    },
    {
      variable: "LANDO_CONFIG__SERVICE_DEFAULTS__LABELS__TEAM",
      path: ["serviceDefaults", "labels", "team"],
      whole: "LANDO_SERVICE_DEFAULTS_LABELS",
    },
    {
      variable: "LANDO_CONFIG__REGISTRY_MIRRORS__QUAY",
      path: ["registryMirrors", "quay"],
      whole: "LANDO_CONFIG__REGISTRY_MIRRORS",
    },
    {
      variable: "LANDO_CONFIG__SERVICE_DEFAULTS__ENV_FILE",
      path: ["serviceDefaults", "env_file"],
      whole: "the app's Landofile",
    },
  ])("refuses $variable and names where to set it instead", ({ variable, path, whole }) => {
    // When
    const overlay = envOverlayWithVariables({ [variable]: "platform" });
    // Then the value never reaches the tree, and the refusal names the variable and its fix
    expect(overlay.tree).toEqual({});
    expect(overlay.rejected).toEqual([
      expect.objectContaining({ variable, path, suggestion: expect.stringContaining(whole) }),
    ]);
  });

  test("accepts each whole-value key as one JSON value", () => {
    // When
    const overlay = envOverlayWithVariables({
      LANDO_CONFIG__COMMAND_ALIASES__CUSTOM: '{"v4":"meta:version"}',
      LANDO_CONFIG__COMMAND_ALIASES__EXCLUDES: '["list"]',
      LANDO_SERVICE_DEFAULTS_ENVIRONMENT: '{"TEAM":"platform"}',
      LANDO_CONFIG__SERVICE_DEFAULTS__LABELS: '{"team":"platform"}',
      LANDO_CONFIG__REGISTRY_MIRRORS: '{"docker.io":["mirror.gcr.io"]}',
    });
    // Then
    expect(overlay.tree).toEqual({
      registryMirrors: { "docker.io": ["mirror.gcr.io"] },
      commandAliases: { custom: { v4: "meta:version" }, excludes: ["list"] },
      serviceDefaults: { environment: { TEAM: "platform" }, labels: { team: "platform" } },
    });
    expect(overlay.rejected).toEqual([]);
  });
});
