import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataTransferError } from "@lando/sdk/errors";
import { Effect, Fiber, Result } from "effect";
import { HostReadScope, openHostFile } from "../src/host-read.ts";

let temp = "";
let root = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-host-read-")));
  root = join(temp, "project");
  await mkdir(root);
  await writeFile(join(root, "inside.sql"), "inside");
  await writeFile(join(temp, "approved.sql"), "approved");
  await writeFile(join(temp, "secret.txt"), "secret");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const read = (path: string, scope?: HostReadScope) =>
  Effect.runPromise(
    openHostFile(path).pipe(
      Effect.flatMap((stream) => Effect.promise(() => new Response(stream).text())),
      Effect.scoped,
      Effect.provideService(HostReadScope, scope),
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
