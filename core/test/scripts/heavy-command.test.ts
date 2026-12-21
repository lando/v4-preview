import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { realHost } from "../../../scripts/heavy-command.ts";
import { HEAVY_ENV } from "../../../scripts/heavy-command-plan.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("heavy-command CLI", () => {
  const env = (): Record<string, string | undefined> => {
    const { [HEAVY_ENV.held]: _held, ...rest } = process.env;
    return { ...rest, CI: "1" };
  };
  const capture = async (command: readonly string[]) => {
    const child = Bun.spawn([...command], { cwd: repoRoot, env: env(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    await child.exited;
    return { stdout, stderr, exitCode: child.exitCode, signalCode: child.signalCode };
  };
  const script = (body: string): readonly string[] => [process.execPath, "-e", body];
  const wrapped = (command: readonly string[]) => [
    process.execPath,
    "scripts/heavy-command.ts",
    "probe",
    "--",
    ...command,
  ];

  test.each([
    ["a passing", script('process.stdout.write("out\\n"); process.stderr.write("err\\n")')],
    ["a failing", script('process.stdout.write("out\\n"); process.stderr.write("err\\n"); process.exit(3)')],
    ["a signalled", script('process.stdout.write("out\\n"); process.kill(process.pid, "SIGTERM")')],
  ])("in CI it passes %s command's output and ending through unchanged", async (_name, command) => {
    expect(await capture(wrapped(command))).toEqual(await capture(command));
  });

  test.each([
    ["passing through in CI", { CI: "1" }],
    ["limited", { CI: undefined }],
  ])("a missing command prints a shell-style line and exits 127 when %s", async (_name, overrides) => {
    const child = Bun.spawn([...wrapped(["lando-heavy-no-such-command", "--flag"])], {
      cwd: repoRoot,
      env: { ...env(), ...overrides },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code: await child.exited, stdout, stderr }).toEqual({
      code: 127,
      stdout: "",
      stderr: "heavy-command: lando-heavy-no-such-command: command not found\n",
    });
  });
});

describe.skipIf(process.platform !== "linux")("the real host's process and cgroup reads", () => {
  test("a zombie keeps its start time but reads as gone; its live parent does not", async () => {
    // The shell execs into sleep, which never reaps the background child it inherited.
    const parent = Bun.spawn(["sh", "-c", "sleep 0.01 & echo $!; exec sleep 5"], { stdout: "pipe" });
    try {
      const reader = parent.stdout.getReader();
      const { value } = await reader.read();
      const zombie = Number(new TextDecoder().decode(value).trim());
      const state = () => Bun.file(`/proc/${zombie}/stat`).text();
      for (let turn = 0; turn < 200 && !(await state()).includes(") Z "); turn++) await Bun.sleep(10);
      expect(await state()).toContain(") Z ");
      const host = realHost();
      expect(host.processStart(zombie)).toBeUndefined();
      expect(host.processStart(parent.pid)).toMatch(/^\d+$/);
    } finally {
      parent.kill("SIGKILL");
      await parent.exited;
    }
  });

  test.each([
    ["a cgroup confirmed gone", "/lando-heavy-no-such-cgroup.scope", "empty"],
    ["a path that cannot be a cgroup", "/cgroup.controllers/x", "unknown"],
    ["a directory that says nothing of its population (the root)", "", "unknown"],
  ] as const)("%s reads as %s", (_name, path, expected) => {
    expect(realHost().cgroup(path)).toBe(expected);
  });

  test("this process's own cgroup reads as populated", async () => {
    const own = (await Bun.file("/proc/self/cgroup").text()).trim().replace(/^0::/, "");
    expect(realHost().cgroup(own)).toBe("populated");
  });
});
