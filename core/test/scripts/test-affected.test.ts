import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discoverChanges } from "../../../scripts/git-changes.ts";
import {
  affectedGuideRunPlan,
  notExecutedReason,
  summarizeAffectedGuides,
} from "../../../scripts/guides/affected-guide-run.ts";
import { selectAffectedGuides } from "../../../scripts/guides/affected-guides.ts";
import type { HomeGuideEntry } from "../../../scripts/guides/home-guide-registry.ts";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";
import {
  formatSourceOwnershipReport,
  printGuides,
  printUnitSelection,
} from "../../../scripts/test-affected-report.ts";
import {
  affectedRunOutcome,
  nothingExecutedReport,
  runAffectedChildren,
  unitTestEnvironment,
} from "../../../scripts/test-affected-run.ts";
import type { Selection } from "../../../scripts/test-affected-selection.ts";
import { selectAffectedTests } from "../../../scripts/test-affected-selection.ts";
import { collectShardedTestFiles } from "../../../scripts/test-shards.ts";
import { commitBase, git, put } from "./support/test-affected-repo.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const fixture = async (parent = tmpdir()): Promise<string> => {
  const root = await mkdtemp(join(parent, "test-affected-"));
  roots.push(root);
  await put(root, "package.json", JSON.stringify({ workspaces: ["pkg", "lib"] }));
  await put(
    root,
    "pkg/package.json",
    JSON.stringify({ name: "@demo/pkg", exports: { ".": "./src/index.ts" } }),
  );
  await put(
    root,
    "lib/package.json",
    JSON.stringify({ name: "@demo/lib", exports: { "./feature": "./src/feature.ts" } }),
  );
  await git(root, "init", "-q");
  return root;
};

test("normalizes backslashes before enforcing repository path containment", async () => {
  const root = await fixture();
  await expect(
    selectAffectedTests({
      root,
      changed: ["nested\\..\\..\\outside.ts"],
      eligible: [],
    }),
  ).rejects.toThrow("path must be a file inside the repository");
  const valid = await selectAffectedTests({
    root,
    changed: ["pkg\\src\\leaf.ts"],
    eligible: [],
  });
  expect(valid.changed).toEqual(["pkg/src/leaf.ts"]);
});

test("selects through re-exports, named workspace exports, type imports, and static calls", async () => {
  const root = await fixture();
  await put(root, "pkg/test/a.test.ts", 'import "../src/barrel";\n');
  await put(root, "pkg/src/barrel.ts", 'export * from "@demo/lib/feature";\n');
  await put(root, "lib/src/feature.ts", 'import type { Leaf } from "./leaf";\n');
  await put(root, "lib/src/leaf.ts", "export type Leaf = string;\n");
  await put(root, "pkg/test/b.test.ts", 'const target = "../src/call"; require(target);\n');
  await put(root, "pkg/src/call.ts", 'const target = "@demo/lib/feature"; void import(target);\n');
  await put(root, "pkg/test/other.test.ts", 'import "../src/unrelated";\n');
  await put(root, "pkg/src/unrelated.ts", "export {};\n");

  const result = await selectAffectedTests({
    root,
    changed: ["lib/src/leaf.ts"],
    eligible: ["pkg/test/a.test.ts", "pkg/test/b.test.ts", "pkg/test/other.test.ts"],
  });
  expect(result.selected).toEqual(["pkg/test/a.test.ts", "pkg/test/b.test.ts"]);
  expect(result.sharedPreloadTests).toEqual([]);
  expect(result.witnesses.get("pkg/test/a.test.ts")).toEqual([
    "lib/src/leaf.ts",
    "lib/src/feature.ts",
    "pkg/src/barrel.ts",
    "pkg/test/a.test.ts",
  ]);
  expect(result.uncertain.some((entry) => entry.includes("computed import/require"))).toBe(true);
});

test("follows static and dynamic imports through package files outside src and test", async () => {
  const root = await fixture();
  await put(root, "pkg/test/a.test.ts", 'import "../bin/bridge";\n');
  await put(root, "pkg/bin/bridge.ts", 'export * from "../src/leaf";\n');
  await put(root, "pkg/test/b.test.ts", 'import "../tools/dynamic";\n');
  await put(root, "pkg/tools/dynamic.ts", 'const target = "../src/leaf"; void import(target);\n');
  await put(root, "pkg/src/leaf.ts", "export const leaf = 1;\n");
  const result = await selectAffectedTests({
    root,
    changed: ["pkg/src/leaf.ts"],
    eligible: ["pkg/test/a.test.ts", "pkg/test/b.test.ts"],
  });
  expect(result.selected).toEqual(["pkg/test/a.test.ts", "pkg/test/b.test.ts"]);
  expect(result.witnesses.get("pkg/test/a.test.ts")).toEqual([
    "pkg/src/leaf.ts",
    "pkg/bin/bridge.ts",
    "pkg/test/a.test.ts",
  ]);
  expect(result.witnesses.get("pkg/test/b.test.ts")).toEqual([
    "pkg/src/leaf.ts",
    "pkg/tools/dynamic.ts",
    "pkg/test/b.test.ts",
  ]);
});

test("selects tests through configured preload imports", async () => {
  const root = await fixture();
  await put(root, "bunfig.toml", '[test]\npreload = ["./pkg/preload.ts"]\n');
  await put(root, "pkg/preload.ts", 'import "./preload-helper";\n');
  await put(root, "pkg/preload-helper.ts", 'import "./src/leaf";\n');
  await put(root, "pkg/src/leaf.ts", "export const leaf = 1;\n");
  await put(root, "pkg/test/a.test.ts", "export {};\n");
  await put(root, "pkg/test/b.test.ts", "export {};\n");
  const result = await selectAffectedTests({
    root,
    changed: ["pkg/src/leaf.ts"],
    eligible: ["pkg/test/a.test.ts", "pkg/test/b.test.ts"],
  });
  expect(result.selected).toEqual(["pkg/test/a.test.ts", "pkg/test/b.test.ts"]);
  expect(result.sharedPreloadTests).toEqual(["pkg/test/a.test.ts", "pkg/test/b.test.ts"]);
  expect(result.witnesses.get("pkg/test/a.test.ts")).toEqual([
    "pkg/src/leaf.ts",
    "pkg/preload-helper.ts",
    "pkg/preload.ts",
    "pkg/test/a.test.ts",
  ]);
});

test("attributes a lazy preload load to readers of the global that triggers it", async () => {
  const root = await fixture();
  await put(root, "bunfig.toml", '[test]\npreload = ["./pkg/preload.ts"]\n');
  const preload = (target: string) =>
    [
      'const key = "__demoState";',
      "let state: object | undefined;",
      'const load = (): object => (state ??= require("./src/plugins"));',
      `const lazy = new Proxy(${target}, { get: (_target, name) => Reflect.get(load(), name) });`,
      "Reflect.set(globalThis, key, lazy);",
    ].join("\n");
  await put(root, "pkg/preload.ts", preload("{}"));
  await put(root, "pkg/src/plugins.ts", 'export const plugins = ["one"];\n');
  await put(root, "pkg/src/state.ts", "export const readState = () => globalThis.__demoState;\n");
  await put(root, "pkg/test/reader.test.ts", 'import "../src/state";\n');
  await put(
    root,
    "pkg/test/raw.test.ts",
    'const name = process.argv[2] ?? "";\nReflect.get(globalThis, name);\n',
  );
  await put(root, "pkg/test/direct.test.ts", 'import "../src/plugins";\n');
  await put(root, "pkg/test/other.test.ts", "export {};\n");
  const eligible = [
    "pkg/test/direct.test.ts",
    "pkg/test/other.test.ts",
    "pkg/test/raw.test.ts",
    "pkg/test/reader.test.ts",
  ];
  const result = await selectAffectedTests({ root, changed: ["pkg/src/plugins.ts"], eligible });
  expect(result.selected).toEqual([
    "pkg/test/direct.test.ts",
    "pkg/test/raw.test.ts",
    "pkg/test/reader.test.ts",
  ]);
  expect(result.preloadGlobalTests).toEqual(["pkg/test/raw.test.ts", "pkg/test/reader.test.ts"]);
  expect(result.sharedPreloadTests).toEqual([]);
  expect(result.witnesses.get("pkg/test/reader.test.ts")).toEqual([
    "pkg/src/plugins.ts",
    "pkg/src/state.ts",
    "pkg/test/reader.test.ts",
  ]);

  // A loader the preload also calls while it loads is eager, so every test depends on it.
  await put(root, "pkg/preload.ts", preload("load()"));
  const eager = await selectAffectedTests({ root, changed: ["pkg/src/plugins.ts"], eligible });
  expect(eager.selected).toEqual(eligible);
  expect(eager.sharedPreloadTests).toEqual([
    "pkg/test/other.test.ts",
    "pkg/test/raw.test.ts",
    "pkg/test/reader.test.ts",
  ]);
});

