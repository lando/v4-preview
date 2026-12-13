import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HealthcheckPlan, ServiceName, probeTargetError } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import * as PlanCache from "../../src/cache/app-plan.ts";
import * as Cache from "../../src/cache/service.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Assemble from "../../src/planner/assemble.ts";
import { resolveLandofileForPlanning } from "../../src/planner/event-set.ts";
import { planningLintFindings } from "../../src/planner/lint-planning.ts";
import { CertificateAuthorityResolver } from "../../src/plugins/certificate-authority-resolver.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";

test.each([
  { base: "absent", logs: "", index: 1 },
  { base: "unrelated", logs: "    logs:\n      - path: /var/log/error.log\n", index: 2 },
  { base: "matching", logs: "    logs:\n      - path: /var/log/app.log\n", index: 1 },
])("lint locates the duplicate local log source when the base list is $base", async ({ logs, index }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-logs-"));
  const file = join(root, ".lando.local.yml");
  try {
    await writeFile(
      join(root, ".lando.yml"),
      `name: lint-logs\nservices:\n  web:\n    image: nginx\n${logs}`,
    );
    await writeFile(
      file,
      "services:\n  web:\n    logs:\n      - path: /var/log/x/app.log\n      - path: /var/log/y/app.log\n",
    );

    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(Plugins.layer)));

    expect(result.valid).toBe(false);
    expect(result.violations).toMatchObject([
      {
        rule: "landofile.service",
        severity: "error",
        message: "Service web declares duplicate log source id app.log.",
        path: ["services", "web", "logs", index, "id"],
        source: { file, layer: "local", path: ["services", "web", "logs", 1] },
        line: 5,
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lint attributes a collision between normalized default routes to the service", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-plan-"));
  const file = join(root, ".lando.yml");
  try {
    await writeFile(
      file,
      "name: route-plan\nservices:\n  pma_theme:\n    type: nginx\n  pma-theme:\n    type: nginx\n",
    );

    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(Plugins.layer)));

    expect(result.valid).toBe(false);
    expect(result.violations).toMatchObject([
      {
        rule: "landofile.route",
        severity: "error",
        path: ["services", "pma-theme"],
        line: 5,
        source: { file, path: ["services", "pma-theme"] },
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lint retains authored source coordinates for final certificate validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-plan-source-"));
  const file = join(root, ".lando.yml");
  try {
    await writeFile(file, "name: lint-certs\nservices:\n  web:\n    type: nginx\n    certs: missing.crt\n");
    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(Plugins.layer)));
    expect(result.valid).toBe(false);
    expect(result.violations).toMatchObject([
      {
        rule: "landofile.validation",
        severity: "error",
        path: ["services", "web", "certs"],
        line: 5,
        source: { file, path: ["services", "web", "certs"] },
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lint does not plan after earlier error findings", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-plan-earlier-"));
  const plan = spyOn(Assemble, "planApp");
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: invalid\nruntime: 4\nservices:\n  web:\n    type: nginx\n",
    );
    await writeFile(join(root, ".lando.base.yml"), "runtime: wrong\n");
    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(Plugins.layer)));
    expect(result.valid).toBe(false);
    expect(plan).toHaveBeenCalledTimes(0);
  } finally {
    plan.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("lint validates certificate intent without plan cache access or certificate issuance", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-plan-effects-"));
  const ca = makeTestCertificateAuthority();
  const read = spyOn(PlanCache, "readCachedAppPlan");
  const write = spyOn(PlanCache, "writeCachedAppPlan");
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: lint-certs\nservices:\n  web:\n    type: nginx\n    certs: true\n",
    );

    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(
        Effect.provideService(CertificateAuthorityResolver, { resolve: Effect.succeed(ca) }),
        Effect.provide(Cache.layer),
        Effect.provide(Plugins.layer),
      ),
    );

    expect(result.valid).toBe(true);
    expect(read).toHaveBeenCalledTimes(0);
    expect(write).toHaveBeenCalledTimes(0);
    expect(ca.calls).toEqual([]);
  } finally {
    read.mockRestore();
    write.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["healthcheck", "readiness"] as const)(
  "a final %s target failure is reported on that probe",
  async (role) => {
    const resolved = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* resolveLandofileForPlanning({
          landofile: yield* compileTestLandofile(
            { name: "probe-role", services: { web: { type: "nginx" } } },
            "/srv/probe-role",
          ),
          pluginRegistry: yield* PluginRegistry,
          configService: undefined,
          fileSystem: undefined,
          pathsService: undefined,
          placement: () => Effect.succeed(undefined),
        });
      }).pipe(Effect.provide(Plugins.layer)),
    );
    const probe = Schema.decodeUnknownSync(HealthcheckPlan)({
      kind: "command",
      command: "true",
      executionTarget: "host",
      user: "www-data",
      intervalSeconds: 1,
      timeoutSeconds: 1,
      retries: 1,
    });
    const error = probeTargetError(probe, Schema.decodeUnknownSync(ServiceName)("web"), role);
    if (error === undefined) throw new Error("expected an unsupported probe target");

    expect(planningLintFindings(resolved.resolution, error)).toMatchObject([
      { rule: `landofile.${role}`, path: ["services", "web", role] },
    ]);
  },
);
