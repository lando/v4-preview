import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type KitManifestFacts, validateKitClosure } from "../../src/plugins/authoring-kit/closure";
import { planAuthoringKit } from "../../src/plugins/authoring-kit/plan";
import { lockedResolutions } from "../../src/plugins/authoring-kit/plan-source";
import {
  readSdkDeclarationReceipt,
  writeSdkDeclarationReceipt,
} from "../../src/plugins/authoring-kit/sdk-receipt";

const facts = (
  entries: ReadonlyArray<
    Omit<KitManifestFacts, "spec"> & { readonly name: string; readonly aliasTarget?: string }
  >,
): readonly KitManifestFacts[] =>
  entries.map(({ name, aliasTarget, ...entry }) => ({
    spec: { name, ...(aliasTarget === undefined ? {} : { aliasTarget }) },
    ...entry,
  }));

const writeFileAt = async (root: string, path: string, content: string): Promise<void> => {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
};

const manifestAt = async (root: string, path: string, manifest: unknown): Promise<void> =>
  writeFileAt(root, path, JSON.stringify(manifest, null, 2));

const temporary = async (prefix: string, body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

/** A kit tree carrying exactly the packages the catalog asks for, with no dependencies. */
const kitTree = async (root: string): Promise<void> => {
  const versions: ReadonlyArray<readonly [string, string]> = [
    ["@types/bun", "1.4.5"],
    ["bun-types", "1.4.5"],
    ["@types/node", "24.13.3"],
    ["undici-types", "7.18.2"],
    ["semver", "7.8.6"],
    ["@types/semver", "7.8.0"],
    ["@typescript/typescript6", "6.0.2"],
  ];
  for (const [name, version] of versions) {
    await manifestAt(root, `node_modules/${name}/package.json`, { name, version });
  }
  // `@typescript/old` is an alias of TypeScript 6, so its manifest carries that name.
  await manifestAt(root, "node_modules/@typescript/old/package.json", {
    name: "typescript",
    version: "6.0.3",
  });
  await manifestAt(root, "node_modules/typescript/package.json", {
    name: "typescript",
    version: "7.0.2",
    bin: { tsc: "./bin/tsc" },
  });
  await manifestAt(root, "node_modules/@typescript/native/package.json", {
    name: "typescript",
    version: "7.0.2",
    bin: { tsc: "./bin/tsc" },
    optionalDependencies: { "@typescript/typescript-linux-x64": "7.0.2" },
  });
  await manifestAt(root, "node_modules/@typescript/typescript-linux-x64/package.json", {
    name: "@typescript/typescript-linux-x64",
    version: "7.0.2",
  });
  await manifestAt(root, "node_modules/effect/package.json", {
    name: "effect",
    version: "4.2.1",
    exports: {
      ".": "./dist/index.js",
      "./ui/html/MarkdownContent": { types: "./src/ui/html/MarkdownContent.d.ts" },
    },
  });
  await writeFileAt(root, "node_modules/effect/dist/index.js", "export {};\n");
  await writeFileAt(
    root,
    "node_modules/effect/src/ui/html/MarkdownContent.d.ts",
    "export type Markdown = string;\n",
  );
  await writeFileAt(root, "node_modules/effect/src/ui/html/HtmlParser.ts", "export const x = 1;\n");
  await manifestAt(root, "sdk/package.json", {
    name: "@lando/sdk",
    version: "0.0.0",
    exports: { ".": "./src/index.ts" },
  });
  await writeFileAt(root, "sdk/src/index.ts", "export const ok = true;\n");
  await writeFileAt(root, "sdk/dist/index.d.ts", "export declare const ok: true;\n");
};

describe("authoring kit closure", () => {
  test("fails when a carried package needs a dependency the kit omits", () => {
    // Given: a package that gained a runtime dependency upstream.
    const incomplete = facts([
      {
        name: "@types/bun",
        manifestName: "@types/bun",
        version: "1.4.5",
        dependencies: ["bun-types"],
        optionalDependencies: [],
      },
      {
        name: "effect",
        manifestName: "effect",
        version: "4.2.1",
        dependencies: [],
        optionalDependencies: [],
      },
    ]);

    // When / Then
    expect(() => validateKitClosure(incomplete, "linux-x64")).toThrow(/bun-types/u);
  });

  test("fails when the compiler wrapper no longer offers this target's native package", () => {
    // Given: a wrapper whose optional dependencies lack the target.
    const wrapper = facts([
      {
        name: "@typescript/native",
        aliasTarget: "typescript",
        manifestName: "typescript",
        version: "7.0.2",
        dependencies: [],
        optionalDependencies: ["@typescript/typescript-darwin-arm64"],
      },
    ]);

    // When / Then
    expect(() => validateKitClosure(wrapper, "linux-x64")).toThrow(/typescript-linux-x64/u);
  });

  test("fails when an alias no longer resolves to the package it installs as", () => {
    // Given: `@typescript/native` resolving to something other than `typescript`.
    const aliased = facts([
      {
        name: "@typescript/native",
        aliasTarget: "typescript",
        manifestName: "@typescript/native",
        version: "7.0.2",
        dependencies: [],
        optionalDependencies: [],
      },
    ]);

    // When / Then
    expect(() => validateKitClosure(aliased, "linux-x64")).toThrow(/expected typescript/u);
  });

  test("fails when the native compiler version does not match its wrapper", () => {
    // Given: a lockfile that pinned them apart.
    const mismatched = facts([
      {
        name: "@typescript/native",
        aliasTarget: "typescript",
        manifestName: "typescript",
        version: "7.0.2",
        dependencies: [],
        optionalDependencies: ["@typescript/typescript-linux-x64"],
      },
      {
        name: "@typescript/typescript-linux-x64",
        manifestName: "@typescript/typescript-linux-x64",
        version: "7.0.3",
        dependencies: [],
        optionalDependencies: [],
      },
    ]);

    // When / Then
    expect(() => validateKitClosure(mismatched, "linux-x64")).toThrow(/must match/u);
  });
});

describe("authoring kit payload", () => {
  test("carries a declaration exported from sources outside the compiled subtree", async () => {
    await temporary("lando-kit-plan-", async (root) => {
      // Given: a package that ships `dist` but exports one declaration from `src`.
      await kitTree(root);

      // When
      const plan = await planAuthoringKit({
        target: "linux-x64",
        sdkDirectory: join(root, "sdk"),
        packageDirectory: async (name) => join(root, "node_modules", name),
      });
      const payload = await plan.payload();
      if (payload.kind !== "files") throw new Error("Expected a file payload.");
      const paths = payload.files.map((file) => file.path);

      // Then: the exported declaration ships and unrelated sources do not.
      expect(paths).toContain("nm/effect/src/ui/html/MarkdownContent.d.ts");
      expect(paths).not.toContain("nm/effect/src/ui/html/HtmlParser.ts");
      expect(paths).toContain("nm/typescript/package.json");
      expect(plan.descriptor.packages.map((pkg) => pkg.name)).toContain("@lando/sdk");
    });
  });

  test("refuses a workspace tree that no longer satisfies its own manifests", async () => {
    await temporary("lando-kit-closure-", async (root) => {
      // Given: an installed package that gained a dependency the workspace does not have.
      await kitTree(root);
      await manifestAt(root, "node_modules/effect/package.json", {
        name: "effect",
        version: "4.2.1",
        exports: { ".": "./dist/index.js" },
        dependencies: { "@effect/platform": "0.1.0" },
      });

      // When / Then
      await expect(
        planAuthoringKit({
          target: "linux-x64",
          sdkDirectory: join(root, "sdk"),
          packageDirectory: async (name) => join(root, "node_modules", name),
        }),
      ).rejects.toThrow(/@effect\/platform/u);
    });
  });

  test("refuses to pack a workspace whose declarations are stale", async () => {
    await temporary("lando-kit-receipt-", async (root) => {
      // Given: a recorded build, and a declaration edited after it.
      await kitTree(root);
      await writeSdkDeclarationReceipt(join(root, "sdk"));
      await writeFileAt(root, "sdk/dist/index.d.ts", "export declare const ok: false;\n");

      // When / Then
      await expect(
        planAuthoringKit({
          target: "linux-x64",
          sdkDirectory: join(root, "sdk"),
          requireDeclarationReceipt: true,
          packageDirectory: async (name) => join(root, "node_modules", name),
        }),
      ).rejects.toThrow(/stale.*bun run codegen/u);
    });
  });

  test("refuses to pack a workspace that never recorded its declarations", async () => {
    await temporary("lando-kit-no-receipt-", async (root) => {
      // Given: a checkout that never ran the declaration build.
      await kitTree(root);

      // When / Then
      await expect(
        planAuthoringKit({
          target: "linux-x64",
          sdkDirectory: join(root, "sdk"),
          requireDeclarationReceipt: true,
          packageDirectory: async (name) => join(root, "node_modules", name),
        }),
      ).rejects.toThrow(/missing.*bun run codegen/u);
    });
  });
});

describe("workspace lock resolutions", () => {
  test("records both the installed name and version of an alias", () => {
    // Given: lockfile lines for an aliased and a plain install.
    const text = `    "@typescript/native": ["typescript@7.0.2", "", {}, "sha512-x"],\n    "effect": ["effect@4.2.1", "", {}, "sha512-y"],\n`;

    // When
    const resolutions = lockedResolutions(text);

    // Then
    expect(resolutions.get("@typescript/native")).toEqual({ name: "typescript", version: "7.0.2" });
    expect(resolutions.get("effect")).toEqual({ name: "effect", version: "4.2.1" });
  });
});

describe("SDK declaration receipt", () => {
  test("records the tree a declaration build produced", async () => {
    await temporary("lando-sdk-receipt-", async (root) => {
      // Given: a built SDK tree.
      await writeFileAt(root, "src/index.ts", "export const ok = true;\n");
      await writeFileAt(root, "dist/index.d.ts", "export declare const ok: true;\n");

      // When
      await writeSdkDeclarationReceipt(root);

      // Then
      const receipt = await readSdkDeclarationReceipt(root);
      expect(receipt?.files).toBe(2);
      expect(receipt?.digest).toMatch(/^[a-f0-9]{64}$/u);
    });
  });
});
