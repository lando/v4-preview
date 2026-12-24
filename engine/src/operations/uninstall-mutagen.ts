import { runProbe } from "@lando/sdk/probe";
import type { ProcessRunner } from "@lando/sdk/services";
import { type Context, Duration, Effect } from "effect";

/**
 * Stops the Mutagen daemon, which outlives every Lando command and on Windows keeps its executable locked.
 * `daemon stop` succeeds while a daemon answers, so the first failure means that none is left.
 */
export const stopMutagenDaemon = (
  runner: Context.Service.Shape<typeof ProcessRunner>,
  binary: string,
  dataDir: string,
): Effect.Effect<void> =>
  runProbe(
    {
      id: "uninstall-mutagen-daemon-stop",
      policy: { maxAttempts: 20, delay: Duration.millis(250), timeout: Duration.seconds(15) },
      classify: { success: (stopped) => (stopped ? "green" : "yellow"), failure: () => "yellow" },
    },
    runner
      .run({
        cmd: binary,
        args: ["daemon", "stop"],
        env: { MUTAGEN_DATA_DIRECTORY: dataDir },
        timeoutMs: 5_000,
        windowsHide: true,
      })
      .pipe(Effect.map(({ exitCode }) => exitCode !== 0)),
  ).pipe(Effect.ignore);
