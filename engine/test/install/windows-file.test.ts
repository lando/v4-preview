import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";
import { moveWindowsFile, replaceWindowsFile } from "../../src/install/windows-file";

/** Holds a file open without delete sharing, as a virus scanner does. */
const holdOpen = async (path: string) => {
  const child = Bun.spawn(
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$held = [IO.File]::OpenRead($env:HELD_FILE); [Console]::Out.WriteLine('held'); $null = [Console]::In.ReadLine(); $held.Dispose()",
    ],
    { env: { ...process.env, HELD_FILE: path }, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toContain("held");
  return async () => {
    child.stdin.write("\n");
    await child.stdin.end();
    await child.exited;
  };
};

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeFixtureRoot(root);
});

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-windows-file-"));
  roots.push(root);
  const path = (name: string) => join(root, name);
  await Promise.all(["live", "staged"].map((name) => writeFile(path(name), name)));
  return { live: path("live"), staged: path("staged"), backup: path("backup") };
};

describe.skipIf(process.platform !== "win32")("Windows program files in use", () => {
  test("a move finishes once the other program lets go", async () => {
    const { live, backup } = await fixture();
    const release = await holdOpen(live);
    let attempts = 0;
    const moved = moveWindowsFile(live, backup, () => {
      attempts++;
      if (attempts === 2) void release();
    });

    await moved;
    expect(attempts).toBeGreaterThan(1);
    expect(existsSync(live)).toBe(false);
    expect(await readFile(backup, "utf8")).toBe("live");
  }, 30_000);

  test.each(["live", "staged"] as const)(
    "a replacement finishes once the other program lets go of the %s file",
    async (held) => {
      const paths = await fixture();
      const release = await holdOpen(paths[held]);
      let attempts = 0;
      await replaceWindowsFile(paths.live, paths.staged, paths.backup, () => {
        attempts++;
        if (attempts === 2) void release();
      });

      expect(attempts).toBeGreaterThan(1);
      expect(await readFile(paths.live, "utf8")).toBe("staged");
      expect(await readFile(paths.backup, "utf8")).toBe("live");
    },
    30_000,
  );

  test("a file that stays in use is left alone and named in the error", async () => {
    const { live, backup } = await fixture();
    const release = await holdOpen(live);
    try {
      await expect(moveWindowsFile(live, backup)).rejects.toThrow(
        `Another program, such as a virus scanner, is using ${live}`,
      );
      expect(await readFile(live, "utf8")).toBe("live");
      expect(existsSync(backup)).toBe(false);
    } finally {
      await release();
    }
  }, 30_000);

  test("a file that changes while in use is not moved", async () => {
    const { live, backup } = await fixture();
    const release = await holdOpen(live);
    let attempts = 0;
    try {
      const moved = moveWindowsFile(live, backup, () => {
        if (++attempts === 2) throw new Error("changed");
      });
      await expect(moved).rejects.toThrow("changed");
      expect(existsSync(backup)).toBe(false);
    } finally {
      await release();
    }
  }, 30_000);
});
