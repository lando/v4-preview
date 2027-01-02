import { afterEach, beforeEach, expect, expectTypeOf, test } from "bun:test";
import { ok } from "node:assert/strict";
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
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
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

test("a missing include from a file-sourced value does not disclose its path", async () => {
  const result = await run(
    Effect.result(
      appConfigSet({
        cwd: root,
        local: true,
        key: "includes",
        value: "[./quiet-canary.yml]",
        type: "yaml",
        redactValue: true,
      }),
    ),
  );
  expect(result._tag).toBe("Failure");
  expect(JSON.stringify(result)).not.toContain("quiet-canary");
  expect(await Bun.file(localFile()).exists()).toBe(false);
});

test.each([
  { mode: "dry run", dryRun: true, redactValue: true, fields: "", paths: ["x-base", "x-copy"] },
  {
    mode: "write",
    dryRun: false,
    redactValue: true,
    fields: "  canaryfield: old\n",
    paths: ["x-base", "x-copy"],
  },
  {
    mode: "no-op",
    dryRun: false,
    redactValue: true,
    fields: "  canaryfield: innocent\n  secondcanary: true\n",
    paths: [],
  },
  {
    mode: "positional",
    dryRun: true,
    redactValue: false,
    fields: "",
    paths: ["x-base", "x-copy"],
  },
] as const)(
  "a $mode reports propagated paths at the permitted detail",
  async ({ dryRun, redactValue, fields, paths }) => {
    const canonical = Bun.file(join(root, ".lando.yml"));
    const source = `name: canonical\nx-base: &base\n  keep: one\n${fields}x-copy:\n  <<: *base\n  extra: two\n`;
    await Bun.write(canonical, source);
    const result = await run(
      appConfigSet({
        cwd: root,
        key: "x-base",
        value: "{keep: one, canaryfield: innocent, secondcanary: true}",
        type: "yaml",
        redactValue,
        dryRun,
      }),
    );
    expect(result).toMatchObject({ changed: paths.length !== 0, affectedPaths: paths });
    expect(result).not.toHaveProperty("value");
    if (dryRun || paths.length === 0) expect(await canonical.text()).toBe(source);
    else expect(Bun.YAML.parse(await canonical.text())).toHaveProperty("x-base.canaryfield", "innocent");
  },
);

test("a file-sourced set omits merge impacts with no safe ancestor", async () => {
  const canonical = Bun.file(join(root, ".lando.yml"));
  await Bun.write(canonical, "name: canonical\nx-base: &base\n  x-keep: one\n<<: *base\n");
  const result = await run(
    appConfigSet({
      cwd: root,
      key: "x-base",
      value: "{x-keep: one, x-canaryfield: innocent}",
      type: "yaml",
      redactValue: true,
      dryRun: true,
    }),
  );
  expect(result).toMatchObject({ changed: true, affectedPaths: ["x-base"] });
});

test("a file-sourced write keeps merge-key guidance when the change propagates", async () => {
  const canonical = Bun.file(join(root, ".lando.yml"));
  const source = "name: canonical\nx-base: &base\n  keep: old\nx-copy:\n  <<: *base\n  other: two\n";
  await Bun.write(canonical, source);
  const options = {
    cwd: root,
    key: "x-base",
    type: "json",
    value: '{"keep":"old","<<":"policycanary"}',
  } as const;
  const positional = await run(Effect.result(appConfigSet(options)));
  const result = await run(Effect.result(appConfigSet({ ...options, redactValue: true })));

  ok(positional._tag === "Failure" && positional.failure._tag === "LandofileWriteValidationError");
  expect(positional.failure).toMatchObject({
    issues: [{ reason: "tag-or-merge-key", path: ["x-copy", "<<"] }],
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      issues: [
        {
          reason: "tag-or-merge-key",
          path: ["x-base"],
          message: positional.failure.issues[0]?.message,
        },
      ],
      remediation: positional.failure.remediation,
    },
  });
  expect(JSON.stringify(result)).not.toContain("policycanary");
  expect(await canonical.text()).toBe(source);
});

