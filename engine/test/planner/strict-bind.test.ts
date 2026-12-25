import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("plans a strict home-relative bind as a Windows host path", () => {
  const home = String.raw`C:\Users\Lando Dev`;
  const program = `
    import { ServiceConfig } from "@lando/sdk/schema";
    import { Schema } from "effect";
    import { compileAuthoredMounts } from "./engine/src/planner/authored-mounts.ts";

    const config = Schema.decodeUnknownSync(ServiceConfig)({
      type: "compose",
      image: "alpine",
      mounts: [{ type: "bind", source: "~/.ssh", target: "/root/.ssh", readOnly: true, createHostPath: false }],
    }, { onExcessProperty: "error" });
    const result = compileAuthoredMounts(
      { appRoot: ${JSON.stringify(String.raw`C:\lando\global`)}, appSlug: "global", serviceName: "ssh-agent" },
      config,
      config.storage,
    );
    console.log(JSON.stringify(result));
  `;
  // Bun resolves node:os.homedir at process startup.
  const child = Bun.spawnSync([process.execPath, "--eval", program], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env: { ...process.env, HOME: home, USERPROFILE: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5_000,
  });

  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toMatchObject({
    mounts: [
      {
        type: "bind",
        source: String.raw`C:\Users\Lando Dev\.ssh`,
        target: "/root/.ssh",
        readOnly: true,
        createHostPath: false,
      },
    ],
  });
});
