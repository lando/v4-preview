import { dlopen, ptr } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { win32 } from "node:path";
import { causeMessage } from "@lando/sdk/errors";
import { moveWindowsFile } from "./windows-file";

const launchCleanup = (temporary: string): void => {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) {
    throw new Error("Windows did not provide its system directory.");
  }
  const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const encodedPath = Buffer.from(temporary, "utf16le").toString("base64");
  const cleanup = [
    `$p = Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue`,
    "if ($null -ne $p) { $p.WaitForExit() }",
    `$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedPath}'))`,
    "[System.IO.File]::Delete($path)",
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

export const stageRunningWindowsExecutable = (installed: string) => {
  const temporary = win32.join(tmpdir(), `lando-uninstall-${randomUUID()}.exe`);
  try {
    moveWindowsFile(installed, temporary);
  } catch (cause) {
    const reason =
      cause instanceof Error && "code" in cause && cause.code === 17
        ? "The temporary directory is on a different drive."
        : causeMessage(cause);
    throw new Error(
      `Lando is still installed at ${installed}. Windows could not move the running program to ${temporary}. ${reason}`,
      { cause },
    );
  }

  return {
    path: temporary,
    restore: () => moveWindowsFile(temporary, installed),
    finish: () => {
      try {
        launchCleanup(temporary);
        return undefined;
      } catch (cause) {
        return `Lando was removed from ${installed}, but Windows could not start cleanup for ${temporary}: ${causeMessage(cause)}`;
      }
    },
  };
};
