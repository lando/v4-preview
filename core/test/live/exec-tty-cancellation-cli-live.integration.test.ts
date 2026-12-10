import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { Effect, Schema } from "effect";

import { binary, resolveRoutePodmanTarget, routeProviderEnv } from "./route-cli-live-support.ts";

/**
 * A TTY `lando exec` on a real terminal, cancelled from the keyboard or by a signal to the CLI.
 *
 * With no `-i`, Lando does not attach the keyboard, so the host terminal stays canonical and the
 * kernel turns Ctrl-C into SIGINT for the CLI. The payload still owns the container pty. A
 * supervised TTY exec runs `<helper> exec-run --nonce … --tty`, so cancellation can find and join
 * the payload's whole tree, including a `setsid` descendant that left its process group. The same
 * interaction without `--tty` supervision leaves the command running as an orphan, which is what
 * these assertions catch.
 */
const target = resolveRoutePodmanTarget();
const ptySupported = await (async (): Promise<boolean> => {
  try {
    const probe = Bun.spawn(["/bin/sh", "-c", ":"], {
      terminal: { cols: 20, rows: 10, data: () => {}, exit: () => {} },
    });
    const attached = probe.terminal !== undefined;
    probe.kill();
    await probe.exited;
    return attached;
  } catch {
    // No pty transport on this host means this suite cannot drive a terminal at all.
    return false;
  }
})();
const prerequisite =
  process.platform !== "linux"
    ? "TTY exec cancellation needs a Linux pty."
    : target === undefined
      ? "Set LANDO_TEST_PODMAN_SOCKET to an answering Podman socket (LANDO_PROVIDER selects the provider)."
      : Bun.which(binary) === null
        ? `Build the compiled CLI or set LANDO_SCENARIO_E2E_BINARY; missing ${binary}.`
        : !ptySupported
          ? "Bun could not attach a pseudoterminal on this host."
          : undefined;

const SERVICE_SLEEP = 391;
const PAYLOAD_SLEEP = 397;
const ESCAPED_SLEEP = 987;
const payload = `setsid sleep ${ESCAPED_SLEEP} & echo PAYLOAD_READY; sleep ${PAYLOAD_SLEEP}`;

const Processes = Schema.fromJsonString(
  Schema.Struct({ Processes: Schema.Array(Schema.Array(Schema.String)) }),
);
const Containers = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({ Id: Schema.String, Names: Schema.Array(Schema.String), State: Schema.String }),
  ),
);

if (prerequisite !== undefined) console.log("TTY_EXEC_CANCELLATION_SKIP", prerequisite);

