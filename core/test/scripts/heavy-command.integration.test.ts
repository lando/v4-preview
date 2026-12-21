/**
 * The heavy-command limiter against real flock(1) and a real systemd user manager, whose
 * lando-heavy scopes are the ledger every worktree of this user shares. Run these only while no
 * heavy command runs anywhere; they refuse to start otherwise. Each test stops and resets only
 * the scopes its own wrappers created, found by exact unit-name prefix, and removes their ready
 * markers. Opt in with LANDO_TEST_HEAVY_SCOPES=1 on Linux.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { realHost } from "../../../scripts/heavy-command.ts";
import { poolDirectory } from "../../../scripts/heavy-command-lock.ts";
import { HEAVY_ENV, formatBytes, reservation, sharedBytes } from "../../../scripts/heavy-command-plan.ts";
import { scopeUnit } from "../../../scripts/heavy-command-scope.ts";

const enabled = process.env.LANDO_TEST_HEAVY_SCOPES === "1" && process.platform === "linux";
const repoRoot = resolve(import.meta.dirname, "../../..");
const worktree = basename(repoRoot);
const poolDir = poolDirectory(userInfo().uid, (path) => (existsSync(path) ? statSync(path).uid : undefined));
const GIB = 1024 ** 3;
const TIMEOUT_MS = 60_000;
let scratch = "";

/** Every wrapper a test started, so teardown can find exactly the scopes it created. */
const started: { readonly label: string; readonly child: Subprocess }[] = [];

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

const track = (
  label: string,
  command: readonly string[],
  options: { readonly detached?: boolean; readonly env?: Readonly<Record<string, string>> } = {},
) => {
  const child = Bun.spawn([...command], {
    cwd: repoRoot,
    env: environment(options.env ?? {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: options.detached ?? false,
  });
  started.push({ label, child });
  return {
    child,
    pid: child.pid,
    prefix: scopeUnit(label, child.pid, ""),
    stdout: capture(child.stdout),
    stderr: capture(child.stderr),
  };
};

const heavy = (
  label: string,
  command: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>>; readonly detached?: boolean } = {},
) => track(label, [process.execPath, "scripts/heavy-command.ts", label, "--", ...command], options);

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

/** A workload that writes its pid to a file and runs until released. */
const handshake = (name: string) => {
  const ready = join(scratch, `${name}.ready`);
  const release = join(scratch, `${name}.release`);
  return {
    command: [
      "sh",
      "-c",
      `echo $$ > "${ready}.tmp" && mv "${ready}.tmp" "${ready}"; while [ ! -e "${release}" ]; do sleep 0.05; done`,
    ],
    pid: async (): Promise<number> => {
      await until(() => existsSync(ready), `workload ${name} to start`);
      return Number(readFileSync(ready, "utf8").trim());
    },
    release: () => writeFileSync(release, ""),
  };
};

const memTotal = realHost().memTotal();
const shared = sharedBytes(memTotal);
const typecheck = reservation("typecheck", memTotal, {});
const shard = reservation("test-unit-shard", memTotal, {});

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lando-heavy-test-"));
});

afterEach(async () => {
  const problems: string[] = [];
  const prefixes = started.map(({ label, child }) => scopeUnit(label, child.pid, ""));
  try {
    for (const { child } of started)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    for (const unit of (await loadedScopes()).filter((id) =>
      prefixes.some((prefix) => id.startsWith(prefix)),
    )) {
      problems.push(`${unit} was still loaded`);
      const stop = await systemctl("stop", unit);
      if (stop.code !== 0 && (await loadedScopes()).includes(unit))
        problems.push(`systemctl stop ${unit} exited ${stop.code}: ${stop.stderr}`);
      if ((await loadedScopes()).includes(unit)) {
        const reset = await systemctl("reset-failed", unit);
        if (reset.code !== 0)
          problems.push(`systemctl reset-failed ${unit} exited ${reset.code}: ${reset.stderr}`);
      }
    }
  } finally {
    if (existsSync(poolDir))
      for (const name of readdirSync(poolDir))
        if (name.endsWith(".ready") && prefixes.some((prefix) => name.startsWith(prefix)))
          rmSync(join(poolDir, name), { force: true });
    rmSync(scratch, { recursive: true, force: true });
    started.length = 0;
  }
  if (problems.length > 0) throw new Error(`teardown: ${problems.join("; ")}`);
});

