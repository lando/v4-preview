import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appToolingCompilationCachePath } from "@lando/engine/cache/paths";
import { sourceCliTestTimeout } from "../cli/subprocess-support.ts";
import { invoke, readers, script, withIndex } from "./fixtures/cold-command-index.ts";

test(
  "the cold projection omits changed canonical ids, including collisions, after front-matter edits",
  async () => {
    await withIndex(async (fixture) => {
      const { root, env } = fixture;
      const { cold, dispatch } = readers(fixture);
      const previous = await dispatch();
      if (previous.status !== "fresh") throw new TypeError("Expected a fresh index");
      const changed = new Set(["app:change", "app:shadow", "app:collide-pair"]);
      expect(previous.payload.entries.filter(({ id }) => changed.has(id))).toMatchObject([
        { id: "app:change", sourceKind: "bun-script" },
        { id: "app:collide-pair", _tag: "Unavailable" },
        { id: "app:shadow", sourceKind: "tooling" },
      ]);
      await Promise.all(
        ["change", "shadow", "collide+pair"].map((name) =>
          writeFile(join(root, ".lando/scripts", `${name}.bun.sh`), script("New description")),
        ),
      );
      expect(await dispatch()).toMatchObject({ status: "stale", staleReason: "script-metadata" });
      const projected = await cold();
      if (projected.status !== "fresh") throw new TypeError("Expected a partially fresh index");
      await invoke(root, env, ["help", "app:change"]);
      const rebuilt = await dispatch();
      if (rebuilt.status !== "fresh") throw new TypeError("Expected dispatch to rebuild");
      expect(rebuilt.payload.entries.find(({ id }) => id === "app:change")?.summary).toBe("New description");
      expect(projected.payload.entries).toEqual(rebuilt.payload.entries.filter(({ id }) => !changed.has(id)));
      expect(projected.payload.services).toEqual(["node"]);
    });
  },
  sourceCliTestTimeout(2),
);

test(
  "body-only edits omit that script from completion without rebuilding dispatch metadata",
  async () => {
    await withIndex(async (fixture) => {
      const { root, env, cacheRoot } = fixture;
      const index = appToolingCompilationCachePath(cacheRoot, root);
      const original = await readFile(index);
      await writeFile(join(root, ".lando/scripts/change.bun.sh"), script("Before", "echo after"));
      const { cold, dispatch } = readers(fixture);
      const warm = await dispatch();
      const projected = await cold();
      if (warm.status !== "fresh" || projected.status !== "fresh")
        throw new TypeError("Expected fresh indexes");
      expect(projected.payload.entries).toEqual(warm.payload.entries.filter(({ id }) => id !== "app:change"));
      expect(projected.payload.services).toEqual(["node"]);
      await invoke(root, env, ["help", "app:change"]);
      expect(await readFile(index)).toEqual(original);
    });
  },
  sourceCliTestTimeout(2),
);

test(
  "an added script does not invalidate or join the cold index",
  async () => {
    await withIndex(async (fixture) => {
      const { cold, dispatch } = readers(fixture);
      const before = await cold();
      expect(before.status).toBe("fresh");
      await writeFile(join(fixture.root, ".lando/scripts/added.bun.sh"), script("Added"));
      expect((await dispatch()).status).toBe("fresh");
      expect(await cold()).toEqual(before);
    });
  },
  sourceCliTestTimeout(1),
);
