import { expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceExportError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { publishPatch } from "../../src/workspaces/local/export-output.ts";

const fixture = async (
  body: (input: Parameters<typeof publishPatch>[0], parent: string) => Promise<void>,
) => {
  const folder = await mkdtemp(join(tmpdir(), "lando-patch-output-"));
  try {
    const parent = join(folder, "output");
    await mkdir(parent, { mode: 0o700 });
    const source = join(folder, "source");
    const data = new Uint8Array(140_000).map((_, i) => i % 251);
    await writeFile(source, data, { mode: 0o600 });
    await body(
      {
        output: join(parent, "test.patch"),
        source,
        sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex"),
        bytes: data.length,
        recheck: Effect.void,
      },
      parent,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

test.skipIf(process.platform !== "linux")("publishes exact private bytes after recheck", async () => {
  await fixture(async (input, parent) => {
    await Effect.runPromise(
      publishPatch({
        ...input,
        recheck: Effect.promise(async () => {
          await expect(lstat(input.output)).rejects.toMatchObject({ code: "ENOENT" });
        }),
      }),
    );
    expect(await readdir(parent)).toEqual(["test.patch"]);
    expect((await lstat(input.output)).mode & 0o777).toBe(0o600);
    expect(await readFile(input.output)).toEqual(await readFile(input.source));
  });
});

test.skipIf(process.platform !== "linux")(
  "refuses group or world writes granted during recheck",
  async () => {
    for (const mode of [0o770, 0o702]) {
      await fixture(async (input, parent) => {
        const failure = await Effect.runPromise(
          publishPatch({ ...input, recheck: Effect.promise(() => chmod(parent, mode)) }).pipe(Effect.flip),
        );
        expect(failure).toMatchObject({ reason: "output-unsafe" });
        expect(await readdir(parent)).toEqual([]);
      });
    }
  },
);

test.skipIf(process.platform !== "linux")("refuses a symlink inserted near publication", async () => {
  await fixture(async (input, parent) => {
    const failure = await Effect.runPromise(
      publishPatch({
        ...input,
        recheck: Effect.promise(() => symlink(join(parent, "missing"), input.output)),
      }).pipe(Effect.flip),
    );
    expect(failure).toMatchObject({ reason: "output-unsafe" });
    expect(await readdir(parent)).toEqual(["test.patch"]);
    expect((await lstat(input.output)).isSymbolicLink()).toBe(true);
  });
});

test.skipIf(process.platform !== "linux")(
  "cleans the stage after changed parent, digest or recheck",
  async () => {
    await fixture(async (input, parent) => {
      const badDigest = await Effect.runPromise(publishPatch({ ...input, sha256: "bad" }).pipe(Effect.flip));
      expect(badDigest).toMatchObject({ reason: "unstable" });
      expect(await readdir(parent)).toEqual([]);
      const refused = new WorkspaceExportError({
        reason: "output-unsafe",
        message: "Fixture refusal.",
        remediation: "Retry the fixture.",
      });
      expect(
        await Effect.runPromise(publishPatch({ ...input, recheck: Effect.fail(refused) }).pipe(Effect.flip)),
      ).toBe(refused);
      expect(await readdir(parent)).toEqual([]);
      const moved = `${parent}-moved`;
      const failure = await Effect.runPromise(
        publishPatch({
          ...input,
          recheck: Effect.promise(async () => {
            await rename(parent, moved);
            await mkdir(parent, { mode: 0o700 });
          }),
        }).pipe(Effect.flip),
      );
      expect(failure).toMatchObject({ reason: "output-unsafe" });
      expect(await readdir(parent)).toEqual([]);
      expect(await readdir(moved)).toEqual([]);
    });
  },
);

test.skipIf(process.platform !== "linux")("leaves an existing regular output untouched", async () => {
  await fixture(async (input, parent) => {
    await writeFile(input.output, "existing");
    const failure = await Effect.runPromise(publishPatch(input).pipe(Effect.flip));
    expect(failure).toMatchObject({ reason: "output-exists" });
    expect(await readFile(input.output, "utf8")).toBe("existing");
    expect(await readdir(parent)).toEqual(["test.patch"]);
  });
});

test.skipIf(process.platform !== "linux")(
  "publishes only verified bytes if the stage changes during recheck",
  async () => {
    await fixture(async (input) => {
      const expected = await readFile(input.source);
      await Effect.runPromise(
        publishPatch({ ...input, recheck: Effect.promise(() => writeFile(input.source, "changed")) }),
      );
      expect(await readFile(input.output)).toEqual(expected);
    });
  },
);
