import { describe, expect, test } from "bun:test";

import { envOverlay, envOverlayWithVariables } from "../src/overlay.ts";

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

describe("whole-value and Landofile-only keys", () => {
  test.each([
    {
      variable: "LANDO_CONFIG__COMMAND_ALIASES__CUSTOM__HI",
      path: ["commandAliases", "custom", "hi"],
      whole: "LANDO_CONFIG__COMMAND_ALIASES__CUSTOM",
    },
    {
      variable: "LANDO_CONFIG__COMMAND_ALIASES__DISABLED__0",
      path: ["commandAliases", "disabled", "0"],
      whole: "LANDO_CONFIG__COMMAND_ALIASES__DISABLED",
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
      LANDO_CONFIG__COMMAND_ALIASES__DISABLED: '["list"]',
      LANDO_SERVICE_DEFAULTS_ENVIRONMENT: '{"TEAM":"platform"}',
      LANDO_CONFIG__SERVICE_DEFAULTS__LABELS: '{"team":"platform"}',
    });
    // Then
    expect(overlay.tree).toEqual({
      commandAliases: { custom: { v4: "meta:version" }, disabled: ["list"] },
      serviceDefaults: { environment: { TEAM: "platform" }, labels: { team: "platform" } },
    });
    expect(overlay.rejected).toEqual([]);
  });
});