describe.skipIf(!enabled)("heavy-command on a real host", () => {
  beforeAll(async () => {
    const loaded = await loadedScopes();
    if (loaded.length > 0)
      throw new Error(`heavy commands are running (${loaded.join(", ")}); rerun when none is loaded`);
  });

  test(
    "two typecheck reservations never overlap, while a unit shard runs beside one",
    async () => {
      expect(typecheck.reserve + shard.reserve).toBeLessThanOrEqual(shared);
      expect(2 * typecheck.reserve).toBeGreaterThan(shared);
      const work = handshake("first");
      const first = heavy("typecheck", work.command);
      const firstPid = await work.pid();

      const beside = heavy("test-unit-shard", ["sh", "-c", `kill -0 ${firstPid} && echo together`]);
      expect(await beside.child.exited).toBe(0);
      expect({ stdout: await beside.stdout.done, stderr: await beside.stderr.done }).toEqual({
        stdout: "together\n",
        stderr: "",
      });

      const second = heavy("typecheck", [
        "sh",
        "-c",
        `kill -0 ${firstPid} 2>/dev/null && echo overlap || echo alone`,
      ]);
      await until(() => second.stderr.now().includes("is waiting"), "the waiting line");
      expect(second.stdout.now()).toBe("");
      work.release();
      expect(await first.child.exited).toBe(0);
      expect(await second.child.exited).toBe(0);
      expect(await second.stdout.done).toBe("alone\n");
      expect(await second.stderr.done).toStartWith(
        `[heavy] typecheck is waiting for ${formatBytes(typecheck.reserve)} of ${formatBytes(shared)}: ` +
          `${formatBytes(typecheck.reserve)} reserved by typecheck (pid ${first.pid} in ${worktree}: sh -c echo $$`,
      );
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
        `trap "" TERM INT HUP; sleep 300 >/dev/null 2>&1 & echo "$! $${HEAVY_ENV.held}" > "${ready}"; exit 0`,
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
        `[heavy] typecheck is waiting for ${formatBytes(typecheck.reserve)} of ${formatBytes(shared)}: ` +
          `${formatBytes(typecheck.reserve)} reserved by typecheck (pid ${wrapper.pid} in ${worktree}: sh -c trap`,
      );
      expect(stderr).toContain(", deactivating)");
      expect(alive(Number(sleepPid))).toBe(false);
      expect(await scopesWith("lando-heavy-")).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "a wrapper killed right after its scope appears leaves a visible reservation the next waiter recovers",
    async () => {
      const orphaned = heavy("typecheck", ["sleep", "300"]);
      const unit = await scopeOf(orphaned);
      orphaned.child.kill("SIGKILL");
      await orphaned.child.exited;
      expect(await property(unit, "ActiveState")).toBe("active");
      const description = await property(unit, "Description");
      expect(description).toStartWith("lando-heavy {");
      expect(JSON.parse(description.slice("lando-heavy ".length))).toMatchObject({
        pid: orphaned.pid,
        label: "typecheck",
        reserve: typecheck.reserve,
      });

      const waiter = heavy("typecheck", ["echo", "ran"]);
      expect(await waiter.child.exited).toBe(0);
      expect(await waiter.stdout.done).toBe("ran\n");
      const stderr = await waiter.stderr.done;
      expect(stderr).toStartWith(
        `[heavy] typecheck: stopping scope ${unit} of typecheck, whose wrapper (pid ${orphaned.pid}) is gone; ` +
          "its reservation lasts until the scope is gone\n",
      );
      expect(await scopesWith("lando-heavy-")).toEqual([]);
      expect(existsSync(join(poolDir, `${unit.replace(/\.scope$/, "")}.ready`))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "a cap override raises the reservation with it, so it waits instead of overcommitting",
    async () => {
      const override = Math.ceil((shared - shard.reserve + GIB) / 4096) * 4096;
      const raised = reservation("typecheck", memTotal, { [HEAVY_ENV.memoryMax]: `${override}` });
      expect(typecheck.reserve + shard.reserve).toBeLessThanOrEqual(shared);
      expect(raised.reserve + shard.reserve).toBeGreaterThan(shared);
      const work = handshake("shard");
      const holder = heavy("test-unit-shard", work.command);
      await work.pid();

      const show = `systemctl --user show "$${HEAVY_ENV.held}.scope"`;
      const big = heavy(
        "typecheck",
        ["sh", "-c", `${show} -P MemoryMax && ${show} -P Description || echo "systemctl exited $?"`],
        { env: { [HEAVY_ENV.memoryMax]: `${override}` } },
      );
      await until(() => big.stderr.now().includes("is waiting"), "the waiting line");
      expect(big.stdout.now()).toBe("");
      work.release();
      expect(await holder.child.exited).toBe(0);
      expect(await big.child.exited).toBe(0);
      expect(await big.stderr.done).toStartWith(
        `[heavy] typecheck is waiting for ${formatBytes(raised.reserve)} of ${formatBytes(shared)}: ` +
          `${formatBytes(shard.reserve)} reserved by test-unit-shard (pid ${holder.pid} in ${worktree}: `,
      );
      const [memoryMax = "", description = ""] = (await big.stdout.done).trim().split("\n");
      expect(Number(memoryMax)).toBe(override);
      expect(JSON.parse(description.slice("lando-heavy ".length))).toMatchObject({ reserve: raised.reserve });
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
        `sleep 300 >/dev/null 2>&1 & echo $! > "${daemon}"; exit 0`,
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
      const group = heavy("it-group", work.command, { detached: true });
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
        `trap "" TERM; echo $$ > "${ready}.tmp" && mv "${ready}.tmp" "${ready}"; while :; do sleep 0.05; done`,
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
        "an OOM killer (its MemoryMax=64M with MemorySwapMax=0M, the kernel, or systemd-oomd)",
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
