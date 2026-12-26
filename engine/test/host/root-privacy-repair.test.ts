import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseRootPrivacyArgs,
  rootPrivacyArgv,
  runRootPrivacyCli,
} from "../../src/host/root-privacy-repair.ts";

const uid = process.getuid?.() ?? 1000;
const modeOf = async (path: string) => Number((await lstat(path, { bigint: true })).mode & 0o777n);
const identity = async (path: string) => {
  const stat = await lstat(path, { bigint: true });
  return { dev: stat.dev, ino: stat.ino };
};

describe("root privacy internal command protocol", () => {
  test("builds and parses repeatable identity-bound targets strictly", () => {
    const targets = [
      { policy: "go-w" as const, dev: 5n, ino: 12n, path: "/home/dev/.local/share/lando" },
      { policy: "0700" as const, dev: 5n, ino: 13n, path: "/home/dev/.cache/lando/web-reports" },
    ];

    const argv = rootPrivacyArgv({ invocation: ["/usr/bin/lando"], uid, targets });
    expect(argv).toEqual([
      "/usr/bin/lando",
      "__internal:repair-root-privacy",
      "--uid",
      String(uid),
      "--target",
      "go-w:5:12:/home/dev/.local/share/lando",
      "--target",
      "0700:5:13:/home/dev/.cache/lando/web-reports",
    ]);
    expect(parseRootPrivacyArgs(argv.slice(2))).toEqual({ uid, targets });
  });

  test.each([
    [["--uid", "1000", "--unknown", "x"], "unknown-flag"],
    [["--uid", "1000", "--target"], "missing-value"],
    [["--uid", "1000", "--target", "go-w:1:2:/a", "--target", "go-w:1:2:/a"], "duplicate-flag"],
    [["--target", "go-w:1:2:/a"], "missing-flag"],
    [["--uid", "-1", "--target", "go-w:1:2:/a"], "invalid-id"],
    [["--uid", "1000", "--target", "0755:1:2:/a"], "invalid-target"],
    [["--uid", "1000", "--target", "go-w:1:x:/a"], "invalid-target"],
    [["--uid", "1000", "--target", "go-w:1:2:relative"], "invalid-target"],
    [["--uid", "1000", "--target", "go-w:1:2:/a/../b"], "invalid-target"],
  ] as const)("refuses malformed argv %j with %s", (argv, reason) => {
    expect(parseRootPrivacyArgs(argv)).toEqual({ refused: reason });
  });
});

describe.skipIf(process.platform === "win32")("root privacy internal command on real directories", () => {
  const run = (argv: readonly string[]) => {
    const lines: string[] = [];
    const exitCode = runRootPrivacyCli(argv, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    return { exitCode, report: JSON.parse(lines[0] ?? "") as Record<string, unknown> };
  };

  test("tightens go-w and exact 0700 on the opened directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-privacy-cli-"));
    const loose = join(root, "data");
    const reports = join(root, "web-reports");
    try {
      await mkdir(loose);
      await mkdir(reports);
      await chmod(loose, 0o775);
      await chmod(reports, 0o755);
      const argv = [
        "--uid",
        String(uid),
        "--target",
        `go-w:${(await identity(loose)).dev}:${(await identity(loose)).ino}:${loose}`,
        "--target",
        `0700:${(await identity(reports)).dev}:${(await identity(reports)).ino}:${reports}`,
      ];

      const { exitCode, report } = run(argv);

      expect(exitCode).toBe(0);
      expect(report).toEqual({ changed: 2, refused: [] });
      expect(await modeOf(loose)).toBe(0o755);
      expect(await modeOf(reports)).toBe(0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses a directory replaced at the same path before applying, leaving its mode alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-privacy-replaced-"));
    const target = join(root, "data");
    const replacement = join(root, "replacement");
    try {
      await mkdir(target);
      await mkdir(replacement);
      await chmod(target, 0o775);
      await chmod(replacement, 0o775);
      const planned = await identity(target);
      const actual = await identity(replacement);
      expect(actual.ino).not.toBe(planned.ino);
      await rm(target, { recursive: true });
      await rename(replacement, target);

      const { exitCode, report } = run([
        "--uid",
        String(uid),
        "--target",
        `go-w:${planned.dev}:${planned.ino}:${target}`,
      ]);

      expect(exitCode).toBe(2);
      expect(report).toEqual({ refused: "changed-during-repair" });
      expect(await modeOf(target)).toBe(0o775);
      expect(await identity(target)).toEqual(actual);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses a symlink at the planned path and leaves its target unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-privacy-symlink-"));
    const target = join(root, "target");
    const link = join(root, "data");
    try {
      await mkdir(target);
      await chmod(target, 0o775);
      await symlink(target, link, "dir");
      const planned = await identity(target);

      const { exitCode, report } = run([
        "--uid",
        String(uid),
        "--target",
        `go-w:${planned.dev}:${planned.ino}:${link}`,
      ]);

      expect(exitCode).toBe(2);
      expect(report).toEqual({ refused: "symlink" });
      expect(await modeOf(target)).toBe(0o775);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses a target owned by another uid without changing its mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-privacy-foreign-"));
    const target = join(root, "data");
    try {
      await mkdir(target);
      await chmod(target, 0o775);
      const planned = await identity(target);

      const { exitCode, report } = run([
        "--uid",
        String(uid + 1),
        "--target",
        `go-w:${planned.dev}:${planned.ino}:${target}`,
      ]);

      expect(exitCode).toBe(2);
      expect(report).toEqual({ refused: "foreign-owner" });
      expect(await modeOf(target)).toBe(0o775);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports a partial repair when one target refuses after another changed", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-privacy-partial-"));
    const good = join(root, "good");
    const planned = join(root, "planned");
    try {
      await mkdir(good);
      await mkdir(planned);
      await chmod(good, 0o775);
      const goodId = await identity(good);
      const plannedId = await identity(planned);
      await rm(planned, { recursive: true });

      const { exitCode, report } = run([
        "--uid",
        String(uid),
        "--target",
        `go-w:${goodId.dev}:${goodId.ino}:${good}`,
        "--target",
        `go-w:${plannedId.dev}:${plannedId.ino}:${planned}`,
      ]);

      expect(exitCode).toBe(3);
      expect(report).toEqual({
        changed: 1,
        refused: [{ path: planned, reason: "changed-during-repair" }],
      });
      expect(await modeOf(good)).toBe(0o755);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