test("follows source entries a test names as literals, such as a CLI it spawns", async () => {
  const root = await fixture();
  await put(root, "pkg/bin/cli.ts", 'import "../src/leaf";\n');
  await put(root, "pkg/src/leaf.ts", "export const leaf = 1;\n");
  await put(root, "pkg/src/spawner.ts", 'export const entry = "pkg/bin/cli.ts";\n');
  await put(root, "pkg/test/root.test.ts", 'Bun.spawn([process.execPath, join(root, "pkg/bin/cli.ts")]);\n');
  await put(root, "pkg/test/relative.test.ts", 'new URL("../bin/cli.ts", import.meta.url);\n');
  await put(root, "pkg/test/template.test.ts", "const entry = `${root}/pkg/bin/cli.ts`;\n");
  await put(root, "pkg/test/segments.test.ts", 'join(root, "pkg", "bin", "cli.ts");\n');
  await put(root, "pkg/test/production.test.ts", 'import "../src/spawner";\n');
  const result = await selectAffectedTests({
    root,
    changed: ["pkg/src/leaf.ts"],
    eligible: [
      "pkg/test/production.test.ts",
      "pkg/test/relative.test.ts",
      "pkg/test/root.test.ts",
      "pkg/test/segments.test.ts",
      "pkg/test/template.test.ts",
    ],
  });
  expect(result.selected).toEqual([
    "pkg/test/relative.test.ts",
    "pkg/test/root.test.ts",
    "pkg/test/segments.test.ts",
    "pkg/test/template.test.ts",
  ]);
  expect(result.witnesses.get("pkg/test/root.test.ts")).toEqual([
    "pkg/src/leaf.ts",
    "pkg/bin/cli.ts",
    "pkg/test/root.test.ts",
  ]);
});

test("resolves data imports as leaf edges", async () => {
  const root = await fixture();
  await put(
    root,
    "pkg/test/a.test.ts",
    'import data from "../data/data.json" with { type: "json" };\nvoid data;\n',
  );
  await put(root, "pkg/data/data.json", "{}\n");
  await put(root, "pkg/test/b.test.ts", "export {};\n");
  const result = await selectAffectedTests({
    root,
    changed: ["pkg/data/data.json"],
    eligible: ["pkg/test/a.test.ts", "pkg/test/b.test.ts"],
  });
  expect(result.selected).toEqual(["pkg/test/a.test.ts"]);
  expect(result.fixtureTests).toEqual([]);
  expect(result.uncertain.filter((entry) => entry.includes("unresolved local module"))).toEqual([]);
});

test("broadly selects when a configured preload cannot be statically resolved", async () => {
  for (const preload of ['["../outside.ts"]', '["./pkg/preload-${name}.ts"]', "17"]) {
    const root = await fixture();
    await put(root, "bunfig.toml", `[test]\npreload = ${preload}\n`);
    await put(root, "pkg/test/a.test.ts", "export {};\n");
    await put(root, "pkg/test/b.test.ts", "export {};\n");
    const result = await selectAffectedTests({
      root,
      changed: ["pkg/src/leaf.ts"],
      eligible: ["pkg/test/a.test.ts", "pkg/test/b.test.ts"],
    });
    expect(result.selected).toEqual(["pkg/test/a.test.ts", "pkg/test/b.test.ts"]);
    expect(result.witnesses.get("pkg/test/a.test.ts")?.[0]).toBe("bunfig.toml");
    expect(result.broadReason).toContain("preload");
    expect(result.uncertain.some((entry) => entry.includes("preload"))).toBe(true);
  }
});

