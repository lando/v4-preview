import { open } from "node:fs/promises";
import { dirname, posix, win32 } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errors";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import { type RetryPolicy, runProbe } from "@lando/sdk/probe";
import { HostEnvironment } from "@lando/sdk/services";
import { Duration, Effect } from "effect";
import { mutagenHostInstallPath } from "./provision.ts";

type HostEnv = Readonly<Record<string, string | undefined>>;

export interface MutagenDaemonHost {
  /** Whether a process runs this executable. Reading the answer never starts one. */
  readonly inUse: (binary: string) => Effect.Effect<boolean>;
  /** Asks the daemon that owns `dataDir` to stop. It may still be running afterwards. */
  readonly requestStop: (binary: string, dataDir: string, env: HostEnv) => Effect.Effect<void>;
  /** Windows only. */
  readonly processId: (binary: string, env: HostEnv) => Effect.Effect<number | undefined>;
}

const spawn = (cmd: readonly string[], cwd: string, env: HostEnv) =>
  Effect.tryPromise(async (signal) => {
    const child = Bun.spawn([...cmd], {
      cwd,
      env,
      signal,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
    });
    const [stdout] = await Promise.all([child.stdout.text(), child.exited]);
    return stdout;
  });

export const mutagenDaemonHost: MutagenDaemonHost = {
  // The system refuses to open a running executable for writing: Windows says EBUSY, Linux ETXTBSY.
  inUse: (binary) =>
    Effect.promise(async () => {
      try {
        await (await open(binary, "r+")).close();
        return false;
      } catch (cause) {
        return isErrnoCode(cause, "EBUSY") || isErrnoCode(cause, "ETXTBSY");
      }
    }),
  requestStop: (binary, dataDir, env) =>
    spawn([binary, "daemon", "stop"], dirname(binary), { ...env, MUTAGEN_DATA_DIRECTORY: dataDir }).pipe(
      Effect.timeout("5 seconds"),
      Effect.ignore,
    ),
  processId: (binary, env) =>
    spawn(
      [
        win32.join(
          env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq $env:LANDO_MUTAGEN_BINARY | Select-Object -First 1).ProcessId",
      ],
      dirname(binary),
      { ...env, LANDO_MUTAGEN_BINARY: binary },
    ).pipe(
      Effect.timeout("10 seconds"),
      Effect.map((stdout) => Number.parseInt(stdout, 10) || undefined),
      Effect.catch(() => Effect.succeed(undefined)),
    ),
};

/**
 * Stops the daemon that outlives every Lando command and on Windows keeps its executable locked.
 * `daemon stop` succeeds before the daemon has exited and fails the same way for a stuck daemon as
 * for none, so only the executable tells whether it is gone.
 */
export const makeMutagenDaemonMaintainer = (
  host: MutagenDaemonHost = mutagenDaemonHost,
  policy: RetryPolicy = { maxAttempts: 40, delay: Duration.millis(250), timeout: Duration.seconds(15) },
): HostMaintenanceContribution => ({
  id: "mutagen-daemon",
  teardown: Effect.fn("MutagenDaemon.teardown")(function* ({ paths, platform }) {
    // Lando keeps the runtime at `<userDataRoot>/runtime/bin`.
    const { dirname: parent } = platform === "win32" ? win32 : posix;
    const userDataRoot = parent(parent(paths.runtimeBinDir));
    const { binDir, fileSyncSessionsDir } = makeLandoPaths({ userDataRoot, platform });
    const binary = mutagenHostInstallPath(binDir, platform);
    if (!(yield* host.inUse(binary))) return { state: "idle" };

    const env = (yield* HostEnvironment) ?? process.env;
    const stopped = yield* runProbe(
      {
        id: "mutagen-daemon-stop",
        policy,
        classify: { success: (gone) => (gone === true ? "green" : "red"), failure: () => "red" },
      },
      host.requestStop(binary, fileSyncSessionsDir, env).pipe(
        Effect.andThen(host.inUse(binary)),
        Effect.map((inUse) => !inUse),
      ),
    ).pipe(
      Effect.map(({ outcome }) => outcome === "green"),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (stopped) return { state: "stopped" };
    const pid = platform === "win32" ? yield* host.processId(binary, env) : undefined;
    return { state: "running", executable: binary, ...(pid === undefined ? {} : { pid }) };
  }),
});
