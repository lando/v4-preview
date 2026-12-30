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

const ERROR_SHARING_VIOLATION = 32;
const ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 = 1177;
const FILE_IN_USE_WAIT_MS = 5_000;

class WindowsFileError extends Error {
  constructor(
    readonly code: number,
    path: string,
  ) {
    super(
      code === ERROR_SHARING_VIOLATION
        ? `Another program, such as a virus scanner, is using ${path} (error ${code}).`
        : `Windows file operation at ${path} failed (error ${code}).`,
    );
  }
}

export const isWindowsFileInUse = (cause: unknown): boolean =>
  cause instanceof WindowsFileError && cause.code === ERROR_SHARING_VIOLATION;

/** Virus scanners briefly hold new and running programs open. Windows changes nothing when it reports that. */
const waitWhileInUse = async (attempt: () => number): Promise<number> => {
  const deadline = performance.now() + FILE_IN_USE_WAIT_MS;
  while (true) {
    const status = attempt();
    if (status !== ERROR_SHARING_VIOLATION || performance.now() >= deadline) return status;
    await Bun.sleep(100);
  }
};

export const isReparsePoint = (path: string): boolean => {
  const api = windows();
  const attrs = api.GetFileAttributesW(ptr(wide(path)));
  if (attrs === 0xffffffff) throw new WindowsFileError(api.GetLastError(), path);
  return (attrs & 0x400) !== 0;
};

/** `verify` runs before every attempt, because the file can change while another program holds it. */
export const moveWindowsFile = async (from: string, to: string, verify?: () => void): Promise<void> => {
  const api = windows();
  const status = await waitWhileInUse(() => {
    verify?.();
    // WRITE_THROUGH, without REPLACE_EXISTING: publication must never clobber a new arrival.
    return api.MoveFileExW(ptr(wide(from)), ptr(wide(to)), 8) === 0 ? api.GetLastError() : 0;
  });
  if (status !== 0) throw new WindowsFileError(status, status === ERROR_SHARING_VIOLATION ? from : to);
};

export const replaceWindowsFile = async (
  live: string,
  staged: string,
  backup: string,
  verify?: () => void,
): Promise<void> => {
  const api = windows();
  const status = await waitWhileInUse(() => {
    verify?.();
    return api.ReplaceFileW(ptr(wide(live)), ptr(wide(staged)), ptr(wide(backup)), 0, null, null) === 0
      ? api.GetLastError()
      : 0;
  });
  if (status === 0) return;
  // Windows has already moved live to backup.
  if (status === ERROR_UNABLE_TO_MOVE_REPLACEMENT_2) await moveWindowsFile(backup, live);
  throw new WindowsFileError(
    status,
    status === ERROR_SHARING_VIOLATION ? `${live} or its replacement` : live,
  );
};
