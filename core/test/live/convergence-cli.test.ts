import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProbe } from "@lando/sdk/probe";
import { Duration, Effect, Fiber } from "effect";
import { decodeInfoCliEnvelope, runFixtureCli } from "./convergence-cli.ts";
import { databaseCliTimeout } from "./database-transfer-fixture.ts";
import { expectMssqlTransferPhaseSuccess } from "./mssql-transfer-evidence.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw cause;
  }
};

test("decodes info's single command envelope rather than a start progress frame", () => {
  const envelope = {
    apiVersion: "v4" as const,
    command: "app:info",
    ok: true,
    result: { app: "demo", services: [] },
    warnings: [],
    deprecations: [],
  };
  expect(decodeInfoCliEnvelope(`${JSON.stringify(envelope)}\n`)).toEqual(envelope);
  expect(() => decodeInfoCliEnvelope(JSON.stringify({ _tag: "result", envelope }))).toThrow();
  expect(() => decodeInfoCliEnvelope(JSON.stringify({ ...envelope, unexpected: true }))).toThrow();
});

test("preserves completed CLI output and nonzero status", async () => {
  const result = await Effect.runPromise(
    runFixtureCli(
      [process.execPath, "-e", 'console.log("stdout"); console.error("stderr"); process.exit(7);'],
      process.cwd(),
    ),
  );
  expect(result).toEqual({ exitCode: 7, stdout: "stdout\n", stderr: "stderr\n" });
});

test.each([
  { phase: "start", exitCode: 143, output: "partial output", tag: "unavailable" },
  { phase: "set-online", exitCode: 134, output: "partial output", tag: "unavailable" },
  { phase: "start", exitCode: 134, output: "ServiceExecError", tag: "ServiceExecError" },
  { phase: "start", exitCode: 134, output: "UnlistedCredentialCanary", tag: "unlisted" },
] as const)(
  "keeps only safe $phase failure evidence after app cleanup",
  async ({ phase, exitCode, output, tag }) => {
    const root = await mkdtemp(join(tmpdir(), "mssql-transfer-evidence-"));
    const outputCanary = "output-credential-canary";
    const argsCanary = "argv-sql-canary";
    const envCanary = "inherited-credential-canary";
    const envelope = {
      apiVersion: "v4",
      command: "app:start",
      ok: false,
      error: { _tag: output, message: outputCanary, remediation: outputCanary },
      warnings: [],
      deprecations: [],
    };
    const noise = `${outputCanary}\n`.repeat(500);
    const stdout = output === "partial output" ? noise : noise + JSON.stringify({ _tag: "result", envelope });
    const child = [
      `console.log(${JSON.stringify(stdout)});`,
      "console.error(process.argv.at(-1), process.env.LANDO_FIXTURE_CANARY);",
      `process.exit(${exitCode});`,
    ].join(" ");
    const run = expectMssqlTransferPhaseSuccess(phase, () =>
      Effect.runPromise(
        runFixtureCli([process.execPath, "-e", child, argsCanary], root, {
          ...process.env,
          LANDO_FIXTURE_CANARY: envCanary,
        }),
      ),
    ).finally(() => rm(root, { recursive: true, force: true }));
    const failure = await run.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain(`MSSQL_TRANSFER_FAILURE {"phase":"${phase}","exitCode":${exitCode}`);
    expect(message).toMatch(/"elapsedMs":\d+/u);
    expect(message).toContain(`"timeoutMs":${databaseCliTimeout}`);
    expect(message).toContain(`"errorTag":"${tag}"`);
    for (const canary of [outputCanary, argsCanary, envCanary, "UnlistedCredentialCanary"]) {
      expect(message).not.toContain(canary);
    }
    expect(message.length).toBeLessThan(350);
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test.each(["interruption", "deadline"] as const)(
  "reaps the fixture CLI before %s returns, even when the child ignores SIGTERM",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "convergence-cli-cancel-"));
    let pid: number | undefined;
    const child = `process.on("SIGTERM", () => {}); await Bun.write(process.argv.at(-1), String(process.pid)); setInterval(() => {}, 1000);`;
    const effect = runFixtureCli([process.execPath, "-e", child, join(root, "started")], root);
    const invocation: Effect.Effect<unknown, unknown> =
      kind === "deadline"
        ? runProbe({ id: "fixture-cli-deadline", policy: { timeout: Duration.seconds(3) } }, effect)
        : effect;
    const fiber = Effect.runFork(invocation);
    try {
      const startedBy = Date.now() + 2500;
      while (!(await Bun.file(join(root, "started")).exists()) && Date.now() < startedBy) await Bun.sleep(10);
      pid = Number(await readFile(join(root, "started"), "utf8"));
      expect(alive(pid)).toBe(true);
      if (kind === "deadline") {
        const result = await Effect.runPromise(Fiber.join(fiber));
        expect(result).toMatchObject({ outcome: "red", lastError: { _tag: "ProbeTimeoutError" } });
      } else {
        await Effect.runPromise(Fiber.interrupt(fiber));
      }
      expect(alive(pid)).toBe(false);
    } finally {
      if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
      await Effect.runPromise(Fiber.interrupt(fiber));
      const stoppedBy = Date.now() + 2000;
      while (pid !== undefined && alive(pid) && Date.now() < stoppedBy) await Bun.sleep(10);
      if (pid !== undefined) expect(alive(pid)).toBe(false);
      await rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);