test("recovers removed barrel edges and deleted paths from the base commit", async () => {
  const root = await fixture();
  await put(root, "pkg/test/a.test.ts", 'import "../src/zbarrel";\n');
  await put(root, "pkg/src/zbarrel.ts", 'export * from "./old";\n');
  await put(root, "pkg/src/old.ts", "export const old = 1;\n");
  await git(root, "add", ".");
  await git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  await put(root, "pkg/src/zbarrel.ts", 'export * from "./znew";\n');
  await put(root, "pkg/src/znew.ts", "export const fresh = 1;\n");
  await rm(join(root, "pkg/src/old.ts"));
  const changed = (await discoverChanges(root, { kind: "working-tree", baseRef: "HEAD" })).paths;
  expect(changed).toEqual(["pkg/src/old.ts", "pkg/src/zbarrel.ts", "pkg/src/znew.ts"]);
  const result = await selectAffectedTests({
    root,
    changed,
    eligible: ["pkg/test/a.test.ts"],
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual(["pkg/test/a.test.ts"]);
  expect(result.unmatched).toEqual([]);
  expect(result.priorTests).toEqual(["pkg/test/a.test.ts"]);
  const onlyDeleted = await selectAffectedTests({
    root,
    changed: ["pkg/src/old.ts"],
    eligible: ["pkg/test/a.test.ts"],
    baseRef: "HEAD",
  });
  expect(onlyDeleted.selected).toEqual([]);
  expect(onlyDeleted.unmatched).toEqual(["pkg/src/old.ts"]);
  expect(onlyDeleted.uncertain.some((entry) => entry.includes("omitted rewritten importers"))).toBe(true);
});

const exportsFixture = async (parent?: string): Promise<string> => {
  const root = await fixture(parent);
  const exports = { "./feature": "./src/feature.ts", "./other": "./src/other.ts", "./gone": "./src/gone.ts" };
  await put(root, "lib/package.json", JSON.stringify({ name: "@demo/lib", exports, dependencies: {} }));
  for (const name of ["feature", "other", "other-next", "gone"])
    await put(root, `lib/src/${name}.ts`, "export {};\n");
  await put(root, "pkg/src/feature-user.ts", 'import "@demo/lib/feature";\n');
  await put(root, "pkg/src/other-user.ts", 'import "@demo/lib/other";\n');
  await put(root, "pkg/src/gone-user.ts", 'import "@demo/lib/gone";\n');
  await put(root, "pkg/test/feature.test.ts", 'import "../src/feature-user";\n');
  await put(root, "pkg/test/other.test.ts", 'import "../src/other-user";\n');
  await put(root, "pkg/test/gone.test.ts", 'import "../src/gone-user";\n');
  await put(root, "pkg/test/manifest.test.ts", 'void Bun.file("lib/package.json");\n');
  await commitBase(root);
  return root;
};

const exportsEligible = [
  "pkg/test/feature.test.ts",
  "pkg/test/gone.test.ts",
  "pkg/test/manifest.test.ts",
  "pkg/test/other.test.ts",
];

test("attributes an exports-only workspace manifest change to importers of the changed subpaths", async () => {
  const root = await exportsFixture();
  const exports = {
    "./feature": "./src/feature.ts",
    "./other": "./src/other-next.ts",
    "./added": "./src/x.ts",
  };
  await put(root, "lib/package.json", JSON.stringify({ name: "@demo/lib", exports, dependencies: {} }));
  const result = await selectAffectedTests({
    root,
    changed: ["lib/package.json"],
    eligible: exportsEligible,
    baseRef: "HEAD",
  });
  expect(result.broadReason).toBeUndefined();
  expect(result.selected).toEqual([
    "pkg/test/gone.test.ts",
    "pkg/test/manifest.test.ts",
    "pkg/test/other.test.ts",
  ]);
  expect(result.witnesses.get("pkg/test/other.test.ts")).toEqual([
    "lib/package.json",
    "pkg/src/other-user.ts",
    "pkg/test/other.test.ts",
  ]);
  expect(result.fixtureTests).toEqual(["pkg/test/manifest.test.ts"]);
});

test("an exports-only manifest change skips data importers that read only other manifest fields", async () => {
  const root = await exportsFixture();
  await put(
    root,
    "lib/src/version.ts",
    'import lib from "../package.json";\nexport const version = lib.name;\n',
  );
  await put(
    root,
    "lib/src/inventory.ts",
    'import lib from "../package.json";\nexport const keys = lib.exports;\n',
  );
  await put(root, "lib/src/whole.ts", 'import lib from "../package.json";\nexport const manifest = lib;\n');
  for (const name of ["version", "inventory", "whole"])
    await put(root, `pkg/test/${name}.test.ts`, `import "../../lib/src/${name}";\n`);
  await commitBase(root);
  const exports = {
    "./feature": "./src/feature.ts",
    "./other": "./src/other.ts",
    "./gone": "./src/gone.ts",
    "./x": "./src/x.ts",
  };
  await put(root, "lib/package.json", JSON.stringify({ name: "@demo/lib", exports, dependencies: {} }));
  const result = await selectAffectedTests({
    root,
    changed: ["lib/package.json"],
    eligible: [
      ...exportsEligible,
      "pkg/test/inventory.test.ts",
      "pkg/test/version.test.ts",
      "pkg/test/whole.test.ts",
    ],
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual([
    "pkg/test/inventory.test.ts",
    "pkg/test/manifest.test.ts",
    "pkg/test/whole.test.ts",
  ]);
});

const metadataFixture = async (parent?: string): Promise<string> => {
  const root = await exportsFixture(parent);
  await put(
    root,
    "lib/src/about.ts",
    'import lib from "../package.json";\nexport const about = lib.description;\n',
  );
  await put(root, "lib/src/named.ts", 'import lib from "../package.json";\nexport const named = lib.name;\n');
  await put(root, "pkg/test/about.test.ts", 'import "../../lib/src/about";\n');
  await put(root, "pkg/test/named.test.ts", 'import "../../lib/src/named";\n');
  await put(
    root,
    "pkg/test/every-manifest.test.ts",
    'for (const dir of ["pkg", "lib"]) void Bun.file(`${dir}/package.json`);\n',
  );
  await put(root, "lib/src/fixture-writer.ts", 'export const name = "package.json";\n');
  await put(root, "pkg/test/writer.test.ts", 'import "../../lib/src/fixture-writer";\n');
  await commitBase(root);
  return root;
};

const metadataEligible = [
  ...exportsEligible,
  "pkg/test/about.test.ts",
  "pkg/test/every-manifest.test.ts",
  "pkg/test/named.test.ts",
  "pkg/test/writer.test.ts",
].sort();

const libExports = {
  "./feature": "./src/feature.ts",
  "./other": "./src/other.ts",
  "./gone": "./src/gone.ts",
};

test("a metadata-only manifest change selects only modules that read the changed fields", async () => {
  const root = await metadataFixture();
  await put(
    root,
    "lib/package.json",
    JSON.stringify({ name: "@demo/lib", description: "new", exports: libExports, dependencies: {} }),
  );
  const result = await selectAffectedTests({
    root,
    changed: ["lib/package.json"],
    eligible: metadataEligible,
    baseRef: "HEAD",
  });
  expect(result.broadReason).toBeUndefined();
  expect(result.selected).toEqual([
    "pkg/test/about.test.ts",
    "pkg/test/every-manifest.test.ts",
    "pkg/test/manifest.test.ts",
  ]);
  expect(result.manifestFields).toEqual(new Map([["lib/package.json", ["description"]]]));
});

test("judges manifest scanners by their repository path, not the checkout's parent directories", async () => {
  const parent = await mkdtemp(join(tmpdir(), "test-affected-parent-"));
  roots.push(parent);
  await mkdir(join(parent, "test", "scripts"), { recursive: true });
  const root = await metadataFixture(join(parent, "test", "scripts"));
  await put(
    root,
    "lib/package.json",
    JSON.stringify({ name: "@demo/lib", description: "new", exports: libExports, dependencies: {} }),
  );
  const result = await selectAffectedTests({
    root,
    changed: ["lib/package.json"],
    eligible: metadataEligible,
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual([
    "pkg/test/about.test.ts",
    "pkg/test/every-manifest.test.ts",
    "pkg/test/manifest.test.ts",
  ]);
});

test("a manifest change to exports and metadata selects export importers and metadata readers", async () => {
  const root = await metadataFixture();
  const exports = { ...libExports, "./other": "./src/other-next.ts" };
  await put(
    root,
    "lib/package.json",
    JSON.stringify({ name: "@demo/lib", license: "MIT", description: "new", exports, dependencies: {} }),
  );
  const result = await selectAffectedTests({
    root,
    changed: ["lib/package.json"],
    eligible: metadataEligible,
    baseRef: "HEAD",
  });
  expect(result.broadReason).toBeUndefined();
  expect(result.selected).toEqual([
    "pkg/test/about.test.ts",
    "pkg/test/every-manifest.test.ts",
    "pkg/test/manifest.test.ts",
    "pkg/test/other.test.ts",
  ]);
});

test("keeps a broad selection for workspace manifest changes it cannot attribute to exports", async () => {
  const cases: readonly { readonly name: string; readonly manifest: string; readonly baseRef?: string }[] = [
    {
      name: "dependency and exports changed",
      manifest: JSON.stringify({
        name: "@demo/lib",
        exports: { ...libExports, "./other": "./src/other-next.ts" },
        dependencies: { effect: "1.0.0" },
      }),
      baseRef: "HEAD",
    },
    {
      name: "subpath pattern changed",
      manifest: JSON.stringify({
        name: "@demo/lib",
        exports: { "./feature": "./src/feature.ts", "./other": "./src/other.ts", "./*": "./src/*.ts" },
        dependencies: {},
      }),
      baseRef: "HEAD",
    },
    ...(
      [
        ["name", "@demo/renamed"],
        ["scripts", { build: "tsc -b" }],
        ["files", ["./src"]],
        ["version", "1.0.0"],
        ["landoPlugin", { name: "@demo/lib", description: "new" }],
        ["sideEffects", false],
        ["unknownField", true],
      ] as const
    ).map(([field, value]) => ({
      name: `${field} changed`,
      manifest: JSON.stringify({ name: "@demo/lib", exports: libExports, dependencies: {}, [field]: value }),
      baseRef: "HEAD",
    })),
    {
      name: "no base to compare",
      manifest: JSON.stringify({ name: "@demo/lib", exports: { "./feature": "./src/feature.ts" } }),
    },
  ];
  for (const entry of cases) {
    const root = await exportsFixture();
    await put(root, "lib/package.json", entry.manifest);
    const result = await selectAffectedTests({
      root,
      changed: ["lib/package.json"],
      eligible: exportsEligible,
      ...(entry.baseRef === undefined ? {} : { baseRef: entry.baseRef }),
    });
    expect({ name: entry.name, broad: result.broadReason, selected: result.selected }).toEqual({
      name: entry.name,
      broad: "configuration or workspace mapping changed",
      selected: exportsEligible,
    });
  }
});

const dependencyManifest = {
  name: "@demo/lib",
  exports: { "./feature": "./src/feature.ts" },
  dependencies: { base: "^1" },
};
const dependencyWorkspaces = {
  "": { name: "@demo/root" },
  lib: { name: "@demo/lib", dependencies: dependencyManifest.dependencies },
  pkg: { name: "@demo/pkg", dependencies: { "@demo/lib": "workspace:*" } },
};
const dependencyPackages = {
  "@demo/lib": ["@demo/lib@workspace:lib"],
  "@demo/pkg": ["@demo/pkg@workspace:pkg"],
  base: ["base@1.0.0", "", { dependencies: { leaf: "^1" } }, "sha512-base"],
  leaf: ["leaf@1.0.0", "", {}, "sha512-leaf"],
};
const dependencyLock = {
  lockfileVersion: 1,
  configVersion: 0,
  workspaces: dependencyWorkspaces,
  packages: dependencyPackages,
};
const dependencyEligible = [
  "lib/test/owner.test.ts",
  "pkg/test/consumer.test.ts",
  "scripts/direct.test.ts",
  "test/lock-reader.test.ts",
  "test/manifest-reader.test.ts",
  "test/unrelated.test.ts",
];

const dependencyFixture = async (): Promise<string> => {
  const root = await fixture();
  await put(root, "package.json", JSON.stringify({ name: "@demo/root", workspaces: ["pkg", "lib"] }));
  await put(root, "pkg/package.json", JSON.stringify(dependencyWorkspaces.pkg));
  await put(root, "lib/package.json", JSON.stringify(dependencyManifest));
  await put(root, "lib/src/feature.ts", "export {};\n");
  await put(root, "lib/test/owner.test.ts", "export {};\n");
  await put(root, "pkg/test/consumer.test.ts", 'import "@demo/lib/feature";\n');
  await put(root, "scripts/direct.test.ts", 'import "@demo/lib/feature";\n');
  await put(root, "test/lock-reader.test.ts", 'void Bun.file("bun.lock");\n');
  await put(root, "test/manifest-reader.test.ts", 'void Bun.file("lib/package.json");\n');
  await put(root, "test/unrelated.test.ts", "export {};\n");
  await put(root, "bun.lock", JSON.stringify(dependencyLock));
  await commitBase(root);
  return root;
};

test.each([
  ["devDependencies", ["lib/test/owner.test.ts", "test/manifest-reader.test.ts"]],
  [
    "dependencies",
    [
      "lib/test/owner.test.ts",
      "pkg/test/consumer.test.ts",
      "scripts/direct.test.ts",
      "test/manifest-reader.test.ts",
    ],
  ],
] as const)("attributes a workspace %s edit", async (field, selected) => {
  const root = await dependencyFixture();
  await put(
    root,
    "lib/package.json",
    JSON.stringify({
      ...dependencyManifest,
      [field]: { ...(field === "dependencies" ? dependencyManifest.dependencies : {}), added: "^1" },
    }),
  );

  const result = await selectAffectedTests({
    root,
    changed: ["lib/package.json"],
    eligible: dependencyEligible,
    baseRef: "HEAD",
  });

  expect(result.broadReason).toBeUndefined();
  expect(result.selected).toEqual(selected);
});

test("attributes a transitive lockfile resolution edit to its runtime owners and lock readers", async () => {
  const root = await dependencyFixture();
  const next = JSON.stringify({
    ...dependencyLock,
    packages: { ...dependencyPackages, leaf: ["leaf@1.0.1", "", {}, "sha512-new-leaf"] },
  });
  // Bun's text lockfile allows JSONC comments and trailing commas.
  await put(root, "bun.lock", `// fixture lockfile\n${next.slice(0, -1)},}\n`);

  const result = await selectAffectedTests({
    root,
    changed: ["bun.lock"],
    eligible: dependencyEligible,
    baseRef: "HEAD",
  });

  expect(result.broadReason).toBeUndefined();
  expect(result.selected).toEqual([
    "lib/test/owner.test.ts",
    "pkg/test/consumer.test.ts",
    "scripts/direct.test.ts",
    "test/lock-reader.test.ts",
  ]);
});

test.each([
  ["!RESERVED_PLUGIN_STATE_NAMES.has(id)", false],
  ["RESERVED_PLUGIN_STATE_NAMES.has(id)", true],
  ["load(RESERVED_PLUGIN_STATE_NAMES)", true],
  ["[...RESERVED_PLUGIN_STATE_NAMES]", true],
  ['Bun.file("bun.lock")', true],
] as const)("recognizes the plugin name denylist without losing a reader: %s", async (use, reads) => {
  const root = await dependencyFixture();
  const reader = "scripts/plugin.test.ts";
  await put(root, reader, 'import "../state-store/src/plugin";');
  await put(
    root,
    "state-store/src/plugin.ts",
    `const RESERVED_PLUGIN_STATE_NAMES = new Set(["bun.lock"]); export const check = id => ${use};`,
  );
  const result = await selectAffectedTests({
    root,
    changed: ["bun.lock"],
    baseRef: "HEAD",
    eligible: [reader, "test/lock-reader.test.ts"],
  });
  expect(result.selected).toEqual([...(reads ? [reader] : []), "test/lock-reader.test.ts"]);
});

test("a dev-only manifest and lockfile edit stays with its owner and file readers", async () => {
  const root = await dependencyFixture();
  const devDependencies = { added: "^1" };
  await put(root, "lib/package.json", JSON.stringify({ ...dependencyManifest, devDependencies }));
  await put(
    root,
    "bun.lock",
    JSON.stringify({
      ...dependencyLock,
      workspaces: { ...dependencyWorkspaces, lib: { ...dependencyWorkspaces.lib, devDependencies } },
      packages: { ...dependencyPackages, added: ["added@1.0.0", "", {}, "sha512-added"] },
    }),
  );

  const result = await selectAffectedTests({
    root,
    changed: ["bun.lock", "lib/package.json"],
    eligible: dependencyEligible,
    baseRef: "HEAD",
  });

  expect(result.broadReason).toBeUndefined();
  expect(result.selected).toEqual([
    "lib/test/owner.test.ts",
    "test/lock-reader.test.ts",
    "test/manifest-reader.test.ts",
  ]);
});

test.each([
  [
    "a stale workspace",
    {
      ...dependencyLock,
      workspaces: {
        "": dependencyWorkspaces[""],
        pkg: dependencyWorkspaces.pkg,
        old: dependencyWorkspaces.lib,
      },
    },
  ],
  [
    "an invalid registry tuple",
    { ...dependencyLock, packages: { ...dependencyPackages, leaf: ["leaf@2", "", {}] } },
  ],
  ["an unknown format version", { ...dependencyLock, lockfileVersion: 2 }],
  ["an override change", { ...dependencyLock, overrides: { leaf: "1.0.1" } }],
  [
    "an unowned package change",
    {
      ...dependencyLock,
      packages: { ...dependencyPackages, orphan: ["orphan@1.0.0", "", {}, "sha512-orphan"] },
    },
  ],
] as const)("keeps a broad lockfile selection with %s", async (_reason, lockfile) => {
  const root = await dependencyFixture();
  await put(root, "bun.lock", JSON.stringify(lockfile));

  const result = await selectAffectedTests({
    root,
    changed: ["bun.lock"],
    eligible: dependencyEligible,
    baseRef: "HEAD",
  });

  expect(result.broadReason).toBeDefined();
  expect(result.selected).toEqual(dependencyEligible);
});

test("resolves scoped nested placements and follows a removed dependency through the base graph", async () => {
  const root = await dependencyFixture();
  const nested = "@scope/base/@scope/leaf";
  const workspaces = {
    ...dependencyWorkspaces,
    pkg: { name: "@demo/pkg", dependencies: { "@scope/leaf": "^2" } },
    lib: { name: "@demo/lib", devDependencies: { "@scope/base": "^1" } },
  };
  const packages = {
    ...dependencyPackages,
    "@scope/base": ["@scope/base@1", "", { dependencies: { "@scope/leaf": "^1" } }, "sha512-base"],
    "@scope/leaf": ["@scope/leaf@2", "", {}, "sha512-hoisted"],
  };
  const lock = (entries: object) => JSON.stringify({ ...dependencyLock, workspaces, packages: entries });
  await put(root, "bun.lock", lock({ ...packages, [nested]: ["@scope/leaf@1", "", {}, "sha512-nested"] }));
  await commitBase(root);
  await put(root, "bun.lock", lock(packages));
  const result = await selectAffectedTests({
    root,
    changed: ["bun.lock"],
    eligible: dependencyEligible,
    baseRef: "HEAD",
  });
  expect(result.selected).toEqual(["lib/test/owner.test.ts", "test/lock-reader.test.ts"]);
});

test("includes readers that build fixture manifest paths one segment at a time", async () => {
  const root = await fixture();
  await put(
    root,
    "pkg/test/helper.ts",
    'void Bun.file(join(root, "docs", "guides", "demo", "fixtures", "app", "package.json"));',
  );
  await put(root, "pkg/test/reader.test.ts", 'import "./helper";');
  const result = await selectAffectedTests({
    root,
    changed: ["docs/guides/demo/fixtures/app/package.json"],
    eligible: ["pkg/test/reader.test.ts", "pkg/test/other.test.ts"],
  });
  expect(result.selected).toEqual(["pkg/test/reader.test.ts"]);
});

test("uses fixture references in imported helpers for sibling include files", async () => {
  const root = await fixture();
  await put(root, "pkg/test/fixture.test.ts", 'import "./helper";\n');
  await put(root, "pkg/test/helper.ts", 'new Bun.Glob("docs/guides/**/fixtures/**/.lando.yml");\n');
  await put(root, "pkg/test/unrelated.test.ts", "export {};\n");
  const result = await selectAffectedTests({
    root,
    changed: ["docs/guides/example/fixtures/demo/.lando.tasks.yml"],
    eligible: ["pkg/test/fixture.test.ts", "pkg/test/unrelated.test.ts"],
  });
  expect(result.selected).toEqual(["pkg/test/fixture.test.ts"]);
  expect(result.fixtureTests).toEqual(["pkg/test/fixture.test.ts"]);
  expect(result.unmatched).toEqual([]);
});

const toolingFixtureFiles = ["package.json", "bun.lock", "tsconfig.app.json", ".bun-version", "bunfig.toml"];

test.each(
  ["docs/guides/demo/fixtures/app", "recipes/demo/fixtures/app"].flatMap((directory) =>
    toolingFixtureFiles.map((file) => [directory, file] as const),
  ),
)("selects only direct unit-test readers of %s/%s", async (directory, file) => {
  const root = await fixture();
  const changed = `${directory}/${file}`;
  await put(root, changed, "");
  await put(root, "pkg/test/reader.test.ts", `void Bun.file(${JSON.stringify(changed)});\n`);
  await put(root, "pkg/test/unrelated.test.ts", "export {};\n");

  const result = await selectAffectedTests({
    root,
    changed: [changed],
    eligible: ["pkg/test/reader.test.ts", "pkg/test/unrelated.test.ts"],
  });

  expect(result.selected).toEqual(["pkg/test/reader.test.ts"]);
  expect(result.fixtureTests).toEqual(["pkg/test/reader.test.ts"]);
});

test("reports shadowed computed calls as uncertain, with stable zero selection", async () => {
  const root = await fixture();
  await put(
    root,
    "pkg/test/a.test.ts",
    'const target = "./known"; function f(target: string) { return import(target); }\n',
  );
  await put(root, "pkg/test/known.ts", "export {};\n");
  const result = await selectAffectedTests({
    root,
    changed: ["pkg/src/unused.ts"],
    eligible: ["pkg/test/a.test.ts"],
  });
  expect(result.selected).toEqual([]);
  expect(result.unmatched).toEqual(["pkg/src/unused.ts"]);
  expect(result.uncertain).toContain("pkg/test/a.test.ts:1: computed import/require");
});

const printedUnitSelection = (changed: readonly string[]): readonly string[] => {
  const selection: Selection = {
    changed,
    eligibleCount: 0,
    selected: [],
    witnesses: new Map(),
    fixtureTests: [],
    priorTests: [],
    sharedPreloadTests: [],
    preloadGlobalTests: [],
    unmatched: [],
    uncertain: [],
    manifestFields: new Map(),
    tsconfigPaths: [],
  };
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: readonly unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    printUnitSelection({
      result: selection,
      base: "origin/main",
      explicitPaths: false,
      guideSelectedPaths: new Set(),
    });
  } finally {
    console.log = original;
  }
  return lines;
};

test("names the schema-contracts preset when a schema path changed", () => {
  for (const path of ["sdk/src/schema/landofile.ts", "scripts/persisted-stores/internal-stores.ts"]) {
    const hint = printedUnitSelection([path]).find((line) => line.includes("schema-contracts"));
    expect(hint ?? "", path).toContain("bun run test:selection schema-contracts");
    expect(hint ?? "", path).toContain("bun run codegen");
  }
});

test("prints no schema-contracts hint for a change outside the schema paths", () => {
  const lines = printedUnitSelection(["core/src/cli/run.ts"]);
  expect(lines.some((line) => line.includes("schema-contracts"))).toBe(false);
});

test("reports unresolved workspace exports", async () => {
  const root = await fixture();
  await put(root, "pkg/test/a.test.ts", 'import "@demo/lib/missing";\n');
  const result = await selectAffectedTests({
    root,
    changed: ["lib/src/feature.ts"],
    eligible: ["pkg/test/a.test.ts"],
  });
  expect(result.uncertain).toContain("pkg/test/a.test.ts:1: unresolved workspace export @demo/lib/missing");
});

test("runs only exact selected paths and preserves a failing child exit", async () => {
  const root = await fixture();
  const selected = "pkg/test/one with space.test.ts";
  await put(
    root,
    selected,
    'import { test } from "bun:test"; test("one", async () => { await Bun.write("ran.txt", "selected"); });\n',
  );
  const decoy = `docs/test/${selected}`;
  await put(
    root,
    decoy,
    'import { test } from "bun:test"; test("decoy", () => { throw new Error("decoy ran"); });\n',
  );
  const plan = affectedGuideRunPlan(
    { root, guides: [], diagnostics: [], selectedPaths: [], sourceOwnership: [] },
    {},
  );
  const run = (path: string) => runAffectedChildren({ root, unitFiles: [path], plan, env: process.env });

  expect(await run(selected)).toBe(0);
  expect(await Bun.file(join(root, "ran.txt")).text()).toBe("selected");
  expect(await run(decoy)).toBe(1);
});

test(
  "finds the historical schema regressions in the current repository",
  async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const expected = [
      "engine/test/services/landofile.test.ts",
      "landofile/test/pipeline/golden-corpus.test.ts",
      "sdk/test/schema/json-schema-authoring.test.ts",
      "sdk/test/schema/landofile-parity.test.ts",
    ];
    const result = await selectAffectedTests({
      root,
      changed: ["sdk/src/schema/landofile.ts", "sdk/src/schema/json-schema.ts"],
      eligible: expected,
    });
    expect(result.selected).toEqual(expected);
    expect(result.fixtureTests).toEqual([]);
    expect(result.unmatched).toEqual([]);
  },
  { timeout: 20_000 },
);

test(
  "finds the historical guide fixture regressions",
  async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const eligible = [
      "landofile/test/pipeline/golden-corpus.test.ts",
      "sdk/test/schema/landofile-parity.test.ts",
    ];
    const fixtureResult = await selectAffectedTests({
      root,
      changed: ["docs/guides/flags-and-args/fixtures/flags-demo/.lando.tasks.yml"],
      eligible,
    });
    expect(fixtureResult.selected).toEqual(eligible);
    expect(fixtureResult.fixtureTests).toEqual(eligible);
  },
  { timeout: 20_000 },
);

test(
  "finds the historical digest regression",
  async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const eligible = [
      "landofile/test/pipeline/golden-corpus.test.ts",
      "sdk/test/schema/landofile-parity.test.ts",
    ];
    const digestResult = await selectAffectedTests({
      root,
      changed: ["landofile/test/fixtures/golden-corpus-digests.json"],
      eligible,
    });
    expect(digestResult.selected).toContain("landofile/test/pipeline/golden-corpus.test.ts");
  },
  { timeout: 20_000 },
);

test(
  "attributes bundled plugins to composition readers instead of every test",
  async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const reader = "engine/test/operations/app-config-candidate.test.ts";
    const direct = "plugins/renderer-lando/test/plugin-descriptor.test.ts";
    const unrelated = "paths/test/containment.test.ts";
    const result = await selectAffectedTests({
      root,
      changed: ["plugins/renderer-lando/src/index.ts"],
      eligible: [reader, direct, unrelated],
    });
    expect(result.selected).toEqual([reader, direct]);
    expect(result.preloadGlobalTests).toEqual([reader]);
    expect(result.sharedPreloadTests).toEqual([]);
  },
  { timeout: 20_000 },
);

test(
  "selects every canonical eligible test for the repository preload roots",
  async () => {
    const eligible = await collectShardedTestFiles();
    const result = await selectAffectedTests({
      root: resolve(import.meta.dirname, "../../.."),
      changed: ["scripts/test-preload-roots.ts"],
      eligible,
    });
    expect(result.selected).toEqual(eligible);
    // A test that names the preload file, or imports a runner that does, keeps that import witness.
    const preloads = ["scripts/test-preload.ts", "scripts/test-preload-teardown.ts"];
    const viaPreload = eligible.filter((test) => preloads.includes(result.witnesses.get(test)?.[1] ?? ""));
    expect(result.sharedPreloadTests).toEqual(viaPreload);
    expect(result.unmatched).toEqual([]);
  },
  { timeout: 20_000 },
);

const guideFile = (id: string, scenarios: string): string => `---
id: ${id}
provider: test
platforms: [darwin, linux, win32]
---

# ${id}

<Guide>
${scenarios}
</Guide>
`;

const step = (name: string): string =>
  `  <Step name="${name}">
    <Run command="version" />
  </Step>`;

const scenario = (id: string, props = ""): string =>
  `  <Scenario id="${id}"${props}>
${step("run")}
  </Scenario>`;

const guideRepository = async (): Promise<string> => {
  const root = await fixture();
  await put(
    root,
    "docs/guides/demo.mdx",
    guideFile(
      "demo",
      [
        scenario("runs"),
        scenario("darwin-only", ' platforms={["darwin"]}'),
        scenario("live", ' layer="e2e"'),
        `  <Scenario id="authored-skip">
    <Skip reason="never runs against the provider">
${step("run")}
    </Skip>
  </Scenario>`,
      ].join("\n"),
    ),
  );
  await put(
    root,
    "docs/guides/variant-demo.mdx",
    `---
id: variant-demo
provider: test
axes:
  mode: [one, two]
variants:
  two:
    skip:
      reason: this cell is not supported yet
---

<Guide>
  <Scenario id="modes">
    <Tabs axis="mode">
      <Tab name="one">
${step("run")}
      </Tab>
      <Tab name="two">
${step("run")}
      </Tab>
    </Tabs>
  </Scenario>
</Guide>
`,
  );
  await put(root, "docs/guides/live-demo.mdx", guideFile("live-demo", scenario("live", ' layer="e2e"')));
  await put(root, "docs/guides/demo/fixtures/app/.lando.yml", "name: demo\n");
  await put(root, "docs/guides/demo/cases.cases.ts", "export const cases = [];\n");
  await put(root, "pkg/src/covered.ts", "export const covered = 1;\n");
  await put(root, "pkg/src/uncovered.ts", "export const uncovered = 1;\n");
  await put(root, "pkg/src/live.ts", "export const live = 1;\n");
  await put(root, "pkg/test/covered.test.ts", 'import "../src/covered";\n');
  await git(root, "add", ".");
  await git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  return root;
};

const demoEntries: readonly HomeGuideEntry[] = [
  { feature: "demo", guide: "docs/guides/demo.mdx", sources: ["pkg/src/covered.ts"] },
  { feature: "live-demo", guide: "docs/guides/live-demo.mdx", sources: ["pkg/src/live.ts"] },
  { feature: "variant-demo", guide: "docs/guides/variant-demo.mdx", sources: ["pkg/src/uncovered.ts"] },
];

const guideIdsFor = async (root: string, changed: readonly string[]): Promise<readonly string[]> => {
  const selection = await selectAffectedGuides({
    root,
    changed,
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  expect(selection.diagnostics).toEqual([]);
  return selection.guides.map((guide) => guide.guideId);
};

test("a covered source, a guide page, and a fixture each select their guide", async () => {
  const root = await guideRepository();
  expect(await guideIdsFor(root, ["pkg/src/covered.ts"])).toEqual(["demo"]);
  expect(await guideIdsFor(root, ["docs/guides/variant-demo.mdx"])).toEqual(["variant-demo"]);
  expect(await guideIdsFor(root, ["docs/guides/demo/fixtures/app/.lando.yml"])).toEqual(["demo"]);
});

test("source ownership includes unit-selected unmapped paths and explicit owners", async () => {
  const root = await guideRepository();
  await put(root, "pkg/src/shared.ts", "export const value = 1;\n");
  await put(root, "pkg/test/shared.test.ts", 'import "../src/shared";\n');
  const unit = await selectAffectedTests({
    root,
    changed: ["pkg/src/shared.ts", "pkg/src/covered.ts"],
    eligible: ["pkg/test/covered.test.ts", "pkg/test/shared.test.ts"],
  });
  expect(unit.selected).toEqual(["pkg/test/covered.test.ts", "pkg/test/shared.test.ts"]);
  expect(unit.unmatched).toEqual([]);
  const selection = await selectAffectedGuides({ root, changed: unit.changed, entries: demoEntries });
  expect(selection.sourceOwnership).toEqual([
    { path: "pkg/src/covered.ts", owners: [{ feature: "demo", guide: "docs/guides/demo.mdx" }] },
    { path: "pkg/src/shared.ts", owners: [] },
  ]);
  expect(selection.guides.map(({ guideId }) => guideId)).toEqual(["demo"]);
  expect(selection.selectedPaths).toEqual(["pkg/src/covered.ts"]);
  expect(formatSourceOwnershipReport(selection)).toBe(
    "[test-affected] source ownership (advisory): mapped=1 unmapped=1\n" +
      "  pkg/src/covered.ts -> demo: docs/guides/demo.mdx\n" +
      "  pkg/src/shared.ts -> no explicit home-guide source owner",
  );
});

test("source ownership retains both rename names and an unmapped deletion", async () => {
  const root = await guideRepository();
  await git(root, "mv", "pkg/src/covered.ts", "pkg/src/covered-new.ts");
  await rm(resolve(root, "pkg/src/uncovered.ts"));
  const changed = await discoverChanges(root, { kind: "working-tree", baseRef: "HEAD" });
  const selection = await selectAffectedGuides({
    root,
    changed: changed.paths,
    entries: [{ feature: "demo", guide: "docs/guides/demo.mdx", sources: ["pkg/src/covered*.ts"] }],
  });
  expect(selection.diagnostics).toEqual([]);
  expect(selection.sourceOwnership).toEqual([
    { path: "pkg/src/covered-new.ts", owners: [{ feature: "demo", guide: "docs/guides/demo.mdx" }] },
    { path: "pkg/src/covered.ts", owners: [{ feature: "demo", guide: "docs/guides/demo.mdx" }] },
    { path: "pkg/src/uncovered.ts", owners: [] },
  ]);
});

test("source ownership preserves exact-path deletion validation before and after staging", async () => {
  const root = await guideRepository();
  await rm(resolve(root, "pkg/src/covered.ts"));
  const options = { root, changed: ["pkg/src/covered.ts"], entries: demoEntries };
  const unstaged = await selectAffectedGuides(options);
  expect(unstaged.sourceOwnership[0]?.owners).toEqual([{ feature: "demo", guide: "docs/guides/demo.mdx" }]);
  await git(root, "add", "-A");
  const staged = await selectAffectedGuides(options);
  expect(staged.diagnostics.map(({ code }) => code)).toContain("registry.unmatched-source");
  expect(staged.sourceOwnership).toEqual([]);
  expect(staged.guides).toEqual([]);
  expect(formatSourceOwnershipReport(staged)).toBe(
    "[test-affected] source ownership (advisory): unavailable (see home-guide diagnostics)",
  );
});

test("a shared fixture selects all discovered consumers, including unmapped guides and recipe READMEs", async () => {
  const root = await guideRepository();
  const consumer = (id: string) =>
    guideFile(
      id,
      `<Scenario id="uses-fixture"><Step name="fixture"><UseFixture name="shared" /><Run command="version" /></Step></Scenario>`,
    );
  await put(root, "docs/guides/demo.mdx", consumer("demo"));
  await put(root, "docs/guides/unmapped.mdx", consumer("unmapped"));
  await put(root, "recipes/example/README.mdx", consumer("recipe-example"));
  await put(root, "docs/guides/invalid.mdx", "---\nid: [broken\n---\n");
  const changed = "docs/guides/fixtures/shared/deleted.txt";
  await put(root, changed, "removed fixture file\n");
  await rm(resolve(root, changed));
  const selection = await selectAffectedGuides({ root, changed: [changed], entries: demoEntries });
  expect(selection.diagnostics).toEqual([]);
  expect(selection.guides.map((guide) => guide.guideId)).toEqual(["demo", "unmapped", "recipe-example"]);
  expect(selection.selectedPaths).toEqual([changed]);
  expect(selection.sourceOwnership).toEqual([{ path: changed, owners: [] }]);

  await put(root, "docs/guides/demo/fixtures/shared/local.txt", "local fixture\n");
  expect(await guideIdsFor(root, [changed])).toEqual(["unmapped", "recipe-example"]);
  expect(await guideIdsFor(root, ["docs/guides/demo/fixtures/shared/local.txt"])).toEqual(["demo"]);
});

test("shared fixture selection keeps directory boundaries and excludes case files", async () => {
  const root = await guideRepository();
  await put(
    root,
    "docs/guides/demo.mdx",
    guideFile(
      "demo",
      '<Scenario id="uses"><Step name="fixture"><UseFixture name="shared" /><Run command="version" /></Step></Scenario>',
    ),
  );
  for (const changed of [
    "docs/guides/fixtures/shared-sibling/file.txt",
    "docs/guides/fixtures/shared/example.cases.ts",
    "docs/guides/fixtures/unreferenced/file.txt",
  ]) {
    expect(await guideIdsFor(root, [changed])).toEqual([]);
  }
});

test("a guide page under the shared fixture root is not itself a fixture dependency", async () => {
  const root = await guideRepository();
  const changed = "docs/guides/fixtures/nested.mdx";
  await put(root, changed, guideFile("nested", scenario("runs")));
  const result = await selectAffectedGuides({ root, changed: [changed], entries: demoEntries });
  expect(result.diagnostics).toEqual([]);
  expect(result.guides.map((guide) => [guide.guideId, guide.reasons])).toEqual([
    ["nested", [`${changed} guide changed`]],
  ]);
});

test("a companion selects its guide on add or removal and honors the case skip", async () => {
  const root = await guideRepository();
  const path = "docs/guides/demo.cases.ts";
  expect(await guideIdsFor(root, [path])).toEqual(["demo"]);
  await put(
    root,
    path,
    `export const cases = [{
    id: "compare", reason: "Compare version results", layer: "scenario", tags: [],
    skip: { reason: "Waiting for another version" }, run: context => context.runCli("version")
  }];`,
  );
  const selection = await selectAffectedGuides({ root, changed: [path], entries: demoEntries });
  expect(selection.diagnostics).toEqual([]);
  expect(selection.selectedPaths).toEqual([path]);
  expect(selection.guides[0]?.variants.find((v) => v.scenarioId === "compare")).toMatchObject({
    layer: "scenario",
    skip: { reason: "Waiting for another version" },
  });
});

test("an unowned case file and an uncovered source select no guide", async () => {
  const root = await guideRepository();
  const orphan = "docs/guides/demo/fixtures/app/orphan.cases.ts";
  await put(root, orphan, "export const cases = [];\n");
  expect(await guideIdsFor(root, [orphan])).toEqual([]);
  expect(await guideIdsFor(root, ["docs/guides/demo/cases.cases.ts"])).toEqual([]);
  expect(await guideIdsFor(root, ["pkg/src/not-covered-anywhere.ts"])).toEqual([]);
});

test("guide selection leaves the unit selection unchanged", async () => {
  const root = await guideRepository();
  const eligible = ["pkg/test/covered.test.ts"];
  const unit = await selectAffectedTests({ root, changed: ["pkg/src/covered.ts"], eligible });
  const withGuide = await selectAffectedTests({
    root,
    changed: ["pkg/src/covered.ts", "docs/guides/demo.mdx"],
    eligible,
  });
  expect(withGuide.selected).toEqual(unit.selected);
  expect(withGuide.witnesses.get("pkg/test/covered.test.ts")).toEqual(
    unit.witnesses.get("pkg/test/covered.test.ts"),
  );
});

test("lists each variant with the compiler's skip kind for this host", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts", "pkg/src/uncovered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {});
  const byScenario = (guideId: string) =>
    new Map(
      plan.guides
        .find((guide) => guide.guideId === guideId)
        ?.variants.map((variant) => [
          variant.label === "" ? variant.scenarioId : `${variant.scenarioId} ${variant.label}`,
          variant,
        ]),
    );
  const demo = byScenario("demo");
  expect(demo.get("runs")?.state).toBe("will-run");
  expect(demo.get("darwin-only")?.skip?.kind).toBe("platform");
  expect(demo.get("authored-skip")?.skip?.kind).toBe("authored");
  expect(demo.get("live")?.state).toBe("e2e-not-admitted");
  expect(demo.size).toBe(4);

  const variant = byScenario("variant-demo");
  expect(variant.size).toBe(2);
  expect(variant.get("modes mode=one")?.state).toBe("will-run");
  expect(variant.get("modes mode=two")?.skip?.kind).toBe("variant");
});

test.each([6, 7])(
  "lists PR CI admission separately from local admission (%d extra candidates)",
  async (count) => {
    const root = await guideRepository();
    const guide = "docs/guides/live-demo.mdx";
    await put(
      root,
      guide,
      guideFile(
        "live-demo",
        [
          scenario("long", ' layer="e2e" timeout={900000}'),
          scenario("smoke", ' layer="e2e" timeout={900000} tags={["@smoke"]}'),
          scenario("windows", ' layer="e2e" platforms={["win32"]}'),
          ...Array.from({ length: count }, (_, i) =>
            scenario(`candidate-${i}`, ' layer="e2e" platforms={["linux"]} timeout={600000}'),
          ),
        ].join("\n"),
      ),
    );
    const selection = await selectAffectedGuides({
      root,
      changed: [guide],
      entries: demoEntries,
      host: { platform: "win32", arch: "x64" },
    });
    expect(selection.diagnostics).toEqual([]);
    const plan = affectedGuideRunPlan(selection, {});

    const lines: string[] = [];
    const original = console.log;
    try {
      console.log = (line: string) => lines.push(line);
      printGuides(plan);
    } finally {
      console.log = original;
    }

    expect(lines.find((line) => line.includes("live-demo:long:"))).toMatch(
      /PR CI:.*nightly.*900000ms\s*>\s*600000ms/,
    );
    expect(lines.find((line) => line.includes("live-demo:smoke:"))).toMatch(/PR CI:.*run/);
    expect(lines.find((line) => line.includes("live-demo:windows:"))).toMatch(/PR CI:.*skip.*linux/i);
    const candidates = lines.filter((line) => line.includes("live-demo:candidate-"));
    expect(candidates).toHaveLength(count);
    for (const line of candidates) {
      expect(line).toMatch(count === 6 ? /PR CI:.*run/ : /PR CI:.*nightly.*7.*6/);
    }
  },
);

test("PR CI admission on an arm64 Linux host is judged for Linux x64", async () => {
  const root = await guideRepository();
  const guide = "docs/guides/live-demo.mdx";
  await put(
    root,
    guide,
    guideFile(
      "live-demo",
      [
        scenario("x64-only", ' layer="e2e" platforms={["linux-x64"]}'),
        scenario("arm64-only", ' layer="e2e" platforms={["linux-arm64"]}'),
      ].join("\n"),
    ),
  );
  const selection = await selectAffectedGuides({
    root,
    changed: [guide],
    entries: demoEntries,
    host: { platform: "linux", arch: "arm64" },
  });
  expect(selection.diagnostics).toEqual([]);
  const skips = selection.guides[0]?.variants.map(({ scenarioId, skip, prCiSkip }) => [
    scenarioId,
    skip?.kind,
    prCiSkip?.kind,
  ]);
  expect(skips).toEqual([
    ["x64-only", "platform", undefined],
    ["arm64-only", undefined, "platform"],
  ]);
});

test("e2e variants count as not admitted until the caller sets LANDO_GUIDE_E2E=1", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const notAdmitted = summarizeAffectedGuides(selection, {});
  expect(notAdmitted.e2eNotAdmitted).toBe(1);
  expect(notAdmitted.willRun).toBe(1);
  expect(notAdmitted.skipped).toBe(2);

  const admitted = summarizeAffectedGuides(selection, { LANDO_GUIDE_E2E: "1" });
  expect(admitted.e2eNotAdmitted).toBe(0);
  expect(admitted.willRun).toBe(2);
});

