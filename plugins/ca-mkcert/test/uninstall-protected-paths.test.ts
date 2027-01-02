import { expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";

import { makeLocalCaHostMaintainer } from "../src/uninstall-trust.ts";
import { makeTempDirs } from "./_fixtures.ts";
import { browserTrustState } from "./support/browser-trust-state.ts";

test("the CA maintainer protects the resolved CAROOT even before it contains a certificate", async () => {
  const dirs = await makeTempDirs("lando-local-ca-protected-");
  try {
    const actual = join(dirs.root, "shared");
    const alias = join(dirs.root, "caroot-link");
    await mkdir(actual);
    await symlink(actual, alias, "junction");
    for (const [env, expected] of [
      [{ CAROOT: alias, XDG_DATA_HOME: dirs.root }, [await realpath(actual)]],
      [{ CAROOT: join(dirs.root, "missing") }, []],
      [{}, []],
    ] as const) {
      const paths = makeLocalCaHostMaintainer({ env }).uninstall?.protectedPaths;
      if (paths === undefined) throw new Error("the CA maintainer did not declare protected paths");
      expect(
        await Effect.runPromise(
          paths({
            platform: "linux",
            userDataRoot: dirs.root,
            receipts: [],
            stateStore: browserTrustState(dirs.root),
          }),
        ),
      ).toEqual({
        _tag: "paths",
        paths: expected,
      });
    }
  } finally {
    await dirs.cleanup();
  }
});
