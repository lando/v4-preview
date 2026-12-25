/**
 * The heavy-command limiter against real flock(1) and a real systemd user manager, whose
 * lando-heavy scopes are the ledger every worktree of this user shares. Run these only while no
 * heavy command runs anywhere; they refuse to start otherwise. Every wrapper runs in its own
 * process group, and teardown kills only those groups, stops only the scopes whose names carry
 * those wrappers' pids, resets a failed one only once its cgroup is proven empty, and removes
 * their ready markers. Opt in with LANDO_TEST_HEAVY_SCOPES=1 on Linux.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { realHost } from "../../../scripts/heavy-command.ts";
import { flockPool, poolDirectory } from "../../../scripts/heavy-command-lock.ts";
import {
  HEAVY_ENV,
  type Reservation,
  formatBytes,
  reservation,
  sharedBytes,
} from "../../../scripts/heavy-command-plan.ts";

const enabled = process.env.LANDO_TEST_HEAVY_SCOPES === "1" && process.platform === "linux";
const repoRoot = resolve(import.meta.dirname, "../../..");
const worktree = basename(repoRoot);
const GIB = 1024 ** 3;
const TIMEOUT_MS = 60_000;
/** Every workload loop gives up after this, so nothing a test starts can outlive it for long. */
const LOOP_LIMIT = "1200"; // turns of 0.05 s
const SLICE = "lando-heavy.slice";
const SHARD_SHAPE = "1/4";
const TSC_COMMAND = ["tsc", "-b", "--builders", "1"] as const;

let scratch = "";
let poolDir = "";
let memTotal = 0;
let shared = 0;
let tscBuild: Reservation;
let shard: Reservation;
let large: Reservation;
let largeEnv: Readonly<Record<string, string>>;

/** Every process a test started; each leads its own process group. */
const started: Subprocess[] = [];
/** Every wrapper a test started, by the label and pid its scopes are named for. */
const owners: { readonly label: string; readonly pid: number }[] = [];