test("an e2e-only selection has no guide command until the caller admits e2e", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/live.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });

  const notAdmitted = affectedGuideRunPlan(selection, {});
  expect(notAdmitted.summary.willRun).toBe(0);
  expect(notAdmitted.command).toBeUndefined();
  expect(notAdmitted.e2eCommand).toContain("docs/guides/live-demo.mdx");
  expect(notAdmitted.notRun).toContain("1 e2e variant in docs/guides/live-demo.mdx (not admitted)");
  expect(affectedRunOutcome(notAdmitted, false)).toBe(1);
  expect(affectedRunOutcome(notAdmitted, true)).toBe(0);
  const report = nothingExecutedReport(notAdmitted);
  expect(report[0]).toBe(
    "[test-affected] nothing was executed: 1 e2e variant is not admitted (set LANDO_GUIDE_E2E=1 with LANDO_SCENARIO_E2E_BINARY and LANDO_TEST_PODMAN_SOCKET).",
  );
  expect(report[1]).toContain(
    "LANDO_GUIDE_E2E=1 LANDO_SCENARIO_E2E_BINARY=core/dist/lando LANDO_TEST_PODMAN_SOCKET=/path/to/podman.sock bun run dev:guides docs/guides/live-demo.mdx --once",
  );
  expect(report).toHaveLength(4);

  const admitted = affectedGuideRunPlan(selection, { LANDO_GUIDE_E2E: "1" });
  expect(admitted.summary.willRun).toBe(1);
  expect(admitted.command).toEqual([
    process.execPath,
    "run",
    "scripts/dev-guides.ts",
    "--once",
    "docs/guides/live-demo.mdx",
  ]);
  expect(admitted.notRun).toBeUndefined();
});

