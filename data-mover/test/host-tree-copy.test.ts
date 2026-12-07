import { expect, spyOn, test } from "bun:test";
import { constants, mkdirSync, renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "@lando/sdk/errors";
import { DataTransferProgressEvent, PostDataTransferEvent } from "@lando/sdk/events";
import { Effect, Exit, Fiber, Result, Schema } from "effect";
import type { HostTreeProjection } from "../src/host-tree-copy-guard.ts";
import { copy, projectLocal, withTree } from "./host-tree-copy-fixture.ts";
import { hostTransfer, moveLocal, runLocal } from "./local-provider-free-fixture.ts";

test.each(["ordinary", "projected"] as const)(
  "interrupts a %s copy only after its active batch settles",
  (mode) =>
    withTree(async (source, destination, root) => {
      const from = mode === "ordinary" ? source : join(root, "external");
      const to = mode === "ordinary" ? destination : join(destination, "projected");
      if (mode === "projected") await fs.mkdir(from);
      const names = Array.from({ length: 257 }, (_, i) => `${i}`);
      await Promise.all(names.map((name) => fs.writeFile(join(from, name), "data")));
      const transfer = hostTransfer(source, destination);
      const projection: HostTreeProjection = {
        entries: [{ kind: "tree", source: from, destination: "projected" }],
        limits: { bytes: 2000, entries: 300, depth: 10 },
        verify: Effect.void,
      };
      const move =
        mode === "ordinary" ? moveLocal(transfer) : projectLocal(transfer, Effect.succeed(projection));
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const original = fs.copyFile;
      const started: string[] = [];
      const progress: number[] = [];
      const outcomes: PostDataTransferEvent["outcome"][] = [];
      const copyFile = spyOn(fs, "copyFile").mockImplementation(async (from, to) => {
        started.push(String(to));
        entered.resolve();
        await release.promise;
        await original(from, to, constants.COPYFILE_EXCL);
      });
      try {
        await runLocal(
          root,
          Effect.gen(function* () {
            const job = yield* Effect.forkChild(move);
            yield* Effect.promise(() => entered.promise).pipe(Effect.timeout("2 seconds"));
            const interruption = yield* Effect.forkChild(Fiber.interrupt(job), { startImmediately: true });
            const beforeRelease = interruption.pollUnsafe();
            const pending = [...started];
            release.resolve();
            yield* Fiber.join(interruption);
            expect(beforeRelease).toBeUndefined();
            expect(Exit.hasInterrupts(yield* Fiber.await(job))).toBe(true);
            expect(pending.length).toBeLessThan(names.length);
            expect(started).toEqual(pending);
            const written = yield* Effect.promise(() => fs.readdir(to));
            expect(written.map((name) => join(to, name)).sort()).toEqual(pending.sort());
            yield* Effect.promise(() => fs.rm(destination, { recursive: true }));
          }),
          (event) => {
            if (Schema.is(DataTransferProgressEvent)(event)) progress.push(event.transferredBytes);
            if (Schema.is(PostDataTransferEvent)(event)) outcomes.push(event.outcome);
          },
        );
        await expect(fs.readdir(destination)).rejects.toHaveProperty("code", "ENOENT");
        expect(progress).toEqual([]);
        expect(outcomes).not.toContain("success");
      } finally {
        release.resolve();
        copyFile.mockRestore();
      }
    }),
);

test("merges exact names by replacement without writing through an existing hardlink", () =>
  withTree(async (source, destination, root) => {
    await fs.mkdir(join(source, "sub"));
    await fs.writeFile(join(source, "sub", "file"), "new");
    await fs.mkdir(join(destination, "sub"), { recursive: true });
    const outside = join(root, "outside");
    await fs.writeFile(outside, "old");
    await fs.link(outside, join(destination, "sub", "file"));
    await fs.writeFile(join(destination, "unrelated"), "survives");

    const result = await Effect.runPromise(copy({ source, destination, overwrite: true }));

    expect(result.sizeBytes).toBe(3);
    expect(await fs.readFile(join(destination, "sub", "file"), "utf8")).toBe("new");
    expect(await fs.readFile(outside, "utf8")).toBe("old");
    expect(await fs.readFile(join(destination, "unrelated"), "utf8")).toBe("survives");
  }));

test.each([false, true])(
  "refuses existing leaf collisions with overwrite=%s when unauthorized or incompatible",
  (overwrite) =>
    withTree(async (source, destination) => {
      await fs.writeFile(join(source, "collision"), "new");
      await fs.mkdir(destination);
      const collision = join(destination, "collision");
      if (overwrite) await fs.mkdir(collision);
      else await fs.writeFile(collision, "old");

      const result = await Effect.runPromise(Effect.result(copy({ source, destination, overwrite })));

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "DataTransferError", toEndpoint: `hostPath:${overwrite ? collision : destination}` },
      });
      if (overwrite) expect(await fs.readdir(collision)).toEqual([]);
      else expect(await fs.readFile(collision, "utf8")).toBe("old");
    }),
);

