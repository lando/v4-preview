import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { ProcessTimeoutError } from "@lando/sdk/errors";
import type { ProcessSpawnOptions } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { quarantineGitBundle } from "../src/bundle.ts";
import { displayGitPath, gitBytes, gitOutput, openInertGit } from "../src/inert-git.ts";
import { createGitPatch } from "../src/worktree-patch.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;

test("displays UTF-8 paths verbatim and C-quotes paths that would lose their byte identity", () => {
  const utf8Path = "\uFEFFdir/é \uFFFD.txt";
  expect(displayGitPath(Buffer.from(utf8Path).toString("latin1"))).toBe(utf8Path);
  expect(displayGitPath('file-"\\\t')).toBe('file-"\\\t');
  expect(displayGitPath('"\x07\b\t\n\v\f\r\\\x1B\x7F')).toBe(String.raw`"\"\a\b\t\n\v\f\r\\\033\177"`);
  expect(displayGitPath("file-\xFF")).toBe('"file-\\377"');
});

describe.skipIf(Bun.which("git") === null)("bounded inert Git bytes", () => {
  test("enforces the ten-minute deadline and reports timeouts for both buffered and streamed Git", () =>
    withGitFixture(async (f) => {
      const runner = f.host.runner;
      for (const { elapsedMs, finishes } of [
        { elapsedMs: 600_000, finishes: true },
        { elapsedMs: 600_001, finishes: false },
      ]) {
        // Model elapsed subprocess time at the runner boundary without waiting ten minutes.
        const timeout = (request: ProcessSpawnOptions) =>
          elapsedMs <= (request.timeoutMs ?? Number.POSITIVE_INFINITY)
            ? undefined
            : new ProcessTimeoutError({
                cmd: request.cmd,
                elapsedMs,
                message: "Subprocess deadline exceeded.",
                remediation: "Check the subprocess.",
              });
        const host = {
          ...f.host,
          runner: {
            ...runner,
            run: (request: ProcessSpawnOptions) => {
              const failure = timeout(request);
              return failure === undefined ? runner.run(request) : Effect.fail(failure);
            },
            streamWithExit: (request: ProcessSpawnOptions) => {
              const failure = timeout(request);
              return failure === undefined ? runner.streamWithExit(request) : Stream.fail(failure);
            },
          },
        };
        for (const mode of ["run", "stream"] as const) {
          const operation = run(
            Effect.scoped(
              Effect.gen(function* () {
                const { git } = yield* openInertGit(host);
                const args = ["--version"];
                return mode === "run"
                  ? yield* gitOutput(git(), args)
                  : (yield* gitBytes(git(), args)).toString();
              }),
            ),
          );
          if (finishes) await expect(operation).resolves.toMatch(/^git version /u);
          else
            await expect(operation).rejects.toMatchObject({
              reason: "git-failed",
              message: expect.stringContaining("Git did not finish in time"),
            });
        }
      }
    }));

  test("round-trips a binary file with spaces beyond the runner string cap and discards oversized output", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      const name = "binary file.bin";
      await f.file(source, name, Buffer.from([0, 255, 10]));
      const baseCommit = f.commit(source);
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      const modified = randomBytes(900 * 1024);
      modified[0] = 0;
      await f.file(source, name, modified);
      const assertInert = await f.hostile(source);
      const pin = await run(pinGitWorktree(f.host, source));

      await expect(
        run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit, maxBytes: 128 }))),
      ).rejects.toMatchObject({
        reason: "too-large",
      });
      expect(await readdir(f.stage)).toEqual([]);
      const payload = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 2 * 1024 * 1024 });
            yield* Effect.sync(() => f.git(target, "apply", "--index", "--binary", patch.path));
            return {
              bytes: patch.bytes,
              expected: yield* Effect.promise(() => Bun.file(patch.path).arrayBuffer()),
              digest: patch.sha256,
            };
          }),
        ),
      );
      expect(payload.bytes).toBe(payload.expected.byteLength);
      expect(payload.bytes).toBeGreaterThan(1024 * 1024);
      expect(payload.digest).toBe(new Bun.CryptoHasher("sha256").update(payload.expected).digest("hex"));
      expect(await readFile(join(target, name))).toEqual(modified);
      await assertInert();
    }));

  test("closes the upload iterator and removes staged bytes when an upload is interrupted", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "file", "base\n");
      const commit = f.commit(repo);
      const assertInert = await f.hostile(repo);
      const pin = await run(pinGitWorktree(f.host, repo));
      const controller = new AbortController();
      const received = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<IteratorResult<Uint8Array>>();
      const end = { done: true, value: undefined } as const;
      let emitted = false;
      let closed = false;
      const bundle: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (!emitted) {
                emitted = true;
                return Promise.resolve({ done: false, value: Buffer.from("# v2 git bundle\n") });
              }
              received.resolve();
              return pending.promise;
            },
            async return() {
              closed = true;
              pending.resolve(end);
              return end;
            },
          };
        },
      };
      const operation = run(
        Effect.scoped(
          quarantineGitBundle({
            host: f.host,
            pin,
            bundle,
            commits: [commit],
            sha256: "0".repeat(64),
            maxBytes: 8192,
            maxExpandedBytes: 8192,
          }),
        ),
        { signal: controller.signal },
      );
      const assertInterrupted = expect(operation).rejects.toThrow();

      try {
        await run(Effect.promise(() => received.promise).pipe(Effect.timeout("20 seconds")));
      } finally {
        controller.abort();
        pending.resolve(end);
        await assertInterrupted;
      }
      expect(closed).toBe(true);
      expect(await readdir(f.stage)).toEqual([]);
      expect(f.git(repo, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
      await assertInert();
    }));
});
