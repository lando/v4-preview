import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const signature = "curl error 60 while downloading https://api.github.com/repos/example/repo/zipball/fixture";
const launcher = join(import.meta.dir, "composer-tls-launcher.sh");

test.skipIf(process.platform !== "linux")(
  "collects bounded evidence without changing the failed guide result",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "composer-tls-launcher-"));
    try {
      const guide = join(root, "lando-scenario-drupal-cms-reader-path-fixture");
      const other = join(root, "other");
      const fake = join(root, "lando");
      const report = join(root, "report");
      await Promise.all([mkdir(guide), mkdir(other)]);
      await Bun.write(
        fake,
        '#!/bin/bash\ncase "$1" in\n' +
          'start) printf "start output\\n"; printf "%s\\n" "$FIXTURE_ERROR" >&2; exit "$FIXTURE_STATUS";;\n' +
          'exec) printf "%s\\n" "curl-verify=1" "raw auth: fake-sensitive-token"; exit 60;;\nesac\n',
      );
      await chmod(fake, 0o700);
      const run = (cwd: string, exitCode: number, error: string, destination = report) =>
        Bun.spawnSync([launcher, "start"], {
          cwd,
          env: {
            PATH: process.env.PATH,
            CI: "true",
            FIXTURE_ERROR: error,
            FIXTURE_STATUS: String(exitCode),
            LANDO_CI_REAL_BINARY: fake,
            LANDO_CI_COMPOSER_PROBE: join(import.meta.dir, "composer-tls-probe.sh"),
            LANDO_CI_COMPOSER_REPORT: destination,
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });

      for (const { cwd, exitCode, stderr, target } of [
        { cwd: other, exitCode: 1, stderr: signature, target: report },
        { cwd: guide, exitCode: 1, stderr: "different failure", target: report },
        { cwd: guide, exitCode: 0, stderr: signature, target: report },
        { cwd: guide, exitCode: 17, stderr: signature, target: "" },
      ]) {
        const result = run(cwd, exitCode, stderr, target);
        expect(result.exitCode).toBe(exitCode);
        expect(result.stdout.toString()).toBe("start output\n");
        expect(result.stderr.toString()).toBe(`${stderr}\n`);
        expect(await Bun.file(report).exists()).toBe(false);
      }

      const result = run(guide, 17, signature);
      expect(result.exitCode).toBe(17);
      expect(result.stdout.toString()).toBe("start output\n");
      expect(result.stderr.toString()).toBe(`${signature}\n`);
      expect(await Bun.file(report).text()).toBe(
        "Composer TLS follow-up from the failed guide appserver\ncurl-verify=1\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
