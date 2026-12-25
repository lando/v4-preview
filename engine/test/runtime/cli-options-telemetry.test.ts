import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireColdConfig } from "@lando/paths";
import {
  cliRuntimeOptions,
  disablePluginsFromSources,
  resolveCliTelemetryState,
} from "../../src/runtime/cli-options.ts";
import { normalizePluginPolicy } from "../../src/runtime/runtime-options.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const confRootWith = (body = "telemetry:\n  enabled: false\n"): string => {
  const root = mkdtempSync(join(tmpdir(), "lando-telemetry-conf-"));
  roots.push(root);
  writeFileSync(join(root, "config.yml"), body);
  return root;
};

test.each([
  { LANDO_CONFIG__TELEMETRY__ENABLED: "false", LANDO_CONFIG__TELEMETRY____ENABLED: "true" },
  { LANDO_CONFIG__TELEMETRY: '{"enabled":true}', LANDO_CONFIG__telemetry: '{"enabled":false}' },
])("ambiguous telemetry settings never fall through to the enabled default", (env) => {
  expect(resolveCliTelemetryState(undefined, env)).toEqual({ enabled: false, source: "env" });
});

test("a config.yml opt-out is honored when the conf root is unambiguous", () => {
  const root = confRootWith();
  expect(resolveCliTelemetryState(undefined, { LANDO_USER_CONF_ROOT: root })).toEqual({
    enabled: false,
    source: "config",
  });
});

test("a runtime's host telemetry opt-out wins over the invoking CLI's config", () => {
  const env = { LANDO_USER_CONF_ROOT: confRootWith("telemetry:\n  enabled: true\n") };
  const { coldConfig } = acquireColdConfig({ env });
  expect(
    cliRuntimeOptions({ bootstrap: "minimal", config: { telemetry: { enabled: false } } }, env, coldConfig)
      .telemetry,
  ).toBe(false);
});

test("conflicting conf-root variables that hide config.yml keep telemetry off", () => {
  const root = confRootWith();
  const env = { LANDO_CONFIG__USER_CONF_ROOT: root, LANDO_CONFIG__user_conf_root: `${root}-other` };
  expect(resolveCliTelemetryState(undefined, env).enabled).toBe(false);
});

test("an unreadable config.yml keeps telemetry off", () => {
  const root = confRootWith("telemetry:\n  enabled: True\n");
  expect(resolveCliTelemetryState(undefined, { LANDO_USER_CONF_ROOT: root }).enabled).toBe(false);
});

test("an explicit telemetry env setting wins over unreadable config", () => {
  const root = confRootWith("telemetry: [\n");
  expect(
    resolveCliTelemetryState(undefined, {
      LANDO_USER_CONF_ROOT: root,
      LANDO_CONFIG__TELEMETRY__ENABLED: "true",
    }),
  ).toEqual({ enabled: true, source: "env" });
});

test.each(['telemetry:\n  enabled: "on"\n', "telemetry: 42\n"])(
  "invalid telemetry values keep telemetry off: %s",
  (body) => {
    const root = confRootWith(body);
    expect(resolveCliTelemetryState(undefined, { LANDO_USER_CONF_ROOT: root })).toEqual({
      enabled: false,
      source: "config",
    });
  },
);

test("disablePlugins in config.yml is read cold and merged into the plugin policy", () => {
  const root = confRootWith('disablePlugins:\n  - "@lando/service-lando"\n  - example\n');
  const disables = disablePluginsFromSources({ env: { LANDO_USER_CONF_ROOT: root } });
  expect(disables).toEqual(["@lando/service-lando", "example"]);
  const policy = normalizePluginPolicy({ policy: "discovery", disable: ["host-disabled"] }, disables);
  expect(policy.discovery.disable).toEqual(["@lando/service-lando", "example", "host-disabled"]);
});

test("a malformed disablePlugins disables nothing cold; full config decode reports it", () => {
  const root = confRootWith("disablePlugins: not-a-list\n");
  expect(disablePluginsFromSources({ env: { LANDO_USER_CONF_ROOT: root } })).toEqual([]);
  const mixed = confRootWith("disablePlugins:\n  - example\n  - 42\n");
  expect(disablePluginsFromSources({ env: { LANDO_USER_CONF_ROOT: mixed } })).toEqual(["example"]);
});
