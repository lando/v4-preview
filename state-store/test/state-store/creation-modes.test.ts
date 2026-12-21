import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { StateStore } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import * as StateStoreLayer from "../../src/service.ts";

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect);

const storeAt = (userDataRoot: string) =>
  run(StateStore.pipe(Effect.provide(StateStoreLayer.layerAt(makeLandoPaths({ userDataRoot }).roots))));

const expectPrivateDirectories = async (directories: ReadonlyArray<string>) => {
  for (const directory of directories) {
    const info = await stat(directory);
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o022).toBe(0);
  }
};

test.skipIf(process.platform === "win32")(
  "a fresh state write creates its root directories without group or other write under a permissive umask",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "lando-state-mode-"));
    const dataParent = join(scratch, "data");
    const userDataRoot = join(dataParent, "fresh");
    const previousUmask = process.umask(0o002);
    try {
      const store = await storeAt(userDataRoot);
      await run(
        Effect.gen(function* () {
          const bucket = yield* store.open({
            root: "userData",
            namespace: "mode-check",
            key: "value.json",
            schema: Schema.String,
            version: 1,
          });
          yield* bucket.set("value");
        }),
      );
      await expectPrivateDirectories([dataParent, userDataRoot, join(userDataRoot, "mode-check")]);
    } finally {
      process.umask(previousUmask);
      await rm(scratch, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a fresh state lock creates its root directories without group or other write under a permissive umask",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "lando-state-lock-mode-"));
    const dataParent = join(scratch, "data");
    const userDataRoot = join(dataParent, "fresh");
    const previousUmask = process.umask(0o002);
    try {
      const store = await storeAt(userDataRoot);
      expect(await run(store.withLock("fresh-lock", Effect.succeed("locked")))).toBe("locked");
      await expectPrivateDirectories([dataParent, userDataRoot, join(userDataRoot, "operation-locks")]);
    } finally {
      process.umask(previousUmask);
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