test.each([
  { mode: "file-sourced", redactValue: true, sibling: false, tag: "LandofileLoadError" },
  { mode: "file-sourced with a sibling error", redactValue: true, sibling: true, tag: "LandofileLoadError" },
  { mode: "positional", redactValue: false, sibling: false, tag: "LandofileIncludeError" },
] as const)(
  "a $mode schema refusal reports baseline failures safely",
  async ({ redactValue, sibling, tag }) => {
    const canonical = Bun.file(join(root, ".lando.yml"));
    const source = "name: canonical\nincludes: [./quiet-canary.yml]\n";
    await Bun.write(canonical, source);
    if (sibling) await Bun.write(localFile(), "services: [oops\n");
    const result = await run(
      Effect.result(
        appConfigSet({
          cwd: root,
          key: "includes",
          value: "[./quiet-canary.yml, 42]",
          type: "yaml",
          redactValue,
        }),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: tag } });
    if (sibling && result._tag === "Failure" && result.failure._tag === "LandofileLoadError")
      expect(
        result.failure.failures.some(
          (failure) => failure._tag === "LandofileParseError" && failure.filePath === localFile(),
        ),
      ).toBe(true);
    if (redactValue) expect(JSON.stringify(result)).not.toContain("quiet-canary");
    else expect(result).toMatchObject({ failure: { source: "./quiet-canary.yml" } });
    expect(await canonical.text()).toBe(source);
  },
);

const independentSiblingFailures = [
  { file: ".lando.local.yml", content: "services: [oops\n", tag: "LandofileParseError" },
  { file: ".lando.local.yml", content: "includes: [./existing-missing.yml]\n", tag: "LandofileIncludeError" },
  {
    file: ".lando.local.yml",
    content: 'tooling: {external: {cmd: "make {{ sources.foo }}"}}\n',
    tag: "NotImplementedError",
  },
  {
    file: ".lando.base.ts",
    content: 'export default { name: "base" };\n',
    tag: "HostApprovalRequiredError",
  },
] as const;

test.each(
  independentSiblingFailures.flatMap((failure) => [
    { ...failure, mode: "changed", stored: "before" },
    { ...failure, mode: "unchanged", stored: "benign-canary" },
  ]),
)("a $mode file-sourced edit retains an independent $tag", async ({ file, content, tag, stored }) => {
  const sibling = Bun.file(join(root, file));
  await Bun.write(sibling, content);
  const canonical = Bun.file(join(root, ".lando.yml"));
  const saved = `name: canonical\nx-base: &base {keep: one}\nx-copy: *base\nx-check: ${stored}\n`;
  await Bun.write(canonical, saved);
  const options = { cwd: root, key: "x-check", value: "benign-canary" };
  const positional = await run(Effect.result(appConfigSet(options)));
  const fromFile = await run(Effect.result(appConfigSet({ ...options, redactValue: true })));

  expect(positional).toMatchObject({ _tag: "Failure", failure: { _tag: tag } });
  if (positional._tag === "Failure" && positional.failure._tag === "HostApprovalRequiredError")
    expect(positional.failure.items).toMatchObject([{ kind: "typescript", file: sibling.name }]);
  expect(JSON.stringify(fromFile)).toEqual(JSON.stringify(positional));
  expect(await canonical.text()).toBe(saved);
  expect(await sibling.text()).toBe(content);
});

test.each(["definition", "alias", "nested alias"] as const)(
  "replay does not disclose selection contents with a YAML %s",
  async (form) => {
    const includes = ["./quiet-canary.yml"];
    const list = JSON.stringify(includes);
    const choice =
      form === "definition"
        ? `x-choice: &paths ${list}\n`
        : `x-source: &paths ${list}\nx-choice: ${form === "alias" ? "*paths" : "{nested: *paths}"}\n`;
    const source = `name: canonical\n${choice}includes: *paths\n`;
    const canonical = Bun.file(join(root, ".lando.yml"));
    await Bun.write(canonical, source);
    const result = await run(
      Effect.result(
        appConfigSet({
          cwd: root,
          key: "x-choice",
          value: form === "nested alias" ? JSON.stringify({ nested: includes }) : list,
          type: "json",
          redactValue: true,
        }),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "LandofileLoadError" } });
    expect(JSON.stringify(result)).not.toContain("quiet-canary");
    expect(await canonical.text()).toBe(source);
  },
);

