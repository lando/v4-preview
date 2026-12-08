import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectAffectedTests } from "../../../scripts/test-affected-selection.ts";
import { commitBase, git, put } from "./support/test-affected-repo.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** The SDK barrels from #3222: named re-exports in command-result, `export *` in errors and schema. */
const sdkRepo = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "test-affected-bindings-"));
  roots.push(root);
  await git(root, "init", "-q");
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ workspaces: ["sdk", "runtime"] }),
    "sdk/package.json": JSON.stringify({
      name: "@demo/sdk",
      exports: {
        "./command-result": "./src/command-result/index.ts",
        "./errors": "./src/errors/index.ts",
        "./schema": "./src/schema/index.ts",
      },
    }),
    "runtime/package.json": JSON.stringify({ name: "@demo/runtime" }),
    "sdk/src/command-result/completion.ts": "export const resolveCommandCompletion = () => 0;\n",
    "sdk/src/command-result/tooling-diagnostic.ts": 'export const projectCommandDiagnostic = () => "d";\n',
    "sdk/src/command-result/index.ts": [
      'export { resolveCommandCompletion } from "./completion.ts";',
      'export { projectCommandDiagnostic as projectDiagnostic } from "./tooling-diagnostic.ts";',
    ].join("\n"),
    "sdk/src/errors/config.ts": "export class ConfigError extends Error {}\nexport const legacyConfig = 1;\n",
    "sdk/src/errors/process.ts": "export class ProcessError extends Error {}\n",
    "sdk/src/errors/index.ts": 'export * from "./config.ts";\nexport * from "./process.ts";\n',
    "sdk/src/schema/keymap.ts":
      'import { ConfigError } from "../errors/config.ts";\nexport const decodeKeymap = () => new ConfigError();\n',
    "sdk/src/schema/command.ts":
      'import { ProcessError } from "../errors/index.ts";\nexport const CommandSchema = { error: ProcessError };\n',
    "sdk/src/schema/index.ts": 'export * from "./keymap.ts";\nexport * from "./command.ts";\n',
    "runtime/src/capabilities.ts":
      'import { resolveCommandCompletion } from "@demo/sdk/command-result";\nexport const capabilities = resolveCommandCompletion;\n',
    "runtime/src/command-supervision.ts":
      'import { CommandSchema } from "@demo/sdk/schema";\nexport const supervise = () => CommandSchema;\n',
    "runtime/test/capabilities.test.ts":
      'import { capabilities } from "../src/capabilities.ts";\nvoid capabilities;\n',
    "runtime/test/command-supervision.test.ts":
      'import { supervise } from "../src/command-supervision.ts";\nvoid supervise;\n',
    "runtime/test/diagnostic.test.ts":
      'import { projectDiagnostic } from "@demo/sdk/command-result";\nvoid projectDiagnostic;\n',
    "runtime/test/keymap.test.ts": 'import { decodeKeymap } from "@demo/sdk/schema";\nvoid decodeKeymap;\n',
    "runtime/test/namespace.test.ts": 'import * as schema from "@demo/sdk/schema";\nvoid schema;\n',
    "runtime/test/side-effect.test.ts": 'import "@demo/sdk/errors";\n',
    "runtime/test/dynamic.test.ts": 'void import("@demo/sdk/schema");\n',
    "runtime/test/type-only.test.ts":
      'import type { ConfigError } from "@demo/sdk/errors";\nexport type E = ConfigError;\n',
    "runtime/test/legacy.test.ts": 'import { legacyConfig } from "@demo/sdk/errors";\nvoid legacyConfig;\n',
    // A test's relative `.ts` specifier is an import, not a literal naming an entry it runs.
    "runtime/test/relative.test.ts":
      'import { ProcessError } from "../../sdk/src/errors/index.ts";\nvoid ProcessError;\n',
    "runtime/test/process.test.ts": 'import { ProcessError } from "@demo/sdk/errors";\nvoid ProcessError;\n',
  };
  for (const [path, content] of Object.entries(files)) await put(root, path, content);
  await commitBase(root);
  return root;
};

const eligible = [
  "runtime/test/capabilities.test.ts",
  "runtime/test/command-supervision.test.ts",
  "runtime/test/diagnostic.test.ts",
  "runtime/test/dynamic.test.ts",
  "runtime/test/keymap.test.ts",
  "runtime/test/legacy.test.ts",
  "runtime/test/namespace.test.ts",
  "runtime/test/process.test.ts",
  "runtime/test/relative.test.ts",
  "runtime/test/side-effect.test.ts",
  "runtime/test/type-only.test.ts",
];

