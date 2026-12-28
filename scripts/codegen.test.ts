import { expect, test } from "bun:test";
import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeProcessTestDir } from "./test-preload-teardown.ts";

const copyRunner = async (cwd: string) => {
  await copyFile(join(import.meta.dirname, "codegen.ts"), join(cwd, "codegen.ts"));
  const signals = "@lando/engine/runtime/process-signals";
  const paths = { [signals]: [Bun.resolveSync(signals, import.meta.dirname)] };
  await Bun.write(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths } }));
};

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

for (const [reason, expectedCode] of [
  ["failure", 1],
  ["SIGHUP", 129],
  ["nohup", 143],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  test.skipIf(process.platform === "win32" && reason !== "failure")(
    reason === "nohup"
      ? "codegen preserves inherited hangup ignore and still stops on SIGTERM"
      : `codegen stops a wave and its nested writer on ${reason}`,
    async () => {
      const cwd = makeProcessTestDir("codegen-wave-");
      const file = (name: string) => Bun.file(join(cwd, name));
      try {
        const wave = ["slow"];
        if (reason === "failure") wave.push("fail");
        await copyRunner(cwd);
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
          // Invoke the script directly so it inherits the ignore set by nohup.
          cmd:
            reason === "nohup"
              ? ["nohup", process.execPath, "run", "codegen.ts"]
              : [process.execPath, "run", "codegen"],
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
          if (reason === "nohup" && runner.exitCode === null && runner.signalCode === null) {
            process.kill(-runner.pid, "SIGHUP");
            const target = file("slow").size + 10;
            while (file("slow").size < target && runner.exitCode === null && runner.signalCode === null)
              await Bun.sleep(10);
            expect(file("slow").size).toBeGreaterThanOrEqual(target);
          }
          if (runner.exitCode === null && runner.signalCode === null)
            process.kill(-runner.pid, reason === "nohup" ? "SIGTERM" : reason);
        }
        const exitCode = await runner.exited;
        expect(runner.signalCode).toBeNull();
        expect(exitCode).toBe(expectedCode);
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
