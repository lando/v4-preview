import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SDK_MARKER_FILE } from "../../src/plugins/authoring-kit/catalog";
import { packSdk, readTarballSdkIdentity } from "../../src/plugins/authoring-kit/sdk-package";
import { deterministicPackageTarball } from "../../src/plugins/authoring-kit/tarball";

interface FakeSdkOptions {
  readonly exports?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
  readonly lineEnding?: "\n" | "\r\n";
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

const fakeSdk = async (options: FakeSdkOptions = {}): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lando-sdk-package-"));
  const ending = options.lineEnding ?? "\n";
  const manifest = {
    name: "@lando/sdk",
    version: "0.0.0",
    exports: options.exports ?? { ".": "./src/index.ts" },
    ...(options.peerDependencies === undefined ? {} : { peerDependencies: options.peerDependencies }),
    ...(options.peerDependenciesMeta === undefined
      ? {}
      : { peerDependenciesMeta: options.peerDependenciesMeta }),
  };
  await writeFile(join(root, "package.json"), JSON.stringify(manifest, null, 2));
  const files = options.files ?? {
    "src/index.ts": "export const ok = true;\n",
    "dist/index.d.ts": "export declare const ok: true;\n",
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content.replaceAll("\n", ending));
  }
  return root;
};

const withSdk = async (options: FakeSdkOptions, body: (root: string) => Promise<void>): Promise<void> => {
  const root = await fakeSdk(options);
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const versions = { effect: "4.2.1", semver: "7.8.6" } as const;
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const json = (value: unknown): Uint8Array => text(JSON.stringify(value));

describe("@lando/sdk packaging", () => {
  test("refuses an export whose declaration was never emitted", async () => {
    // Given: an export that points at a declaration the build did not produce.
    await withSdk(
      { exports: { ".": "./src/index.ts", "./schema": "./src/schema/index.ts" } },
      async (root) => {
        // When / Then
        await expect(packSdk(root, versions)).rejects.toThrow(/declaration .*schema/iu);
      },
    );
  });

  test("leaves build information and source maps out of the payload", async () => {
    // Given: a built SDK carrying incremental state next to its declarations.
    await withSdk(
      {
        files: {
          "src/index.ts": "export const ok = true;\n",
          "dist/index.d.ts": "export declare const ok: true;\n",
          "dist/index.d.ts.map": "{}\n",
          "dist/tsconfig.tsbuildinfo": "{}\n",
        },
      },
      async (root) => {
        // When
        const packed = await packSdk(root, versions);

        // Then
        const paths = packed.files.map((file) => file.path);
        expect(paths).toContain("dist/index.d.ts");
        expect(paths).not.toContain("dist/index.d.ts.map");
        expect(paths).not.toContain("dist/tsconfig.tsbuildinfo");
      },
    );
  });

  test("gives one content identity to CRLF and LF checkouts", async () => {
    // Given: the same sources checked out with Windows and Unix line endings.
    const digests: string[] = [];
    for (const lineEnding of ["\n", "\r\n"] as const) {
      await withSdk({ lineEnding }, async (root) => {
        digests.push((await packSdk(root, versions)).digest);
      });
    }

    // Then
    expect(digests[0]).toBe(digests[1]);
  });

  test("produces byte-identical archives across builds", async () => {
    // Given: one SDK packed twice, a second apart.
    await withSdk({}, async (root) => {
      const first = await packSdk(root, versions);
      await Bun.sleep(1_100);
      const second = await packSdk(root, versions);

      // Then: nothing in the archive depends on the clock.
      expect(first.tarball).toEqual(second.tarball);
      expect(Buffer.from(first.tarball).subarray(4, 8)).toEqual(Buffer.from([0, 0, 0, 0]));
    });
  }, 30_000);

  test("keeps the optional TypeScript 6 peer metadata", async () => {
    // Given: the in-repo SDK manifest declares the optional peer.
    await withSdk(
      {
        peerDependencies: { "@typescript/typescript6": "^6.0.2" },
        peerDependenciesMeta: { "@typescript/typescript6": { optional: true } },
      },
      async (root) => {
        // When
        const packed = await packSdk(root, versions);

        // Then
        const manifest = JSON.parse(packed.packageJson) as {
          peerDependencies?: Record<string, string>;
          peerDependenciesMeta?: Record<string, { optional?: boolean }>;
        };
        expect(manifest.peerDependencies).toEqual({ "@typescript/typescript6": "^6.0.2" });
        expect(manifest.peerDependenciesMeta?.["@typescript/typescript6"]?.optional).toBe(true);
      },
    );
  });

  test("refuses a declaration that leaked a host path", async () => {
    // Given: an emitted declaration that names an absolute Windows path.
    await withSdk(
      {
        files: {
          "src/index.ts": "export const ok = true;\n",
          "dist/index.d.ts": "export * from 'C:/Users/dev/lando/sdk/dist/index';\n",
        },
      },
      async (root) => {
        // When / Then
        await expect(packSdk(root, versions)).rejects.toThrow(/absolute path|platform/iu);
      },
    );
  });

  test("reads a vendored archive's identity from its normalized contents", async () => {
    // Given: a packed SDK and its npm-shaped archive.
    await withSdk({}, async (root) => {
      const packed = await packSdk(root, versions);

      // When
      const identity = await readTarballSdkIdentity(packed.tarball);

      // Then
      expect(identity).toBe(packed.digest);
    });
  });

  test("ignores a marker that claims another identity", async () => {
    // Given: an archive whose marker names one identity and whose files are another.
    const claimed = "b".repeat(64);
    const archive = deterministicPackageTarball(
      new Map([
        ["package.json", json({ name: "@lando/sdk", version: "0.0.0" })],
        [SDK_MARKER_FILE, json({ schemaVersion: 1, digest: claimed })],
        ["src/index.ts", text("export const ok = true;\n")],
        ["dist/index.d.ts", text("export declare const ok: false;\n")],
      ]),
    );

    // When
    const identity = await readTarballSdkIdentity(archive);

    // Then: the identity comes from the files, never from the marker.
    expect(identity).toBeDefined();
    expect(identity).not.toBe(claimed);
  });
});