test.each([
  { mode: "new", saved: "", supplied: "[./other-canary.yml]", hidden: ["other-canary"] },
  {
    mode: "overlapping",
    saved: "includes: [./same-canary.yml]\n",
    supplied: "[./same-canary.yml, ./other-canary.yml]",
    hidden: ["same-canary", "other-canary"],
  },
])(
  "a $mode include selection masks its own failures but keeps the sibling's failure",
  async ({ saved, supplied, hidden }) => {
    const canonical = Bun.file(join(root, ".lando.yml"));
    const content = `name: canonical\n${saved}`;
    await Bun.write(canonical, content);
    await Bun.write(localFile(), "includes: [./existing-missing.yml]\n");
    const result = await run(
      Effect.result(
        appConfigSet({ cwd: root, key: "includes", value: supplied, type: "yaml", redactValue: true }),
      ),
    );
    expect(result._tag).toBe("Failure");
    const diagnostic = JSON.stringify(result);
    expect(diagnostic).toContain("existing-missing.yml");
    for (const text of hidden) expect(diagnostic).not.toContain(text);
    expect(await canonical.text()).toBe(content);
  },
);

test("an include's candidate-derived approval keeps app:trust guidance without the environment name", async () => {
  const value = JSON.stringify([
    {
      source: "https://127.0.0.1:1/repo.git",
      path: "fragment.yml",
      version: "{{ env.CANARY_REF }}",
    },
  ]);
  const result = await run(
    appConfigSet({ cwd: root, key: "includes", value, type: "json", redactValue: true }).pipe(
      Effect.provideService(HostExecutionDefaults, {
        cwd: root,
        env: { CANARY_REF: "main" },
        platform: process.platform,
      }),
      Effect.result,
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "HostApprovalRequiredError",
      items: [{ kind: "environment", detail: ["[redacted]"] }],
      remediation: expect.stringContaining("lando app:trust"),
    },
  });
  expect(JSON.stringify(result)).not.toContain("CANARY_REF");
  expect(await Bun.file(join(root, ".lando.yml")).text()).toBe("name: canonical\n");
});

test.each(["unchanged", "overlapping"] as const)(
  "a file-sourced set masks the diagnostic of an %s selection",
  async (mode) => {
    const task = 'canarytask: { cmds: [{ cmd: "echo ok", defer: true }] }';
    const value = `{{ { ${task} } }}`;
    const content = `name: canonical\ntooling: '${value}'\n`;
    const canonical = Bun.file(join(root, ".lando.yml"));
    await Bun.write(canonical, content);
    const supplied = mode === "unchanged" ? value : `{{ { ${task}, added: { cmd: "echo ok" } } }}`;
    const result = await run(
      Effect.result(
        appConfigSet({ cwd: root, key: "tooling", value: supplied, type: "string", redactValue: true }),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "NotImplementedError" } });
    expect(JSON.stringify(result)).not.toContain("canarytask");
    expect(await canonical.text()).toBe(content);
  },
);

test.each([
  {
    key: "tooling",
    value: "{{ { quietTask: { cmd: 'echo ok', vars: { QUIET_VAR: { prompt: 'private prompt' } } } } }}",
    type: "string",
    tag: "NotImplementedError",
    hidden: ["quietTask", "QUIET_VAR", "private prompt"],
  },
  {
    key: "tooling",
    value: 'canarytask: {cmd: "make {{ sources.main }}"}',
    type: "yaml",
    tag: "NotImplementedError",
    hidden: ["canarytask", "sources.main"],
  },
  {
    key: "services",
    value: "{{ { quietservice: { container_name: 'private-container' } } }}",
    type: "string",
    tag: "ComposeKeyRejectedError",
    hidden: ["quietservice", "container_name", "private-container"],
  },
] as const)(
  "file-sourced $key policy failures do not disclose the candidate",
  async ({ key, value, type, tag, hidden }) => {
    const result = await run(
      Effect.result(
        appConfigSet({
          cwd: root,
          local: true,
          key,
          value,
          type,
          redactValue: true,
        }),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: tag } });
    for (const text of hidden) expect(JSON.stringify(result)).not.toContain(text);
    expect(await Bun.file(localFile()).exists()).toBe(false);
  },
);

