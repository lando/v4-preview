import { expect, spyOn, test } from "bun:test";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import { Effect } from "effect";
import { copy, withTree } from "./host-tree-copy-fixture.ts";

test.each(["clone", "cross-device", "mixed", "empty"] as const)(
  "reports actual file bytes with %s copy outcomes",
  (mode) =>
    withTree(async (source, destination) => {
      await fs.writeFile(join(source, "a"), mode === "empty" ? "" : "old");
      await fs.writeFile(join(source, "b"), mode === "empty" ? "" : "second");
      const original = fs.copyFile;
      const unsupported = Object.assign(new Error("clone cannot cross devices"), { code: "EXDEV" });
      const io = spyOn(fs, "copyFile").mockImplementation(async (from, to, flags = 0) => {
        if (
          (flags & constants.COPYFILE_FICLONE_FORCE) !== 0 &&
          (mode === "cross-device" || (mode === "mixed" && basename(String(from)) === "b"))
        )
          throw unsupported;
        if (mode !== "empty" && basename(String(from)) === "a") await fs.writeFile(from, "new and longer");
        await original(from, to, constants.COPYFILE_EXCL);
      });
      try {
        const result = await Effect.runPromise(copy({ source, destination }));
        expect(result).toEqual({
          accelerated: mode === "clone" && process.platform !== "win32",
          sizeBytes: mode === "empty" ? 0 : 20,
        });
        expect(await fs.readFile(join(destination, "a"), "utf8")).toBe(
          mode === "empty" ? "" : "new and longer",
        );
        expect(await fs.readFile(join(destination, "b"), "utf8")).toBe(mode === "empty" ? "" : "second");
      } finally {
        io.mockRestore();
      }
    }),
);

test.serial("copies bytes without reporting acceleration on Windows", () =>
  withTree(async (source, destination) => {
    const contents = "ordinary Windows copy";
    await fs.writeFile(join(source, "file"), contents);
    const platform = process.platform;
    const original = fs.copyFile;
    // Exercise native Bun on Windows; elsewhere model its ignored clone flag.
    const io =
      platform === "win32"
        ? undefined
        : spyOn(fs, "copyFile").mockImplementation((from, to) => original(from, to, constants.COPYFILE_EXCL));
    try {
      if (platform !== "win32") Object.defineProperty(process, "platform", { value: "win32" });
      const result = await Effect.runPromise(copy({ source, destination }));
      expect(result).toEqual({ accelerated: false, sizeBytes: Buffer.byteLength(contents) });
    } finally {
      if (platform !== "win32") Object.defineProperty(process, "platform", { value: platform });
      io?.mockRestore();
    }
    expect(await fs.readFile(join(destination, "file"), "utf8")).toBe(contents);
  }),
);
