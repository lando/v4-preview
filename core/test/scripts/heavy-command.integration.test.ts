/**
 * The heavy-command limiter against real flock(1), the user's real heavy-command pool, and a
 * real systemd user manager. The pool is shared by every worktree of this user, so run these
 * only while it is idle (no heavy command running anywhere); they refuse to start otherwise.
 * Opt in with LANDO_TEST_HEAVY_SCOPES=1 on Linux.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";
import { poolDirectory } from "../../../scripts/heavy-command-pool.ts";

const enabled = process.env.LANDO_TEST_HEAVY_SCOPES === "1" && process.platform === "linux";
const repoRoot = resolve(import.meta.dirname, "../../..");
const poolDir = poolDirectory(userInfo().uid, (path) => (existsSync(path) ? statSync(path).uid : undefined));
const TIMEOUT_MS = 60_000;
let scratch = "";

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lando-heavy-test-"));
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

const environment = (extra: Readonly<Record<string, string>>): Record<string, string | undefined> => {
  const { [HEAVY_ENV.held]: _held, CI: _ci, ...rest } = process.env;
  // One slot, so a second command always waits; it applies because the pool starts idle.
  return { ...rest, [HEAVY_ENV.slots]: "1", ...extra };
};

/** Accumulates a stream so a test can wait for a line without waiting for the end. */
const capture = (stream: ReadableStream<Uint8Array>) => {
  let text = "";
  const decoder = new TextDecoder();
  const done = (async () => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
    return text;
  })();
  return { now: () => text, done };
};