test("the run plan invokes dev:guides once with the caller's environment", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const env = { LANDO_GUIDE_E2E: undefined as string | undefined };
  const plan = affectedGuideRunPlan(selection, env);
  expect(plan.command).toEqual([
    process.execPath,
    "run",
    "scripts/dev-guides.ts",
    "--once",
    "docs/guides/demo.mdx",
  ]);
  expect(plan.env).toBe(env);
  expect(plan.e2eCommand).toContain("LANDO_GUIDE_E2E=1");
  expect(plan.e2eCommand).toContain("bun run dev:guides docs/guides/demo.mdx --once");
});

test("the run plan has no command when every variant is skipped", async () => {
  const root = await fixture();
  await put(
    root,
    "docs/guides/skips-only.mdx",
    guideFile("skips-only", scenario("darwin-only", ' platforms={["darwin"]}')),
  );
  await put(root, "pkg/src/skipped.ts", "export const skipped = 1;\n");
  await git(root, "add", ".");
  await git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/skipped.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: [
      { feature: "skips-only", guide: "docs/guides/skips-only.mdx", sources: ["pkg/src/skipped.ts"] },
    ],
  });
  const plan = affectedGuideRunPlan(selection, {});
  expect(plan.command).toBeUndefined();
  expect(plan.summary.willRun).toBe(0);
  expect(plan.summary.skipped).toBe(1);
});

