import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoRuntime } from "@lando/core";
import { type ManagedFile, PortablePath } from "@lando/core/schema";
import { ManagedFileService } from "@lando/core/services";
import { Effect } from "effect";

describe("library makeLandoRuntime managed-file surface", () => {
  test("applies and removes a managed file under an isolated base", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "lando-lib-mf-base-")));

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const managed = yield* ManagedFileService;
          const file: ManagedFile = {
            id: "host:settings",
            owner: "embedding-host",
            path: PortablePath.make("settings.txt"),
            mode: "file",
            format: "text",
            content: { kind: "text", value: "managed by host\n" },
            base: base as NonNullable<ManagedFile["base"]>,
          };
          const applied = yield* Effect.scoped(managed.apply([file]));
          const content = yield* Effect.promise(() => readFile(join(base, "settings.txt"), "utf8"));
          const removed = yield* managed.remove({
            id: file.id,
            path: file.path,
            base,
          });
          return { applied, content, removed };
        }).pipe(Effect.provide(makeLandoRuntime({ bootstrap: "minimal" }))),
      );

      expect(result.applied.entries[0]?.action).toBe("create");
      expect(result.content).toContain("managed by host");
      expect(result.removed.entries[0]?.action).toBe("update");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
