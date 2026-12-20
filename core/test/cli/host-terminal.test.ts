import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const probePath = resolve(import.meta.dirname, "fixtures/host-terminal-probe.ts");

// Explicit env: inheriting the host's NO_COLOR/FORCE_COLOR/LANDO_COLOR would
// make the probe's color facts depend on whoever runs the suite.
const probeEnv = { PATH: Bun.env.PATH, HOME: Bun.env.HOME, TERM: "dumb", COLORTERM: "truecolor" };

const runPipedProbe = async (): Promise<unknown> => {
  const child = Bun.spawn([process.execPath, probePath], {
    env: probeEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  const exitCode = await child.exited;
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  return JSON.parse(stdout.trim());
};

const runTerminalProbe = async (): Promise<unknown> => {
  let stdout = "";
  let resolveTerminalExit: (() => void) | undefined;
  const terminalExited = new Promise<void>((resolve) => {
    resolveTerminalExit = resolve;
  });
  const child = Bun.spawn([process.execPath, probePath], {
    env: probeEnv,
    terminal: {
      name: "dumb",
      cols: 132,
      rows: 43,
      data: (_terminal, data) => {
        stdout += new TextDecoder().decode(data);
      },
      exit: () => resolveTerminalExit?.(),
    },
  });
  const exitCode = await child.exited;
  await terminalExited;
  expect(exitCode).toBe(0);
  return JSON.parse(stdout.trim());
};

describe("host terminal attachment detection", () => {
  test.skipIf(process.platform === "win32")(
    "detects facts through a real Bun POSIX pseudo-terminal",
    async () => {
      // When
      const terminal = await runTerminalProbe();

      // Then
      expect(terminal).toEqual({
        term: "dumb",
        colorterm: "truecolor",
        columns: 132,
        rows: 43,
        noColor: true,
      });
    },
  );

  test("reports no attachment when Bun stdout is piped", async () => {
    // When
    const terminal = await runPipedProbe();

    // Then
    expect(terminal).toBeNull();
  });
});
