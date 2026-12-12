import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { Effect, Schema } from "effect";

import { binary, resolveRoutePodmanTarget, routeProviderEnv } from "./route-cli-live-support.ts";

/**
 * A terminal `lando exec` on a real terminal, cancelled from the keyboard, by a signal to the CLI,
 * or by killing the CLI outright.
 *
 * Every supervised exec is one piped engine exec with the helper's framed stdin: a terminal payload
 * is named with `--tty <cols>x<rows>` and keyboard/resize bytes travel as DATA/RESIZE frames. So a
 * host death (raw control-channel EOF) must make the helper hang up its pty and join the payload's
 * whole tree, including a `setsid` descendant that left its process group. `--no-interactive` keeps
 * the keyboard detached so the host terminal stays canonical and the kernel turns Ctrl-C into SIGINT
 * for the CLI; with the keyboard attached the byte reaches the container pty instead.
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
const JOIN_BUDGET_MS = 8_000;
// A pty payload with an escaped descendant: the host-death path must join both.
const treePayload = `setsid sleep ${ESCAPED_SLEEP} & echo PAYLOAD_READY; sleep ${PAYLOAD_SLEEP}`;
// A lone foreground shell, so a keyboard Ctrl-C has to reach the pty's foreground process.
const keyboardPayload = "echo KEYBOARD_READY; while :; do sleep 1; done";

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

  interface Spawned {
    readonly proc: ReturnType<typeof Bun.spawn>;
    readonly output: () => string;
    readonly terminal: NonNullable<ReturnType<typeof Bun.spawn>["terminal"]>;
  }

  /** One terminal `lando exec` with a live pty; the caller decides how to stop it. */
  const spawnExec = (options: { argv: readonly string[]; ready: string }): Spawned => {
    let output = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn([binary, "exec", ...options.argv], {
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
    return { proc, output: () => output, terminal };
  };

  const waitForReady = async (spawned: Spawned, ready: string): Promise<void> => {
    const deadline = performance.now() + 60_000;
    while (!spawned.output().includes(ready)) {
      if (spawned.proc.exitCode !== null || spawned.proc.signalCode !== null)
        throw new Error(`CLI exited before readiness: ${spawned.output()}`);
      if (performance.now() > deadline) throw new Error(`Payload never became ready: ${spawned.output()}`);
      await Bun.sleep(25);
    }
  };

  /** The single supervisor for this exec and its nonce, from the container's own process list. */
  const supervisorNonce = async (): Promise<string> => {
    const supervised = (await commands()).filter(
      (line) => line.includes("exec-run") && line.includes("--tty") && line.includes("--nonce"),
    );
    expect(supervised, JSON.stringify(await commands())).toHaveLength(1);
    const nonce = /--nonce ([0-9a-f]{32})/u.exec(supervised[0] ?? "")?.[1];
    if (nonce === undefined) throw new Error(`No supervisor nonce in ${supervised[0]}`);
    return nonce;
  };

  /** Wait until nothing matching this run is left, within the join budget. */
  const expectGone = async (nonce: string, extra: readonly string[]): Promise<void> => {
    const matches = (line: string) =>
      line.includes(`--nonce ${nonce}`) || extra.some((fragment) => line.includes(fragment));
    const deadline = performance.now() + JOIN_BUDGET_MS;
    let orphaned = (await commands()).filter(matches);
    while (orphaned.length > 0 && performance.now() < deadline) {
      await Bun.sleep(50);
      orphaned = (await commands()).filter(matches);
    }
    expect(orphaned).toEqual([]);
  };

  const finish = async (spawned: Spawned): Promise<void> => {
    if (spawned.proc.exitCode === null && spawned.proc.signalCode === null) {
      spawned.proc.kill("SIGKILL");
      await spawned.proc.exited;
    }
  };

  test.each(["SIGINT", "SIGTERM"] as const)(
    "a host %s while the keyboard is detached joins the payload and its escaped descendant",
    async (signal) => {
      const spawned = spawnExec({
        argv: ["--no-interactive", "web", "--", "sh", "-c", treePayload],
        ready: "PAYLOAD_READY",
      });
      try {
        await waitForReady(spawned, "PAYLOAD_READY");
        const nonce = await supervisorNonce();
        const started = performance.now();
        if (signal === "SIGINT") spawned.terminal.write("\u0003");
        else spawned.proc.kill("SIGTERM");
        const exitCode = await spawned.proc.exited;
        expect(performance.now() - started).toBeLessThan(JOIN_BUDGET_MS);
        expect(exitCode === (signal === "SIGINT" ? 130 : 143) || spawned.proc.signalCode === signal).toBe(
          true,
        );
        await expectGone(nonce, [`sleep ${PAYLOAD_SLEEP}`, `sleep ${ESCAPED_SLEEP}`]);
        expect(await commands()).toContainEqual(expect.stringContaining(`sleep ${SERVICE_SLEEP}`));
        console.log(
          "TTY_EXEC_CANCELLATION_PROOF",
          JSON.stringify({
            case: `host-${signal}`,
            container,
            exitCode,
            signalCode: spawned.proc.signalCode,
            nonce,
          }),
        );
      } finally {
        await finish(spawned);
      }
    },
    180_000,
  );

  test.each(["-i", undefined] as const)(
    "kill -9 of the CLI (%s keyboard) hangs up the payload and its escaped descendant",
    async (keyboard) => {
      const spawned = spawnExec({
        argv: [
          ...(keyboard === undefined ? ["--no-interactive"] : [keyboard]),
          "web",
          "--",
          "sh",
          "-c",
          treePayload,
        ],
        ready: "PAYLOAD_READY",
      });
      try {
        await waitForReady(spawned, "PAYLOAD_READY");
        const nonce = await supervisorNonce();
        spawned.proc.kill("SIGKILL");
        await spawned.proc.exited;
        // The helper sees raw control-channel EOF and treats it as a terminal hangup.
        await expectGone(nonce, [`sleep ${PAYLOAD_SLEEP}`, `sleep ${ESCAPED_SLEEP}`]);
        expect(await commands()).toContainEqual(expect.stringContaining(`sleep ${SERVICE_SLEEP}`));
        console.log(
          "TTY_EXEC_CANCELLATION_PROOF",
          JSON.stringify({ case: `kill-9-${keyboard ?? "no-keyboard"}`, container, nonce }),
        );
      } finally {
        await finish(spawned);
      }
    },
    180_000,
  );

  test("a keyboard Ctrl-C reaches the container pty and the CLI exits with the payload's status", async () => {
    const spawned = spawnExec({ argv: ["web", "--", "sh", "-c", keyboardPayload], ready: "KEYBOARD_READY" });
    try {
      await waitForReady(spawned, "KEYBOARD_READY");
      const nonce = await supervisorNonce();
      spawned.terminal.write("\u0003");
      const exitCode = await spawned.proc.exited;
      // The payload owns the pty's line discipline and dies of SIGINT, as in any terminal.
      expect(exitCode === 130 || spawned.proc.signalCode === "SIGINT").toBe(true);
      await expectGone(nonce, ["while :"]);
      expect(await commands()).toContainEqual(expect.stringContaining(`sleep ${SERVICE_SLEEP}`));
      console.log(
        "TTY_EXEC_CANCELLATION_PROOF",
        JSON.stringify({
          case: "keyboard-int",
          container,
          exitCode,
          signalCode: spawned.proc.signalCode,
          nonce,
        }),
      );
    } finally {
      await finish(spawned);
    }
  }, 180_000);
});