test("the e2e command uses the caller's binary and socket and names every e2e-bearing guide", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts", "pkg/src/live.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {
    LANDO_SCENARIO_E2E_BINARY: "/tmp/lando",
    LANDO_TEST_PODMAN_SOCKET: "/tmp/podman.sock",
  });
  expect(plan.e2eCommand).toContain("LANDO_SCENARIO_E2E_BINARY=/tmp/lando");
  expect(plan.e2eCommand).toContain("LANDO_TEST_PODMAN_SOCKET=/tmp/podman.sock");
  expect(plan.e2eCommand).toContain(
    "bun run dev:guides docs/guides/demo.mdx docs/guides/live-demo.mdx --once",
  );
  expect(plan.e2eCommand).not.toContain("<");
  expect(plan.e2eHints).toEqual([]);
});

test("the e2e command uses a built core/dist/lando and only the socket path needs replacing", async () => {
  const root = await guideRepository();
  await put(root, "core/dist/lando", "#!/bin/sh\n");
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {});
  expect(plan.e2eCommand).toContain("LANDO_SCENARIO_E2E_BINARY=core/dist/lando");
  expect(plan.e2eCommand).toContain("LANDO_TEST_PODMAN_SOCKET=/path/to/podman.sock");
  expect(plan.e2eCommand).not.toContain("<");
  expect(plan.e2eHints).toHaveLength(1);
  expect(plan.e2eHints[0]).toContain("replace /path/to/podman.sock");
});

