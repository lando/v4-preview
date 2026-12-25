import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DataTransferError, errnoCode } from "@lando/sdk/errors";
import { DataTransferProgressEvent, PostDataTransferEvent } from "@lando/sdk/events";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { type HostTreeCopyEntry, HostTreeCopyGuard } from "../src/host-tree-copy-guard.ts";
import { hostTransfer, moveLocal, runLocal } from "./local-provider-free-fixture.ts";

const withLocalDir = async (body: (dir: string, source: string, target: string) => Promise<void>) => {
  // Unix-domain sockets need a short path regardless of the checkout path or TMPDIR.
  const dir = await fs.mkdtemp(resolve(process.platform === "win32" ? tmpdir() : "/tmp", "lando-copy-"));
  try {
    const root = await fs.realpath(dir);
    await body(root, resolve(root, "in"), resolve(root, "out"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
};

test("copies local bytes with no RuntimeProvider binding or provider selection", () =>
  withLocalDir(async (dir, source, target) => {
    await fs.writeFile(source, "local-bytes");
    await runLocal(dir, moveLocal(hostTransfer(source, target)));
    expect(await fs.readFile(target, "utf8")).toBe("local-bytes");
  }));

test.skipIf(process.platform === "win32").each(["file", "archive"] as const)(
  "a %s export keeps the access of the file it replaces and starts a new one at 0644",
  (kind) =>
    withLocalDir(async (dir, source, target) => {
      const transfer =
        kind === "file"
          ? hostTransfer(source, target)
          : {
              ...hostTransfer(source, target),
              to: { _tag: "hostArchive" as const, path: AbsolutePath.make(target), format: "tar" as const },
            };
      const mode = async (path: string) => (await fs.stat(path)).mode & 0o777;
      await fs.writeFile(source, "first");
      const umask = process.umask(0o002);
      try {
        await runLocal(dir, moveLocal(transfer));
        expect(await mode(target)).toBe(0o644);
        const first = await fs.readFile(target);
        await fs.chmod(target, 0o600);
        await fs.writeFile(source, "second");
        await runLocal(dir, moveLocal(transfer));
        expect(await fs.readFile(target)).not.toEqual(first);
        expect(await mode(target)).toBe(0o600);
      } finally {
        process.umask(umask);
      }
    }),
);

test("filters the tree before descending, classifies links, and reports only retained file bytes", () =>
  withLocalDir(async (dir, source, target) => {
    const transfer = hostTransfer(source, target);
    const entries = new Map<string, readonly [HostTreeCopyEntry["kind"], string | undefined]>();
    const progress: number[] = [];
    const guard = {
      transfer,
      verify: Effect.void,
      filter: ({ relativePath, kind, physicalRelativePath }: HostTreeCopyEntry) => {
        entries.set(relativePath, [kind, physicalRelativePath]);
        return !["excluded", "excluded-pipe"].includes(relativePath) && physicalRelativePath !== "excluded";
      },
    };
    await fs.mkdir(resolve(source, "excluded"), { recursive: true });
    await fs.mkdir(resolve(source, "kept"));
    await fs.mkdir(resolve(dir, "outside"));
    await fs.writeFile(resolve(source, "excluded", "child"), "do not copy");
    await fs.writeFile(resolve(source, "kept", "run"), "retained");
    if (process.platform !== "win32") {
      expect(Bun.spawnSync(["mkfifo", resolve(source, "excluded-pipe")]).exitCode).toBe(0);
      expect(Bun.spawnSync(["mkfifo", resolve(source, "excluded", "poison")]).exitCode).toBe(0);
      await fs.chmod(resolve(source, "kept", "run"), 0o751);
      await fs.chmod(resolve(source, "kept"), 0o750);
    }
    const retainedLinkText = process.platform === "win32" ? ".\\kept\\run" : "./kept/run";
    const canSymlink = await fs.symlink(retainedLinkText, resolve(source, "retained-link"), "file").then(
      () => true,
      (cause) => {
        if (process.platform === "win32" && (errnoCode(cause) === "EPERM" || errnoCode(cause) === "EACCES"))
          return false;
        throw cause;
      },
    );
    if (canSymlink) {
      const alternate = await fs.lstat(resolve(source, "EXCLUDED")).then(
        () => true,
        (cause) => {
          if (errnoCode(cause) === "ENOENT") return false;
          throw cause;
        },
      );
      await fs.symlink(alternate ? "EXCLUDED" : "excluded", resolve(source, "alias"), "dir");
      await fs.symlink("missing", resolve(source, "broken-link"), "file");
    }
    const outsideLink = resolve(source, "outside-link");
    if (process.platform === "win32") {
      await fs.symlink(resolve(dir, "outside"), outsideLink, "junction");
    } else {
      await fs.symlink("../outside", outsideLink, "dir");
    }
    const metadataPaths = ["", "kept", "kept/run"];
    const mtime = 1_600_000_000;
    for (const path of metadataPaths) await fs.utimes(resolve(source, path), mtime, mtime);

    const result = await runLocal(
      dir,
      moveLocal(transfer).pipe(Effect.provideService(HostTreeCopyGuard, guard)),
      (event) => {
        if (Schema.is(DataTransferProgressEvent)(event)) progress.push(event.transferredBytes);
      },
    );

    const children = await fs.readdir(target);
    const required = ["kept", "outside-link"];
    if (canSymlink) required.push("broken-link", "retained-link");
    expect(children.sort()).toEqual(required.sort());
    if (process.platform !== "win32") {
      expect(entries.get("excluded-pipe")).toEqual(["special", undefined]);
      entries.delete("excluded-pipe");
    }
    const classified = new Map<string, readonly [HostTreeCopyEntry["kind"], string | undefined]>([
      ["excluded", ["directory", undefined]],
      ["kept", ["directory", undefined]],
      ["kept/run", ["file", undefined]],
      ["outside-link", ["directory-link", undefined]],
    ]);
    if (canSymlink) {
      classified.set("alias", ["directory-link", "excluded"]);
      classified.set("retained-link", ["link", "kept/run"]);
      classified.set("broken-link", ["link", undefined]);
      expect(await fs.readlink(resolve(target, "retained-link"))).toBe(retainedLinkText);
      expect(await fs.readlink(resolve(target, "broken-link"))).toBe("missing");
    }
    expect(entries).toEqual(classified);
    expect(await fs.readFile(resolve(target, "kept", "run"), "utf8")).toBe("retained");
    expect(await fs.readlink(resolve(target, "outside-link"))).toBe(await fs.readlink(outsideLink));
    expect(await fs.realpath(resolve(target, "outside-link"))).toBe(await fs.realpath(outsideLink));
    if (process.platform !== "win32") {
      expect((await fs.stat(resolve(target, "kept", "run"))).mode & 0o777).toBe(0o751);
      expect((await fs.stat(resolve(target, "kept"))).mode & 0o777).toBe(0o750);
    }
    const copiedMetadata = await Promise.all(metadataPaths.map((path) => fs.stat(resolve(target, path))));
    expect(copiedMetadata.map((info) => info.mtimeMs)).toEqual([mtime * 1000, mtime * 1000, mtime * 1000]);
    expect(result.sizeBytes).toBe(8);
    expect(progress).toEqual([8]);
  }));

test.skipIf(process.platform === "win32").each(["FIFO", "Unix socket"])(
  "skips a %s even when the host tree filter accepts it",
  (kind) =>
    withLocalDir(async (dir, source, target) => {
      const transfer = hostTransfer(source, target);
      const special = resolve(source, "special");
      await fs.mkdir(source);
      await fs.writeFile(resolve(source, "file"), "retained");
      if (kind === "FIFO") expect(Bun.spawnSync(["mkfifo", special]).exitCode).toBe(0);
      using _listener =
        kind === "Unix socket" ? Bun.listen({ unix: special, socket: { data() {} } }) : undefined;
      const guard = { transfer, verify: Effect.void, filter: () => true };
      const result = await runLocal(
        dir,
        moveLocal(transfer).pipe(Effect.provideService(HostTreeCopyGuard, guard)),
      );
      expect(await fs.readdir(target)).toEqual(["file"]);
      expect(result.sizeBytes).toBe(8);
    }),
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["locked/file", "missing"])(
  "excludes .git by name before resolving its link to %s",
  (linkTarget) =>
    withLocalDir(async (dir, source, target) => {
      const locked = resolve(source, "locked");
      const transfer = hostTransfer(source, target);
      await fs.mkdir(locked, { recursive: true });
      await fs.writeFile(resolve(locked, "file"), "private");
      await fs.writeFile(resolve(source, "keep"), "retained");
      await fs.symlink(linkTarget, resolve(source, ".git"));
      await fs.chmod(locked, 0o000);
      try {
        const guard = {
          transfer,
          verify: Effect.void,
          excludeByName: (relativePath: string) => relativePath === ".git",
          filter: (entry: HostTreeCopyEntry) => entry.relativePath !== "locked",
        };
        await runLocal(dir, moveLocal(transfer).pipe(Effect.provideService(HostTreeCopyGuard, guard)));
        expect(await fs.readdir(target)).toEqual(["keep"]);
      } finally {
        await fs.chmod(locked, 0o700);
      }
    }),
);

test.skipIf(process.platform === "win32").each(["regular tree", "tree with FIFO"])(
  "preserves hardlinks inside the copied %s without linking to the source",
  (kind) =>
    withLocalDir(async (dir, source, target) => {
      await fs.mkdir(resolve(source, "left"), { recursive: true });
      await fs.mkdir(resolve(source, "right"));
      await fs.mkdir(resolve(source, "excluded"));
      const original = resolve(source, "left", "file");
      await fs.writeFile(original, "retained", { mode: 0o751 });
      await fs.link(original, resolve(source, "right", "alias"));
      if (kind === "tree with FIFO")
        expect(Bun.spawnSync(["mkfifo", resolve(source, "runtime-pipe")]).exitCode).toBe(0);
      const time = 1_600_000_000;
      await fs.utimes(original, time, time);
      await fs.utimes(source, time, time);
      const transfer = hostTransfer(source, target);
      const result = await runLocal(
        dir,
        moveLocal(transfer).pipe(
          Effect.provideService(HostTreeCopyGuard, {
            transfer,
            verify: Effect.void,
            excludeByName: (path) => path === "excluded",
          }),
        ),
      );
      const left = resolve(target, "left", "file");
      const right = resolve(target, "right", "alias");
      const info = await fs.stat(left);
      expect(info.mtimeMs).toBe(time * 1000);
      expect(info.mode & 0o777).toBe(0o751);
      expect((await fs.stat(target)).mtimeMs).toBe(time * 1000);
      expect(result.sizeBytes).toBe(16);
      await fs.writeFile(right, "changed");
      expect(await fs.readFile(left, "utf8")).toBe("changed");
      expect(await fs.readFile(original, "utf8")).toBe("retained");
      expect((await fs.readdir(target)).sort()).toEqual(["left", "right"]);
    }),
);

test("does not apply a host tree guard to a structurally equal transfer", () =>
  withLocalDir(async (dir, source, target) => {
    const transfer = hostTransfer(source, target);
    const guard = {
      transfer: { ...transfer },
      verify: Effect.die("Unrelated transfer must not verify the guard"),
      filter: () => false,
      prepareProjection: Effect.die("Unrelated transfer must not prepare the projection"),
    };
    await fs.mkdir(source);
    await fs.writeFile(resolve(source, "file"), "unrestricted");
    await runLocal(dir, moveLocal(transfer).pipe(Effect.provideService(HostTreeCopyGuard, guard)));
    expect(await fs.readFile(resolve(target, "file"), "utf8")).toBe("unrestricted");
  }));

test.each(["pre-data-transfer", "data-transfer-progress"] as const)(
  "returns the original verification error when admission is invalidated at %s",
  (invalidateAt) =>
    withLocalDir(async (dir, source, target) => {
      const transfer = hostTransfer(source, target);
      const error = new DataTransferError({
        message: "Source changed.",
        operation: "verify-host-tree-source",
        remediation: "Retry with the current source.",
      });
      let admitted = true;
      const outcomes: string[] = [];
      const guard = {
        transfer,
        verify: Effect.suspend(() => (admitted ? Effect.void : Effect.fail(error))),
        filter: () => true,
      };
      await fs.mkdir(source);
      await fs.writeFile(resolve(source, "file"), "payload");
      const result = await runLocal(
        dir,
        moveLocal(transfer).pipe(Effect.provideService(HostTreeCopyGuard, guard), Effect.result),
        (event) => {
          if (event._tag === invalidateAt) admitted = false;
          if (Schema.is(PostDataTransferEvent)(event)) outcomes.push(event.outcome);
        },
      );
      expect(Result.isFailure(result) && result.failure).toBe(error);
      expect(outcomes).toEqual(["failure"]);
      expect(await Bun.file(resolve(target, "file")).exists()).toBe(
        invalidateAt === "data-transfer-progress",
      );
    }),
);
