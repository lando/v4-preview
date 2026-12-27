import { expect, test } from "bun:test";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Effect, Layer } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input.ts";
import { appTrustSpec } from "../../src/cli/command-specs/app-trust.ts";
import { runCli } from "../../src/cli/run.ts";

const auditFixture = async () => {
  const root = await realpath(makeProcessTestDir("lando-trust-audit-"));
  const env = {
    DO_NOT_TRACK: "1",
    LANDO_CONFIG__TELEMETRY__ENABLED: "0",
    HOME: root,
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
  };
  const run = async (cwd: string, code: number, ...args: string[]) => {
    const io = createBufferedRendererIO();
    let status = 0;
    await runCli({
      argv: [...args, "--format=json"],
      rootUrl: "",
      context: {
        cwd,
        env,
        io,
        setExitCode: (c) => {
          status = c;
        },
      },
    });
    expect(status, io.stdout() + io.stderr()).toBe(code);
    return JSON.parse(io.stdout());
  };
  return { root, env, run };
};

test("trust list audits saved project roots outside a project and revoke removes only the current root", async () => {
  const { root, env, run } = await auditFixture();
  const list = async (cwd = root) => (await run(cwd, 0, "app:trust", "list")).result;
  expect(await list()).toEqual({ action: "list", roots: [] });
  const a = join(root, "a");
  const b = join(root, "b");
  for (const folder of [b, a]) {
    await Bun.write(
      join(folder, ".lando.yml"),
      "name: audit\ntooling:\n  first:\n    service: ':host'\n    cmd: echo first\n  second:\n    service: ':host'\n    cmd: echo second\n",
    );
    expect((await run(folder, 0, "app:trust")).result.action).toBe("approved");
  }
  const file = join(env.LANDO_USER_CONF_ROOT, "host-approvals.json");
  const before = await readFile(file, "utf8");
  expect(await list()).toEqual({ action: "list", roots: [a, b] });
  await Bun.write(join(a, ".lando.ts"), 'throw new Error("must not evaluate to audit");');
  expect(await list(a)).toEqual({ action: "list", roots: [a, b] });
  for (const args of [["list", "--revoke"], ["ls"], ["list", "extra"]]) {
    await run(a, 2, "app:trust", ...args);
  }
  expect(await readFile(file, "utf8")).toBe(before);
  expect((await run(a, 0, "app:trust", "revoke")).result.action).toBe("revoked");
  expect(await list()).toEqual({ action: "list", roots: [b] });
  await run(b, 0, "app:trust", "--revoke");
  expect(await list()).toEqual({ action: "list", roots: [] });
  expect((await run(root, 0, "templates:trust", "list")).result).toEqual({ receipts: [] });
  expect((await run(root, 0, "plugin:trust", "list")).result.kind).toBe("list");
  for (const args of [
    ["list", "--revoke-all"],
    ["revoke"],
    ["list", "deadbeef"],
    ["revoke", "deadbeef", "--revoke-all"],
    ["unknown"],
  ]) {
    await run(root, 2, "templates:trust", ...args);
  }
}, 60000);

test("embedded calls cannot list project roots", async () => {
  const { hostIo: _cli, ...embedded } = compiledCommandInputFromArgv("app:trust", ["list"]);
  const result = await Effect.runPromise(
    appTrustSpec.run(embedded).pipe(Effect.provide(Layer.empty as Layer.Layer<unknown>), Effect.result),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandInputValidationError", field: "action" },
  });
});

test("receipt errors identify the supplied argument or flag and leave approvals unchanged", async () => {
  const { root, env, run } = await auditFixture();
  const file = join(env.LANDO_USER_CONF_ROOT, "template-consents.json");
  const data = ["1", "2"].map((digit) => ({
    id: `deadbeef${digit.repeat(56)}`,
    kind: "files-only-source",
    provenance: "git",
    locator: `https://example.invalid/${digit}`,
    revision: digit.repeat(40),
    runnableDigest: digit.repeat(64),
    sourceFilesDigest: digit.repeat(64),
    mode: "new",
  }));
  const before = JSON.stringify({ version: 2, writtenBy: "0.0.0", data });
  await Bun.write(file, before);
  for (const [verb, kind, field] of [
    ["revoke", "arg", "receipt"],
    ["--revoke", "flag", "revoke"],
  ] as const) {
    for (const [selector, reason] of [
      ["bad", "invalid"],
      ["deadbeef", "ambiguous"],
    ] as const) {
      const { error } = await run(root, 2, "templates:trust", verb, selector);
      expect(error).toMatchObject({ _tag: "CommandInputValidationError", kind, field, reason });
    }
  }
  const { error } = await run(root, 2, "templates:trust", "revoke", "cafebabe");
  expect(error).toMatchObject({
    _tag: "CommandInputValidationError",
    kind: "arg",
    field: "receipt",
    reason: "unknown",
  });
  expect((await run(root, 0, "templates:trust", "--revoke", "cafebabe")).result.revoked).toBe(false);
  expect(await readFile(file, "utf8")).toBe(before);
}, 60000);
