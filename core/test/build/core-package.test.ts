import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCorePackage, packCorePackage } from "../../../scripts/check-core-package.ts";
import { files } from "../../package.json";
import { npmIsUsable } from "./fixtures/npm.ts";

test.skipIf(!npmIsUsable())(
  "the npm archive excludes compiled output and retains the library and helper inputs",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-package-"));
    const core = join(root, "core");
    try {
      await Bun.write(
        join(core, "package.json"),
        JSON.stringify({ name: "@lando/core", version: "1.0.0", files }),
      );
      for (const file of [
        "src/index.ts",
        "src/cli/generated/compiled-decoders.mjs",
        "bin/lando.ts",
        "dist/THIRD_PARTY_NOTICES.md",
        "dist/lando",
        "dist/lando.exe",
        "dist/lando.map",
        "dist/chunk-deadbeef.js.map",
        "dist/lando.source-digest",
        "container-helper/.lando.yml",
        "container-helper/main.go",
        "container-helper/go.mod",
        "container-helper/drupal-majors.json",
        "container-helper/dist/linux-arm64/lando-container-helper",
        "container-helper/dist/linux-x64/lando-container-helper",
        "container-helper/dist/source-digest",
        "container-helper/dist/licenses/go/LICENSE",
        "container-helper/dist/licenses/go/PATENTS",
      ])
        await Bun.write(join(core, file), "fixture");
      await Bun.write(
        join(core, "container-helper/dist/licenses/go/files.json"),
        JSON.stringify(["licenses/go/LICENSE", "licenses/go/PATENTS"]),
      );
      for (const family of ["schemas", "command-schemas"]) {
        for (const dir of [root, core]) await Bun.write(join(dir, "dist", family, "index.json"), "{}");
      }
      for (const dir of [root, core]) await Bun.write(join(dir, "dist/schemas/nested/public.json"), "{}");
      const packed = await packCorePackage(core);
      await assertCorePackage(core, packed);
      for (const name of ["dist/lando", "dist/chunk-deadbeef.js.map", "dist/schemas/stale.json"]) {
        const polluted = new Map<string, Blob>(packed);
        polluted.set(`package/${name}`, new Blob(["unexpected"]));
        await expect(assertCorePackage(core, polluted)).rejects.toThrow(name);
      }
      for (const name of [
        "src/cli/generated/compiled-decoders.mjs",
        "dist/schemas/index.json",
        "container-helper/.lando.yml",
        "container-helper/dist/licenses/go/PATENTS",
        "container-helper/dist/linux-arm64/lando-container-helper",
      ]) {
        const incomplete = new Map(packed);
        incomplete.delete(`package/${name}`);
        await expect(assertCorePackage(core, incomplete)).rejects.toThrow(name);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
