import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_PLATFORMS, releaseBinaryFileName } from "../../../scripts/ci-platforms.ts";
import { generateReleaseSboms } from "../../../scripts/release-sbom.ts";
import { hostReleaseTarget } from "../../src/plugins/authoring-kit/catalog.ts";
import { packAuthoringKit } from "../../src/plugins/authoring-kit/pack.ts";
import { loadWorkspaceAuthoringKit } from "../../src/plugins/authoring-kit/plan-source.ts";

interface Component {
  readonly name?: string;
  readonly version?: string;
}

const componentsOf = async (path: string): Promise<readonly Component[]> => {
  const sbom = JSON.parse(await readFile(path, "utf8")) as { components?: readonly Component[] };
  return sbom.components ?? [];
};

describe("release SBOM", () => {
  const platform = CI_PLATFORMS.find(({ id }) => id === hostReleaseTarget());
  test.skipIf(platform === undefined)(
    "names every package in the embedded kit for a binary but not a library",
    async () => {
      if (platform === undefined) throw new Error("Unsupported release target");
      // Given: one binary and one library artifact in the same release manifest.
      const root = await mkdtemp(join(tmpdir(), "lando-sbom-kit-"));
      try {
        const dist = join(root, "dist").replaceAll("\\", "/");
        await mkdir(dist, { recursive: true });
        const manifestPath = `${dist}/release-artifacts.json`;
        await writeFile(manifestPath, JSON.stringify({ schemaVersion: 1, artifacts: {} }));
        const binaryName = releaseBinaryFileName(platform);
        await writeFile(`${dist}/${binaryName}`, "binary");
        await writeFile(`${dist}/lando-sdk.tgz`, "library");
        const packed = await packAuthoringKit(await loadWorkspaceAuthoringKit({ target: platform.id }));
        const embedded = new Set<string>();
        for (const [path, file] of await new Bun.Archive(packed.archive).files()) {
          if (!path.startsWith("nm/") || !path.endsWith("/package.json")) continue;
          const manifest: Component = await file.json();
          if (manifest.name !== undefined && manifest.version !== undefined && manifest.name !== "@lando/sdk")
            embedded.add(`${manifest.name}@${manifest.version}`);
        }

        // When
        await generateReleaseSboms({
          version: "4.0.0-dev.1",
          manifestPath,
          artifacts: [
            { kind: "binary", path: `${dist}/${binaryName}` },
            { kind: "library", path: `${dist}/lando-sdk.tgz` },
          ],
        });

        // Then: the SBOM includes every package physically carried in the kit, including
        // nested vendored dependencies. The library artifact has no authoring kit.
        const stem = binaryName.replace(/\.exe$/u, "");
        const binary = await componentsOf(`${dist}/${stem}-4.0.0-dev.1-sbom.cdx.json`);
        const library = await componentsOf(`${dist}/lando-sdk-4.0.0-dev.1-sbom.cdx.json`);
        const key = (component: Component) => `${component.name}@${component.version}`;
        expect([...embedded].some((name) => name.startsWith("vscode-jsonrpc@"))).toBe(true);
        expect(library.map(key).filter((name) => embedded.has(name))).toEqual([]);
        expect(binary.map(key).sort()).toEqual([...library.map(key), ...embedded].sort());
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
