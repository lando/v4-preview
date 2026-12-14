#!/usr/bin/env bun
/** Runs generators in dependency waves so independent entries can proceed together. */
import {
  CODEGEN_CATALOG,
  type CodegenCommand,
  groupCodegenWaves,
  resolveCodegenCommand,
} from "./codegen-catalog.ts";

const run = async (command: CodegenCommand): Promise<void> => {
  const proc = Bun.spawn({
    cmd: [...command.cmd],
    cwd: command.cwd,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(`Command failed with exit code ${exitCode}: ${command.cmd.join(" ")}`);
  }
};

const main = async (): Promise<void> => {
  for (const [waveIndex, wave] of groupCodegenWaves(CODEGEN_CATALOG).entries()) {
    console.log(`[codegen] wave ${waveIndex} (${wave.map((entry) => entry.id).join(", ")})`);
    await Promise.all(
      wave.map(async (entry) => {
        console.log(`[codegen] run ${entry.id}`);
        await run(resolveCodegenCommand(entry));
      }),
    );
  }
};

if (import.meta.main) await main();
