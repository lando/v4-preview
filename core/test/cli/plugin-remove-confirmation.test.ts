import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { ConfigService, PluginTrustStore } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { pluginRemoveSpec } from "../../src/cli/command-specs/meta-plugin";

const name = "@acme/plugin-demo";
let dataRoot: string;

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "lando-plugin-remove-confirm-"));
});
afterEach(() => rm(dataRoot, { recursive: true, force: true }));

const registryFile = () => join(dataRoot, "plugins", "registry.json");
const versionDir = (version: string) => join(dataRoot, "plugins", name, version);

/** Puts the plugin's files on disk, recorded with `record` unless it is null. */
const install = async (record: Readonly<Record<string, unknown>> | null = {}, version = "1.2.3") => {
  const linked = record?.source === "linked";
  const path = linked ? dirname(versionDir(version)) : versionDir(version);
  if (linked) {
    const checkout = join(dataRoot, "checkout");
    await mkdir(checkout);
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(join(checkout, "package.json"), JSON.stringify({ name, version }));
    await symlink(checkout, path, process.platform === "win32" ? "junction" : "dir");
  } else {
    await mkdir(path, { recursive: true });
    await Bun.write(join(path, "package.json"), JSON.stringify({ name, version }));
  }
  if (record !== null)
    await Bun.write(registryFile(), JSON.stringify({ [name]: { name, version, path, ...record } }));
};

const remove = async (
  flags: Readonly<Record<string, unknown>>,
  answer: "accepted" | "declined" | "unavailable" = "unavailable",
  options: { readonly trusted?: boolean; readonly whileAsking?: () => Promise<void> } = {},
) => {
  const trust = makePluginTrustStore(join(dataRoot, "plugin-trust.yml"));
  if (options.trusted === true) await Effect.runPromise(trust.trustPlugin(name));
  const asked: string[] = [];
  const result = await Effect.runPromise(
    (pluginRemoveSpec.run({ args: { name }, flags }) as Effect.Effect<unknown, unknown>).pipe(
      Effect.provideService(ConfirmationPrompt, {
        canPresent: answer !== "unavailable",
        confirm: ({ message }) =>
          Effect.promise(async () => {
            asked.push(message);
            await options.whileAsking?.();
            return answer;
          }),
      }),
      Effect.result,
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(PluginTrustStore, trust),
          Layer.succeed(
            ConfigService,
            ConfigService.of({
              get: (key: string) => Effect.succeed(key === "userDataRoot" ? dataRoot : undefined),
              getEffective: () => Effect.succeed({}),
            } as never),
          ),
        ),
      ),
    ),
  );
  return {
    result,
    asked,
    installed: await Bun.file(join(versionDir("1.2.3"), "package.json")).exists(),
    trusted: await Effect.runPromise(trust.isPluginTrusted(name)),
  };
};

test.each(["declined", "unavailable"] as const)(
  "plugin:remove keeps the plugin, its record, and its trust when the question is %s",
  async (answer) => {
    await install();
    const before = await Bun.file(registryFile()).text();

    const outcome = await remove({ "revoke-trust": true }, answer, { trusted: true });

    expect(outcome.result).toMatchObject({
      failure: {
        _tag: "CommandConfirmationError",
        commandId: "meta:plugin:remove",
        flag: "yes",
        reason: answer === "declined" ? "declined" : "non-interactive",
      },
    });
    expect(outcome).toMatchObject({ installed: true, trusted: true });
    expect(await Bun.file(registryFile()).text()).toBe(before);
  },
);

test("plugin:remove removes the plugin once approved", async () => {
  await install();

  const { result, asked, installed } = await remove({}, "accepted");

  expect(result).toMatchObject({ success: { pluginName: name, removed: true } });
  expect(asked).toHaveLength(1);
  expect(installed).toBe(false);
});

test("plugin:remove --yes removes without asking", async () => {
  await install();

  const { result, asked } = await remove({ yes: true });

  expect(result).toMatchObject({ success: { removed: true } });
  expect(asked).toEqual([]);
});

test("plugin:remove asks nothing when only a leftover trust grant is revoked", async () => {
  await mkdir(join(dataRoot, "plugins"));

  const { result, asked, trusted } = await remove({ "revoke-trust": true }, "unavailable", { trusted: true });

  expect(result).toMatchObject({ success: { removed: false, trustStatus: "revoked" } });
  expect({ asked, trusted }).toEqual({ asked: [], trusted: false });
});

test.each([
  {
    source: "npm",
    record: {},
    says: ["1.2.3", "from npm", "files are deleted", `lando plugin:add ${name}@1.2.3`],
  },
  {
    source: "git",
    record: {
      git: {
        spec: "github:acme/plugin-demo",
        commit: "0123456789abcdef0123456789abcdef01234567",
      },
    },
    says: ["github:acme/plugin-demo at 0123456", "lando plugin:add github:acme/plugin-demo"],
  },
  {
    source: "a linked checkout",
    record: { source: "linked", linkedPath: "/work/plugin-demo" },
    says: [
      "linked from /work/plugin-demo",
      "files there are kept",
      "lando meta:plugin:link /work/plugin-demo",
    ],
  },
  { source: "an unrecorded copy", record: null, says: ["no install record"] },
])("plugin:remove says what is lost and how to restore it for $source", async ({ record, says }) => {
  await install(record);

  const { asked } = await remove({}, "declined");

  for (const text of [name, ...says]) expect(asked[0]).toContain(text);
});

test.each([
  { flags: {}, trusted: true, says: "trust grant is kept" },
  { flags: { "revoke-trust": true }, trusted: true, says: "trust grant is revoked" },
])("plugin:remove says the $says", async ({ flags, trusted, says }) => {
  await install();

  expect((await remove(flags, "declined", { trusted })).asked[0]).toContain(says);
});

test("plugin:remove leaves a plugin that changed while it was asking", async () => {
  await install();

  const { result, installed } = await remove({}, "accepted", { whileAsking: () => install({}, "2.0.0") });

  expect(result).toMatchObject({ failure: { _tag: "PluginOperationError", reason: "manifest-changed" } });
  expect(installed).toBe(true);
});
