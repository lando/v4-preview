import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataTransferError } from "@lando/sdk/errors";
import { Effect, Fiber, Result, Stream } from "effect";
import { HostFileScope, openHostFile, writeHostFile } from "../src/host-file.ts";

let temp = "";
let root = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-host-file-")));
  root = join(temp, "project");
  await mkdir(root);
  await writeFile(join(root, "inside.sql"), "inside");
  await writeFile(join(temp, "approved.sql"), "approved");
  await writeFile(join(temp, "secret.txt"), "secret");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const read = (path: string, scope?: HostFileScope) =>
  Effect.runPromise(
    openHostFile(path).pipe(
      Effect.flatMap((stream) => Effect.promise(() => new Response(stream).text())),
      Effect.scoped,
      Effect.provideService(HostFileScope, scope),
      Effect.result,
    ),
  );
const refused = (location: string) =>
  Result.fail(
    expect.objectContaining({
      _tag: "DataTransferError",
      operation: "read",
      message: expect.stringContaining(location),
      remediation: expect.stringContaining("Lando asks for approval"),
    }),
  );

test("a person's command reads any file, through any link", async () => {
  await symlink(join(temp, "secret.txt"), join(root, "link.sql"));
  expect(await read(join(root, "link.sql"))).toEqual(Result.succeed("secret"));
});

test("a read scope allows the project and the one approved file", async () => {
  const scope = { root, approved: join(temp, "approved.sql") };
  await symlink("inside.sql", join(root, "alias.sql"));
  await symlink(join(temp, "approved.sql"), join(root, "link.sql"));
  expect(await read(join(root, "alias.sql"), scope)).toEqual(Result.succeed("inside"));
  expect(await read(join(root, "link.sql"), scope)).toEqual(Result.succeed("approved"));
});

test("a link that moved after approval is refused and named with its target", async () => {
  await symlink(join(temp, "secret.txt"), join(root, "link.sql"));
  const result = await read(join(root, "link.sql"), { root, approved: join(temp, "approved.sql") });
  expect(result).toEqual(refused(join(temp, "secret.txt")));
  expect(Result.isFailure(result) && result.failure).toBeInstanceOf(DataTransferError);
});

test("a linked parent directory outside the project is refused", async () => {
  await symlink(temp, join(root, "dir"));
  expect(await read(join(root, "dir/secret.txt"), { root })).toEqual(refused(join(temp, "secret.txt")));
});

test.skipIf(process.platform !== "linux")(
  "a link that flips while Lando reads never yields the other file",
  async () => {
    const link = join(root, "link.sql");
    await symlink(join(root, "inside.sql"), link);
    let flipping = true;
    const flip = (async () => {
      for (let turn = 0; flipping; turn += 1) {
        await symlink(join(temp, turn % 2 === 0 ? "secret.txt" : "project/inside.sql"), `${link}.new`);
        await rename(`${link}.new`, link);
      }
    })();
    const results: Result.Result<string, unknown>[] = [];
    for (let attempt = 0; attempt < 300; attempt += 1) results.push(await read(link, { root }));
    flipping = false;
    await flip;
    const texts = new Set(results.flatMap((result) => (Result.isSuccess(result) ? [result.success] : [])));
    expect([...texts]).toEqual(["inside"]);
    expect(results.some(Result.isFailure)).toBe(true);
  },
);

test.skipIf(process.platform === "win32")(
  "interrupting a read of a quiet named pipe does not wait for its writer",
  async () => {
    const pipe = join(temp, "pipe");
    Bun.spawnSync(["mkfifo", pipe]);
    const writer = Bun.spawn(["sh", "-c", 'exec 3>"$1"; printf abcd >&3; exec sleep 30', "sh", pipe]);
    try {
      const { promise: started, resolve } = Promise.withResolvers<void>();
      const fiber = Effect.runFork(
        openHostFile(pipe).pipe(
          Effect.flatMap((stream) =>
            Effect.promise(async () => {
              const reader = stream.getReader();
              await reader.read();
              resolve();
              await reader.read();
            }),
          ),
          Effect.scoped,
        ),
      );
      await started;
      const stopped = Effect.runPromise(Fiber.interrupt(fiber)).then(() => "stopped");
      expect(await Promise.race([stopped, Bun.sleep(5_000).then(() => "waiting")])).toBe("stopped");
    } finally {
      writer.kill();
      await writer.exited;
    }
  },
);

