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
  const system32 = win32.join(systemRoot, "System32");
  const powershell = win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
  const text = (value: string) =>
    `[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(value, "utf16le").toString("base64")}'))`;
  // Call .NET only. Finding a cmdlet searches every installed module, which can take over 20 seconds.
  const cleanup = `
    $temporary = ${text(temporary)}
    $directories = @(${directories.map(text).join(", ")})
    for ($attempt = 0; $attempt -lt 600; $attempt++) {
      # Do not walk through a junction installed after the purge released its lock.
      foreach ($dir in $directories) {
        if ([IO.Directory]::Exists($dir) -and
          ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint)) { exit }
      }
      # Windows refuses until the uninstaller exits, or while a virus scanner reads the file.
      try { [IO.File]::Delete($temporary); break } catch { [Threading.Thread]::Sleep(100) }
    }
    foreach ($dir in $directories) {
      try { if ([IO.Directory]::Exists($dir)) { [IO.Directory]::Delete($dir, $false) } } catch { break }
    }
  `;
  const script = Buffer.from(cleanup, "utf16le").toString("base64");
  const wide = (value: string) => Buffer.from(`${value}\0`, "utf16le");
  const application = wide(powershell);
  const commandLine = `"${powershell}" -NoProfile -NonInteractive -EncodedCommand ${script}`;
  // The helper would otherwise keep the caller's directory from being deleted.
  const directory = wide(system32);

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
    const start = (flags: number): boolean => {
      const command = wide(commandLine); // CreateProcessW may write to it.
      const started = CreateProcessW(
        ptr(application),
        ptr(command),
        null,
        null,
        0,
        flags,
        null,
        ptr(directory),
        ptr(startup),
        ptr(child),
      );
      return started !== 0;
    };
    // PowerShell needs a console even with -NonInteractive. Create it without a window.
    const CREATE_NO_WINDOW = 0x08000000;
    // An SSH session or CI runner can kill its whole job on exit. Not every job lets a process leave.
    const CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    if (!start(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB) && !start(CREATE_NO_WINDOW)) {
      throw new Error(`CreateProcessW failed (Win32 ${GetLastError()}).`);
    }
    CloseHandle(child.readBigUInt64LE(0));
    CloseHandle(child.readBigUInt64LE(8));
  } finally {
    kernel.close();
  }
};

interface WindowsSelfUninstallPlatform {
  readonly temporaryDirectory: () => string;
  readonly move: (from: string, to: string, verify?: () => void) => void | Promise<void>;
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

export const stageRunningWindowsExecutable = async (
  installed: string,
  verify: () => void,
  purgedDataRoot?: string,
  platform = windows,
) => {
  const name = `${uninstallName}${randomUUID()}.exe`;
  let temporary = win32.join(platform.temporaryDirectory(), name);
  const directories: string[] = [];
  try {
    try {
      await platform.move(installed, temporary, verify);
    } catch (cause) {
      if (!(cause instanceof Error) || !("code" in cause) || cause.code !== ERROR_NOT_SAME_DEVICE)
        throw cause;
      const parent = win32.dirname(installed);
      temporary = win32.join(parent, name);
      await platform.move(installed, temporary, verify);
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