test.each(["above source", "below source"] as const)(
  "rejects a destination physically %s before creating entries",
  (direction) =>
    withTree(async (source, _destination, root) => {
      const alias = join(root, "alias");
      await fs.symlink(source, alias, "junction");
      await fs.writeFile(join(source, "file"), "payload");
      const destination = direction === "above source" ? root : join(alias, "new", "child");

      const result = await Effect.runPromise(
        Effect.result(copy({ source: alias, destination, overwrite: true })),
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DataTransferError",
          message: "The source and destination directory trees overlap.",
        },
      });
      expect((await fs.readdir(root)).sort()).toEqual(["alias", "source"]);
      expect(await fs.readdir(source)).toEqual(["file"]);
    }),
);

test.each(["source replacement", "destination replacement", "new source entry"] as const)(
  "refuses an observed %s during traversal",
  (change) =>
    withTree(async (source, destination, root) => {
      const from = join(source, "directory");
      const to = join(destination, "directory");
      await fs.mkdir(from);
      await fs.writeFile(join(from, "file"), "payload");
      await fs.mkdir(to, { recursive: true });
      const result = await Effect.runPromise(
        Effect.result(
          copy({
            source,
            destination,
            overwrite: true,
            filter: ({ relativePath }) => {
              if (relativePath === "directory/file") {
                if (change === "new source entry") {
                  writeFileSync(join(from, "added"), "new");
                } else {
                  const path = change === "source replacement" ? from : to;
                  renameSync(path, join(root, "original"));
                  mkdirSync(path);
                }
              }
              return true;
            },
          }),
        ),
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DataTransferError",
          ...(change === "destination replacement"
            ? { toEndpoint: `hostPath:${to}` }
            : { fromEndpoint: `hostPath:${from}` }),
        },
      });
      expect(await fs.readdir(to)).toEqual([]);
    }),
);

test("refuses a changed queued source directory before creating its destination", () =>
  withTree(async (source, destination) => {
    const child = join(source, "directory");
    await fs.mkdir(child);
    const result = await Effect.runPromise(
      Effect.result(
        copy({
          source,
          destination,
          filter: ({ relativePath }) => {
            if (relativePath === "directory") {
              queueMicrotask(() => writeFileSync(join(child, "new"), "data"));
            }
            return true;
          },
        }),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DataTransferError", fromEndpoint: `hostPath:${child}` },
    });
    expect(await fs.readdir(destination)).toEqual([]);
  }));

test.skipIf(process.platform === "win32")("copies directory children under an owner-masking umask", () =>
  withTree(async (source, destination) => {
    const child = join(source, "directory");
    await fs.mkdir(child);
    await fs.writeFile(join(child, "script"), "data");
    await fs.chmod(child, 0o751);
    await fs.chmod(join(child, "script"), 0o764);
    const previous = process.umask(0o777);
    try {
      await Effect.runPromise(copy({ source, destination: join(destination, "nested") }));
    } finally {
      process.umask(previous);
    }
    const copied = join(destination, "nested", "directory");
    expect((await fs.stat(copied)).mode & 0o777).toBe(0o751);
    expect((await fs.stat(join(copied, "script"))).mode & 0o777).toBe(0o764);
    expect(await fs.readFile(join(copied, "script"), "utf8")).toBe("data");
  }),
);

test("refuses an overwrite through a destination directory link", () =>
  withTree(async (source, destination, root) => {
    const outside = join(root, "outside");
    await fs.mkdir(outside);
    await fs.mkdir(join(source, "child"));
    await fs.writeFile(join(source, "child", "data"), "payload");
    await fs.mkdir(destination);
    const link = join(destination, "child");
    await fs.symlink(outside, link, "junction");

    const result = await Effect.runPromise(Effect.result(copy({ source, destination, overwrite: true })));

    expect(result).toMatchObject({ _tag: "Failure", failure: { toEndpoint: `hostPath:${link}` } });
    expect(await fs.readdir(outside)).toEqual([]);
    expect(await fs.realpath(link)).toBe(outside);
  }));

test("only replaces a destination with the exact spelling listed by its filesystem", () =>
  withTree(async (source, destination) => {
    await fs.mkdir(destination);
    await fs.writeFile(join(source, "name"), "new");
    await fs.writeFile(join(destination, "Name"), "old");
    const caseFolded = await fs.lstat(join(destination, "name")).then(
      () => true,
      (cause) => {
        if (errnoCode(cause) === "ENOENT") return false;
        throw cause;
      },
    );
    const result = await Effect.runPromise(Effect.result(copy({ source, destination, overwrite: true })));

    expect(await fs.readFile(join(destination, "Name"), "utf8")).toBe("old");
    if (caseFolded) {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { toEndpoint: `hostPath:${join(destination, "name")}` },
      });
    } else {
      expect(Result.isSuccess(result)).toBe(true);
      expect(await fs.readFile(join(destination, "name"), "utf8")).toBe("new");
    }
  }));
