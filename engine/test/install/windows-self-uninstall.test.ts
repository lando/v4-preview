import { expect, test } from "bun:test";
import { win32 } from "node:path";
import { stageRunningWindowsExecutable } from "../../src/install/windows-self-uninstall";

test.each([
  { installed: "C:\\data\\bin\\lando.exe", root: "C:\\data", directories: ["C:\\data\\bin", "C:\\data"] },
  { installed: "C:\\custom\\lando.exe", root: "C:\\data", directories: [] },
  { installed: "C:\\data\\bin\\lando.exe", root: undefined, directories: [] },
])(
  "cross-volume self-uninstall frees $installed without scheduling cleanup outside purge",
  async ({ installed, root, directories }) => {
    const files = new Set<string>([installed]);
    const staged = await stageRunningWindowsExecutable(installed, () => undefined, root, {
      temporaryDirectory: () => "D:\\temp",
      move: (from, to) => {
        if (win32.parse(from).root !== win32.parse(to).root) {
          throw Object.assign(new Error("Different volume"), { code: 17 });
        }
        if (files.has(to) || !files.delete(from)) throw new Error("Cannot rename");
        files.add(to);
      },
      cleanup: (path, parents) => {
        expect(parents).toEqual(directories);
        expect(path).not.toBe(installed);
        files.delete(path);
      },
    });

    expect([...files]).toEqual([staged.path]);
    expect(win32.dirname(staged.path)).toBe(win32.dirname(installed));
    files.add(installed); // A reinstall can use the real name before the helper runs.
    expect(staged.finish()).toBeUndefined();
    expect([...files]).toEqual([installed]);
  },
);

test("same-volume self-uninstall stages in the temporary directory and starts no directory cleanup", async () => {
  const installed = "C:\\data\\bin\\lando.exe";
  const files = new Set<string>([installed]);
  const staged = await stageRunningWindowsExecutable(installed, () => undefined, "C:\\data", {
    temporaryDirectory: () => "C:\\temp",
    move: (from, to) => {
      if (!files.delete(from)) throw new Error("Cannot rename");
      files.add(to);
    },
    cleanup: (path, dirs) => {
      expect(dirs).toEqual([]);
      files.delete(path);
    },
  });

  expect(win32.dirname(staged.path)).toBe("C:\\temp");
  expect([...files]).toEqual([staged.path]);
  expect(staged.finish()).toBeUndefined();
  expect([...files]).toEqual([]);
});
