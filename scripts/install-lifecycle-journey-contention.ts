import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Schema } from "effect";
import { bounded } from "./_acceptance-harness.ts";
import { LifecycleJourneyError } from "./install-lifecycle-journey-runner.ts";

export const lifecycleContentionCommand = (installed: string): readonly string[] => {
  // The CLI parses shell-style quotes but launches the editor without a shell.
  const editor = [process.execPath, import.meta.path, installed]
    .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
    .join(" ");
  return [installed, "config", "edit", "--editor", editor, "--format=json"];
};

export const assertLifecycleUninstallRefused = (stdout: string): void => {
  // The editor writes the uninstall envelope before config edit writes its own result.
  const [uninstall] = stdout.split("\n", 1);
  const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(CommandResultEnvelope))(uninstall);
  if (
    decoded._tag !== "Success" ||
    decoded.success.ok ||
    decoded.success.command !== "meta:uninstall" ||
    decoded.success.error?._tag !== "LandoInUseError" ||
    decoded.success.error.reason !== "command-running"
  ) {
    throw new LifecycleJourneyError(`Expected uninstall to refuse a running command: ${bounded(stdout)}`);
  }
};

if (import.meta.main) {
  const installed = process.argv[2];
  if (!installed) throw new LifecycleJourneyError("Expected the installed Lando executable.");

  // Config edit is waiting for this editor, so its shared hold overlaps uninstall.
  const proc = Bun.spawn({
    cmd: [installed, "uninstall", "--yes", "--keep-data", "--format=json"],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode === 0 || proc.signalCode !== null) {
    throw new LifecycleJourneyError(
      `Expected uninstall to refuse a running command, got ${proc.signalCode ?? exitCode}: ${bounded(stdout || stderr)}`,
    );
  }
  process.stdout.write(stdout);
}