const environment = (extra: Readonly<Record<string, string>>): Record<string, string | undefined> => {
  const {
    [HEAVY_ENV.held]: _held,
    [HEAVY_ENV.memoryMax]: _memoryMax,
    [HEAVY_ENV.swapMax]: _swapMax,
    CI: _ci,
    ...rest
  } = process.env;
  return { ...rest, ...extra };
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

/** The name prefix of every scope the wrapper with this pid creates for this label. */
const prefixOf = (label: string, pid: number) => `lando-heavy-${label}-${pid}-`;

const track = (
  label: string,
  command: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>> } = {},
) => {
  const child = Bun.spawn([...command], {
    cwd: repoRoot,
    env: environment(options.env ?? {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  started.push(child);
  owners.push({ label, pid: child.pid });
  return {
    child,
    pid: child.pid,
    prefix: prefixOf(label, child.pid),
    stdout: capture(child.stdout),
    stderr: capture(child.stderr),
  };
};

const heavy = (
  label: string,
  command: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>> } = {},
) => track(label, [process.execPath, "scripts/heavy-command.ts", label, "--", ...command], options);

/** Runs `command` under the measured tsc command line, through a stand-in `tsc` on PATH. */
const tscToy = (command: readonly string[], env: Readonly<Record<string, string>>) => {
  const bin = mkdtempSync(join(scratch, "tsc-"));
  writeFileSync(join(bin, "tsc"), `#!/bin/sh\nexec ${command.map((arg) => Bun.$.escape(arg)).join(" ")}\n`, {
    mode: 0o755,
  });
  return heavy("typecheck-tsc", TSC_COMMAND, {
    env: { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
};

/**
 * A wrapper whose parent never reaps it, so once killed it lingers as a zombie with its pid and
 * start time intact, which must still count as gone.
 */
const unreaped = async (
  label: string,
  command: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>> } = {},
) => {
  const pidFile = join(scratch, `${label}.wrapper`);
  const parent = track(
    `${label}-parent`,
    [
      "sh",
      "-c",
      `"$@" & echo $! > "${pidFile}"; exec sleep 60`,
      "sh",
      process.execPath,
      "scripts/heavy-command.ts",
      label,
      "--",
      ...command,
    ],
    options,
  );
  await until(() => existsSync(pidFile), "the wrapper to start");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  owners.push({ label, pid });
  const state = () => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[0];
  return {
    pid,
    prefix: prefixOf(label, pid),
    stderr: parent.stderr,
    /** SIGKILLs only the wrapper and waits until it is a zombie. */
    kill: async () => {
      process.kill(pid, "SIGKILL");
      await until(() => state() === "Z", "the wrapper to become a zombie");
    },
  };
};

const until = async (
  condition: () => boolean | Promise<boolean>,
  what: string,
  ms = 20_000,
): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

const systemctl = async (...args: readonly string[]) => {
  const child = Bun.spawn(["systemctl", "--user", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, stdout, stderr };
};

/** Every loaded lando-heavy scope, read independently of the limiter's own parser. */
const loadedScopes = async (): Promise<readonly string[]> => {
  const listed = await systemctl(
    "list-units",
    "--all",
    "--plain",
    "--no-legend",
    "--full",
    "lando-heavy-*.scope",
  );
  if (listed.code !== 0) throw new Error(`systemctl list-units exited ${listed.code}: ${listed.stderr}`);
  return listed.stdout
    .split("\n")
    .flatMap((line) => line.split(/\s+/).filter((word) => /^lando-heavy-.+\.scope$/.test(word)));
};

const scopesWith = async (prefix: string) => (await loadedScopes()).filter((id) => id.startsWith(prefix));

const property = async (unit: string, name: string): Promise<string> => {
  const shown = await systemctl("show", unit, `--property=${name}`, "--value");
  if (shown.code !== 0) throw new Error(`systemctl show ${unit} exited ${shown.code}: ${shown.stderr}`);
  return shown.stdout.trim();
};

/** The scope a wrapper created; it appears within milliseconds of admission. */
const scopeOf = async (wrapper: { readonly prefix: string }): Promise<string> => {
  let found: readonly string[] = [];
  await until(async () => {
    found = await scopesWith(wrapper.prefix);
    return found.length > 0;
  }, `a scope named ${wrapper.prefix}*`);
  expect(found).toHaveLength(1);
  return found[0] ?? "";
};

const alive = (pid: number): boolean => existsSync(`/proc/${pid}`);

/** Whether a unit's cgroup holds nothing: `populated 0`, or its directory confirmed gone. */
const cgroupEmpty = async (unit: string): Promise<boolean> => {
  const own = await property(unit, "ControlGroup");
  const path = own === "" ? `${await property(await property(unit, "Slice"), "ControlGroup")}/${unit}` : own;
  try {
    lstatSync(`/sys/fs/cgroup${path}`);
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
  return /^populated 0$/m.test(readFileSync(`/sys/fs/cgroup${path}/cgroup.events`, "utf8"));
};

const memoryEvents = (cgroupPath: string): Readonly<Record<string, number>> =>
  Object.fromEntries(
    readFileSync(`/sys/fs/cgroup${cgroupPath}/memory.events`, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const [key = "", value = "0"] = line.split(" ");
        return [key, Number(value)];
      }),
  );

/** A workload that writes its pid to a file and runs until released, or until the loop limit. */
const handshake = (name: string) => {
  const ready = join(scratch, `${name}.ready`);
  const release = join(scratch, `${name}.release`);
  return {
    command: [
      "sh",
      "-c",
      `echo $$ > "${ready}.tmp" && mv "${ready}.tmp" "${ready}"; i=0; ` +
        `while [ ! -e "${release}" ] && [ $i -lt ${LOOP_LIMIT} ]; do sleep 0.05; i=$((i+1)); done`,
    ],
    pid: async (): Promise<number> => {
      await until(() => existsSync(ready), `workload ${name} to start`);
      return Number(readFileSync(ready, "utf8").trim());
    },
    release: () => writeFileSync(release, ""),
  };
};

/** Kills a wrapper's process group if any member is left; only groups this file started. */
const killGroup = (pid: number): void => {
  try {
    process.kill(-pid, 0);
  } catch {
    return;
  }
  process.kill(-pid, "SIGKILL");
};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lando-heavy-test-"));
});

afterEach(async () => {
  const problems: string[] = [];
  const prefixes = owners.map(({ label, pid }) => prefixOf(label, pid));
  try {
    for (const child of started) {
      killGroup(child.pid);
      await Promise.race([child.exited, Bun.sleep(10_000)]);
    }
    for (const unit of (await loadedScopes()).filter((id) =>
      prefixes.some((prefix) => id.startsWith(prefix)),
    )) {
      problems.push(`${unit} was still loaded`);
      const stop = await systemctl("stop", unit);
      if (!(await loadedScopes()).includes(unit)) continue;
      if (stop.code !== 0) problems.push(`systemctl stop ${unit} exited ${stop.code}: ${stop.stderr}`);
      const state = await property(unit, "ActiveState");
      if (state !== "failed" || !(await cgroupEmpty(unit))) {
        problems.push(`${unit} is ${state} and not proven empty; left loaded`);
        continue;
      }
      const reset = await systemctl("reset-failed", unit);
      if (reset.code !== 0)
        problems.push(`systemctl reset-failed ${unit} exited ${reset.code}: ${reset.stderr}`);
    }
  } finally {
    if (existsSync(poolDir))
      for (const name of readdirSync(poolDir))
        if (name.endsWith(".ready") && prefixes.some((prefix) => name.startsWith(prefix)))
          rmSync(join(poolDir, name), { force: true });
    rmSync(scratch, { recursive: true, force: true });
    started.length = 0;
    owners.length = 0;
  }
  if (problems.length > 0) throw new Error(`teardown: ${problems.join("; ")}`);
}, TIMEOUT_MS);

describe.skipIf(!enabled)("heavy-command on a real host", () => {
  beforeAll(async () => {
    const loaded = await loadedScopes();
    if (loaded.length > 0)
      throw new Error(`heavy commands are running (${loaded.join(", ")}); rerun when none is loaded`);
    poolDir = poolDirectory(userInfo().uid, (path) => (existsSync(path) ? statSync(path).uid : undefined));
    memTotal = realHost().memTotal();
    shared = sharedBytes(memTotal);
    tscBuild = reservation({ label: "typecheck-tsc", command: TSC_COMMAND }, memTotal, {});
    shard = reservation({ label: "test-unit-shard", command: [SHARD_SHAPE] }, memTotal, {});
    largeEnv = { [HEAVY_ENV.memoryMax]: `${Math.floor(shared / 2) + 1}` };
    large = reservation({ label: "typecheck-tsc", command: TSC_COMMAND }, memTotal, largeEnv);
  });

  test(
    "two reservations over half the budget never overlap, while a unit shard runs beside one",
    async () => {
      expect(large.reserve + shard.reserve).toBeLessThanOrEqual(shared);
      expect(2 * large.reserve).toBeGreaterThan(shared);
      const work = handshake("first");
      const first = tscToy(work.command, largeEnv);
      const firstPid = await work.pid();

      const beside = heavy("test-unit-shard", [
        "sh",
        "-c",
        `kill -0 ${firstPid} && echo together`,
        SHARD_SHAPE,
      ]);
      expect(await beside.child.exited).toBe(0);
      expect({ stdout: await beside.stdout.done, stderr: await beside.stderr.done }).toEqual({
        stdout: "together\n",
        stderr: "",
      });

      const second = tscToy(
        ["sh", "-c", `kill -0 ${firstPid} 2>/dev/null && echo overlap || echo alone`],
        largeEnv,
      );
      await until(() => second.stderr.now().includes("is waiting"), "the waiting line");
      expect(second.stdout.now()).toBe("");
      work.release();
      expect(await first.child.exited).toBe(0);
      expect(await second.child.exited).toBe(0);
      expect(await second.stdout.done).toBe("alone\n");
      expect(await second.stderr.done).toStartWith(
        `[heavy] typecheck-tsc is waiting for ${formatBytes(large.reserve)} of ${formatBytes(shared)}: ` +
          `${formatBytes(large.reserve)} reserved by typecheck-tsc (pid ${first.pid} in ${worktree}: tsc -b --builders 1, `,
      );
      expect(await scopesWith("lando-heavy-")).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "a launcher whose wrapper died (a zombie) before its scope registered never runs the command, and does not block the next",
    async () => {
      const shimDir = join(scratch, "shim");
      const shimPid = join(scratch, "shim.pid");
      const go = join(scratch, "shim.go");
      const marker = join(scratch, "late.ran");
      const real = Bun.which("systemd-run");
      if (real === null) throw new Error("systemd-run is not on PATH");
      Bun.spawnSync(["mkdir", "-p", shimDir]);
      writeFileSync(
        join(shimDir, "systemd-run"),
        [
          "#!/bin/sh",
          `[ "$1" = --version ] && exec ${real} "$@"`,
          `echo $$ > "${shimPid}"`,
          `i=0; while [ ! -e "${go}" ] && [ $i -lt ${LOOP_LIMIT} ]; do sleep 0.05; i=$((i+1)); done`,
          `exec ${real} "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const late = await unreaped("typecheck", ["sh", "-c", `echo ran > "${marker}"`], {
        env: { PATH: `${shimDir}:${process.env.PATH ?? ""}` },
      });
      await until(() => existsSync(shimPid), "the launcher to be spawned");
      const launcher = Number(readFileSync(shimPid, "utf8").trim());
      expect(await scopesWith(late.prefix)).toEqual([]);
      // Only the wrapper: its launcher, parked before registering, lives on.
      await late.kill();

      const work = handshake("next");
      const next = heavy("typecheck", work.command);
      await work.pid();
      expect(next.stderr.now()).toBe("");

      writeFileSync(go, "");
      await until(() => !alive(launcher), "the late launcher to end");
      expect(existsSync(marker)).toBe(false);
      await until(() => late.stderr.now().endsWith("\n"), "the gate's refusal");
      expect(late.stderr.now()).toBe(
        `[heavy] the wrapper of this scope (pid ${late.pid}) is gone; not running sh\n`,
      );
      await until(async () => (await scopesWith(late.prefix)).length === 0, "the late scope to go");
      work.release();
      expect(await next.child.exited).toBe(0);
      expect(await scopesWith("lando-heavy-")).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "a stop that times out keeps the reservation until systemd empties the scope",
    async () => {
      const ready = join(scratch, "stubborn");
      const script = join(scratch, "stubborn.ts");
      writeFileSync(
        script,
        [
          `import { realHost } from ${JSON.stringify(join(repoRoot, "scripts/heavy-command.ts"))};`,
          `import { runHeavyCommand } from ${JSON.stringify(join(repoRoot, "scripts/heavy-command-run.ts"))};`,
          "const host = realHost();",
          "const t0 = Date.now();",
          "const exit = await runHeavyCommand({ label: 'typecheck', command: JSON.parse(process.argv[2]) }, {",
          "  ...host,",
          "  // A blocking stop gives up long before systemd escalates to SIGKILL after TimeoutStopSec.",
          "  run: (command, timeoutMs) =>",
          "    host.run(command, command.includes('stop') && !command.includes('--no-block') ? 300 : timeoutMs),",
          "  // Ten times faster, so this wrapper stops watching while its scope is still deactivating.",
          "  clock: { now: () => t0 + (Date.now() - t0) * 10, sleep: (ms) => Bun.sleep(ms / 10) },",
          "});",
          "console.log(JSON.stringify(exit));",
        ].join("\n"),
      );
      // The ignored TERM is inherited by sleep, which outlives its shell inside the scope.
      const workload = [
        "sh",
        "-c",
        `trap "" TERM INT HUP; sleep 120 >/dev/null 2>&1 & echo "$! $${HEAVY_ENV.held}" > "${ready}"; exit 0`,
      ];
      const wrapper = track("typecheck", [process.execPath, script, JSON.stringify(workload)]);
      expect(await wrapper.child.exited).toBe(0);
      expect(await wrapper.stdout.done).toBe('{"kind":"code","code":0}\n');
      const [sleepPid = "", unit = ""] = readFileSync(ready, "utf8").trim().split(" ");
      expect(await wrapper.stderr.done).toBe(
        `[heavy] typecheck: scope ${unit} keeps its reservation because it is still deactivating; ` +
          "admission releases it once systemd lets it go\n",
      );
      expect(await property(`${unit}.scope`, "ActiveState")).toBe("deactivating");
      expect(alive(Number(sleepPid))).toBe(true);

      const waiter = heavy("typecheck", [
        "sh",
        "-c",
        `kill -0 ${sleepPid} 2>/dev/null && echo overlap || echo alone`,
      ]);
      expect(await waiter.child.exited).toBe(0);
      expect(await waiter.stdout.done).toBe("alone\n");
      const stderr = await waiter.stderr.done;
      expect(stderr).toStartWith(
        `[heavy] typecheck is waiting for ${formatBytes(shared)} of ${formatBytes(shared)}: ` +
          `${formatBytes(shared)} reserved by typecheck (pid ${wrapper.pid} in ${worktree}: sh -c trap`,
      );
      expect(stderr).toContain(", deactivating)");
      expect(alive(Number(sleepPid))).toBe(false);
      expect(await scopesWith("lando-heavy-")).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "a wrapper killed (a zombie) while its command runs leaves a visible reservation the next waiter recovers",
    async () => {
      const work = handshake("orphaned");
      const orphaned = await unreaped("typecheck", work.command);
      const pid = await work.pid();
      const unit = await scopeOf(orphaned);
      // Only the wrapper, so its command lives on in the scope.
      await orphaned.kill();
      expect(alive(pid)).toBe(true);
      expect(await property(unit, "ActiveState")).toBe("active");
      const description = await property(unit, "Description");
      expect(description).toStartWith("lando-heavy {");
      expect(JSON.parse(description.slice("lando-heavy ".length))).toMatchObject({
        label: "typecheck",
        reserve: shared,
      });

      const waiter = heavy("typecheck", ["echo", "ran"]);
      expect(await waiter.child.exited).toBe(0);
      expect(await waiter.stdout.done).toBe("ran\n");
      expect(await waiter.stderr.done).toStartWith(
        `[heavy] typecheck: stopping scope ${unit} of typecheck, whose wrapper (pid ${orphaned.pid}) is gone; ` +
          "its reservation lasts until the scope is gone\n",
      );
      expect(alive(pid)).toBe(false);
      expect(await scopesWith("lando-heavy-")).toEqual([]);
      expect(existsSync(join(poolDir, `${unit.replace(/\.scope$/, "")}.ready`))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "a cap override raises the reservation with it, so it waits instead of overcommitting",
    async () => {
      const override = Math.ceil((shared - shard.reserve + GIB) / 4096) * 4096;
      expect(tscBuild.reserve + shard.reserve).toBeLessThanOrEqual(shared);
      expect(override + shard.reserve).toBeGreaterThan(shared);
      const work = handshake("shard");
      const holder = heavy("test-unit-shard", [...work.command, SHARD_SHAPE]);
      await work.pid();

      const show = `systemctl --user show "$${HEAVY_ENV.held}.scope"`;
      const big = tscToy(
        ["sh", "-c", `${show} -P MemoryMax && ${show} -P Description || echo "systemctl exited $?"`],
        { [HEAVY_ENV.memoryMax]: `${override}` },
      );
      await until(() => big.stderr.now().includes("is waiting"), "the waiting line");
      expect(big.stdout.now()).toBe("");
      work.release();
      expect(await holder.child.exited).toBe(0);
      expect(await big.child.exited).toBe(0);
      expect(await big.stderr.done).toStartWith(
        `[heavy] typecheck-tsc is waiting for ${formatBytes(override)} of ${formatBytes(shared)}: ` +
          `${formatBytes(shard.reserve)} reserved by test-unit-shard (pid ${holder.pid} in ${worktree}: `,
      );
      const [memoryMax = "", description = ""] = (await big.stdout.done).trim().split("\n");
      expect(Number(memoryMax)).toBe(override);
      expect(JSON.parse(description.slice("lando-heavy ".length))).toMatchObject({ reserve: override });
    },
    TIMEOUT_MS,
  );

  test(
    "commands that together outgrow the slice are capped together: one is killed inside it",
    async () => {
      const toy = join(scratch, "toy.ts");
      const go = join(scratch, "toys.go");
      writeFileSync(
        toy,
        [
          "const [, , started, go] = process.argv;",
          "await Bun.write(started, `${process.pid}`);",
          "for (let turn = 0; !(await Bun.file(go).exists()); turn++) {",
          "  if (turn > 400) process.exit(3);",
          "  await Bun.sleep(50);",
          "}",
          "const kept: Buffer[] = [];",
          "for (let i = 0; i < 10; i++) kept.push(Buffer.alloc(16 * 1024 * 1024, 1));",
          "for (let turn = 0; turn < 40; turn++) {",
          "  for (const buffer of kept) buffer[turn] = turn;",
          "  await Bun.sleep(50);",
          "}",
          "console.log(`kept ${kept.length}`);",
        ].join("\n"),
      );
      const noSwap = { [HEAVY_ENV.swapMax]: "0" };
      // On hosts with room for two tsc builds, exercise their concurrent admission too.
      const second = [process.execPath, toy, join(scratch, "b.started"), go];
      const toys = [
        tscToy([process.execPath, toy, join(scratch, "a.started"), go], noSwap),
        shared >= 2 * tscBuild.reserve
          ? tscToy(second, noSwap)
          : heavy("test-unit-shard", [...second, SHARD_SHAPE], { env: noSwap }),
      ];
      await until(
        () => existsSync(join(scratch, "a.started")) && existsSync(join(scratch, "b.started")),
        "both toys to run",
      );
      const flock = Bun.which("flock");
      if (flock === null) throw new Error("flock(1) is required");
      // The slice is shared with every worktree: holding the pool's admission mutex keeps every
      // other heavy command out while its cap is lowered, and the cap is back at the budget before
      // the mutex is released.
      let restored: { readonly code: number; readonly stderr: string } | undefined;
      const held = await flockPool({ dir: poolDir, flock }).exclusive(async () => {
        try {
          const own = await Promise.all(toys.map(scopeOf));
          expect([...(await loadedScopes())].sort()).toEqual([...own].sort());
          const sliceGroup = await property(SLICE, "ControlGroup");
          const self = readFileSync("/proc/self/cgroup", "utf8").trim().replace(/^0::/, "");
          const before = { slice: memoryEvents(sliceGroup), self: memoryEvents(self) };
          const lower = await systemctl("set-property", "--runtime", SLICE, "MemoryMax=256M");
          expect(lower.code).toBe(0);
          writeFileSync(go, "");

          const ends = await Promise.all(
            toys.map(async (run) => ({
              code: await run.child.exited,
              signal: run.child.signalCode,
              stdout: await run.stdout.done,
              stderr: await run.stderr.done,
            })),
          );
          const killed = ends.filter((end) => end.signal === "SIGKILL");
          const survived = ends.filter((end) => end.code === 0);
          expect({ killed: killed.length, survived: survived.length }).toEqual({ killed: 1, survived: 1 });
          expect(survived[0]?.stdout).toBe("kept 10\n");
          expect(killed[0]?.stderr).toContain("ended with Result=oom-kill: an OOM killer (its MemoryMax=");
          expect(killed[0]?.stderr).toContain(
            `${SLICE}'s MemoryMax=${formatBytes(shared)} shared by every heavy command`,
          );
          const after = { slice: memoryEvents(sliceGroup), self: memoryEvents(self) };
          expect((after.slice.oom_kill ?? 0) - (before.slice.oom_kill ?? 0)).toBeGreaterThan(0);
          expect(after.self.oom_kill).toBe(before.self.oom_kill);
        } finally {
          restored = await systemctl("set-property", "--runtime", SLICE, `MemoryMax=${shared}`);
        }
      });
      expect({ held: held.kind, restored: restored?.code }).toEqual({ held: "held", restored: 0 });
      expect(await property(SLICE, "MemoryMax")).toBe(`${shared}`);
      expect(await scopesWith("lando-heavy-")).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "gate:pr holds one reservation; the heavy package scripts it runs pass through inside its scope",
    async () => {
      const gate = heavy("gate-pr", [
        "sh",
        "-c",
        `bun run typecheck:tsc --help >/dev/null && bun run typecheck --help >/dev/null && bun run check:unused-exports --version && echo "$${HEAVY_ENV.held}"`,
      ]);
      const seen = new Set<string>();
      while (gate.child.exitCode === null && gate.child.signalCode === null) {
        for (const unit of await loadedScopes()) seen.add(unit);
        await Bun.sleep(10);
      }
      expect(await gate.child.exited).toBe(0);
      const [knip = "", held = ""] = (await gate.stdout.done).trim().split("\n");
      expect(knip).toMatch(/^\d+\.\d+\.\d+$/);
      expect(held).toStartWith(gate.prefix);
      expect([...seen]).toEqual([`${held}.scope`]);
      expect(await gate.stderr.done).not.toContain("[heavy]");
    },
    TIMEOUT_MS,
  );

  test(
    "a daemon the command leaves behind is stopped with its scope",
    async () => {
      const daemon = join(scratch, "daemon");
      const run = heavy("it-daemon", [
        "sh",
        "-c",
        `sleep 120 >/dev/null 2>&1 & echo $! > "${daemon}"; exit 0`,
      ]);
      expect(await run.child.exited).toBe(0);
      expect(await run.stderr.done).toBe("");
      expect(alive(Number(readFileSync(daemon, "utf8").trim()))).toBe(false);
      expect(await scopesWith(run.prefix)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "killing the wrapper's whole process group leaves no scope running, and the next command runs",
    async () => {
      const work = handshake("group");
      const group = heavy("it-group", work.command);
      const pid = await work.pid();
      const unit = await scopeOf(group);
      process.kill(-group.pid, "SIGKILL");
      await group.child.exited;
      await until(() => !alive(pid), "the workload to die with its group");
      await until(
        async () =>
          !(await loadedScopes()).includes(unit) || (await property(unit, "ActiveState")) === "failed",
        "the scope to end",
      );
      const next = heavy("it-after", ["true"]);
      expect(await next.child.exited).toBe(0);
      expect(await next.stderr.done).toBe("");
      expect(await scopesWith("lando-heavy-")).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "arguments reach the command literally, without systemd expanding them",
    async () => {
      const run = heavy("it-literal", ["echo", "$HOME", "${HOME}"]);
      expect(await run.child.exited).toBe(0);
      expect(await run.stdout.done).toBe("$HOME ${HOME}\n");
    },
    TIMEOUT_MS,
  );

  test(
    "a re-run keeps the runtime's own flags and runs in its own scope",
    async () => {
      const script = join(scratch, "rerun.ts");
      writeFileSync(
        script,
        [
          `import { rerunInScope } from ${JSON.stringify(join(repoRoot, "scripts/heavy-command.ts"))};`,
          `await rerunInScope("rerun");`,
          `console.log(JSON.stringify({ execArgv: process.execArgv, held: process.env.${HEAVY_ENV.held} ?? null }));`,
        ].join("\n"),
      );
      const run = track("rerun", [process.execPath, "--smol", script]);
      expect({ code: await run.child.exited, stderr: await run.stderr.done }).toEqual({
        code: 0,
        stderr: "",
      });
      const result: { readonly execArgv: readonly string[]; readonly held: string } = JSON.parse(
        await run.stdout.done,
      );
      expect(result.execArgv).toEqual(["--smol"]);
      expect(result.held).toStartWith(run.prefix);
    },
    TIMEOUT_MS,
  );

  test(
    "a forwarded SIGTERM the command ignores stops its scope after the grace",
    async () => {
      const ready = join(scratch, "ready");
      const run = heavy("it-stubborn", [
        "sh",
        "-c",
        `trap "" TERM; echo $$ > "${ready}.tmp" && mv "${ready}.tmp" "${ready}"; i=0; ` +
          `while [ $i -lt ${LOOP_LIMIT} ]; do sleep 0.05; i=$((i+1)); done`,
      ]);
      await until(() => existsSync(ready), "the workload to start");
      const pid = Number(readFileSync(ready, "utf8").trim());
      await scopeOf(run);
      run.child.kill("SIGTERM");
      await run.child.exited;
      expect(run.child.signalCode).toBe("SIGKILL");
      expect(alive(pid)).toBe(false);
      expect(await scopesWith(run.prefix)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "a scope over its cap dies alone, is reported neutrally, and leaves no unit behind",
    async () => {
      const toy = heavy(
        "it-oom",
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
      const unit = /scope (lando-heavy-it-oom-[\w-]+) ended with Result=oom-kill/.exec(stderr)?.[1];
      expect(unit).toStartWith(toy.prefix);
      for (const part of [
        "an OOM killer (its MemoryMax=64M with MemorySwapMax=0M, ",
        "the kernel, or systemd-oomd)",
        `journalctl --user -u ${unit}.scope`,
        "journalctl -u systemd-oomd",
      ])
        expect(stderr).toContain(part);
      const listed = await systemctl("list-units", "--all", "--plain", "--no-legend", `${unit}.scope`);
      expect({ code: listed.code, stdout: listed.stdout }).toEqual({ code: 0, stdout: "" });
    },
    TIMEOUT_MS,
  );
});