test("the e2e command still names core/dist/lando when it is not built, plus the build hint", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {});
  expect(plan.e2eCommand).toContain("LANDO_SCENARIO_E2E_BINARY=core/dist/lando");
  expect(plan.e2eCommand).not.toContain("<");
  expect(plan.e2eHints.some((hint) => hint.includes("(cd core && bun run build)"))).toBe(true);
});

test("the not-executed reason names each cause in a mixed selection", () => {
  const base = { guides: 1, variants: 4, willRun: 0 };
  const skippedOnly = notExecutedReason({ ...base, skipped: 2, e2eNotAdmitted: 0 });
  expect(skippedOnly).toContain("2 selected guide variants are skipped by rule");
  expect(skippedOnly).not.toContain("e2e");

  const e2eOnly = notExecutedReason({ ...base, skipped: 0, e2eNotAdmitted: 3 });
  expect(e2eOnly).toContain("3 e2e variants are not admitted");
  expect(e2eOnly).not.toContain("skipped by rule");

  const both = notExecutedReason({ ...base, skipped: 1, e2eNotAdmitted: 1 });
  expect(both).toContain("1 selected guide variant is skipped by rule");
  expect(both).toContain("1 e2e variant is not admitted");
  expect(both).toContain(" and ");

  expect(notExecutedReason({ ...base, skipped: 0, e2eNotAdmitted: 0 })).toContain(
    "no unit test file and no home-guide scenario variant was selected",
  );
});

test(
  "the CLI succeeds after the unit pass but reports the e2e variants it did not run",
  async () => {
    const root = resolve(import.meta.dirname, "../../..");
    // The marker says an enclosing heavy command holds a reservation, so a focused run of this
    // file never reserves from the real host-wide budget or starts a systemd scope.
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "LANDO_GUIDE_E2E")),
      [HEAVY_ENV.held]: "test",
    };
    // Built at run time: a literal guide path would make the CLI's own selection
    // include this test file, whose child would then spawn the CLI again.
    const guidePath = ["docs", "guides", "recipes", "drupal-production-copy.mdx"].join("/");
    // CI unit-shard checkouts are depth 1 with no origin/main ref; HEAD keeps the
    // comparison local while still exercising the CLI's --run orchestration.
    const child = Bun.spawn(
      [process.execPath, "run", "scripts/test-affected.ts", "--file", guidePath, "--base", "HEAD", "--run"],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(code, `${stdout}\n${stderr}`).toBe(0);
    expect(stdout).toContain(`[test-affected] not run: 1 e2e variant in ${guidePath} (not admitted)`);
    expect(stdout).toContain("LANDO_GUIDE_E2E=1");
    expect(stdout).toContain(`bun run dev:guides ${guidePath} --once`);
    expect(`${stdout}${stderr}`).not.toContain("guide run expected");
  },
  { timeout: 180000 },
);

test("a deleted path that matches two features' globs selects both guides", async () => {
  const root = await guideRepository();
  await put(root, "docs/guides/other.mdx", guideFile("other", scenario("runs")));
  await put(root, "pkg/src/kept.ts", "export const kept = 1;\n");
  await put(root, "pkg/legacy/x.ts", "export const legacy = 1;\n");

  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/x.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: [
      { feature: "flat-sources", guide: "docs/guides/other.mdx", sources: ["pkg/src/*.ts"] },
      { feature: "nested-sources", guide: "docs/guides/demo.mdx", sources: ["pkg/**/x.ts"] },
    ],
  });
  expect(selection.diagnostics).toEqual([]);
  expect(selection.guides.map((guide) => guide.guideId).sort()).toEqual(["demo", "other"]);
});

test("reasons accumulate when a path is both a covered source and a guide", async () => {
  const root = await fixture();
  await put(root, "docs/guides/other.mdx", guideFile("other", scenario("runs")));
  await put(root, "recipes/demo/README.mdx", guideFile("recipe-demo", scenario("runs")));

  const selection = await selectAffectedGuides({
    root,
    changed: ["recipes/demo/README.mdx"],
    host: { platform: "linux", arch: "x64" },
    entries: [
      { feature: "recipe-demo", guide: "docs/guides/other.mdx", sources: ["recipes/demo/README.mdx"] },
    ],
  });
  expect(selection.diagnostics).toEqual([]);
  const reasons = selection.guides.flatMap((guide) => guide.reasons);
  expect(reasons).toContain("recipes/demo/README.mdx -> feature recipe-demo");
  expect(reasons).toContain("recipes/demo/README.mdx guide changed");
  expect(selection.selectedPaths).toContain("recipes/demo/README.mdx");
});

test("shell-quotes e2e values and guide paths only when they need it", async () => {
  const root = await guideRepository();
  await put(root, "docs/guides/with space.mdx", guideFile("spaced", scenario("live", ' layer="e2e"')));

  const selection = await selectAffectedGuides({
    root,
    changed: ["docs/guides/with space.mdx"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {
    LANDO_SCENARIO_E2E_BINARY: "/tmp/lando binary",
    LANDO_TEST_PODMAN_SOCKET: "/tmp/podman socket.sock",
  });

  expect(plan.e2eCommand).toContain("LANDO_SCENARIO_E2E_BINARY='/tmp/lando binary'");
  expect(plan.e2eCommand).toContain("LANDO_TEST_PODMAN_SOCKET='/tmp/podman socket.sock'");
  expect(plan.e2eCommand).toContain("'docs/guides/with space.mdx' --once");
  expect(plan.e2eCommand).not.toContain("<");
});

test("prints a single-quotable command for a path containing a quote", async () => {
  const root = await guideRepository();
  await put(root, "docs/guides/it's here.mdx", guideFile("quoted", scenario("live", ' layer="e2e"')));

  const selection = await selectAffectedGuides({
    root,
    changed: ["docs/guides/it's here.mdx"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {});
  expect(plan.e2eCommand).toContain(`'docs/guides/it'\\''s here.mdx'`);
});

test("the closing report also names variants skipped by rule", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {});
  expect(plan.notRun).toStartWith("not run: ");
  expect(plan.notRun).toContain("1 e2e variant in docs/guides/demo.mdx (not admitted)");
  expect(plan.notRun).toContain("2 skipped variants in docs/guides/demo.mdx (skipped by rule)");
});

test("a map with a missing guide reports diagnostics instead of crashing selection", async () => {
  const root = await fixture();
  await put(root, "pkg/src/covered.ts", "export const covered = 1;\n");

  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: [{ feature: "gone", guide: "docs/guides/gone.mdx", sources: ["pkg/src/covered.ts"] }],
  });

  expect(selection.guides).toEqual([]);
  expect(selection.diagnostics.map((diagnostic) => diagnostic.code)).toContain("registry.unknown-guide");
});

