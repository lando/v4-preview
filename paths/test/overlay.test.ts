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

describe("commandAliases whole-value setters", () => {
  test.each([
    ["LANDO_CONFIG__COMMAND_ALIASES__CUSTOM__HI", "meta:version", ["commandAliases", "custom", "hi"]],
    ["LANDO_CONFIG__COMMAND_ALIASES__DISABLED__0", "version", ["commandAliases", "disabled", "0"]],
  ])("refuses the per-entry variable %s", (variable, value, path) => {
    // When
    const overlay = envOverlayWithVariables({ [variable]: value });
    // Then the entry never reaches the tree, and the refusal names the variable
    expect(overlay.tree).toEqual({});
    expect(overlay.rejected).toEqual([expect.objectContaining({ variable, path })]);
  });

  test("accepts the whole custom map and disabled list", () => {
    // When
    const overlay = envOverlayWithVariables({
      LANDO_CONFIG__COMMAND_ALIASES__CUSTOM: '{"v4":"meta:version"}',
      LANDO_CONFIG__COMMAND_ALIASES__DISABLED: '["list"]',
    });
    // Then
    expect(overlay.tree).toEqual({ commandAliases: { custom: { v4: "meta:version" }, disabled: ["list"] } });
    expect(overlay.rejected).toEqual([]);
  });
});
