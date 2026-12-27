import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const writer = `
  import { appendFileSync } from "node:fs";
  for (let i = 0; i < 500; i++) {
    appendFileSync(process.argv[2], "x");
    await Bun.sleep(10);
  }
`;

const generator = `
  const id = process.argv[2];
  if (id === "slow") await Bun.write("pid", String(process.pid));
  if (id !== "fail" || process.platform !== "win32") {
    const writer = Bun.spawn([process.execPath, "run", "writer.ts", id]);
    if (id === "slow") {
      await writer.exited;
      await Bun.write("finished", "slow completed");
    }
  }
  if (id === "early" || id === "fail") {
    const outputs = id === "early" ? ["early"] : process.platform === "win32" ? ["slow"] : ["slow", "fail"];
    for (let i = 0; i < 400; i++) {
      if (outputs.every(name => Bun.file(name).size > 0)) process.exit(id === "early" ? 0 : 7);
      await Bun.sleep(10);
    }
    throw new Error("writers never started");
  }
`;

for (const reason of ["failure", "SIGINT", "SIGTERM"] as const) {
  test.skipIf(process.platform === "win32" && reason !== "failure")(
    `codegen stops a wave and its nested writer on ${reason}`,
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "codegen-wave-"));
      const file = (name: string) => Bun.file(join(cwd, name));
      try {
        const wave = ["slow"];
        if (reason === "failure") wave.push("fail");
        await copyFile(join(import.meta.dirname, "codegen.ts"), join(cwd, "codegen.ts"));
        await Bun.write(file("package.json"), '{"scripts":{"codegen":"bun run codegen.ts"}}');
        await Bun.write(
          file("codegen-catalog.ts"),
          `
          export const CODEGEN_CATALOG = ${JSON.stringify(wave)}.map(id => ({id}));
          export const groupCodegenWaves = entries => [
            ...(process.platform === "win32" ? [] : [[{id:"early"}]]),
            entries,
            [{id:"later"}],
          ];
          export const resolveCodegenCommand = ({id}) => ({
            cmd: [process.execPath, "run", id === "later" ? "later.ts" : "generator.ts", id], cwd: process.cwd()
          });
          `,
        );
        await Bun.write(file("writer.ts"), writer);
        await Bun.write(file("generator.ts"), generator);
        await Bun.write(file("later.ts"), 'await Bun.write("later", "ran");');
        const runner = Bun.spawn({
          // The unit runner propagates --no-orphans, which would clean up even a broken runner.
          env: { ...process.env, BUN_FEATURE_FLAG_NO_ORPHANS: undefined },
          cmd: [process.execPath, "run", "codegen"],
          detached: process.platform !== "win32",
          cwd,
          stdout: "ignore",
          stderr: file("log"),
          timeout: 6000,
          killSignal: "SIGKILL",
        });
        if (reason !== "failure") {
          while (!(await file("slow").exists()) && runner.exitCode === null && runner.signalCode === null)
            await Bun.sleep(10);
          if (runner.exitCode === null && runner.signalCode === null) process.kill(-runner.pid, reason);
        }
        const exitCode = await runner.exited;
        expect(exitCode).toBe(reason === "failure" ? 1 : reason === "SIGINT" ? 130 : 143);
        if (reason === "failure") expect(await file("log").text()).toContain("exit code 7");
        const pid = Number(await file("pid").text());
        expect(() => process.kill(pid, 0)).toThrow();
        const outputs = process.platform === "win32" ? ["slow"] : ["early", ...wave];
        for (const output of outputs) {
          expect(file(output).size).toBeGreaterThan(0);
          await Bun.write(file(output), "next run");
        }
        await Bun.sleep(150);
        for (const output of outputs) expect(await file(output).text()).toBe("next run");
        expect(await file("finished").exists()).toBe(false);
        expect(await file("later").exists()).toBe(false);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    10_000,
  );
}