test("a map with an unparseable guide reports diagnostics instead of crashing selection", async () => {
  const root = await fixture();
  await put(root, "docs/guides/broken.mdx", "---\nid: [not, a, string]\n---\n");
  await put(root, "pkg/src/covered.ts", "export const covered = 1;\n");

  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/covered.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: [{ feature: "broken", guide: "docs/guides/broken.mdx", sources: ["pkg/src/covered.ts"] }],
  });

  expect(selection.guides).toEqual([]);
  expect(selection.diagnostics.map((diagnostic) => diagnostic.code)).toContain("registry.guide-invalid");
});

test("a fixture edit still selects its guide when an unrelated guide has invalid frontmatter", async () => {
  const root = await guideRepository();
  await put(root, "docs/guides/known.mdx", guideFile("known", scenario("runs")));
  await put(root, "docs/guides/broken.mdx", "---\nid: [not, a, string]\n---\n");
  await put(root, "docs/guides/known/fixtures/app/.lando.yml", "name: known\n");

  const selection = await selectAffectedGuides({
    root,
    changed: ["docs/guides/known/fixtures/app/.lando.yml"],
    host: { platform: "linux", arch: "x64" },
    entries: [{ feature: "known", guide: "docs/guides/known.mdx", sources: ["pkg/src/covered.ts"] }],
  });

  expect(selection.diagnostics).toEqual([]);
  expect(selection.guides.map((guide) => guide.guideId)).toEqual(["known"]);
});

test("a selected guide that fails to parse is a diagnostic naming its path", async () => {
  const root = await guideRepository();
  await put(root, "docs/guides/broken.mdx", "---\nid: [not, a, string]\n---\n");

  const selection = await selectAffectedGuides({
    root,
    changed: ["docs/guides/broken.mdx"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });

  expect(selection.guides).toEqual([]);
  expect(selection.diagnostics).toHaveLength(1);
  expect(selection.diagnostics[0]?.code).toBe("selection.guide-invalid");
  expect(selection.diagnostics[0]?.message).toContain('"docs/guides/broken.mdx"');
});

test("the unit child drops live-test opt-ins while the guide child keeps them", async () => {
  const root = await guideRepository();
  const caller: Record<string, string | undefined> = {
    LANDO_GUIDE_E2E: "1",
    LANDO_SCENARIO_E2E_BINARY: "/tmp/lando",
    LANDO_TEST_PODMAN_SOCKET: "/tmp/podman.sock",
    LANDO_TEST_DOCKER_SOCKET: "/var/run/docker.sock",
    LANDO_TEST_WINDOWS_DOCKER_SOCKET: "//./pipe/docker_engine",
    LANDO_TEST_USE_REAL_ROOTS: "1",
    LANDO_TEST_LIVE: "1",
    PATH: "/bin",
    HOME: "/home/test",
  };
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/live.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, caller);

  expect(unitTestEnvironment(caller)).toEqual({ PATH: "/bin", HOME: "/home/test" });
  expect(plan.command).toBeDefined();
  expect(plan.env).toBe(caller);
  expect(plan.env.LANDO_GUIDE_E2E).toBe("1");
  expect(plan.env.LANDO_SCENARIO_E2E_BINARY).toBe("/tmp/lando");
  expect(plan.env.LANDO_TEST_PODMAN_SOCKET).toBe("/tmp/podman.sock");
});

test("renders a PowerShell e2e command on win32", async () => {
  const root = await guideRepository();
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/live.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  const plan = affectedGuideRunPlan(selection, {}, "win32");

  expect(plan.command).toBeUndefined();
  expect(plan.e2eCommand).toBe(
    "$env:LANDO_GUIDE_E2E='1'; $env:LANDO_SCENARIO_E2E_BINARY='core\\dist\\lando.exe'; $env:LANDO_TEST_PODMAN_SOCKET='\\\\.\\pipe\\podman-lando'; bun run dev:guides 'docs/guides/live-demo.mdx' --once",
  );
  expect(plan.e2eHints).toEqual([
    expect.stringContaining(
      "core\\dist\\lando.exe does not exist yet; build it with bun --cwd=core run build.",
    ),
    expect.stringContaining("replace \\\\.\\pipe\\podman-lando with the answering Podman named pipe"),
    expect.stringContaining("PowerShell $env: assignments last for the rest of this session"),
  ]);
  expect(plan.e2eRunNote).toContain("$env:");
});

test("quotes spaces and apostrophes in both e2e renderings", async () => {
  const root = await guideRepository();
  await put(root, "docs/guides/it's here.mdx", guideFile("quoted", scenario("live", ' layer="e2e"')));
  const selection = await selectAffectedGuides({
    root,
    changed: ["pkg/src/live.ts"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });

  const posix = affectedGuideRunPlan(selection, {
    LANDO_SCENARIO_E2E_BINARY: "/tmp/lando's binary",
    LANDO_TEST_PODMAN_SOCKET: "/tmp/podman socket.sock",
  });
  expect(posix.e2eCommand).toContain("LANDO_SCENARIO_E2E_BINARY='/tmp/lando'\\''s binary'");
  expect(posix.e2eCommand).toContain("LANDO_TEST_PODMAN_SOCKET='/tmp/podman socket.sock'");

  const windows = affectedGuideRunPlan(
    selection,
    {
      LANDO_SCENARIO_E2E_BINARY: "C:\\Program Files\\lando's.exe",
      LANDO_TEST_PODMAN_SOCKET: "\\\\.\\pipe\\lando bridge.sock",
    },
    "win32",
  );
  expect(windows.e2eCommand).toContain("$env:LANDO_SCENARIO_E2E_BINARY='C:\\Program Files\\lando''s.exe'");
  expect(windows.e2eCommand).toContain("$env:LANDO_TEST_PODMAN_SOCKET='\\\\.\\pipe\\lando bridge.sock'");

  const quotedSelection = await selectAffectedGuides({
    root,
    changed: ["docs/guides/it's here.mdx"],
    host: { platform: "linux", arch: "x64" },
    entries: demoEntries,
  });
  expect(affectedGuideRunPlan(quotedSelection, {}, "win32").e2eCommand).toContain(
    "'docs/guides/it''s here.mdx'",
  );
});

test("a typecheck-only tsconfig change selects reader tests, not every test", async () => {
  const root = await fixture();
  await put(root, "tsconfig.json", JSON.stringify({ references: [{ path: "pkg" }] }));
  await put(root, "pkg/test/a.test.ts", "export {};\n");
  await put(root, "core/test/build/tsconfig-test-graph.test.ts", "export {};\n");
  await commitBase(root);
  await put(
    root,
    "tsconfig.json",
    JSON.stringify({
      references: [{ path: "pkg" }, { path: "lib" }],
      compilerOptions: { strict: true },
    }),
  );
  const result = await selectAffectedTests({
    root,
    changed: ["tsconfig.json"],
    eligible: ["core/test/build/tsconfig-test-graph.test.ts", "pkg/test/a.test.ts"],
    baseRef: "HEAD",
  });
  expect(result.broadReason).toBeUndefined();
  expect(result.tsconfigPaths).toEqual(["tsconfig.json"]);
  expect(result.selected).toEqual(["core/test/build/tsconfig-test-graph.test.ts"]);
  expect(result.unmatched).toEqual([]);
});

test.each([
  ["paths", JSON.stringify({ compilerOptions: { paths: { "@demo/*": ["./lib/*"] } } })],
  ["extends", JSON.stringify({ extends: "./tsconfig.base.json" })],
  ["jsx", JSON.stringify({ compilerOptions: { jsx: "react-jsx" } })],
  ["unknown key", JSON.stringify({ futureKey: true })],
  ["declaration", JSON.stringify({ compilerOptions: { declaration: false } })],
  ["unparsable", "{ not json"],
])("a tsconfig change to %s stays broad", async (_name, after) => {
  const root = await fixture();
  await put(root, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
  await put(root, "pkg/test/a.test.ts", "export {};\n");
  await commitBase(root);
  await put(root, "tsconfig.json", after);
  const result = await selectAffectedTests({
    root,
    changed: ["tsconfig.json"],
    eligible: ["pkg/test/a.test.ts"],
    baseRef: "HEAD",
  });
  expect(result.broadReason).toBeDefined();
  expect(result.selected).toEqual(["pkg/test/a.test.ts"]);
});

test("a deleted tsconfig stays broad instead of crashing selection", async () => {
  const root = await fixture();
  await put(root, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
  await put(root, "pkg/test/a.test.ts", "export {};\n");
  await commitBase(root);
  await rm(join(root, "tsconfig.json"));
  const result = await selectAffectedTests({
    root,
    changed: ["tsconfig.json"],
    eligible: ["pkg/test/a.test.ts"],
    baseRef: "HEAD",
  });
  expect(result.broadReason).toBeDefined();
  expect(result.selected).toEqual(["pkg/test/a.test.ts"]);
});
