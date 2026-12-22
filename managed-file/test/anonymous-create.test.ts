import { expect, test } from "bun:test";
import {
  closeSync,
  constants,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnonymousCreateError,
  publishAnonymousFile,
  releaseFailedRootPublication,
} from "../src/anonymous-create";

test.skipIf(process.platform !== "linux" || process.arch !== "x64")(
  "publishes only the authorized anonymous inode and never replaces an occupant",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "lando-anonymous-create-"));
    const directory = openSync(root, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const path = join(root, "fixture");
    const bytes = new TextEncoder().encode("harmless fixture");
    try {
      await expect(
        publishAnonymousFile(directory, "fixture", bytes, async () => {
          expect(readdirSync(root)).toEqual([]);
          throw new Error("inert-private-sentinel");
        }),
      ).rejects.toMatchObject({
        stage: "admission",
        message: "Private file publication failed (admission).",
      });
      expect(readdirSync(root)).toEqual([]);
      let admitted: { device: bigint; inode: bigint } | undefined;
      await publishAnonymousFile(directory, "fixture", bytes, async ({ device, inode }) => {
        expect(readdirSync(root)).toEqual([]);
        admitted = { device, inode };
      });
      const published = lstatSync(path, { bigint: true });
      expect(admitted).toEqual({ device: published.dev, inode: published.ino });
      expect(published.mode & 0o777n).toBe(0o600n);
      expect(readFileSync(path)).toEqual(Buffer.from(bytes));
      await expect(
        publishAnonymousFile(directory, "fixture", new Uint8Array(), async () => {}),
      ).rejects.toMatchObject({ stage: "link" });
      expect(readFileSync(path)).toEqual(Buffer.from(bytes));
      expect(readdirSync(root)).toEqual(["fixture"]);
    } finally {
      closeSync(directory);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux" || process.arch !== "x64")(
  "preserves the visible file when directory sync fails after linking",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "lando-anonymous-unsettled-"));
    // O_PATH permits descriptor-relative linking, but does not permit fsync.
    const directory = openSync(root, 0o10000000 | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const path = join(root, "fixture");
    try {
      const bytes = new TextEncoder().encode("inert-visible-sentinel");
      await expect(publishAnonymousFile(directory, "fixture", bytes, async () => {})).rejects.toMatchObject({
        stage: "visible-unsettled",
        message: "Private file publication failed (visible-unsettled).",
      });
      expect(readFileSync(path)).toEqual(Buffer.from(bytes));
      expect(readdirSync(root)).toEqual(["fixture"]);
    } finally {
      closeSync(directory);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux" || process.arch !== "x64")(
  "a settlement refusal preserves the linked inode and redacts the failure",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "lando-anonymous-settlement-"));
    const directory = openSync(root, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const path = join(root, "fixture");
    try {
      const bytes = new TextEncoder().encode("inert private fixture");
      let observed: bigint | undefined;
      await expect(
        publishAnonymousFile(
          directory,
          "fixture",
          bytes,
          async () => {},
          async ({ inode }) => {
            observed = lstatSync(path, { bigint: true }).ino;
            expect(observed).toBe(inode);
            throw new Error("inert-private-settlement-sentinel");
          },
        ),
      ).rejects.toMatchObject({
        stage: "visible-unsettled",
        message: "Private file publication failed (visible-unsettled).",
      });
      const retained = lstatSync(path, { bigint: true });
      expect(observed).toBe(retained.ino);
      expect(retained.mode & 0o777n).toBe(0o600n);
      expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    } finally {
      closeSync(directory);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each(["admission", "visible-unsettled"] as const)(
  "preserves the %s outcome when both cleanup operations fail",
  async (stage) => {
    const primary = new AnonymousCreateError(stage);
    const attempted: string[] = [];
    await expect(
      releaseFailedRootPublication(
        primary,
        {
          close: async () => {
            attempted.push("directory");
            throw new Error("inert directory cleanup failure");
          },
        },
        () => {
          attempted.push("library");
          throw new Error("inert library cleanup failure");
        },
      ),
    ).rejects.toBe(primary);
    expect(attempted).toEqual(["directory", "library"]);
  },
);