test("a bundled recipe-options mapping refusal does not disclose an input key", async () => {
  await Bun.write(
    join(root, ".lando.yml"),
    `name: canonical
recipe:
  id: lamp
  version: 0.1.0
  producer:
    sourceKind: bundled
    packageName: "@lando/recipe-lamp"
    recipeId: lamp
    manifestVersion: 0.1.0
    contentDigest: sha256:${"0".repeat(64)}
`,
  );
  const result = await run(
    appConfigSet({
      cwd: root,
      local: true,
      key: "recipe.options",
      value: "quiet-canary: true",
      type: "yaml",
      redactValue: true,
    }).pipe(
      Effect.provideService(RecipeOptionCheck, {
        check: (_producer, name) =>
          Effect.succeed({
            accepted: false,
            message: `Unknown recipe option ${name}.`,
            suggestion: "Use a declared option.",
          }),
      }),
      Effect.result,
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "LandofileWriteValidationError", path: "recipe.options", file: localFile() },
  });
  expect(JSON.stringify(result)).not.toContain("quiet-canary");
  expect(await Bun.file(localFile()).exists()).toBe(false);
});

test("unset does not remove an inherited key or create a missing local file", async () => {
  await expect(run(unset("name"))).resolves.toMatchObject({
    filePath: localFile(),
    changed: false,
    effective: { kind: "inherited", layer: "canonical", file: join(root, ".lando.yml") },
  });
  expect(await Bun.file(localFile()).exists()).toBe(false);
  expect(await Bun.file(join(root, ".lando.yml")).text()).toBe("name: canonical\n");
});

test("a higher layer shadows a set even when the two names agree or the write is a no-op", async () => {
  const file = join(root, ".lando.user.yml");
  await Bun.write(file, "name: mine\n");
  const effective = { kind: "shadowed", layer: "user", file };
  const preview = appConfigSet({ cwd: root, key: "name", value: "feature", local: true, dryRun: true });
  await expect(run(preview)).resolves.toMatchObject({ changed: true, dryRun: true, effective });
  expect(await Bun.file(localFile()).exists()).toBe(false);
  await expect(run(set("name", "mine"))).resolves.toMatchObject({ changed: true, effective });
  await expect(run(set("name", "mine"))).resolves.toMatchObject({ changed: false, effective });
  await expect(run(unset("name"))).resolves.toMatchObject({
    changed: true,
    effective: { kind: "still-present", layer: "user", file },
  });
});

test.each(['">=0.0.2"', "!reset"])(
  "set and unset omit effective for cumulative lando constraints when a higher layer has lando: %s",
  async (higher) => {
    await Bun.write(join(root, ".lando.yml"), 'name: canonical\nlando: ">=0.0.1"\n');
    await Bun.write(join(root, ".lando.user.yml"), `lando: ${higher}\n`);

    const written = await run(set("lando", ">=0.0.3"));
    const removed = await run(unset("lando"));
    for (const result of [written, removed]) {
      expect(result.changed).toBe(true);
      expect(result).not.toHaveProperty("effective");
    }
  },
);

test("canonical writes report a local winner without returning its secret", async () => {
  const key = "services.web.environment.API_TOKEN";
  await Bun.write(join(root, ".lando.yml"), "name: app\nservices:\n  web:\n    image: alpine\n");
  await Bun.write(localFile(), "services:\n  web:\n    environment:\n      API_TOKEN: private-winner\n");
  const result = await run(appConfigSet({ cwd: root, key, value: "authored" }));
  expect(result.effective).toEqual({ kind: "shadowed", layer: "local", file: localFile() });
  expect(JSON.stringify(result)).not.toContain("private-winner");
  await expect(run(appConfigUnset({ cwd: root, key, dryRun: true }))).resolves.toMatchObject({
    changed: true,
    dryRun: true,
    effective: { kind: "still-present", layer: "local", file: localFile() },
  });
});

