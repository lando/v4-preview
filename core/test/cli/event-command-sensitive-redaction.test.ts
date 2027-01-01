import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commandModule, createPluginInputsFixture } from "./fixtures/plugin-inputs-fixture.ts";

let f: Awaited<ReturnType<typeof createPluginInputsFixture>>;
beforeEach(async () => {
  f = await createPluginInputsFixture();
});
afterEach(() => f.cleanup());

const CANARY = "zanzibar-quokka";
const VISIBLE = "hello-visible-note";

const installNotify = async () => {
  await f.install(
    "user",
    "@example/notify",
    [{ id: "notify:send" }],
    commandModule({
      "notify:send": `
    flags: {
      pin: { type: "string", sensitive: true },
      note: { type: "string" },
      apiToken: { type: "string" },
    },
    args: { destination: { type: "string", sensitive: true } },`,
    }),
  );
  await writeFile(
    join(f.app, ".lando.yml"),
    [
      "name: plugin-inputs",
      "services:",
      "  web:",
      "    type: nginx",
      "events:",
      "  pre-start:",
      "    - lando: notify:send",
      "      flags:",
      `        pin: ${CANARY}`,
      `        note: ${VISIBLE}`,
      "        apiToken: secret-named-canary",
      "      args:",
      "        destination: arg-canary-value",
      "",
    ].join("\n"),
  );
};

test("app:config masks values given to sensitive plugin inputs from the recorded declaration", async () => {
  await installNotify();
  // Record what notify:send accepts, as a help view does, without app:config loading the module.
  await f.invoke(["notify:send", "--help"]);
  for (const source of ["resolved", "raw", "merged"] as const) {
    const { code, stdout, stderr } = await f.invoke(["app:config", `--source=${source}`, "--format=json"]);
    const output = stdout === "" ? stderr : stdout;
    expect(code, output).toBe(0);
    expect(output).not.toContain(CANARY);
    expect(output).not.toContain("arg-canary-value");
    expect(output).not.toContain("secret-named-canary");
    expect(output).toContain("[redacted]");
    expect(output).toContain(VISIBLE);
  }
});

test("app:config get on the event step masks the sensitive value", async () => {
  await installNotify();
  await f.invoke(["notify:send", "--help"]);
  const { code, stdout, stderr } = await f.invoke(["app:config", "get", "events.pre-start", "--format=json"]);
  const output = stdout === "" ? stderr : stdout;
  expect(code, output).toBe(0);
  expect(output).not.toContain(CANARY);
  expect(output).toContain(VISIBLE);
});

test("meta:config and app:config mask sensitive values in global hostEvents steps", async () => {
  await installNotify();
  await f.invoke(["notify:send", "--help"]);
  await mkdir(join(f.root, "conf"), { recursive: true });
  await writeFile(
    join(f.root, "conf", "config.yml"),
    [
      "serviceDefaults:",
      "  environment:",
      "    API_TOKEN: secret-named-canary",
      "hostEvents:",
      "  post-start:",
      "    - lando: notify:send",
      "      flags:",
      "        pin: host-event-canary",
      `        note: ${VISIBLE}`,
      "",
    ].join("\n"),
  );
  for (const argv of [
    ["config", "--source=raw", "--format=json"],
    ["config", "get", "hostEvents", "--source=raw", "--format=json"],
    // A get masks secret-named fields in the selected value and the host-event
    // value alike; neither set displaces the other.
    ["config", "get", "serviceDefaults", "--source=raw", "--format=json"],
    ["config", "get", "serviceDefaults.environment.API_TOKEN", "--source=raw", "--format=json"],
  ]) {
    const { code, stdout, stderr } = await f.invoke(argv);
    const output = stdout === "" ? stderr : stdout;
    expect(code, output).toBe(0);
    expect(output).not.toContain("host-event-canary");
    expect(output).not.toContain("secret-named-canary");
  }
  // The resolved app view refuses the invalid host step, and its error must not echo the value.
  const app = await f.invoke(["app:config", "--format=json"]);
  expect(app.stdout + app.stderr).not.toContain("host-event-canary");
  const raw = await f.invoke(["config", "--source=raw", "--format=json"]);
  expect(raw.stdout).toContain("[redacted]");
  expect(raw.stdout).toContain(VISIBLE);
});
