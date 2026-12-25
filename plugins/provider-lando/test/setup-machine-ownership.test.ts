import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit } from "effect";

import {
  type PodmanCommandRunner,
  type PodmanMachineRunner,
  type PodmanMachineStatus,
  ensureMacOSPodmanMachine,
  ensureWindowsPodmanMachine,
  persistSetupState,
  providerStatePath,
  setupProviderLando,
} from "../src/setup.ts";

const machineRunner = (
  status: PodmanMachineStatus,
  calls: string[],
  createdAt?: string,
): PodmanMachineRunner => ({
  ...(createdAt === undefined
    ? {}
    : {
        createdAt: Effect.sync(() => {
          calls.push("createdAt");
          return createdAt;
        }),
      }),
  inspect: Effect.sync(() => {
    calls.push("inspect");
    return status;
  }),
  create: Effect.sync(() => calls.push("create")).pipe(Effect.asVoid),
  start: Effect.sync(() => calls.push("start")).pipe(Effect.asVoid),
  stop: Effect.sync(() => calls.push("stop")).pipe(Effect.asVoid),
  upgrade: Effect.sync(() => calls.push("upgrade")).pipe(Effect.asVoid),
  teardown: Effect.sync(() => calls.push("teardown")).pipe(Effect.asVoid),
  syncTrust: Effect.sync(() => calls.push("syncTrust")).pipe(Effect.asVoid),
});

const podmanCommand = (output: string): PodmanCommandRunner => ({
  version: Effect.succeed(output),
});

