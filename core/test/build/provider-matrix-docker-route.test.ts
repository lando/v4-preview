import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Schema from "effect/Schema";

const providerMatrixWorkflowPath = resolve(
  import.meta.dirname,
  "../../../.github/workflows/provider-matrix.yml",
);

const Job = Schema.Struct({
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        run: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const Workflow = Schema.Struct({ jobs: Schema.Record(Schema.String, Job) });

describe.skipIf(process.platform === "win32")("Docker latest workflow gate", () => {
  describe.each(["provider-contracts", "provider-contracts-docker-latest"])("%s", (job) => {
    test.each([
      { result: "failed", outcome: "failed", stderr: " 1 fail\n", exitCode: 1 },
      { result: "skipped", outcome: "passed", stderr: " 0 pass\n 1 skip\n", exitCode: 1 },
      { result: "passed", outcome: "passed", stderr: "\u001b[32m 1 pass\u001b[0m\n", exitCode: 0 },
    ])(
      "exits $exitCode when the private nginx checkout test is $result",
      async ({ outcome, stderr, exitCode }) => {
        const workflow = Schema.decodeUnknownSync(Workflow)(
          Bun.YAML.parse(await Bun.file(providerMatrixWorkflowPath).text()),
        );
        const gate = workflow.jobs[job]?.steps?.find(
          (step) => step.name === "Assert Docker latest feature checks passed",
        )?.run;
        if (gate === undefined) throw new Error(`Missing Docker latest gate in ${job}`);

        const root = await mkdtemp(join(tmpdir(), "lando-docker-latest-gate-"));
        try {
          await symlink(resolve(import.meta.dirname, "../../../scripts"), join(root, "scripts"), "dir");
          await Bun.write(
            join(root, "provider-matrix-reports/docker-engine-linux-latest.json"),
            JSON.stringify({
              checks: [
                { id: "exec-umask-mode", outcome: "passed", evidence: { stderr: " 1 pass\n" } },
                { id: "health-start-interval", outcome: "passed", evidence: { stderr: " 1 pass\n" } },
                { id: "nginx-private-checkout", outcome, evidence: { stderr } },
              ],
            }),
          );
          const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", gate], { cwd: root });
          expect(result.exitCode).toBe(exitCode);
          if (exitCode !== 0) expect(result.stderr.toString()).toContain("nginx-private-checkout");
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  });
});

test.skipIf(process.platform === "win32" || Bun.which("jq") === null)(
  "Docker fallback smoke probes the exact active route at the reported port",
  async () => {
    const smokeStep = (await Bun.file(providerMatrixWorkflowPath).text()).match(
      /- name: Start routed Docker fixture and curl through the router\n.*\n {8}run: \|\n((?: {10}.*\n)+)/u,
    )?.[1];
    if (smokeStep === undefined) throw new Error("Missing Docker fallback smoke step");
    const root = await mkdtemp(join(tmpdir(), "lando-docker-smoke-"));
    try {
      const hostname = "docker-fallback.lndo.site";
      const route = {
        host: hostname,
        binding: "assigned",
        state: "active",
        hostMatch: "exact",
        protocol: "https",
        url: `https://${hostname}:8443/docs`,
        port: 8443,
      };
      const input = {
        result: {
          services: [
            { service: "other", routes: [{ ...route, port: 7443, url: `https://${hostname}:7443` }] },
            {
              service: "web",
              routes: [
                { ...route, state: "inactive", url: `https://${hostname}:9443`, port: 9443 },
                { ...route, hostMatch: "pattern", url: undefined },
                { ...route, host: `other.${hostname}`, url: `https://other.${hostname}:8443` },
                route,
              ],
            },
          ],
        },
      };
      await Bun.write(join(root, "info.json"), JSON.stringify(input));
      const script = `
        bun() {
          case "$2" in
            start) return 0 ;;
            info) cat "$RUNNER_TEMP/info.json" ;;
            *) command bun "$@" ;;
          esac
        }
        curl() {
          printf '%s\\n' "\${@: -2}" > "$RUNNER_TEMP/probe-arguments"
          printf '%s\\n' 'Welcome to nginx!'
        }
        ${smokeStep}
      `;
      const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", script], {
        env: { ...process.env, GITHUB_WORKSPACE: root, RUNNER_TEMP: root },
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(await Bun.file(join(root, "probe-arguments")).text()).toBe(
        `${hostname}:8443:127.0.0.1\nhttps://${hostname}:8443/docs\n`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
