import { expect, test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { DataTransferError } from "@lando/sdk/errors";
import { DataTransferProgressEvent, PostDataTransferEvent, PreDataTransferEvent } from "@lando/sdk/events";
import { Effect, Schema } from "effect";
import { makeFileCopier } from "../src/host-tree-copy-files.ts";
import type { HostTreeProjection } from "../src/host-tree-copy-guard.ts";
import { admitCopyRoots } from "../src/host-tree-copy-paths.ts";
import { makeProjectionBudget } from "../src/host-tree-projection.ts";
import { makeProjectionDestination } from "../src/host-tree-projection-destination.ts";
import { projectLocal, withTree } from "./host-tree-copy-fixture.ts";
import { hostTransfer, runLocal } from "./local-provider-free-fixture.ts";

const limits = { entries: 100, bytes: 100, depth: 8 } as const;

test("refuses a planned top-level file write after the destination root becomes a link", () =>
  withTree(async (source, destination, root) => {
    const signal = new AbortController().signal;
    const admitted = admitCopyRoots({ source, destination }, false, signal);
    const budget = makeProjectionBudget(admitted, limits);
    const managed = makeProjectionDestination(admitted, budget, signal);
    const file = join(source, "config");
    await fs.writeFile(file, "projected");
    const sourceInfo = await fs.lstat(file, { bigint: true });
    const placement = "deps/config";
    const parent = managed.file(placement);

    // Keep the child directory's inode unchanged so only the root recheck can reject the new path.
    const moved = join(root, "moved");
    await fs.rename(destination, moved);
    await fs.symlink(moved, destination, "junction");

    const write = async () =>
      makeFileCopier().copyProjected({
        source: file,
        destination: join(destination, placement),
        sourceInfo,
        destinationDevice: parent.info.dev,
        check: parent.check,
        charge: (size) => budget.bytes(placement, size),
      });
    await expect(write()).rejects.toMatchObject({
      _tag: "DataTransferError",
      operation: "copy-host-tree",
      toEndpoint: `hostPath:${destination}`,
      message: expect.stringContaining("managed destination path changed"),
    });
    expect(await fs.readdir(join(moved, "deps"))).toEqual([]);
  }));

test("copies only admitted holes, supplements a physical app directory, and links to copied material", () =>
  withTree(async (source, destination, root) => {
    const appDir = join(source, "app");
    const external = join(root, "external");
    await fs.mkdir(appDir);
    await fs.mkdir(external);
    await fs.writeFile(join(appDir, "ordinary"), "app");
    await fs.writeFile(join(appDir, "extra"), "extra");
    await fs.writeFile(join(appDir, "unrelated"), "not copied");
    await fs.writeFile(join(external, "data"), "package");
    await fs.mkdir(join(external, "skip"));
    await fs.writeFile(join(external, "skip", "file"), "not copied");
    await fs.symlink(source, join(external, "raw"), "junction");
    await fs.mkdir(join(external, "local"));
    await fs.symlink(join(external, "local"), join(external, "internal"), "junction");
    const transfer = hostTransfer(source, destination);
    const projection: HostTreeProjection = {
      entries: [
        { kind: "link", destination: "deps/alias", target: "deps/real", directory: true },
        { kind: "directory", destination: "deps/empty" },
        { kind: "file", source: join(appDir, "extra"), destination: "exact" },
        {
          kind: "tree",
          source: appDir,
          destination: "app",
          excludeByName: (path) => path !== "extra",
        },
        {
          kind: "tree",
          source: external,
          destination: "deps/real",
          excludeByName: (path) => path === "skip",
        },
      ],
      limits,
      verify: Effect.void,
    };
    const progress: number[] = [];
    const result = await runLocal(
      root,
      projectLocal(transfer, Effect.succeed(projection), {
        excludeByName: (path) => path === "app/extra" || path === "app/unrelated",
      }),
      (event) => {
        if (Schema.is(DataTransferProgressEvent)(event)) progress.push(event.transferredBytes);
      },
    );

    expect(result.sizeBytes).toBe(20);
    expect(progress).toEqual([20]);
    expect((await fs.readdir(join(destination, "app"))).sort()).toEqual(["extra", "ordinary"]);
    expect(await fs.readFile(join(destination, "exact"), "utf8")).toBe("extra");
    expect(await fs.readdir(join(destination, "deps", "empty"))).toEqual([]);
    expect((await fs.readdir(join(destination, "deps", "alias"))).sort()).toEqual([
      "data",
      "internal",
      "local",
    ]);
    expect(await fs.realpath(join(destination, "deps", "alias"))).toBe(join(destination, "deps", "real"));
    expect(await fs.realpath(join(destination, "deps", "real", "internal"))).toBe(
      join(destination, "deps", "real", "local"),
    );
  }));

test.each(["entries", "bytes", "depth"] as const)(
  "refuses projected %s before writing the rejected leaf",
  (metric) =>
    withTree(async (source, destination, root) => {
      const external = join(root, "external");
      await fs.mkdir(external);
      await fs.writeFile(join(external, "excluded"), "ignored");
      await fs.writeFile(join(external, "data"), "four");
      const transfer = hostTransfer(source, destination);
      const limit = metric === "bytes" ? 5 : 1;

      const result = await runLocal(
        root,
        projectLocal(
          transfer,
          Effect.succeed<HostTreeProjection>({
            entries: [
              ...(metric === "bytes"
                ? [{ kind: "file", source: join(external, "data"), destination: "first" } as const]
                : []),
              {
                kind: "tree",
                source: external,
                destination: "package",
                excludeByName: (path) => metric === "entries" || path === "excluded",
              },
            ],
            limits: { ...limits, [metric]: limit },
            verify: Effect.void,
          }),
        ).pipe(Effect.result),
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DataTransferError",
          cause: {
            _tag: "HostTreeProjectionLimit",
            path: expect.stringContaining("package/"),
            metric,
            limit,
          },
        },
      });
      await expect(fs.lstat(join(destination, "package", "data"))).rejects.toHaveProperty("code", "ENOENT");
    }),
);

