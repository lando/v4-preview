import { dlopen, ptr } from "bun:ffi";
import { toNamespacedPath } from "node:path";

const wide = (path: string) => Buffer.from(`${toNamespacedPath(path)}\0`, "utf16le");

const load = () =>
  dlopen("kernel32.dll", {
    GetFileAttributesW: { args: ["ptr"], returns: "u32" },
    GetLastError: { args: [], returns: "u32" },
    MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
    ReplaceFileW: { args: ["ptr", "ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  }).symbols;

let symbols: ReturnType<typeof load> | undefined;
const windows = () => (symbols ??= load());

class WindowsFileError extends Error {
  constructor(
    readonly code: number,
    path: string,
  ) {
    super(`Windows file operation at ${path} failed (error ${code}).`);
  }
}

export const isReparsePoint = (path: string): boolean => {
  const api = windows();
  const attrs = api.GetFileAttributesW(ptr(wide(path)));
  if (attrs === 0xffffffff) throw new WindowsFileError(api.GetLastError(), path);
  return (attrs & 0x400) !== 0;
};

export const moveWindowsFile = (from: string, to: string): void => {
  const api = windows();
  // WRITE_THROUGH, without REPLACE_EXISTING: publication must never clobber a new arrival.
  if (api.MoveFileExW(ptr(wide(from)), ptr(wide(to)), 8) === 0) {
    throw new WindowsFileError(api.GetLastError(), to);
  }
};

export const replaceWindowsFile = (live: string, staged: string, backup: string): void => {
  const api = windows();
  if (api.ReplaceFileW(ptr(wide(live)), ptr(wide(staged)), ptr(wide(backup)), 0, null, null) !== 0) return;
  const code = api.GetLastError();
  // ERROR_UNABLE_TO_MOVE_REPLACEMENT_2: Windows has already moved live to backup.
  if (code === 1177) moveWindowsFile(backup, live);
  throw new WindowsFileError(code, live);
};