describe("writing a host file", () => {
  let outside = "";
  beforeEach(async () => {
    outside = join(temp, "outside");
    await mkdir(outside);
    await mkdir(join(root, "dumps"));
  });

  const linkFolder = (target: string, path: string) => symlink(target, path, "junction");
  const write = (
    path: string,
    scope?: HostFileScope,
    body: Stream.Stream<Uint8Array, unknown> = Stream.make(new TextEncoder().encode("dump")),
  ) =>
    Effect.runPromise(
      writeHostFile({ path, body, mode: 0o600 }).pipe(
        Effect.scoped,
        Effect.provideService(HostFileScope, scope),
        Effect.result,
      ),
    );
  const wrote = Result.succeed(expect.objectContaining({ sizeBytes: 4 }));
  const refusedWrite = (path: string, location: string) =>
    Result.fail(
      expect.objectContaining({
        _tag: "DataTransferError",
        toEndpoint: "hostPath",
        operation: "persist",
        message: `${path} now leads to ${location}, which this project has no approval to write.`,
        remediation: expect.stringContaining("Lando asks for approval"),
      }),
    );
  /** A body that records whether anything asked for it. */
  const recorded = () => {
    const body = {
      started: false,
      stream: Stream.fromEffect(
        Effect.sync(() => {
          body.started = true;
          return new TextEncoder().encode("dump");
        }),
      ),
    };
    return body;
  };

  test("a person's command writes anywhere, through a linked folder too", async () => {
    await linkFolder(outside, join(root, "linked"));
    expect(await write(join(outside, "new/direct.sql"))).toEqual(wrote);
    expect(await write(join(root, "linked/through.sql"))).toEqual(wrote);
    expect(await readFile(join(outside, "new/direct.sql"), "utf8")).toBe("dump");
    expect(await readFile(join(outside, "through.sql"), "utf8")).toBe("dump");
  });

  test.skipIf(process.platform === "win32").each([false, true])(
    "a new file gets the asked mode and a replaced one keeps its own (scope: %s)",
    async (scoped) => {
      const scope = scoped ? { root } : undefined;
      const path = join(root, "dumps/a.sql");
      expect(await write(path, scope)).toEqual(wrote);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      await chmod(path, 0o640);
      expect(await write(path, scope)).toEqual(wrote);
      expect((await stat(path)).mode & 0o777).toBe(0o640);
    },
  );

  test("a scope allows the project, missing folders included, and the one approved file", async () => {
    await linkFolder(outside, join(root, "linked"));
    await linkFolder(join(root, "dumps"), join(root, "alias"));
    for (const path of ["new.sql", "inside.sql", "deep/er/new.sql", "alias/new.sql"]) {
      expect(await write(join(root, path), { root })).toEqual(wrote);
      expect(await readFile(join(root, path), "utf8")).toBe("dump");
    }
    const existing = join(temp, "approved.sql");
    expect(await write(existing, { root, approved: existing })).toEqual(wrote);
    const missing = join(outside, "deep/er/new.sql");
    expect(await write(join(root, "linked/deep/er/new.sql"), { root, approved: missing })).toEqual(wrote);
    expect(await readFile(missing, "utf8")).toBe("dump");
  });

  test("a linked folder that leads outside is refused before the body starts, and nothing is left there", async () => {
    await linkFolder(outside, join(root, "linked"));
    const path = join(root, "linked/a.sql");
    const body = recorded();
    expect(await write(path, { root, approved: join(outside, "other.sql") }, body.stream)).toEqual(
      refusedWrite(path, join(outside, "a.sql")),
    );
    expect(body.started).toBe(false);
    expect(await readdir(outside)).toEqual([]);
  });

  test.skipIf(process.platform !== "linux")("a refused path creates no folders outside", async () => {
    await linkFolder(outside, join(root, "linked"));
    const path = join(root, "linked/deep/er/a.sql");
    expect(await write(path, { root })).toEqual(refusedWrite(path, join(outside, "deep/er/a.sql")));
    expect(await readdir(outside)).toEqual([]);
  });

  test("a folder swapped for a link while the body streams never gets the file outside", async () => {
    const path = join(root, "dumps/a.sql");
    const body = Stream.make("first", "second").pipe(
      Stream.mapEffect((part) =>
        Effect.promise(async () => {
          if (part === "second") {
            // Windows may refuse to move a folder that holds an open file, which also stops the swap.
            await rename(join(root, "dumps"), join(root, "moved"))
              .then(() => linkFolder(outside, join(root, "dumps")))
              .catch((cause: unknown) => {
                if (process.platform !== "win32") throw cause;
              });
          }
          return new TextEncoder().encode(part);
        }),
      ),
    );
    const result = await write(path, { root }, body);
    expect(await readdir(outside)).toEqual([]);
    if (process.platform !== "linux") return;
    expect(result).toEqual(Result.succeed(expect.objectContaining({ sizeBytes: 11 })));
    expect(await readdir(join(root, "moved"))).toEqual(["a.sql"]);
    expect(await readFile(join(root, "moved/a.sql"), "utf8")).toBe("firstsecond");
  });

  test.skipIf(process.platform !== "linux")(
    "a folder link that flips while Lando writes never puts a file outside",
    async () => {
      const link = join(root, "flip");
      await symlink(join(root, "dumps"), link);
      let flipping = true;
      const flip = (async () => {
        for (let turn = 0; flipping; turn += 1) {
          await symlink(turn % 2 === 0 ? outside : join(root, "dumps"), `${link}.new`);
          await rename(`${link}.new`, link);
        }
      })();
      const seen = new Set<string>();
      const look = async () => {
        for (const name of await readdir(outside)) seen.add(name);
      };
      const body = Stream.fromEffect(
        Effect.promise(async () => {
          await look();
          return new TextEncoder().encode("dump");
        }),
      );
      const results: Result.Result<unknown, unknown>[] = [];
      for (let attempt = 0; attempt < 300; attempt += 1) {
        results.push(await write(join(link, "a.sql"), { root }, body));
        await look();
      }
      flipping = false;
      await flip;
      expect([...seen]).toEqual([]);
      expect(results.some(Result.isSuccess)).toBe(true);
      expect(results.some(Result.isFailure)).toBe(true);
    },
  );

  test("a failed write names the path the caller gave and keeps the existing file", async () => {
    const path = join(root, "inside.sql");
    const fault = spyOn(fs, "rename").mockImplementation(async (from) => {
      throw Object.assign(new Error(`no space: ${String(from)}`), { code: "ENOSPC" });
    });
    try {
      const result = await write(path, { root });
      expect(result).toMatchObject({
        failure: { _tag: "VerifiedStreamError", cause: { _tag: "FileIoError", path, reason: "no-space" } },
      });
      expect(JSON.stringify(result)).not.toContain("/proc/");
    } finally {
      fault.mockRestore();
    }
    expect(await readFile(path, "utf8")).toBe("inside");
    expect((await readdir(root)).sort()).toEqual(["dumps", "inside.sql"]);
  });
});
