let applied = false;

/**
 * Windows looks for a program named without a path in the child's working directory before PATH.
 * This limits the lookup to PATH for every program this process starts.
 *
 * The variable goes straight into the native environment, which `process.env` does not reflect.
 * Children Bun starts get their environment from `process.env`, so a user's own `cmd.exe` keeps its
 * lookup rules.
 */
export const ensurePathOnlyProgramLookup = (): void => {
  if (applied || process.platform !== "win32") return;
  const ffi: typeof import("bun:ffi") = require("bun:ffi");
  const { symbols } = ffi.dlopen("kernel32.dll", {
    GetLastError: { args: [], returns: "u32" },
    SetEnvironmentVariableW: { args: ["ptr", "ptr"], returns: "i32" },
  });
  const wide = (value: string) => Buffer.from(`${value}\0`, "utf16le");
  if (symbols.SetEnvironmentVariableW(wide("NoDefaultCurrentDirectoryInExePath"), wide("1")) === 0) {
    throw new Error(`Windows refused to restrict program lookup to PATH (error ${symbols.GetLastError()}).`);
  }
  applied = true;
};