test("unset distinguishes absence from a folder name and a field generated by shorthand", async () => {
  await Bun.write(
    join(root, ".lando.yml"),
    "name: app\nservices:\n  web:\n    image: alpine\n    port: 8080\ntooling:\n  check: echo\n",
  );
  const remove = (key: string) => run(appConfigUnset({ cwd: root, key }));
  await expect(remove("services.web.port")).resolves.toMatchObject({
    changed: true,
    effective: { kind: "absent" },
  });
  expect(await run(unset("tooling.check.cmd"))).not.toHaveProperty("effective");
  expect(await remove("name")).not.toHaveProperty("effective");
});

test("an exact reset names the resetting layer, not a supplier of the default name", async () => {
  const file = join(root, ".lando.user.yml");
  await Bun.write(file, "name: !reset\nx-option: !reset\n");
  for (const key of ["name", "x-option"]) {
    const effective = { kind: "reset", layer: "user", file };
    await expect(run(set(key, "local"))).resolves.toMatchObject({ changed: true, effective });
    await expect(run(unset(key))).resolves.toMatchObject({ changed: true, effective });
  }
});

test("an ancestor override, a merged map and a list index do not prove an effective winner", async () => {
  await Bun.write(localFile(), "x-map: {a: old, nested: {a: old}}\nx-list: [old]\n");
  await Bun.write(join(root, ".lando.user.yml"), "x-map: !override {nested: {b: other}}\nx-list: [other]\n");
  expect(await run(set("x-map.a", "new"))).not.toHaveProperty("effective");
  expect(await run(unset("x-map.a"))).not.toHaveProperty("effective");
  expect(await run(unset("x-map.nested.a"))).not.toHaveProperty("effective");
  expect(await run(unset("x-map"))).not.toHaveProperty("effective");
  expect(await run(set("x-list[0]", "new"))).not.toHaveProperty("effective");
  expect(await run(unset("x-list[0]"))).not.toHaveProperty("effective");
});

test.each(["active", "!reset"])("a higher variant with x-mode: %s is not a direct source", async (value) => {
  await Bun.write(join(root, ".lando.user.yml"), `variants:\n  - config:\n      x-mode: ${value}\n`);
  expect(await run(set("x-mode", "local"))).not.toHaveProperty("effective");
  expect(await run(unset("x-mode"))).not.toHaveProperty("effective");
});

test.each([
  { key: "x-mode", source: "canonical" },
  { key: "x-map.drop", source: "canonical" },
  { key: "x-map.drop", source: "included" },
])("unset reports $key absent beside keys from $source variants", async ({ key, source }) => {
  const base = "name: canonical\nx-mode: old\nx-map: {drop: old, other: base}\n";
  const variant = "variants:\n  - config:\n      x-map: {keep: active}\n";
  if (source === "included") {
    await Bun.write(join(root, ".lando.user.yml"), "includes: [fragment.yml]\n");
    await Bun.write(join(root, "fragment.yml"), variant);
  }
  await Bun.write(join(root, ".lando.yml"), base + (source === "canonical" ? variant : ""));
  await expect(run(appConfigUnset({ cwd: root, key, dryRun: true }))).resolves.toMatchObject({
    changed: true,
    effective: { kind: "absent" },
  });
});

test("tolerating an unrelated pre-existing issue supplies no effective outcome", async () => {
  await Bun.write(localFile(), "badKey: true\n");
  await Bun.write(join(root, ".lando.user.yml"), "name: mine\n");
  expect(await run(set("name", "local"))).not.toHaveProperty("effective");
  expect(await run(unset("name"))).not.toHaveProperty("effective");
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
