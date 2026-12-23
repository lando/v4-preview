import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { publish } from "../../src/cli/templates/files.ts";

async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "lando-template-publish-")));
  const root = join(directory, "site");
  const outputs = ["apps/first", "second"].map((path) => ({
    path,
    content: new TextEncoder().encode(path),
    action: "copy" as const,
  }));
  const paths = makeLandoPaths({ userDataRoot: join(directory, "data") });
  return {
    root,
    directory,
    run: (onFailure: () => Promise<void>, failing: "staging" | "publication" = "staging") => {
      const fail = async (path: string) => {
        await onFailure();
        throw new PrivateFileAccessError(path);
      };
      const access = {
        enforce: async (path: string) => {
          if (failing === "staging" && basename(path).startsWith(".tmp-1.")) await fail(path);
        },
        verify: async (path: string) => {
          if (failing === "publication" && path.endsWith(".stage")) await fail(path);
        },
      };
      return Effect.runPromise(
        Effect.flip(publish(root, outputs)).pipe(
          Effect.provideService(PathsService, paths),
          Effect.provideService(
            StateStore,
            makeStateStore({ privateFileAccess: access, roots: paths.roots }),
          ),
          Effect.provideService(PrivateFileAccessService, access),
        ),
      );
    },
    [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }),
  };
}

test("a staging failure removes a newly created empty template destination", async () => {
  await using site = await fixture();
  const failure = await site.run(async () => undefined);
  expect(failure).toMatchObject({ _tag: "ManagedFileTransactionError", phase: "prepare" });
  await expect(readdir(site.root)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a publication failure before the first file removes a newly created template destination", async () => {
  await using site = await fixture();
  const failure = await site.run(async () => undefined, "publication");
  expect(failure).toMatchObject({ _tag: "ManagedFileTransactionError", phase: "commit" });
  await expect(readdir(site.root)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a staging failure leaves a pre-existing empty destination intact", async () => {
  await using site = await fixture();
  await mkdir(site.root);
  const failure = await site.run(async () => undefined);
  expect(failure).toMatchObject({ _tag: "ManagedFileTransactionError", phase: "prepare" });
  expect(await readdir(site.root)).toEqual([]);
});

test("a staging failure preserves unrelated concurrently created files", async () => {
  await using site = await fixture();
  const unrelated = join(site.root, "unrelated");
  const failure = await site.run(() => writeFile(unrelated, "keep me"));
  expect(failure).toMatchObject({ _tag: "ManagedFileTransactionError", phase: "prepare" });
  expect(await readdir(site.root)).toEqual(["unrelated"]);
  expect(await readFile(unrelated, "utf8")).toBe("keep me");
});

test("a staging failure preserves a replacement directory", async () => {
  await using site = await fixture();
  const moved = join(site.directory, "moved");
  const failure = await site.run(async () => {
    await rename(site.root, moved);
    await mkdir(site.root);
  });
  expect(failure).toMatchObject({ _tag: "ManagedFileTransactionError", phase: "prepare" });
  expect(await readdir(site.root)).toEqual([]);
});
