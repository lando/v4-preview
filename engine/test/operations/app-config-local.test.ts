import { afterEach, beforeEach, expect, expectTypeOf, test } from "bun:test";
import { mkdtemp, readlink, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, type StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import {
  type appConfigEdit,
  appConfigSet,
  appConfigUnset,
  type appConfigValidate,
} from "../../src/operations/app-config-write.ts";
import { RecipeOptionCheck } from "../../src/services/recipe-option-check.ts";
import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";

test("only set and unset accept options carrying a local target", () => {
  const options = { cwd: ".", local: true };
  expectTypeOf(options).toExtend<Parameters<typeof appConfigSet>[0]>();
  expectTypeOf(options).toExtend<Parameters<typeof appConfigUnset>[0]>();
  expectTypeOf(options).not.toExtend<Parameters<typeof appConfigEdit>[0]>();
  expectTypeOf(options).not.toExtend<Parameters<typeof appConfigValidate>[0]>();
});

let root = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-config-local-")));
  await Bun.write(join(root, ".lando.yml"), "name: canonical\n");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const localFile = () => join(root, ".lando.local.yml");
const set = (key: string, value: string) => appConfigSet({ cwd: root, local: true, key, value });
const unset = (key: string) => appConfigUnset({ cwd: root, local: true, key });
const run = <A, E>(write: Effect.Effect<A, E, StateStore | PathsService | PrivateFileAccessService>) =>
  Effect.runPromise(
    write.pipe(
      Effect.provide(makeTestStateStore().layer),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );

test("set writes only the local YAML layer and preserves its comments", async () => {
  await Bun.write(localFile(), "# machine-specific\nname: old # keep\n");
  await expect(run(set("name", "new"))).resolves.toMatchObject({ filePath: localFile(), changed: true });
  expect(await Bun.file(localFile()).text()).toBe("# machine-specific\nname: new # keep\n");
  expect(await Bun.file(join(root, ".lando.yml")).text()).toBe("name: canonical\n");
});

test("unset does not remove an inherited key or create a missing local file", async () => {
  await expect(run(unset("name"))).resolves.toMatchObject({ filePath: localFile(), changed: false });
  expect(await Bun.file(localFile()).exists()).toBe(false);
  expect(await Bun.file(join(root, ".lando.yml")).text()).toBe("name: canonical\n");
});

test.each([
  {
    scenario: "an invalid user override takes precedence",
    userInit: "wrong",
    candidate: { value: "false", type: "boolean" },
    layer: "user",
  },
  {
    scenario: "a valid user override masks an invalid candidate",
    userInit: "true",
    candidate: { value: "wrong" },
    layer: "local",
  },
] as const)("set refuses to create a local file when $scenario", async ({ userInit, candidate, layer }) => {
  await Bun.write(
    join(root, ".lando.yml"),
    "name: fullstack\nservices:\n  web:\n    type: node:22\n    init: true\n",
  );
  await Bun.write(join(root, ".lando.user.yml"), `services:\n  web:\n    init: ${userInit}\n`);

  const write = appConfigSet({ cwd: root, local: true, key: "services.web.init", ...candidate });
  await expect(run(write)).rejects.toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: expect.arrayContaining([
      expect.objectContaining({
        path: ["services", "web", "init"],
        source: expect.objectContaining({ layer }),
      }),
    ]),
  });
  expect(await Bun.file(localFile()).exists()).toBe(false);
});

test("an approved canonical TypeScript source does not prevent a local YAML write", async () => {
  await rm(join(root, ".lando.yml"));
  await Bun.write(join(root, ".lando.ts"), 'export default { name: "canonical" };\n');
  await expect(
    run(set("name", "local").pipe(Effect.provide(approvedTypeScriptFixture(root)))),
  ).resolves.toMatchObject({
    filePath: localFile(),
    changed: true,
  });
  expect(Bun.YAML.parse(await Bun.file(localFile()).text())).toEqual({ name: "local" });
});

test("a local TypeScript file cannot be shadowed by creating a YAML layer", async () => {
  await Bun.write(join(root, ".lando.local.ts"), 'export default { name: "local" };\n');
  await expect(run(set("name", "physical"))).rejects.toMatchObject({ _tag: "NotImplementedError" });
  expect(await Bun.file(localFile()).exists()).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "a dangling local YAML symlink is refused without creating its referent",
  async () => {
    await symlink("missing.yml", localFile());
    await expect(run(set("name", "physical"))).rejects.toMatchObject({ _tag: "NotImplementedError" });
    expect(await readlink(localFile())).toBe("missing.yml");
    expect(await Bun.file(join(root, "missing.yml")).exists()).toBe(false);
  },
);

test("set refuses a local template before recipe inspection evaluates another layer", async () => {
  await rm(join(root, ".lando.yml"));
  await Bun.write(join(root, ".lando.ts"), 'export default { name: "canonical" };\n');
  const template = "template: custom\nname: local\n";
  await Bun.write(localFile(), template);
  const write = set("recipe.options.example", "value").pipe(
    Effect.provideService(RecipeOptionCheck, { check: () => Effect.succeed(undefined) }),
  );
  await expect(run(write)).rejects.toMatchObject({
    _tag: "NotImplementedError",
    remediation: expect.stringContaining(localFile()),
  });
  expect(await Bun.file(localFile()).text()).toBe(template);
});

test("a suggested alias-definition set targets the local file", async () => {
  await Bun.write(join(root, ".lando.yml"), "name: canonical\nservices:\n  app:\n    image: alpine\n");
  const text = "services:\n  app:\n    environment:\n      A: &value old\n      B: *value\n";
  await Bun.write(localFile(), text);
  await expect(run(set("services.app.environment.B", "new"))).rejects.toMatchObject({
    _tag: "LandofileWriteValidationError",
    file: localFile(),
    issues: [
      expect.objectContaining({
        reason: "anchor-or-alias",
        suggestion: expect.stringContaining("lando app:config set --local 'services.app.environment.A'"),
      }),
    ],
  });
  expect(await Bun.file(localFile()).text()).toBe(text);
});

test("invalid candidate validation still checks the reserved name of the replacement layer", async () => {
  await Bun.write(localFile(), "name: local\nbadKey: true\n");
  await expect(run(set("name", "global"))).rejects.toMatchObject({
    _tag: "LandofileWriteValidationError",
    file: localFile(),
    issues: expect.arrayContaining([expect.objectContaining({ path: ["name"] })]),
  });
  expect(await Bun.file(localFile()).text()).toBe("name: local\nbadKey: true\n");
});
