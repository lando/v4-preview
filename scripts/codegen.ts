#!/usr/bin/env bun
/** Runs generators in dependency waves so independent entries can proceed together. */
import { defaultInterruptSignals } from "@lando/engine/runtime/process-signals";
import {
  CODEGEN_CATALOG,
  type CodegenCommand,
  groupCodegenWaves,
  resolveCodegenCommand,
} from "./codegen-catalog.ts";

// The SDK generator, for example, starts a compiler that also writes into the checkout.
const stopGenerator = (child: Bun.Subprocess): void => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const result = Bun.spawnSync(["taskkill.exe", "/PID", String(child.pid), "/T", "/F"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (!result.success) child.kill();
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
};

const run = async ({ cmd, cwd }: CodegenCommand, active: Set<Bun.Subprocess>): Promise<void> => {
  const child = Bun.spawn({
    cmd: [...cmd],
    cwd,
    // Bun stops any remaining writers on generator exit, before its group ID can be reused.
    env: { ...process.env, BUN_FEATURE_FLAG_NO_ORPHANS: "1" },
    detached: process.platform !== "win32",
    stdout: "inherit",
    stderr: "inherit",
  });
  active.add(child);
  const exitCode = await child.exited;
  active.delete(child);
  if (exitCode !== 0) {
    throw new Error(`Command failed with exit code ${exitCode}: ${cmd.join(" ")}`);
  }
};

const main = async (): Promise<void> => {
  const active = new Set<Bun.Subprocess>();
  let interrupted: number | undefined;
  const stop = () => {
    for (const child of active) {
      try {
        stopGenerator(child);
      } catch (error) {
        console.error(`[codegen] could not stop generator tree ${child.pid}`, error);
      }
    }
  };
  const interrupt = (code: number) => {
    if (interrupted) return;
    interrupted = code;
    stop();
  };
  const handleHangup = defaultInterruptSignals().includes("SIGHUP");
  const onHup = () => interrupt(129);
  const onInt = () => interrupt(130);
  const onTerm = () => interrupt(143);
  if (handleHangup) process.on("SIGHUP", onHup);
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    for (const [waveIndex, wave] of groupCodegenWaves(CODEGEN_CATALOG).entries()) {
      console.log(`[codegen] wave ${waveIndex} (${wave.map((entry) => entry.id).join(", ")})`);
      await Promise.all(
        wave.map(async (entry) => {
          console.log(`[codegen] run ${entry.id}`);
          await run(resolveCodegenCommand(entry), active);
        }),
      );
      if (interrupted) break;
    }
  } catch (error) {
    if (!interrupted) {
      stop();
      throw error;
    }
  } finally {
    await Promise.allSettled(Array.from(active, (child) => child.exited));
    if (handleHangup) process.off("SIGHUP", onHup);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (interrupted) process.exitCode = interrupted;
  }
};

if (import.meta.main) await main();
