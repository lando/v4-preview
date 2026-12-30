import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { renderInstallers } from "../../../scripts/render-installers.ts";
import { runBootstrap, withInstallerFixture } from "./fixtures/installer.ts";

test("renders byte-identical installers on repeated builds", async () => {
  await withInstallerFixture(async (fixture) => {
    const bytes = () => Promise.all([Bun.file(fixture.posix).text(), Bun.file(fixture.windows).text()]);
    await fixture.render();
    const first = await bytes();

    await fixture.render();

    expect(await bytes()).toEqual(first);
  });
});

test("refuses to stage installers when a release artifact is missing", async () => {
  await withInstallerFixture(async (fixture) => {
    await rm(fixture.artifactPath("lando-windows-arm64.exe"));

    await expect(fixture.render()).rejects.toThrow("lando-windows-arm64.exe");

    expect(await Bun.file(fixture.posix).exists()).toBe(false);
    expect(await Bun.file(fixture.windows).exists()).toBe(false);
  });
});

test("rejects a rendered installer containing an unresolved release placeholder", async () => {
  await withInstallerFixture(async (fixture) => {
    await expect(
      renderInstallers({
        version: "4.0.0-dev.1",
        distDir: resolve(fixture.artifactPath("lando-linux-x64"), ".."),
        baseUrl: "https://example.test/releases/@@RELEASE_TAG@@",
        outputDir: resolve(fixture.posix, ".."),
      }),
    ).rejects.toThrow("@@RELEASE_TAG@@");

    expect(await Bun.file(fixture.posix).exists()).toBe(false);
    expect(await Bun.file(fixture.windows).exists()).toBe(false);
  });
});

test.skipIf(process.platform === "win32")(
  "POSIX release template refuses to install before rendering",
  async () => {
    await withInstallerFixture(async (fixture) => {
      const template = resolve(import.meta.dirname, "../../../scripts/install.sh");

      const result = await runBootstrap(["sh", template], fixture, {});

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(/template.*release assets/u);
      expect(await fixture.calls()).toEqual([]);
    });
  },
);
