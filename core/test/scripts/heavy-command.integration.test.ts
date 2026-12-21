/**
 * The heavy-command limiter against real flock(1) and a real systemd user manager. Slots live
 * under a temporary XDG_RUNTIME_DIR, so these never contend with the host's real slots.
 * Opt in with LANDO_TEST_HEAVY_SCOPES=1 on Linux.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";

const enabled = process.env.LANDO_TEST_HEAVY_SCOPES === "1" && process.platform === "linux";
const repoRoot = resolve(import.meta.dirname, "../../..");
let runtimeDir = "";

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "lando-heavy-test-"));
});
afterEach(() => rmSync(runtimeDir, { recursive: true, force: true }));

const environment = (extra: Readonly<Record<string, string>>): Record<string, string | undefined> => {
  const { [HEAVY_ENV.held]: _held, CI: _ci, ...rest } = process.env;
  return {
    ...rest,
    DBUS_SESSION_BUS_ADDRESS:
      process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=${process.env.XDG_RUNTIME_DIR}/bus`,
    XDG_RUNTIME_DIR: runtimeDir,
    [HEAVY_ENV.slots]: "1",
    ...extra,
  };
};

const heavy = (label: string, command: readonly string[], options: { readonly detached?: boolean } = {}) =>
  Bun.spawn([process.execPath, "scripts/heavy-command.ts", label, "--", ...command], {
    cwd: repoRoot,
    env: environment({}),
    stdout: "pipe",
    stderr: "pipe",
    detached: options.detached ?? false,
  });

const slotLock = (): string => join(runtimeDir, "lando-heavy", "slot-0.lock");

const slotHeld = async (): Promise<boolean> =>
  (await Bun.spawn(["flock", "--nonblock", "--conflict-exit-code", "75", slotLock(), "true"]).exited) === 75;

const until = async (condition: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};

const workloadPid = async (): Promise<number> => {
  const sidecar = join(runtimeDir, "lando-heavy", "slot-0.json");
  await until(() => existsSync(sidecar), "the holder sidecar");
  const holder: { readonly pid: number } = await Bun.file(sidecar).json();
  return holder.pid;
};

const alive = (pid: number): boolean => existsSync(`/proc/${pid}`);

describe.skipIf(!enabled)("heavy-command on a real host", () => {
  test("killing only the wrapper keeps the slot until the workload exits", async () => {
    const wrapper = heavy("holder", ["sleep", "2"]);
    const pid = await workloadPid();
    wrapper.kill("SIGKILL");
    await wrapper.exited;
    expect(alive(pid)).toBe(true);
    expect(await slotHeld()).toBe(true);
    await until(() => !alive(pid), "the workload to exit");
    await until(async () => !(await slotHeld()), "the slot to free");
  });

  test("killing the wrapper's whole process group frees the slot", async () => {
    const wrapper = heavy("holder", ["sleep", "60"], { detached: true });
    const pid = await workloadPid();
    process.kill(-wrapper.pid, "SIGKILL");
    await until(() => !alive(pid), "the workload to die with its group");
    await until(async () => !(await slotHeld()), "the slot to free");
  });

  test("a waiter names the holder, then runs once the slot frees", async () => {
    const holder = heavy("holder", ["sleep", "2"]);
    await workloadPid();
    const waiter = heavy("waiter", ["echo", "ran"]);
    const [stdout, stderr] = await Promise.all([
      new Response(waiter.stdout).text(),
      new Response(waiter.stderr).text(),
    ]);
    expect(await waiter.exited).toBe(0);
    expect(await holder.exited).toBe(0);
    expect(stderr).toContain("[heavy] waiter is waiting");
    expect(stderr).toContain("holder (sleep 2)");
    expect(stdout).toBe("ran\n");
  });

  test("a scope over its cap dies alone, names the cap, and leaves no failed unit", async () => {
    const toy = Bun.spawn(
      [
        process.execPath,
        "scripts/heavy-command.ts",
        "toy-oom",
        "--",
        process.execPath,
        "-e",
        "const kept = []; for (let i = 0; i < 16; i++) kept.push(Buffer.alloc(16 * 1024 * 1024, 1));",
      ],
      {
        cwd: repoRoot,
        env: environment({ [HEAVY_ENV.memoryMax]: "64M", [HEAVY_ENV.swapMax]: "0" }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stderr = await new Response(toy.stderr).text();
    await toy.exited;
    expect(toy.signalCode).toBe("SIGKILL");
    expect(stderr).toContain("ran out of memory: systemd killed its scope at MemoryMax=64M");
    expect(stderr).toContain(HEAVY_ENV.memoryMax);
    const failed = Bun.spawnSync([
      "systemctl",
      "--user",
      "list-units",
      "--failed",
      "--plain",
      "--no-legend",
      "lando-heavy-*",
    ]);
    expect(failed.stdout.toString()).toBe("");
  });
});
