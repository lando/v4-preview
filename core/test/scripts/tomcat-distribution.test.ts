import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schema } from "effect";

import { CI_PLATFORMS, releaseBinaryFileName } from "../../../scripts/ci-platforms.ts";
import { preparePackageJson } from "../../../scripts/prepare-npm-dev-packages.ts";
import { RELEASE_STAGES } from "../../../scripts/release.ts";
import { withCwd } from "../_support/temp-cwd.ts";
import {
  fixtureReleaseIdentityRegexp,
  writeSignedUpdateManifestFixture,
} from "./fixtures/signed-update-manifest.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const tomcatPath = "plugins/service-lando/tomcat";
const notices = ["LICENSE", "NOTICE"] as const;

const withFixture = async (run: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "lando-tomcat-distribution-"));
  try {
    const goNotices = join(root, "core/container-helper/dist/licenses/go");
    await mkdir(goNotices, { recursive: true });
    await writeFile(join(goNotices, "LICENSE"), "fixture Go license\n");
    await writeFile(join(goNotices, "files.json"), '["licenses/go/LICENSE"]');
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const runCommand = async (cmd: readonly string[], cwd: string): Promise<void> => {
  const proc = Bun.spawn([...cmd], {
    cwd,
    env: { ...process.env, BASH_ENV: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect({ code, diagnostics: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, diagnostics: "" });
};

// Exercise the real publication shell, replacing only the remote GitHub transport.
const publishLocally = async (script: string, root: string): Promise<void> => {
  await mkdir(join(root, "published"));
  await cp(resolve(repoRoot, tomcatPath), join(root, tomcatPath), { recursive: true });
  await runCommand(
    [
      process.env.LANDO_TEST_BASH ?? "bash",
      "-euc",
      `RELEASE_TAG=v4.0.0-dev.42
      gh() {
        [ "$1 $2" = "release create" ] || [ "$1 $2" = "release upload" ] || return 0
        shift 3
        for asset in "$@"; do
          case "$asset" in --*) break;; esac
          cp "$asset" "published/$(basename "$asset")" || return
        done
      }
      ${script}`,
    ],
    root,
  );
};

test("delivers complete Tomcat notices when the service plugin is packed for publication", async () => {
  // Given: the real package tree and the same manifest preparation used by publishing.
  await withFixture(async (root) => {
    await cp(resolve(repoRoot, "plugins/service-lando"), root, { recursive: true });
    const serviceManifest = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
      await Bun.file(join(root, "package.json")).json(),
    );
    await writeFile(
      join(root, "package.json"),
      JSON.stringify(preparePackageJson(serviceManifest, "4.0.0-dev.42")),
    );

    // When: Bun creates the recipient's package archive.
    await runCommand([process.execPath, "pm", "pack", "--ignore-scripts", "--filename", "service.tgz"], root);
    await mkdir(join(root, "extracted"));
    await runCommand(["tar", "-xzf", "service.tgz", "-C", "extracted"], root);

    // Then: the full readable files accompany the generated XML, without shipping raw baselines.
    for (const name of notices) {
      expect(await readFile(join(root, "extracted/package/tomcat", name), "utf8")).toBe(
        await readFile(resolve(repoRoot, tomcatPath, name), "utf8"),
      );
    }
    expect(
      await Bun.file(join(root, "extracted/package/src/services/generated/tomcat-catalog.ts")).exists(),
    ).toBe(true);
    expect(await Bun.file(join(root, "extracted/package/tomcat/server-9.xml")).exists()).toBe(false);
  });
});

test.skipIf(process.platform === "win32" && !process.env.LANDO_TEST_BASH)(
  "delivers complete Tomcat notices beside all binaries when the dev release is published",
  async () => {
    // Given: the CI binary artifacts and dev publication command.
    const workflow = await readFile(resolve(repoRoot, ".github/workflows/release.yml"), "utf8");
    const publish = workflow.match(/^\s+if (gh release upload .+); then$/m)?.[1];
    if (publish === undefined) throw new Error("Missing dev publication upload command");
    await withFixture(async (root) => {
      await mkdir(join(root, "dist"));
      for (const name of [
        ...CI_PLATFORMS.map(releaseBinaryFileName),
        "install.sh",
        "install.ps1",
        "SHA256SUMS",
        "THIRD_PARTY_NOTICES.md",
      ]) {
        await writeFile(join(root, "dist", name), name);
      }

      // When: the actual release command hands its assets to the transport.
      await publishLocally(publish.replace(/\$\{\{[^}]+\}\}/g, "fixture"), root);

      // Then: binary recipients can read complete companion files from the same release.
      for (const name of notices) {
        expect(await readFile(join(root, "published", name), "utf8")).toBe(
          await readFile(resolve(repoRoot, tomcatPath, name), "utf8"),
        );
      }
      expect(await readFile(join(root, "published/THIRD_PARTY_NOTICES.md"), "utf8")).toBe(
        "THIRD_PARTY_NOTICES.md",
      );
      for (const platform of CI_PLATFORMS) {
        expect(await readFile(join(root, "published", releaseBinaryFileName(platform)), "utf8")).toBe(
          releaseBinaryFileName(platform),
        );
      }
      expect(workflow).toContain("ref: ${{ github.event.workflow_run.head_sha }}");
    });
  },
);

test.skipIf(process.platform === "win32" && !process.env.LANDO_TEST_BASH)(
  "delivers complete Tomcat notices and verification bundles when the manual binary release is published",
  async () => {
    // Given: the manual release stage's binary manifest and companion artifacts.
    const stage = RELEASE_STAGES.find(({ id }) => id === "14-publish");
    if (stage === undefined) throw new Error("Missing publish stage");
    await withFixture(async (root) => {
      await mkdir(join(root, "dist"));
      const artifact = { path: "dist/lando-linux-x64", sha256: "fixture" };
      const sbom = { path: "dist/sbom.json", sha256: "fixture" };
      const provenance = { path: "dist/provenance.json", sha256: "fixture" };
      const bundles = [
        "lando-linux-x64.sigstore.json",
        "provenance.json.sigstore.json",
        "SHA256SUMS.sigstore.json",
      ];
      for (const name of [
        "lando-linux-x64",
        "sbom.json",
        "provenance.json",
        "SHA256SUMS",
        "SHA256SUMS.asc",
        "SHA512SUMS",
        "SHA512SUMS.asc",
        "release-notes.md",
        "THIRD_PARTY_NOTICES.md",
        ...bundles,
      ])
        await writeFile(join(root, "dist", name), name);
      await writeSignedUpdateManifestFixture(join(root, "dist"));
      await writeFile(
        join(root, "dist/release-artifacts.json"),
        JSON.stringify({
          schemaVersion: 1,
          artifacts: { binary: { ...artifact, kind: "binary", sbom, provenance } },
        }),
      );

      // When: stage 14 publishes through its real shell, without compiling or contacting GitHub.
      await withCwd(root, () =>
        stage.run({
          target: "binary",
          env: {
            GH_TOKEN: "fixture",
            LANDO_RELEASE_PLATFORM: "linux-x64",
            LANDO_RELEASE_VERSION: "4.0.0-dev.42",
            LANDO_RELEASE_COSIGN_CERTIFICATE_IDENTITY_REGEXP: fixtureReleaseIdentityRegexp,
          },
          localRehearsal: false,
          runner: { spawn: async () => {}, shell: async ({ script }) => publishLocally(script, root) },
          logger: () => {},
          now: () => 0,
        }),
      );

      // Then: the signed-release path delivers the same full readable companion files.
      for (const name of notices) {
        expect(await readFile(join(root, "published", name), "utf8")).toBe(
          await readFile(resolve(repoRoot, tomcatPath, name), "utf8"),
        );
      }
      expect(await readFile(join(root, "published/THIRD_PARTY_NOTICES.md"), "utf8")).toBe(
        "THIRD_PARTY_NOTICES.md",
      );
      for (const bundle of [...bundles, "update-manifest.json.sigstore.json"]) {
        expect(await readFile(join(root, "published", bundle))).toEqual(
          await readFile(join(root, "dist", bundle)),
        );
      }
    });
  },
);
