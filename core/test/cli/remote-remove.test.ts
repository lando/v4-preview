import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { remoteRemoveSpec } from "../../src/cli/command-specs/app-remote";
import { CliInvocation } from "../../src/runtime/invocation-context";
import * as TestLandofile from "../_support/landofile-layer.ts";

const removeRemote = async (
  input: { readonly args?: Record<string, unknown>; readonly flags?: Record<string, unknown> },
  landofile = "name: remotes\nremotes:\n  prod:\n    source: ssh\n  default:\n    source: ssh\n",
) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-remote-remove-")));
  const file = join(dir, ".lando.yml");
  const previous = process.cwd();
  try {
    await Bun.write(file, landofile);
    process.chdir(dir);
    const result = await Effect.runPromise(
      (remoteRemoveSpec.run({ args: {}, flags: {}, ...input }) as Effect.Effect<unknown, unknown>).pipe(
        Effect.provideService(CliInvocation, { cwd: dir, env: {}, argv: [] } as never),
        Effect.result,
        Effect.provide(Layer.merge(TestLandofile.layer, TestLandofile.appConfigWriteTestLayer(dir))),
      ) as Effect.Effect<unknown>,
    );
    return { result, landofile: await Bun.file(file).text() };
  } finally {
    process.chdir(previous);
    await rm(dir, { recursive: true, force: true });
  }
};

test.each([{}, { args: { name: " " } }, { flags: { remote: "" } }])(
  "app:remote:remove without a usable name removes nothing and lists the remotes: %j",
  async (input) => {
    const { result, landofile } = await removeRemote(input);

    expect(result).toMatchObject({
      failure: {
        _tag: "CommandInputValidationError",
        target: "app:remote:remove",
        field: "name",
        message: expect.stringContaining("default, prod"),
      },
    });
    expect(landofile).toContain("default:");
    expect(landofile).toContain("prod:");
  },
);

test("app:remote:remove without a name still reports the missing name when no remotes exist", async () => {
  const { result } = await removeRemote({}, "name: remotes\n");

  expect(result).toMatchObject({
    failure: { _tag: "CommandInputValidationError", reason: "required", field: "name" },
  });
});

test.each([{ args: { name: "prod" } }, { flags: { remote: "prod" } }])(
  "app:remote:remove removes only the named remote: %j",
  async (input) => {
    const { result, landofile } = await removeRemote(input);

    expect(result).toMatchObject({ _tag: "Success" });
    expect(landofile).toContain("default:");
    expect(landofile).not.toContain("prod:");
  },
);
