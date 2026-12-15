import { expect, test } from "bun:test";
import { join } from "node:path";

test.skipIf(process.platform !== "linux")(
  "observes the first successful start and matching Composer failure without changing guide results",
  () => {
    const result = Bun.spawnSync(["bash", join(import.meta.dir, "composer-tls-launcher.fixtures.sh")], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  },
);