test("a change behind the command-result barrel selects only importers of its names", async () => {
  const root = await sdkRepo();
  await put(
    root,
    "sdk/src/command-result/tooling-diagnostic.ts",
    'export const projectCommandDiagnostic = () => "d";\nexport const projectToolingHint = () => "h";\n',
  );
  const result = await selectAffectedTests({
    root,
    changed: ["sdk/src/command-result/tooling-diagnostic.ts"],
    eligible,
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual(["runtime/test/diagnostic.test.ts"]);
  expect(result.witnesses.get("runtime/test/diagnostic.test.ts")).toEqual([
    "sdk/src/command-result/tooling-diagnostic.ts",
    "sdk/src/command-result/index.ts",
    "runtime/test/diagnostic.test.ts",
  ]);
});

test("a change behind the errors and schema barrels follows names through their consumers", async () => {
  const root = await sdkRepo();
  // `legacyConfig` is removed and `ConfigWarning` added: an importer of either name is affected.
  await put(
    root,
    "sdk/src/errors/config.ts",
    "export class ConfigError extends Error {}\nexport class ConfigWarning extends Error {}\n",
  );
  const result = await selectAffectedTests({
    root,
    changed: ["sdk/src/errors/config.ts"],
    eligible,
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual([
    "runtime/test/dynamic.test.ts",
    "runtime/test/keymap.test.ts",
    "runtime/test/legacy.test.ts",
    "runtime/test/namespace.test.ts",
    "runtime/test/side-effect.test.ts",
    "runtime/test/type-only.test.ts",
  ]);
  expect(result.witnesses.get("runtime/test/keymap.test.ts")).toEqual([
    "sdk/src/errors/config.ts",
    "sdk/src/schema/keymap.ts",
    "sdk/src/schema/index.ts",
    "runtime/test/keymap.test.ts",
  ]);
});

const loadsWholeModule = eligible.filter(
  (path) => !path.endsWith("/capabilities.test.ts") && !path.endsWith("/diagnostic.test.ts"),
);

test.each([
  [
    "a top-level statement",
    "export class ConfigError extends Error {}\nReflect.set(globalThis, 'loaded', true);",
  ],
  ["a member decorator", "export class ConfigError extends Error {\n  @track method() {}\n}"],
  ["an accessor decorator", "export class ConfigError extends Error {\n  @track get code() { return 1; }\n}"],
  [
    "a constructor parameter decorator",
    "export class ConfigError extends Error {\n  constructor(@inject() readonly key: string) { super(); }\n}",
  ],
  [
    "a method parameter decorator",
    "export class ConfigError extends Error {\n  method(@inject() key: string) {}\n}",
  ],
])("a changed module with %s selects every test that loads it", async (_case, configError) => {
  const root = await sdkRepo();
  await put(root, "sdk/src/errors/config.ts", `${configError}\nexport const legacyConfig = 1;\n`);
  const result = await selectAffectedTests({
    root,
    changed: ["sdk/src/errors/config.ts"],
    eligible,
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual(loadsWholeModule);
});

test("a class whose heritage calls a factory keeps name precision", async () => {
  const root = await sdkRepo();
  await put(
    root,
    "sdk/src/errors/config.ts",
    [
      "const tagged = (tag: string) => () => class extends Error { readonly _tag = tag; };",
      'export class ConfigError extends tagged("ConfigError")() {}',
      "export const legacyConfig = 1;",
    ].join("\n"),
  );
  const result = await selectAffectedTests({
    root,
    changed: ["sdk/src/errors/config.ts"],
    eligible,
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual([
    "runtime/test/dynamic.test.ts",
    "runtime/test/keymap.test.ts",
    "runtime/test/legacy.test.ts",
    "runtime/test/namespace.test.ts",
    "runtime/test/side-effect.test.ts",
    "runtime/test/type-only.test.ts",
  ]);
});

test("without a base to compare export names, a change selects every test that loads the module", async () => {
  const root = await sdkRepo();
  const result = await selectAffectedTests({
    root,
    changed: ["sdk/src/command-result/tooling-diagnostic.ts"],
    eligible,
  });
  expect(result.selected).toEqual(["runtime/test/capabilities.test.ts", "runtime/test/diagnostic.test.ts"]);
});