test.each(["ordinary file", "ordinary directory", "ordinary link", "unowned link target"] as const)(
  "refuses a projection collision at an %s",
  (kind) =>
    withTree(async (source, destination, root) => {
      const external = join(root, "external");
      const collision = join(source, "collision");
      await fs.mkdir(external);
      await fs.writeFile(join(external, "file"), "outside");
      if (kind === "ordinary file") await fs.writeFile(collision, "original");
      else if (kind === "ordinary link") await fs.symlink(external, collision, "junction");
      else if (kind === "ordinary directory") await fs.mkdir(collision);
      else {
        await fs.mkdir(destination);
        await fs.writeFile(join(destination, "collision"), "unowned");
      }
      const transfer = hostTransfer(source, destination);
      const entries: HostTreeProjection["entries"] = [
        kind === "ordinary directory"
          ? { kind: "tree", source: external, destination: "collision" }
          : kind === "unowned link target"
            ? { kind: "link", destination: "alias", target: "collision", directory: false }
            : {
                kind: "file",
                source: join(external, "file"),
                destination: kind === "ordinary link" ? "collision/new" : "collision",
              },
      ];

      const result = await runLocal(
        root,
        projectLocal(transfer, Effect.succeed({ entries, limits, verify: Effect.void })).pipe(Effect.result),
      );

      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
      if (kind === "ordinary file")
        expect(await fs.readFile(join(destination, "collision"), "utf8")).toBe("original");
      if (kind === "ordinary directory") expect(await fs.readdir(join(destination, "collision"))).toEqual([]);
      if (kind === "ordinary link") expect(await fs.readdir(external)).toEqual(["file"]);
      if (kind === "unowned link target") expect(await fs.readdir(destination)).toEqual(["collision"]);
    }),
);

test("prepares from pre-event state, then refuses success after a progress subscriber replaces the input", () =>
  withTree(async (source, destination, root) => {
    const late = join(root, "late");
    const transfer = hostTransfer(source, destination);
    const outcomes: PostDataTransferEvent["outcome"][] = [];
    const result = await runLocal(
      root,
      projectLocal(
        transfer,
        Effect.gen(function* () {
          const receipt = yield* Effect.promise(() => fs.lstat(late, { bigint: true }));
          return {
            entries: [{ kind: "file", source: late, destination: "late" }] as const,
            limits,
            verify: Effect.gen(function* () {
              const current = yield* Effect.promise(() => fs.lstat(late, { bigint: true }));
              if (current.ino !== receipt.ino)
                return yield* new DataTransferError({
                  message: "Input replaced",
                  operation: "verify-projected-input",
                  remediation: "Retry after editing.",
                });
            }),
          };
        }),
      ).pipe(Effect.result),
      (event) => {
        if (Schema.is(PreDataTransferEvent)(event)) writeFileSync(late, "ready");
        if (Schema.is(DataTransferProgressEvent)(event)) {
          renameSync(late, join(root, "old"));
          writeFileSync(late, "changed");
        }
        if (Schema.is(PostDataTransferEvent)(event)) outcomes.push(event.outcome);
      },
    );

    expect(await fs.readFile(join(destination, "late"), "utf8")).toBe("ready");
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DataTransferError", operation: "verify-projected-input" },
    });
    expect(outcomes).toEqual(["failure"]);
  }));

test("refuses a projected file changed after inspection before opening its writer", () =>
  withTree(async (source, destination, root) => {
    const external = join(root, "external");
    await fs.mkdir(external);
    const file = join(external, "data");
    await fs.writeFile(file, "before");
    const transfer = hostTransfer(source, destination);
    const result = await runLocal(
      root,
      projectLocal(
        transfer,
        Effect.succeed<HostTreeProjection>({
          entries: [
            {
              kind: "tree",
              source: external,
              destination: "projected",
              filter: () => {
                writeFileSync(file, "longer replacement");
                return true;
              },
            },
          ],
          limits,
          verify: Effect.void,
        }),
      ).pipe(Effect.result),
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DataTransferError", fromEndpoint: `hostPath:${file}` },
    });
    expect(await fs.readdir(join(destination, "projected"))).toEqual([]);
  }));
