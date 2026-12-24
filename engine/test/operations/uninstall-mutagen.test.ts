import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Stream } from "effect";
import { uninstall } from "../../src/operations/uninstall.ts";
import { makeUninstallRoots, sandboxUninstallOptions } from "./uninstall-support.ts";

test("purge stops the file sync daemon before it removes the binary the daemon runs from", async () => {
  // Given an installed Mutagen whose daemon needs one stop request before it stops answering
  const roots = makeUninstallRoots("lando-uninstall-mutagen-");
  const binary = join(roots.userDataRoot, "bin", process.platform === "win32" ? "mutagen.exe" : "mutagen");
  const stops: Array<{ readonly dataDir: string | undefined; readonly installed: boolean }> = [];
  const runner = ProcessRunner.of({
    run: (options) =>
      Effect.sync(() => {
        if (options.cmd === binary && options.args?.join(" ") === "daemon stop")
          stops.push({ dataDir: options.env?.MUTAGEN_DATA_DIRECTORY, installed: existsSync(binary) });
        return { exitCode: stops.length > 1 ? 1 : 0, stdout: "", stderr: "" };
      }),
    stream: () => Stream.empty,
    streamWithExit: () => Stream.empty,
  });
  try {
    await mkdir(join(roots.userDataRoot, "bin"), { recursive: true });
    await writeFile(binary, "");

    // When Lando is purged
    const result = await Effect.runPromise(
      uninstall(sandboxUninstallOptions(roots, { yes: true, purge: true })).pipe(
        Effect.provideService(ProcessRunner, runner),
        Effect.provide(PrivateFileAccessService.layer),
      ),
    );

    // Then the daemon of this data root was asked until it was gone, and only then the binary went
    const dataDir = join(roots.userDataRoot, "file-sync", "sessions");
    expect(stops).toEqual([
      { dataDir, installed: true },
      { dataDir, installed: true },
    ]);
    expect(existsSync(binary)).toBe(false);
    expect(result.failed).toBe(false);
  } finally {
    await rm(roots.root, { recursive: true, force: true });
  }
});
