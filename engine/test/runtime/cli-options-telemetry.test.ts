import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCliTelemetryState } from "../../src/runtime/cli-options.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const confRootWithOptOut = (body = "telemetry:\n  enabled: false\n"): string => {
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
  const root = confRootWithOptOut();
  expect(resolveCliTelemetryState(undefined, { LANDO_USER_CONF_ROOT: root })).toEqual({
    enabled: false,
    source: "config",
  });
});

test("conflicting conf-root variables that hide config.yml keep telemetry off", () => {
  const root = confRootWithOptOut();
  const env = { LANDO_CONFIG__USER_CONF_ROOT: root, LANDO_CONFIG__user_conf_root: `${root}-other` };
  expect(resolveCliTelemetryState(undefined, env).enabled).toBe(false);
});

test("an unreadable config.yml keeps telemetry off", () => {
  const root = confRootWithOptOut("telemetry:\n  enabled: True\n");
  expect(resolveCliTelemetryState(undefined, { LANDO_USER_CONF_ROOT: root }).enabled).toBe(false);
});