describe.skipIf(prerequisite !== undefined)("compiled CLI TTY exec cancellation", () => {
  const root = { current: "" };
  const name = `tty-cancel-${crypto.randomUUID().slice(0, 12)}`;
  const api =
    target === undefined
      ? undefined
      : makePodmanApiClient(target.socketPath, {
          env: process.env,
          providerId: target.provider,
          remediation: "Check the opted-in Podman socket.",
        });
  let container = "";

  const request = async (path: `/${string}`) => {
    if (api?.request === undefined) throw new TypeError("The Podman client has no request transport.");
    const response = await Effect.runPromise(api.request({ method: "GET", path }));
    expect(response.status, response.body).toBe(200);
    return response.body;
  };
  const cliEnv = {
    // Embedded Bun sets BUN_BE_BUN=1; compiled CLI children must dispatch Lando instead.
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "BUN_BE_BUN")),
    LANDO_TELEMETRY_ENABLED: "false",
    ...(target === undefined ? {} : routeProviderEnv(target)),
  };
  const run = async (argv: readonly string[], timeout = 300_000) => {
    const proc = Bun.spawn([binary, ...argv], {
      cwd: root.current,
      env: cliEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout,
      killSignal: "SIGKILL",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };
  /** The command line of every process in the service container, from the engine's own `/top`. */
  const commands = async (): Promise<readonly string[]> =>
    Schema.decodeUnknownSync(Processes)(
      await request(`/containers/${encodeURIComponent(container)}/top?ps_args=aux`),
    ).Processes.map((process) => process.at(-1) ?? "");

  beforeAll(async () => {
    root.current = await mkdtemp(join(tmpdir(), "lando-tty-cancel-"));
    await Bun.write(
      join(root.current, ".lando.yml"),
      [
        `name: ${name}`,
        "runtime: 4",
        `provider: ${target?.provider ?? "lando"}`,
        "agentEnv: false",
        "sshAgent:",
        "  sidecar: false",
        "gpgAgent:",
        "  forward: false",
        "router:",
        "  enabled: false",
        "services:",
        "  web:",
        "    type: compose",
        "    image: docker.io/library/alpine:3.20",
        "    home: false",
        "    appMount: false",
        // Without an init, `sleep` is PID 1 and ignores SIGTERM, so teardown would wait out the grace.
        "    init: true",
        "    command:",
        "      - sleep",
        `      - '${SERVICE_SLEEP}'`,
        "",
      ].join("\n"),
    );
    const started = await run(["start"]);
    expect(started.exitCode, started.stdout + started.stderr).toBe(0);
    const listed = Schema.decodeUnknownSync(Containers)(await request("/containers/json?all=true"));
    const found = listed.find(
      (entry) => entry.State === "running" && entry.Names.some((value) => value.endsWith(`-${name}--web`)),
    );
    if (found === undefined) throw new Error(`No running web container for ${name}`);
    container = found.Id;
  }, 300_000);

  afterAll(async () => {
    if (root.current !== "") {
      const destroyed = await run(["destroy", "--volumes", "--yes"], 120_000).catch((cause: unknown) => {
        console.log("TTY_EXEC_CANCELLATION_DESTROY", String(cause));
        return undefined;
      });
      if (destroyed !== undefined && destroyed.exitCode !== 0)
        console.log("TTY_EXEC_CANCELLATION_DESTROY", destroyed.exitCode, destroyed.stderr);
      await rm(root.current, { recursive: true, force: true });
    }
  }, 180_000);

  const cancel = async (signal: "SIGINT" | "SIGTERM") => {
    let output = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn([binary, "exec", "web", "--", "sh", "-c", payload], {
      cwd: root.current,
      env: { ...cliEnv, TERM: "xterm-256color" },
      terminal: {
        cols: 200,
        rows: 50,
        data: (_terminal, bytes) => {
          output += decoder.decode(bytes, { stream: true });
        },
        exit: () => {},
      },
      timeout: 120_000,
      killSignal: "SIGKILL",
    });
    const terminal = proc.terminal;
    if (terminal === undefined) throw new TypeError("Bun.spawn attached no terminal to the CLI.");
    try {
      const deadline = performance.now() + 60_000;
      while (!output.includes("PAYLOAD_READY")) {
        if (proc.exitCode !== null || proc.signalCode !== null)
          throw new Error(`CLI exited before readiness: ${output}`);
        if (performance.now() > deadline) throw new Error(`Payload never became ready: ${output}`);
        await Bun.sleep(25);
      }
      // The terminal is canonical without -i, so the payload owns the container pty and an
      // in-container supervisor owns the tree. A bypass would show the payload alone here.
      const observed = await commands();
      const supervised = observed.filter((line) => line.includes("exec-run") && line.includes("--tty"));
      expect(supervised, JSON.stringify(observed)).toHaveLength(1);
      const nonce = /--nonce ([0-9a-f]{32})/u.exec(supervised[0] ?? "")?.[1];
      if (nonce === undefined) throw new Error(`No supervisor nonce in ${supervised[0]}`);
      const started = performance.now();
      // Ctrl-C is a keyboard byte the kernel turns into SIGINT for the foreground CLI, exactly as a
      // person's terminal does; only raw mode (`-i`) would forward it into the container instead.
      if (signal === "SIGINT") terminal.write("\u0003");
      else proc.kill("SIGTERM");
      const exitCode = await proc.exited;
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(8_000); // Longer means the CLI returned before the tree was joined.
      expect(exitCode === (signal === "SIGINT" ? 130 : 143) || proc.signalCode === signal).toBe(true);
      expect(output).toContain("CommandInterruptedError");
      const gone = async () => {
        const seen = await commands();
        return seen.filter(
          (line) =>
            line.includes(`--nonce ${nonce}`) ||
            line.includes(`sleep ${PAYLOAD_SLEEP}`) ||
            line.includes(`sleep ${ESCAPED_SLEEP}`),
        );
      };
      const deadlineAfter = performance.now() + 2_000;
      let orphaned = await gone();
      while (orphaned.length > 0 && performance.now() < deadlineAfter) {
        await Bun.sleep(50);
        orphaned = await gone();
      }
      expect(orphaned).toEqual([]);
      expect(await commands()).toContainEqual(expect.stringContaining(`sleep ${SERVICE_SLEEP}`));
      console.log(
        "TTY_EXEC_CANCELLATION_PROOF",
        JSON.stringify({ signal, container, exitCode, signalCode: proc.signalCode, elapsed, nonce, output }),
      );
    } finally {
      // A failed assertion must not leave the CLI attached to a live payload.
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }
  };

  test("Ctrl+C at a terminal exits 130 and joins the payload and its escaped descendant", async () => {
    await cancel("SIGINT");
  }, 180_000);

  test("SIGTERM to the CLI exits 143 and joins the payload and its escaped descendant", async () => {
    await cancel("SIGTERM");
  }, 180_000);
});
