import { dlopen, ptr } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { isPathWithin } from "@lando/paths";
import { causeMessage } from "@lando/sdk/errors";
import { moveWindowsFile } from "./windows-file";

const launchCleanup = (temporary: string, directories: readonly string[]): void => {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) {
    throw new Error("Windows did not provide its system directory.");
  }
  const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const payload = Buffer.from(JSON.stringify({ temporary, directories }), "utf16le").toString("base64");
  const cleanup = [
    `$p = Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue`,
    "if ($null -ne $p) { $p.WaitForExit() }",
    `$cleanup = ConvertFrom-Json ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${payload}')))`,
    // Do not walk through a junction installed after the purge released its lock.
    "foreach ($dir in $cleanup.directories) { if ([System.IO.Directory]::Exists($dir) -and " +
      "([System.IO.File]::GetAttributes($dir) -band [System.IO.FileAttributes]::ReparsePoint)) { return } }",
    "[System.IO.File]::Delete($cleanup.temporary)",
    "foreach ($dir in $cleanup.directories) { " +
      "try { if ([System.IO.Directory]::Exists($dir)) { [System.IO.Directory]::Delete($dir, $false) } } " +
      "catch { break } }",
  ].join("; ");
  const script = Buffer.from(cleanup, "utf16le").toString("base64");
  const application = Buffer.from(`${powershell}\0`, "utf16le");
  const command = Buffer.from(
    `"${powershell}" -NoProfile -NonInteractive -EncodedCommand ${script}\0`,
    "utf16le",
  );

  // PowerShell needs a console even with -NonInteractive. Create it without
  // a window and outside Bun's child job so it survives the uninstaller.
  const startup = Buffer.alloc(104); // STARTUPINFOW, Win64
  startup.writeUInt32LE(startup.length, 0);
  const child = Buffer.alloc(24); // PROCESS_INFORMATION, Win64
  const kernel = dlopen("kernel32.dll", {
    CreateProcessW: {
      args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  });
  try {
    const { CreateProcessW, CloseHandle, GetLastError } = kernel.symbols;
    const CREATE_NO_WINDOW = 0x08000000;
    const started = CreateProcessW(
      ptr(application),
      ptr(command),
      null,
      null,
      0,
      CREATE_NO_WINDOW,
      null,
      null,
      ptr(startup),
      ptr(child),
    );
    if (started === 0) throw new Error(`CreateProcessW failed (Win32 ${GetLastError()}).`);
    CloseHandle(child.readBigUInt64LE(0));
    CloseHandle(child.readBigUInt64LE(8));
  } finally {
    kernel.close();
  }
};

interface WindowsSelfUninstallPlatform {
  readonly temporaryDirectory: () => string;
  readonly move: (from: string, to: string) => void;
  readonly cleanup: (path: string, directories: readonly string[]) => void;
}

const windows: WindowsSelfUninstallPlatform = {
  temporaryDirectory: tmpdir,
  move: moveWindowsFile,
  cleanup: launchCleanup,
};

const uninstallName = "lando-uninstall-";
const ERROR_NOT_SAME_DEVICE = 17;

// Names alone don't prove ownership. Report candidates; never delete them by pattern.
export const windowsSelfUninstallLeftovers = (directory: string): readonly string[] => {
  try {
    return readdirSync(directory)
      .filter((name) => /^lando-uninstall-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.exe$/iu.test(name))
      .map((name) => join(directory, name));
  } catch {
    return [];
  }
};

export const stageRunningWindowsExecutable = (
  installed: string,
  purgedDataRoot?: string,
  platform = windows,
) => {
  const name = `${uninstallName}${randomUUID()}.exe`;
  let temporary = win32.join(platform.temporaryDirectory(), name);
  const directories: string[] = [];
  try {
    try {
      platform.move(installed, temporary);
    } catch (cause) {
      if (!(cause instanceof Error) || !("code" in cause) || cause.code !== ERROR_NOT_SAME_DEVICE)
        throw cause;
      const parent = win32.dirname(installed);
      temporary = win32.join(parent, name);
      platform.move(installed, temporary);
      if (purgedDataRoot !== undefined) {
        for (let dir = parent; isPathWithin(purgedDataRoot, dir, win32); dir = win32.dirname(dir)) {
          directories.push(dir);
          if (win32.dirname(dir) === dir) break;
        }
      }
    }
  } catch (cause) {
    throw new Error(
      `Lando is still installed at ${installed}. Windows could not move the running program to ${temporary}: ${causeMessage(cause)}`,
      { cause },
    );
  }

  return {
    path: temporary,
    restore: () => platform.move(temporary, installed),
    finish: () => {
      try {
        platform.cleanup(temporary, directories);
        return undefined;
      } catch (cause) {
        return `Lando was removed from ${installed}, but Windows could not start cleanup for ${temporary}: ${causeMessage(cause)}`;
      }
    },
  };
};
