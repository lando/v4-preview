import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { stageVerifiedStream } from "../src/staged-stream.ts";

for (const existing of [false, true]) {
  test.skipIf(process.platform === "win32")(
    `staging uses 0700 directories and 0600 files (${existing ? "existing" : "new"} directory)`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-private-stage-"));
      const directory = join(root, "transfer-staging");
      try {
        if (existing) {
          await mkdir(directory);
          await chmod(directory, 0o755);
        }
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const staged = yield* stageVerifiedStream({
                body: Stream.make(new TextEncoder().encode("private payload")),
                transferStagingDir: directory,
                prefix: "test",
              });
              expect((yield* Effect.promise(() => stat(directory))).mode & 0o777).toBe(0o700);
              expect((yield* Effect.promise(() => stat(staged.path))).mode & 0o777).toBe(0o600);
              expect(yield* Effect.promise(() => readFile(staged.path, "utf8"))).toBe("private payload");
            }),
          ),
        );
        expect(await readdir(directory)).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
