import { expect, test } from "bun:test";
import { runProcess } from "./subprocess-support.ts";

test("a stalled CLI child fails with partial output and scoped process diagnostics", async () => {
  const command = [
    process.execPath,
    "-e",
    `
      if (process.platform === "linux") {
        // A descendant in the child's session must be reported and killed with it.
        const descendant = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "inherit", stderr: "ignore" });
        descendant.unref();
        console.log("descendant=" + descendant.pid);
      }
      console.log("stdin-bytes=" + (await Bun.stdin.text()).length);
      console.error("child warning");
      await Bun.sleep(30_000);
    `,
    "stalled-command",
  ];
  const failure = await runProcess(command, {
    root: process.cwd(),
    env: process.env,
    deadlineMs: 1_000,
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) return;
  expect(failure.message).toMatch(/deadline after \d+ms:/u);
  expect(failure.message).toContain(JSON.stringify(command));
  const [processTree, stdout, stderr] = failure.message.split(/\n(?:stdout|stderr):\n/u);
  expect(stdout).toContain("stdin-bytes=0");
  expect(stderr).toContain("child warning");
  if (process.platform === "linux") {
    const pid = /descendant=(\d+)/u.exec(stdout ?? "")?.[1] ?? "";
    expect(pid).not.toBe("");
    expect(processTree?.split("\n").some((row) => row.trim().startsWith(`${pid} `))).toBe(true);
    // The process may be a zombie until the orphan reaper sees it, but it cannot still be running.
    const state = Bun.spawnSync(["ps", "-p", pid, "-o", "stat="], { stdin: "ignore" }).stdout.toString();
    expect(state.trim()).toMatch(/^(?:Z.*)?$/u);
  }
});