const heavy = (
  label: string,
  command: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>>; readonly detached?: boolean } = {},
) => {
  const child = Bun.spawn([process.execPath, "scripts/heavy-command.ts", label, "--", ...command], {
    cwd: repoRoot,
    env: environment(options.env ?? {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: options.detached ?? false,
  });
  return { child, stdout: capture(child.stdout), stderr: capture(child.stderr) };
};

const until = async (condition: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};

const flockBusy = async (path: string): Promise<boolean> =>
  (await Bun.spawn(["flock", "--nonblock", "--conflict-exit-code", "75", path, "true"]).exited) === 75;

const poolBusy = async (): Promise<boolean> => {
  if (!existsSync(poolDir)) return false;
  for (const name of readdirSync(poolDir).filter((entry) => /^slot-\d+\.lock$/.test(entry)))
    if (await flockBusy(join(poolDir, name))) return true;
  return false;
};

/** A workload that writes its pid to `ready` and runs until `release` exists. */
const handshake = () => {
  const ready = join(scratch, "ready");
  const release = join(scratch, "release");
  return {
    command: [
      "sh",
      "-c",
      `echo $$ > "${ready}.tmp" && mv "${ready}.tmp" "${ready}"; while [ ! -e "${release}" ]; do sleep 0.05; done`,
    ],
    pid: async (): Promise<number> => {
      await until(() => existsSync(ready), "the workload to start");
      return Number(readFileSync(ready, "utf8").trim());
    },
    release: () => writeFileSync(release, ""),
  };
};

/** The scope the slot's holder published; the record follows the spawn within milliseconds. */
const holderUnit = async (): Promise<string> => {
  const sidecar = join(poolDir, "slot-0.json");
  await until(() => existsSync(sidecar), "the holder's record");
  const record: { readonly unit: string | null } = JSON.parse(readFileSync(sidecar, "utf8"));
  if (record.unit === null) throw new Error("the holder runs without a scope");
  return record.unit;
};

const alive = (pid: number): boolean => existsSync(`/proc/${pid}`);

const systemctl = (...args: readonly string[]) => {
  const result = Bun.spawnSync(["systemctl", "--user", ...args]);
  return { code: result.exitCode, stdout: result.stdout.toString() };
};
const activeState = (unit: string) => systemctl("show", `${unit}.scope`, "--property=ActiveState", "--value");

describe.skipIf(!enabled)("heavy-command on a real host", () => {
  beforeAll(async () => {
    if (await poolBusy())
      throw new Error(`the heavy-command pool in ${poolDir} is busy; rerun when it is idle`);
  });

  test(
    "killing only the wrapper leaves its scope to the next holder, which stops it before running",
    async () => {
      const work = handshake();
      const orphaner = heavy("orphaner", work.command);
      const pid = await work.pid();
      const unit = await holderUnit();
      orphaner.child.kill("SIGKILL");
      await orphaner.child.exited;
      expect(alive(pid)).toBe(true);

      const next = heavy("next", ["sh", "-c", `kill -0 ${pid} 2>/dev/null && echo alive || echo gone`]);
      expect(await next.child.exited).toBe(0);
      expect(await next.stdout.done).toBe("gone\n");
      expect(await next.stderr.done).toBe(
        `[heavy] next: stopped scope ${unit} of orphaner, whose wrapper (pid ${orphaner.child.pid}) is gone\n`,
      );
      expect(activeState(unit)).toEqual({ code: 0, stdout: "inactive\n" });
    },
    TIMEOUT_MS,
  );

  test(
    "a daemon the command leaves behind is stopped with its scope and does not keep the slot",
    async () => {
      const daemon = join(scratch, "daemon");
      const run = heavy("daemon", ["sh", "-c", `sleep 300 >/dev/null 2>&1 & echo $! > "${daemon}"; exit 0`]);
      expect(await run.child.exited).toBe(0);
      expect(await run.stderr.done).toBe("");
      expect(alive(Number(readFileSync(daemon, "utf8").trim()))).toBe(false);
      expect(await poolBusy()).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "killing the wrapper's whole process group frees the slot",
    async () => {
      const work = handshake();
      const group = heavy("group", work.command, { detached: true });
      const pid = await work.pid();
      const unit = await holderUnit();
      process.kill(-group.child.pid, "SIGKILL");
      await group.child.exited;
      await until(() => !alive(pid), "the workload to die with its group");
      expect(await poolBusy()).toBe(false);
      // Its scope ends with its last process; a failed one is reset by the next holder of the slot.
      await until(() => ["inactive\n", "failed\n"].includes(activeState(unit).stdout), "the scope to end");
    },
    TIMEOUT_MS,
  );

  test(
    "a waiter names the holder, then runs once the holder is done",
    async () => {
      const work = handshake();
      const holder = heavy("holder", work.command);
      await work.pid();
      const waiter = heavy("waiter", ["echo", "ran"]);
      await until(() => waiter.stderr.now().includes("is waiting"), "the waiting line");
      expect(waiter.stdout.now()).toBe("");
      work.release();
      expect(await holder.child.exited).toBe(0);
      expect(await waiter.child.exited).toBe(0);
      expect(await waiter.stdout.done).toBe("ran\n");
      const stderr = await waiter.stderr.done;
      expect(stderr).toContain(
        `[heavy] waiter is waiting: all 1 heavy-command slot busy; slot 1 held by pid ${holder.child.pid}`,
      );
      expect(stderr).toContain("holder (sh -c echo $$");
    },
    TIMEOUT_MS,
  );

  test(
    "arguments reach the command literally, without systemd expanding them",
    async () => {
      const run = heavy("literal", ["echo", "$HOME", "${USER}"]);
      expect(await run.child.exited).toBe(0);
      expect(await run.stdout.done).toBe("$HOME ${USER}\n");
    },
    TIMEOUT_MS,
  );

  test(
    "a re-run keeps the runtime's own flags and holds the slot",
    async () => {
      const script = join(scratch, "rerun.ts");
      writeFileSync(
        script,
        [
          `import { rerunHoldingSlot } from ${JSON.stringify(join(repoRoot, "scripts/heavy-command.ts"))};`,
          `await rerunHoldingSlot("rerun");`,
          `console.log(JSON.stringify({ execArgv: process.execArgv, held: process.env.${HEAVY_ENV.held} ?? null }));`,
        ].join("\n"),
      );
      const child = Bun.spawn([process.execPath, "--smol", script], {
        cwd: repoRoot,
        env: environment({}),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(stdout)).toEqual({ execArgv: ["--smol"], held: "0" });
    },
    TIMEOUT_MS,
  );

  test(
    "a forwarded SIGTERM the command ignores stops its scope after the grace",
    async () => {
      const ready = join(scratch, "ready");
      const run = heavy("stubborn", [
        "sh",
        "-c",
        `trap "" TERM; echo $$ > "${ready}.tmp" && mv "${ready}.tmp" "${ready}"; while :; do sleep 0.05; done`,
      ]);
      await until(() => existsSync(ready), "the workload to start");
      const pid = Number(readFileSync(ready, "utf8").trim());
      const unit = await holderUnit();
      run.child.kill("SIGTERM");
      expect(await run.child.exited).not.toBe(0);
      expect(run.child.signalCode).toBe("SIGKILL");
      expect(alive(pid)).toBe(false);
      expect(activeState(unit)).toEqual({ code: 0, stdout: "inactive\n" });
      expect(await poolBusy()).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "a scope over its cap dies alone, is reported neutrally, and leaves no unit behind",
    async () => {
      const toy = heavy(
        "toy-oom",
        [
          process.execPath,
          "-e",
          "const kept = []; for (let i = 0; i < 16; i++) kept.push(Buffer.alloc(16 * 1024 * 1024, 1));",
        ],
        { env: { [HEAVY_ENV.memoryMax]: "64M", [HEAVY_ENV.swapMax]: "0" } },
      );
      await toy.child.exited;
      const stderr = await toy.stderr.done;
      expect(toy.child.signalCode).toBe("SIGKILL");
      const unit = /scope (lando-heavy-toy-oom-[\w-]+) with Result=oom-kill/.exec(stderr)?.[1];
      expect(unit).toBeDefined();
      for (const part of ["MemoryMax=64M", "systemd-oomd", `journalctl --user -u ${unit}.scope`])
        expect(stderr).toContain(part);
      expect(systemctl("list-units", "--all", "--plain", "--no-legend", `${unit}.scope`)).toEqual({
        code: 0,
        stdout: "",
      });
    },
    TIMEOUT_MS,
  );
});