describe("provider-lando machine ownership recording", () => {
  test("ensureMacOSPodmanMachine reports it created the machine when it was missing", async () => {
    const calls: string[] = [];
    const result = await Effect.runPromise(ensureMacOSPodmanMachine(machineRunner("missing", calls)));

    expect(result).toEqual({ createdByLando: true });
    expect(calls).toEqual(["inspect", "create", "start"]);
  });

  test("ensureMacOSPodmanMachine reports it adopted a stopped machine", async () => {
    const calls: string[] = [];
    const result = await Effect.runPromise(ensureMacOSPodmanMachine(machineRunner("stopped", calls)));

    expect(result).toEqual({ createdByLando: false });
    expect(calls).toEqual(["inspect", "start"]);
  });

  test("ensureMacOSPodmanMachine reports it adopted an already-running machine", async () => {
    const calls: string[] = [];
    const result = await Effect.runPromise(ensureMacOSPodmanMachine(machineRunner("running", calls)));

    expect(result).toEqual({ createdByLando: false });
    expect(calls).toEqual(["inspect"]);
  });

  test("ensureWindowsPodmanMachine reports it created a missing machine", async () => {
    const calls: string[] = [];
    const result = await Effect.runPromise(ensureWindowsPodmanMachine(machineRunner("missing", calls)));

    expect(result).toEqual({ createdByLando: true });
    expect(calls).toEqual(["inspect", "create", "start"]);
  });

  for (const [platform, ensureMachine] of [
    ["macOS", ensureMacOSPodmanMachine],
    ["Windows", ensureWindowsPodmanMachine],
  ] as const) {
    test(`${platform} leaves a running Lando-owned machine up during repeat setup`, async () => {
      const calls: string[] = [];

      const result = await Effect.runPromise(
        ensureMachine(machineRunner("running", calls), {
          name: "lando",
          createdByLando: true,
          createdAt: "2026-09-22T12:00:00Z",
        }),
      );

      expect(result).toEqual({ createdByLando: false });
      expect(calls).toEqual(["inspect"]);
    });
  }

  test("setup persists machine ownership on macOS when it created the machine", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-owned-"));
    try {
      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("missing", []),
          skipSocketProbe: true,
          stateDir,
        }),
      );

      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toEqual({ name: "lando", createdByLando: true });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("records the generation when setup creates a managed machine", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-generation-"));
    try {
      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("missing", [], "2026-09-22T12:00:00Z"),
          skipSocketProbe: true,
          stateDir,
        }),
      );
      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toEqual({
        name: "lando",
        createdByLando: true,
        createdAt: "2026-09-22T12:00:00Z",
      });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("does not inherit ownership of a same-name replacement machine", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-replaced-"));
    try {
      await mkdir(join(stateDir, "provider-lando"), { recursive: true });
      await writeFile(
        providerStatePath(stateDir),
        JSON.stringify({
          podmanVersion: "6.0.2",
          machine: { name: "lando", createdByLando: true, createdAt: "2026-09-22T12:00:00Z" },
        }),
      );
      const calls: string[] = [];
      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("running", calls, "2026-09-22T13:00:00Z"),
          skipSocketProbe: true,
          stateDir,
        }),
      );
      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toEqual({ name: "lando", createdByLando: false });
      expect(calls).not.toContain("syncTrust");
      expect(calls).not.toContain("stop");
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("setup persists not-owned machine ownership on macOS when it adopted a machine", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-adopted-"));
    try {
      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("running", []),
          skipSocketProbe: true,
          stateDir,
        }),
      );

      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toEqual({ name: "lando", createdByLando: false });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("setup preserves recorded Lando-created ownership across reruns", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-rerun-owned-"));
    try {
      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("missing", [], "2026-09-22T12:00:00Z"),
          skipSocketProbe: true,
          stateDir,
        }),
      );

      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("running", [], "2026-09-22T12:00:00Z"),
          skipSocketProbe: true,
          stateDir,
        }),
      );

      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toEqual({
        name: "lando",
        createdByLando: true,
        createdAt: "2026-09-22T12:00:00Z",
      });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("setup preserves an existing running Lando-owned machine without restarting it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-trust-owned-"));
    try {
      await mkdir(join(stateDir, "provider-lando"), { recursive: true });
      await writeFile(
        providerStatePath(stateDir),
        JSON.stringify({ podmanVersion: "6.0.2", machine: { name: "lando", createdByLando: true } }),
      );
      const calls: string[] = [];

      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("running", calls),
          skipSocketProbe: true,
          stateDir,
        }),
      );

      expect(calls).toEqual(["inspect"]);
      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toEqual({ name: "lando", createdByLando: true });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("setup does not sync trust for an existing user-owned machine", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-trust-user-"));
    try {
      await mkdir(join(stateDir, "provider-lando"), { recursive: true });
      await writeFile(
        providerStatePath(stateDir),
        JSON.stringify({ podmanVersion: "6.0.2", machine: { name: "lando", createdByLando: false } }),
      );
      const calls: string[] = [];

      await Effect.runPromise(
        setupProviderLando({
          platform: "darwin",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          podmanMachine: machineRunner("running", calls),
          skipSocketProbe: true,
          stateDir,
        }),
      );

      expect(calls).toEqual(["inspect"]);
      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toEqual({ name: "lando", createdByLando: false });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  for (const platform of ["darwin", "win32"] as const) {
    test.each([
      ["invalid JSON", "{not valid json", "running"],
      ["invalid JSON", "{not valid json", "missing"],
      ["no machine record", '{"podmanVersion":"6.0.2"}', "running"],
      ["no machine record", '{"podmanVersion":"6.0.2"}', "missing"],
    ] as const)(
      `${platform}: setup with %s (%s) reports unverified ownership for machine status %s`,
      async (_description, prior, status) => {
        const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-unverified-"));
        try {
          const statePath = providerStatePath(stateDir);
          await mkdir(join(stateDir, "provider-lando"));
          await writeFile(statePath, prior);
          const events: Array<{ readonly _tag: string }> = [];

          await Effect.runPromise(
            setupProviderLando({
              platform,
              podmanCommand: podmanCommand("podman version 6.0.2"),
              podmanMachine: machineRunner(status, []),
              skipSocketProbe: true,
              stateDir,
              eventService: {
                publish: (event) =>
                  Effect.sync(() => {
                    events.push(event);
                  }),
              },
            }),
          );

          const messageEvents = events.filter((event) => event._tag.startsWith("message."));
          // A plain copy: `toMatchObject` rewrites the values it compared.
          const messageBodies = messageEvents.flatMap((event) =>
            "body" in event ? [String(event.body)] : [],
          );
          expect(messageEvents).toMatchObject([
            status === "running"
              ? {
                  _tag: "message.warn",
                  code: "LANDO_MACHINE_OWNERSHIP_UNVERIFIED",
                  context: { path: statePath, machine: "lando" },
                  body: expect.stringContaining(statePath),
                  remediation: expect.stringContaining("Do not remove"),
                }
              : { _tag: "message.info", body: expect.stringContaining(statePath) },
          ]);
          if (_description === "no machine record") expect(messageBodies.join("\n")).not.toMatch(/corrupt/u);
          const state = JSON.parse(await readFile(statePath, "utf8"));
          expect(state.machine).toEqual({ name: "lando", createdByLando: status === "missing" });
        } finally {
          await rm(stateDir, { recursive: true, force: true });
        }
      },
    );
  }

  test("atomic setup-state replacement preserves the prior record when rename fails", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-atomic-state-"));
    try {
      await mkdir(join(stateDir, "provider-lando"), { recursive: true });
      const statePath = providerStatePath(stateDir);
      const prior = `${JSON.stringify({
        podmanVersion: "6.0.1",
        machine: { name: "lando", createdByLando: true },
      })}\n`;
      await writeFile(statePath, prior);

      const exit = await Effect.runPromiseExit(
        persistSetupState(
          stateDir,
          { podmanVersion: "6.0.2", machine: { name: "lando", createdByLando: false } },
          async () => {
            throw new Error("simulated rename failure");
          },
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(await readFile(statePath, "utf8")).toBe(prior);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("setup omits the machine field on Linux where no VM is managed", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-machine-linux-"));
    try {
      await Effect.runPromise(
        setupProviderLando({
          platform: "linux",
          podmanCommand: podmanCommand("podman version 6.0.2"),
          skipSocketProbe: true,
          stateDir,
        }),
      );

      const state = JSON.parse(await readFile(providerStatePath(stateDir), "utf8"));
      expect(state.machine).toBeUndefined();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
