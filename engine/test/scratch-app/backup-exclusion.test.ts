import { describe, expect, test } from "bun:test";
import {
  TIME_MACHINE_EXCLUDE_VALUE,
  TIME_MACHINE_EXCLUDE_XATTR,
  excludeScratchFromBackup,
} from "../../src/scratch-app/backup-exclusion.ts";

describe("scratch Time Machine exclusion", () => {
  test("on darwin sets the sticky exclusion attribute on the instance directory", () => {
    const calls: Array<{ path: string; name: string; value: Uint8Array }> = [];
    const excluded = excludeScratchFromBackup(
      "/Users/example/Library/Application Support/Lando/scratch/scratch-demo-abc123",
      {
        platform: "darwin",
        setXattr: (path, name, value) => {
          calls.push({ path, name, value });
          return true;
        },
      },
    );
    expect(excluded).toBe(true);
    expect(calls).toEqual([
      {
        path: "/Users/example/Library/Application Support/Lando/scratch/scratch-demo-abc123",
        name: "com.apple.metadata:com_apple_backup_excludeItem",
        value: TIME_MACHINE_EXCLUDE_VALUE,
      },
    ]);
    expect(TIME_MACHINE_EXCLUDE_XATTR).toBe("com.apple.metadata:com_apple_backup_excludeItem");
    // Exact binary-plist encoding of boolean true (42 bytes, trailer included);
    // a shifted trailer parses as invalid and backupd would ignore the mark.
    expect([...TIME_MACHINE_EXCLUDE_VALUE]).toEqual([
      0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0x09, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
      0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09,
    ]);
  });

  test("off darwin it never touches extended attributes", () => {
    let calls = 0;
    for (const platform of ["linux", "win32"]) {
      expect(
        excludeScratchFromBackup("/data/scratch/scratch-demo-abc123", {
          platform,
          setXattr: () => {
            calls++;
            return true;
          },
        }),
      ).toBe(false);
    }
    expect(calls).toBe(0);
  });

  test("a failing or throwing xattr write is swallowed, never failing acquisition", () => {
    expect(excludeScratchFromBackup("/data/scratch/x", { platform: "darwin", setXattr: () => false })).toBe(
      false,
    );
    expect(
      excludeScratchFromBackup("/data/scratch/x", {
        platform: "darwin",
        setXattr: () => {
          throw new Error("EPERM");
        },
      }),
    ).toBe(false);
  });
});
