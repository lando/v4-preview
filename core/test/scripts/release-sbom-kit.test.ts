import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import { CI_PLATFORMS, releaseBinaryFileName } from "../../../scripts/ci-platforms.ts";
import { discoverBundledPackageRoots } from "../../../scripts/compiled-binary-licenses.ts";
import { generateReleaseSboms } from "../../../scripts/release-sbom.ts";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";
import { buildConfig } from "../../build.config.ts";
import { hostReleaseTarget, typescriptPlatformPackage } from "../../src/plugins/authoring-kit/catalog.ts";
import { compileCliTo } from "../_support/compiled-cli.ts";

interface Component {
  readonly name: string;
  readonly version: string;
}

const key = (component: Component) => `${component.name}@${component.version}`;
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const script = resolve(import.meta.dirname, "../../../scripts/release-sbom.ts");
const version = "4.0.0-dev.1762";

describe("release SBOM", () => {
  const platform = CI_PLATFORMS.find(({ id }) => id === hostReleaseTarget());
  test.skipIf(platform === undefined)(
    "inventories the relocated executable's compile inputs and nested authoring packages",
    async () => {
      if (platform === undefined) throw new Error("Unsupported release target");
      const root = await mkdtemp(join(tmpdir(), "lando-sbom-"));
      try {
        const name = releaseBinaryFileName(platform);
        const build = join(root, name);
        await compileCliTo(
          build,
          { ...process.env, LANDO_RELEASE_VERSION: version },
          resolve(import.meta.dirname, "fixtures/record-compile-inputs.ts"),
        );
        const dist = join(root, "dist");
        await mkdir(dist);
        const binary = join(dist, name);
        await rename(build, binary);
        expect((await Bun.$`${binary} --version`.cwd(dist).text()).trim()).toBe(version);

        await Bun.write(join(dist, "lando-library.tgz"), "library");
        await Bun.write(join(dist, "install.sh"), "installer");
        await Bun.write(join(dist, "key.asc"), "trust");
        await Bun.$`${process.execPath} ${script} --version ${version} --manifest manifest.json --artifact binary:${name} --artifact library:lando-library.tgz --artifact installer:install.sh --artifact trust-root:key.asc`
          .cwd(dist)
          .quiet();

        const { artifacts } = await Bun.file(join(dist, "manifest.json")).json();
        const entry = artifacts[name];
        const bytes = await readFile(binary);
        const json = await readFile(join(dist, entry.sbom.path));
        expect(entry.sha256).toBe(sha256(bytes));
        expect(entry.sbom.sha256).toBe(sha256(json));
        const sbom = JSON.parse(json.toString());
        expect(sbom.metadata.component).toMatchObject({
          name,
          version,
          hashes: [{ alg: "SHA-256", content: entry.sha256 }],
        });
        expect(sbom.metadata.tools.components[0].version).toBe(version);
        const components: Component[] = sbom.components;

        // Use the compiler's own contributing inputs and the archive bytes it embedded.
        const metafile = await Bun.file(`${build}.json`).json();
        const roots = await discoverBundledPackageRoots(metafile, resolve(import.meta.dirname, "../.."));
        const expected = new Set<string>();
        for (const path of roots) expected.add(key(await Bun.file(join(path, "package.json")).json()));
        expect([...expected].filter((pkg) => pkg.startsWith("@opentui/core-"))).toHaveLength(1);
        const archive = await readFile(`${build}.tar.gz`);
        expect(bytes.includes(archive)).toBe(true);
        for (const [path, file] of await new Bun.Archive(archive).files()) {
          if (!path.startsWith("nm/") || !path.endsWith("/package.json")) continue;
          const pkg: Component = await file.json();
          if (pkg.name !== undefined && pkg.version !== undefined && pkg.name !== "@lando/sdk")
            expected.add(key(pkg));
        }
        expect([...expected].some((pkg) => pkg.startsWith("vscode-jsonrpc@"))).toBe(true);
        expect(
          [...expected].some((pkg) => pkg.startsWith(`${typescriptPlatformPackage(platform.id)}@`)),
        ).toBe(true);
        const npm = components.filter(
          ({ name }) => !name.startsWith("@lando/") && name !== "bun" && name !== "go-stdlib",
        );
        expect(npm.map(key).sort()).toEqual([...expected].sort());
        expect(
          npm
            .filter(({ name }) => name.startsWith("@sigstore/"))
            .map(({ name }) => name)
            .sort(),
        ).toEqual(["@sigstore/bundle", "@sigstore/core", "@sigstore/protobuf-specs", "@sigstore/verify"]);

        for (const name of [
          "@lando/core",
          "@lando/sdk",
          ...buildConfig.bundledPlugins.map(({ name }) => name),
        ])
          expect(components.map(key)).toContain(`${name}@${version}`);
        for (const {
          manifest: { snapshot },
        } of BUNDLED_RECIPES) {
          const { packageName, manifestVersion, contentDigest } = snapshot.identity;
          const recipe = {
            type: "data",
            name: packageName,
            version: manifestVersion,
            hashes: [{ alg: "SHA-256", content: contentDigest.split(":")[1] }],
            components: snapshot.assets.map(({ dest, digest }) => ({
              type: "file",
              name: dest,
              hashes: [{ alg: "SHA-256", content: digest.split(":")[1] }],
            })),
          };
          expect(components).toContainEqual(recipe);
        }
        expect(components.map(key)).toContain(`bun@${Bun.version}`);
        expect(components.some(({ name }) => name === "go-stdlib")).toBe(true);
        for (const file of ["lando-library.tgz", "install.sh", "key.asc"]) {
          const other = await Bun.file(join(dist, artifacts[file].sbom.path)).json();
          expect(other.components.map(key)).toEqual(
            file === "lando-library.tgz" ? [`@lando/core@${version}`, `@lando/sdk@${version}`] : [],
          );
        }
      } finally {
        await removeFixtureRoot(root);
      }
    },
    120_000,
  );

  test("rejects a target prefix or an artifact without the matching embedded kit", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-sbom-"));
    try {
      const path = join(root, "lando-linux-x64-musl");
      await Bun.write(path, "unknown target");
      await expect(
        generateReleaseSboms({
          version,
          manifestPath: join(root, "manifest.json"),
          artifacts: [{ kind: "binary", path }],
        }),
      ).rejects.toThrow("Unknown release binary target");
      if (platform !== undefined) {
        const named = join(root, releaseBinaryFileName(platform));
        await rename(path, named);
        await expect(
          generateReleaseSboms({
            version,
            manifestPath: join(root, "manifest.json"),
            artifacts: [{ kind: "binary", path: named }],
          }),
        ).rejects.toThrow("authoring kit");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
