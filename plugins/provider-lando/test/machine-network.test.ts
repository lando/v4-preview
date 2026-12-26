import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, type HostPlatform } from "@lando/sdk/schema";
import type { ProcessSpawnOptions, RuntimeNetworkSettingsShape } from "@lando/sdk/services";
import { Duration, Effect, Option, Stream } from "effect";
import { ensureRuntime } from "../src/ensure-runtime.ts";
import { guestNetworkScript, makeMachineNetworkSync } from "../src/machine-network.ts";
import { type PodmanMachineRunner, providerStatePath } from "../src/setup.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

type NetworkSettings = Omit<RuntimeNetworkSettingsShape, "configReadAt">;

const PASSWORD = 's3cret%"word';
const PROXY = { https: `http://me:${PASSWORD}@localhost:8080`, noProxy: ["corp.example"] };
const CORP_PEM = "-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----\n";
const CREATED = "2026-12-24T10:00:00Z";
const REMADE = "2026-12-24T12:00:00Z";

/** A running machine that Lando made, and everything Lando runs while it brings it in line. */
const makeMachine = async (options: {
  readonly platform?: HostPlatform;
  readonly createdByLando?: boolean;
}) => {
  const platform = options.platform ?? "darwin";
  const root = await mkdtemp(join(tmpdir(), "lando-machine-network-"));
  const own = async (createdAt: string) => {
    await mkdir(join(root, "provider-lando"), { recursive: true });
    await writeFile(
      providerStatePath(root),
      JSON.stringify({
        machine:
          options.createdByLando === false
            ? { name: "lando", createdByLando: false }
            : { name: "lando", createdByLando: true, createdAt },
      }),
    );
  };
  await own(CREATED);
  const calls: string[] = [];
  let status: "running" | "missing" = "running";
  const memory = makeTestStateStore();
  const stateStore = makePluginStateStore(
    memory.service,
    AbsolutePath.make("/state/provider-lando"),
    ownerOnlyFileAccess,
  );
  const spawned: ProcessSpawnOptions[] = [];
  let live = CREATED;
  let failGuest = false;
  let guestOutput = "";
  let answers = true;
  const machineRunner: PodmanMachineRunner = {
    inspect: Effect.sync(() => status),
    createdAt: Effect.sync(() => live),
    create: Effect.suspend(() => {
      if (status !== "missing") return Effect.die("must not create");
      calls.push("create");
      live = REMADE;
      return Effect.void;
    }),
    start: Effect.suspend(() => {
      if (status !== "missing") return Effect.die("must not start");
      calls.push("start");
      status = "running";
      return Effect.void;
    }),
    activateApiSocket: Effect.sync(() => {
      calls.push("activate");
      answers = true;
    }),
    stop: Effect.die("must not stop"),
    upgrade: Effect.die("must not upgrade"),
    teardown: Effect.die("must not tear down"),
  };
  const ensure = (settings: NetworkSettings = {}, configReadAt = Date.now()) =>
    Effect.runPromise(
      ensureRuntime({
        platform,
        arch: "arm64",
        podmanBin: "podman",
        storageDir: root,
        runRoot: root,
        configDir: root,
        socketPath: "/run/podman.sock",
        pidPath: join(root, "podman.pid"),
        podmanApi: {
          info: Effect.succeed({}),
          ping: Effect.suspend(() => {
            calls.push("ping");
            return answers
              ? Effect.void
              : Effect.fail(
                  new ProviderUnavailableError({
                    providerId: "lando",
                    operation: "ping",
                    message: "no socket",
                    remediation: "wait",
                  }),
                );
          }),
        },
        stateDir: root,
        serviceRunner: {
          launch: () => Effect.die("must not launch"),
          isAlive: () => Effect.die("must not look for a host service"),
          terminate: () => Effect.die("must not terminate"),
        },
        machineRunner,
        readinessPolicy: { maxAttempts: 2, delay: Duration.millis(1), timeout: Duration.seconds(1) },
        machineNetwork: makeMachineNetworkSync({
          platform,
          podmanBin: "podman",
          env: { HOME: "/home/me", CONTAINER_HOST: "ssh://elsewhere" },
          stateDir: root,
          stateStore,
          processRunner: Option.some({
            run: (spawn) =>
              Effect.sync(() => {
                spawned.push(spawn);
                if (spawn.args.includes("info")) return { exitCode: 0, stdout: "wsl\n", stderr: "" };
                return { exitCode: failGuest ? 1 : 0, stdout: guestOutput, stderr: "" };
              }),
            stream: () => Stream.die("unused"),
            streamWithExit: () => Stream.die("unused"),
          }),
          network: { settings: { configReadAt, ...settings }, digestKey: Effect.succeed("key") },
        }),
      }),
    );
  return {
    ensure,
    spawned,
    calls,
    setupStatePath: providerStatePath(root),
    stopAnswering: () => {
      answers = false;
    },
    remove: () => {
      status = "missing";
    },
    state: () => [...memory.snapshot().values()].map((bytes) => new TextDecoder().decode(bytes)).join("\n"),
    failGuest: (fail: boolean, output = "") => {
      failGuest = fail;
      guestOutput = output;
    },
    recreate: async (createdAt: string) => {
      live = createdAt;
      await own(createdAt);
    },
    replaceBehindLando: (createdAt: string) => {
      live = createdAt;
    },
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
};

describe("bringing the machine in line with Lando config", () => {
  test("runs nothing when nothing is configured", async () => {
    await using machine = await makeMachine({});
    await machine.ensure();
    expect(machine.spawned).toEqual([]);
  });

  test("applies each change once, and removes everything once", async () => {
    await using machine = await makeMachine({});
    const steps: ReadonlyArray<readonly [NetworkSettings | undefined, number]> = [
      [{ proxy: PROXY }, 1],
      [{ proxy: PROXY }, 1],
      [{ registryMirrors: { "docker.io": ["mirror.gcr.io"] } }, 2],
      [undefined, 3],
      [undefined, 3],
    ];
    for (const [settings, expected] of steps) {
      await machine.ensure(settings);
      expect(machine.spawned).toHaveLength(expected);
    }
    expect(machine.spawned[2]?.stdin).toBe(guestNetworkScript({}, { wsl: false }));
  });

  test("a process never replaces settings that come from newer config", async () => {
    await using machine = await makeMachine({});
    const readBefore = Date.now() - 1;
    await machine.ensure({ proxy: PROXY });
    await machine.ensure({}, readBefore);
    await machine.ensure({ registryMirrors: { "docker.io": ["mirror.gcr.io"] } }, readBefore);
    expect(machine.spawned).toHaveLength(1);
    await machine.ensure();
    expect(machine.spawned).toHaveLength(2);
    await machine.ensure({ proxy: PROXY }, readBefore);
    expect(machine.spawned).toHaveLength(2);
  });

  test("any process redoes a change that was interrupted", async () => {
    await using machine = await makeMachine({});
    const readBefore = Date.now() - 1;
    machine.failGuest(true);
    await expect(machine.ensure({ proxy: PROXY })).rejects.toBeInstanceOf(ProviderUnavailableError);
    machine.failGuest(false);
    await machine.ensure({}, readBefore);
    expect(machine.spawned.at(-1)?.stdin).toBe(guestNetworkScript({}, { wsl: false }));
  });

  test("sends the script over stdin to root, and shows no password in arguments or records", async () => {
    await using machine = await makeMachine({});
    await machine.ensure({ proxy: PROXY });
    const [spawn] = machine.spawned;
    expect([spawn?.cmd, ...(spawn?.args ?? [])]).toEqual([
      "podman",
      ...["machine", "ssh", "--username", "root", "lando", "bash", "-s"],
    ]);
    expect(spawn?.env).toEqual({ HOME: "/home/me" });
    expect(spawn?.stdin).toBe(guestNetworkScript({ proxy: PROXY }, { wsl: false }));
    expect(machine.state()).toContain(CREATED);
    expect(machine.state()).not.toContain("s3cret");
    expect(machine.state()).not.toContain("localhost:8080");
  });

  test("enters a WSL machine through wsl.exe and its own systemd", async () => {
    await using machine = await makeMachine({ platform: "win32" });
    await machine.ensure({ proxy: PROXY });
    const spawn = machine.spawned.at(-1);
    expect(spawn?.cmd).toBe("wsl.exe");
    expect(spawn?.args.slice(0, 7)).toEqual([
      ...["--distribution", "podman-lando", "--user", "root", "--exec", "sh", "-c"],
    ]);
    expect(spawn?.args[7]?.trimEnd()).toEndWith("--mount --pid -- bash -s");
    expect(spawn?.args.join(" ")).not.toContain("s3cret");
    expect(spawn?.stdin).toBe(guestNetworkScript({ proxy: PROXY }, { wsl: true }));
  });

  test("says WSL stopped answering when WSL drops the call, and applies the settings next time", async () => {
    await using machine = await makeMachine({ platform: "win32" });
    machine.failGuest(true, "Error code: Wsl/Service/0x8007274c\r\n".split("").join("\0"));
    await expect(machine.ensure({ proxy: PROXY })).rejects.toThrow("(WSL) stopped answering");
    machine.failGuest(false);
    await machine.ensure({ proxy: PROXY });
    expect(machine.spawned.filter(({ cmd }) => cmd === "wsl.exe")).toHaveLength(2);
  });

  test("tries again after an interrupted change, even back to the settings before it", async () => {
    await using machine = await makeMachine({});
    await machine.ensure({ proxy: PROXY });
    machine.failGuest(true);
    await expect(machine.ensure()).rejects.toBeInstanceOf(ProviderUnavailableError);
    machine.failGuest(false);
    await machine.ensure({ proxy: PROXY });
    expect(machine.spawned).toHaveLength(3);
    expect(machine.spawned[2]?.stdin).toBe(guestNetworkScript({ proxy: PROXY }, { wsl: false }));
  });

  test("applies the settings again to a machine made anew, and never to one it did not make", async () => {
    await using machine = await makeMachine({});
    await machine.ensure({ proxy: PROXY });
    await machine.recreate("2026-12-25T10:00:00Z");
    await machine.ensure({ proxy: PROXY });
    expect(machine.spawned).toHaveLength(2);
    await machine.recreate("2026-12-26T10:00:00Z");
    await machine.ensure();
    expect(machine.spawned).toHaveLength(2);
    machine.replaceBehindLando("2026-12-27T10:00:00Z");
    await machine.ensure({ proxy: PROXY });
    expect(machine.spawned).toHaveLength(2);

    await using foreign = await makeMachine({ createdByLando: false });
    await foreign.ensure({ proxy: PROXY });
    expect(foreign.spawned).toEqual([]);
  });
});

describe("a machine that was deleted and that an ordinary command makes again", () => {
  const REMADE_MACHINE = { name: "lando", createdByLando: true, createdAt: REMADE };

  test("is recorded as Lando's, keeps what setup saved, and gets the settings once", async () => {
    await using machine = await makeMachine({});
    await writeFile(
      machine.setupStatePath,
      JSON.stringify({
        podmanVersion: "6.0.2",
        socketPath: "/run/podman.sock",
        machine: { name: "lando", createdByLando: true, createdAt: CREATED },
      }),
    );
    await machine.ensure({ proxy: PROXY });
    machine.remove();
    await machine.ensure({ proxy: PROXY });
    expect(JSON.parse(await readFile(machine.setupStatePath, "utf8"))).toEqual({
      podmanVersion: "6.0.2",
      socketPath: "/run/podman.sock",
      machine: REMADE_MACHINE,
    });
    expect(machine.spawned).toHaveLength(2);
    await machine.ensure({ proxy: PROXY });
    expect(machine.spawned).toHaveLength(2);
  });

  test.each([
    ["missing", undefined],
    ["not JSON", "{"],
  ])("is recorded when the saved setup state is %s", async (_name, saved) => {
    await using machine = await makeMachine({});
    await rm(machine.setupStatePath);
    if (saved !== undefined) await writeFile(machine.setupStatePath, saved);
    machine.remove();
    await machine.ensure();
    expect(JSON.parse(await readFile(machine.setupStatePath, "utf8"))).toEqual({ machine: REMADE_MACHINE });
  });

  test("has its Windows API socket turned on before Lando waits for the API", async () => {
    await using machine = await makeMachine({ platform: "win32" });
    machine.remove();
    await machine.ensure();
    const made = machine.calls.slice(machine.calls.indexOf("create"));
    expect(made).toEqual(["create", "start", "activate", "ping"]);
  });

  test("has its Windows API socket turned on again when that was cut off, and is left alone once it answers", async () => {
    await using machine = await makeMachine({ platform: "win32" });
    machine.stopAnswering();
    await machine.ensure();
    expect(machine.calls.filter((call) => call !== "ping")).toEqual(["activate"]);
    await machine.ensure();
    expect(machine.calls.filter((call) => call !== "ping")).toEqual(["activate"]);
  });

  test("is not touched when it does not answer and someone else made it", async () => {
    await using foreign = await makeMachine({ platform: "win32", createdByLando: false });
    foreign.stopAnswering();
    await expect(foreign.ensure()).rejects.toThrow("did not become reachable");
    await using replaced = await makeMachine({ platform: "win32" });
    replaced.replaceBehindLando("2026-12-27T10:00:00Z");
    replaced.stopAnswering();
    await expect(replaced.ensure()).rejects.toThrow("did not become reachable");
    expect([...foreign.calls, ...replaced.calls]).not.toContain("activate");
  });
});

/** Runs the real script against a scratch `/etc`, with stand-ins for the commands that need a guest. */
const runScript = async (script: string, etc: string, bin: string): Promise<void> => {
  const child = Bun.spawn(["bash", "-s"], {
    env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
    stdin: new TextEncoder().encode(script.replaceAll(/ \/etc\//gu, ` ${etc}/`)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(`The guest script failed: ${stderr}`);
};

const filesUnder = async (root: string): Promise<Readonly<Record<string, string>>> => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [file.slice(root.length), await readFile(file, "utf8")] as const),
    ),
  );
};

test.skipIf(process.platform === "win32")(
  "the guest script leaves exactly the configured files",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-guest-script-"));
    try {
      const etc = join(root, "etc");
      const bin = join(root, "bin");
      const log = join(root, "calls");
      await mkdir(etc);
      await mkdir(bin);
      for (const name of ["systemctl", "update-ca-trust", "runuser"]) {
        await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >>${log}\ncat >/dev/null\n`);
        await chmod(join(bin, name), 0o755);
      }
      await writeFile(
        join(bin, "chgrp"),
        `#!/bin/sh\necho "chgrp $1 $2 $(ls -l "$2" | cut -c1-10)" >>${log}\n`,
      );
      await chmod(join(bin, "chgrp"), 0o755);
      const system = "/systemd/system/podman.service.d/lando-network.conf";
      const user = "/systemd/user/podman.service.d/lando-network.conf";
      const anchor = "/pki/ca-trust/source/anchors/lando-tls-ca.pem";
      const only = "/lando/ca/ca-bundle.pem";
      const mirrors = "/containers/registries.conf.d/999-lando-mirrors.conf";

      await runScript(
        guestNetworkScript(
          {
            proxy: PROXY,
            ca: { trustHost: true, certificates: [CORP_PEM, CORP_PEM] },
            registryMirrors: { "docker.io": ["mirror.gcr.io"] },
          },
          { wsl: false },
        ),
        etc,
        bin,
      );
      const first = await filesUnder(etc);
      expect(Object.keys(first).sort()).toEqual([mirrors, anchor, system, user].sort());
      expect(first[anchor]).toBe(CORP_PEM + CORP_PEM);
      expect(first[mirrors]).toContain('location = "mirror.gcr.io"');
      expect(first[system]).toBe(first[user] ?? "");
      const escaped = 'http://me:s3cret%%\\"word@host.containers.internal:8080';
      expect(first[system]?.split("\n").sort()).toEqual(
        [
          "",
          "[Service]",
          `Environment="HTTPS_PROXY=${escaped}"`,
          `Environment="https_proxy=${escaped}"`,
          'Environment="NO_PROXY=corp.example"',
          'Environment="no_proxy=corp.example"',
          ...["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].map((name) => `Environment="${name}="`),
        ].sort(),
      );
      expect((await stat(join(etc, system))).mode & 0o777).toBe(0o600);
      // The machine's own user reads this one through its group.
      expect((await stat(join(etc, user))).mode & 0o777).toBe(0o640);
      expect(
        (await readFile(log, "utf8")).split("\n").filter((line) => line.includes(`${user}.new`)),
      ).toEqual([`chgrp wheel ${etc}${user}.new -rw-------`]);
      expect(await readFile(log, "utf8")).toContain(
        "update-ca-trust \nsystemctl daemon-reload\nsystemctl stop podman.service\n",
      );

      await runScript(
        guestNetworkScript({ ca: { trustHost: false, certificates: [CORP_PEM] } }, { wsl: true }),
        etc,
        bin,
      );
      const second = await filesUnder(etc);
      expect(Object.keys(second).sort()).toEqual([only, system, user].sort());
      expect(second[system]).toBe(
        '[Service]\nEnvironment="SSL_CERT_FILE=/etc/lando/ca/ca-bundle.pem"\nEnvironment="SSL_CERT_DIR=/etc/lando/ca"\n',
      );

      await runScript(guestNetworkScript({}, { wsl: true }), etc, bin);
      expect(await filesUnder(etc)).toEqual({});
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each([
  ["http://localhost:3128", "http://host.containers.internal:3128"],
  ["http://user:pw@127.0.0.1", "http://user:pw@host.containers.internal"],
  ["http://user:pw@[::1]:3128", "http://user:pw@host.containers.internal:3128"],
  ["localhost:3128", "host.containers.internal:3128"],
  ["http://localhost.corp.example:3128", "http://localhost.corp.example:3128"],
  ["http://proxy.corp:3128", "http://proxy.corp:3128"],
])("a guest reaches the proxy %s as %s, and WSL keeps it", (configured, reached) => {
  const unit = (wsl: boolean) => {
    const script = guestNetworkScript({ proxy: { http: configured, noProxy: [] } }, { wsl });
    const [, content = ""] = /write \S+lando-network\.conf 0600 (\S+)/u.exec(script) ?? [];
    return Buffer.from(content, "base64").toString("utf8");
  };
  expect(unit(false)).toContain(`"http_proxy=${reached}"`);
  expect(unit(true)).toContain(`"http_proxy=${configured}"`);
});
