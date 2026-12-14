import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildNodeReleasesCatalog, readCommittedNodeReleases } from "../../../scripts/build-node-releases.ts";

const root = resolve(import.meta.dirname, "../../..");

describe("offline Node releases catalog", () => {
  test("generates an importable, ordered catalog and version list from the committed manifest", async () => {
    const manifest = await readCommittedNodeReleases(root);
    const directory = await mkdtemp(join(tmpdir(), "lando-node-releases-catalog-"));
    try {
      const path = join(directory, "node-releases.ts");
      await Bun.write(
        path,
        buildNodeReleasesCatalog({ ...manifest, releases: [...manifest.releases].reverse() }),
      );
      const generated: unknown = await import(pathToFileURL(path).href);

      const releases = manifest.releases
        .map(({ major, codename, lts, end }) => ({ major, codename, lts, end }))
        .sort((left, right) => left.major - right.major);
      expect(generated).toMatchObject({
        NODE_RELEASES: releases,
        SUPPORTED_NODE_VERSIONS: ["lts", ...releases.map(({ major }) => String(major))],
      });
      expect(buildNodeReleasesCatalog(manifest)).toBe(await Bun.file(path).text());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
