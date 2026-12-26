import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { CommandWarning, appIdentityKey } from "@lando/sdk/schema";
import { Schema } from "effect";

import { AppsListResultSchema, appliedPlansDirectory } from "../../src/cli/commands/list.ts";

const makeAppliedPlanEnvelope = (id: string, appRoot: string) => ({
  version: 1,
  data: {
    id,
    name: id,
    slug: id,
    root: appRoot,
    provider: "lando",
    services: {
      web: {
        name: "web",
        type: "lando.app",
        provider: "lando",
        primary: true,
        artifact: { kind: "ref", ref: "nginx:alpine" },
        environment: {},
        mounts: [],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "apps-list-cli.test", runtime: 4 },
        extensions: {},
      },
    },
    routes: [],
    stores: [],
    fileSync: [],
    metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "apps-list-cli.test", runtime: 4 },
    extensions: {},
  },
});

const respondMockEngine = (
  url: string | undefined,
  containers: ReadonlyArray<{
    readonly Id: string;
    readonly Names: ReadonlyArray<string>;
    readonly State: string;
    readonly Labels: Record<string, string>;
  }>,
  response: import("node:http").ServerResponse,
): void => {
  if (url?.startsWith("/_ping") === true) {
    response.setHeader("content-type", "text/plain");
    response.end("OK");
    return;
  }
  response.setHeader("content-type", "application/json");
  if (url !== undefined && /^(?:\/v[\d.]+)?\/volumes(?:\?|$)/u.test(url)) {
    response.end(JSON.stringify({ Volumes: [] }));
    return;
  }
  if (
    url?.includes("/libpod/info") === true ||
    url?.includes("/info") === true ||
    url?.includes("/version") === true
  ) {
    response.end(
      JSON.stringify({
        Version: "6.0.0",
        ServerVersion: "27.0.0",
        ApiVersion: "1.44",
        version: { Version: "6.0.0" },
        host: { os: "linux", arch: "amd64", cgroupVersion: "v2", security: { rootless: true } },
      }),
    );
    return;
  }
  if (url?.includes("/containers/json") === true) {
    response.end(JSON.stringify(containers));
    return;
  }
  const match = containers.find((container) => url?.includes(`/containers/${container.Id}/json`) === true);
  if (match !== undefined) {
    response.end(
      JSON.stringify({
        Id: match.Id,
        Name: match.Names[0] ?? `/${match.Id}`,
        State: { Status: match.State, Running: match.State === "running" },
        Config: { Labels: match.Labels },
        HostConfig: {},
        Mounts: [],
        NetworkSettings: { Ports: {} },
      }),
    );
    return;
  }
  response.end(JSON.stringify(containers));
};

for (const state of ["running", "exited"] as const) {
  test.skipIf(process.platform === "win32")(
    `source CLI reports runtime status when the fake API is ${state}`,
    async () => {
      // Given isolated Lando roots and a fake managed socket, never a real provider.
      const root = await mkdtemp(join(tmpdir(), "lando-list-cli-"));
      const paths = makeLandoPaths({
        userDataRoot: join(root, "data"),
        userCacheRoot: join(root, "cache"),
        userConfRoot: join(root, "conf"),
      });
      const containers = [
        {
          Id: "retained-web-id",
          Names: ["/lando-retained-web"],
          State: state,
          Labels: {
            "dev.lando.app": "retained",
            "dev.lando.data-root": paths.roots.userDataRoot,
            "dev.lando.app-root": root,
            "dev.lando.provider": "lando",
            "dev.lando.service": "web",
          },
        },
      ];
      const server = createServer((request, response) =>
        respondMockEngine(request.url, containers, response),
      );
      try {
        const dir = appliedPlansDirectory(paths.roots.userDataRoot);
        await mkdir(dir, { recursive: true });
        await mkdir(dirname(paths.providerSocketPath), { recursive: true });
        await writeFile(
          join(dir, "retained.json"),
          JSON.stringify(makeAppliedPlanEnvelope("retained", root)),
        );
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(paths.providerSocketPath, resolve);
        });

        // When the real source dispatcher emits machine output.
        const child = Bun.spawn(
          [process.execPath, join(import.meta.dir, "../../bin/lando.ts"), "apps:list", "--format=json"],
          {
            cwd: root,
            env: {
              ...process.env,
              LANDO_USER_DATA_ROOT: paths.roots.userDataRoot,
              LANDO_USER_CACHE_ROOT: paths.roots.userCacheRoot,
              LANDO_USER_CONF_ROOT: paths.roots.userConfRoot,
              LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
              DOCKER_HOST: `unix://${paths.providerSocketPath}`,
              XDG_RUNTIME_DIR: root,
            },
            stdout: "pipe",
            stderr: "pipe",
            signal: AbortSignal.timeout(20_000),
          },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);

        // Then the registered result schema preserves the runtime status in the envelope.
        expect({ exitCode, stderr, stdout }).toMatchObject({ exitCode: 0, stderr: "" });
        const envelope = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              result: AppsListResultSchema,
            }),
          ),
        )(stdout);
        expect(envelope.result.apps).toMatchObject([
          {
            appId: "retained",
            status: state === "running" ? "active" : "stopped",
          },
        ]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

const runSourceAppsList = async (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../bin/lando.ts"), ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(20_000),
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

test.skipIf(process.platform === "win32")(
  "source CLI --status filters the same runtime inventory for json and jq",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-list-cli-status-"));
    const paths = makeLandoPaths({
      userDataRoot: join(root, "data"),
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "conf"),
    });
    const containers = [
      {
        Id: "retained-web-id",
        Names: ["/lando-retained-web"],
        State: "running",
        Labels: {
          "dev.lando.app": "retained",
          "dev.lando.data-root": paths.roots.userDataRoot,
          "dev.lando.app-root": root,
          "dev.lando.provider": "lando",
          "dev.lando.service": "web",
        },
      },
    ];
    const server = createServer((request, response) => respondMockEngine(request.url, containers, response));
    try {
      const dir = appliedPlansDirectory(paths.roots.userDataRoot);
      await mkdir(dir, { recursive: true });
      await mkdir(dirname(paths.providerSocketPath), { recursive: true });
      await writeFile(join(dir, "retained.json"), JSON.stringify(makeAppliedPlanEnvelope("retained", root)));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(paths.providerSocketPath, resolve);
      });
      const env = {
        ...process.env,
        LANDO_USER_DATA_ROOT: paths.roots.userDataRoot,
        LANDO_USER_CACHE_ROOT: paths.roots.userCacheRoot,
        LANDO_USER_CONF_ROOT: paths.roots.userConfRoot,
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
        DOCKER_HOST: `unix://${paths.providerSocketPath}`,
        XDG_RUNTIME_DIR: root,
      };

      const active = await runSourceAppsList(["apps:list", "--status=active", "--format=json"], env, root);
      expect(active.exitCode).toBe(0);
      expect(active.stderr).toBe("");
      const activeEnvelope = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ result: AppsListResultSchema })),
      )(active.stdout);
      expect(activeEnvelope.result.apps).toMatchObject([
        { appId: "retained", status: "active", appRoot: root },
      ]);

      const stopped = await runSourceAppsList(["list", "--status", "stopped", "--format=json"], env, root);
      expect(stopped.exitCode).toBe(0);
      const stoppedEnvelope = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ result: AppsListResultSchema })),
      )(stopped.stdout);
      expect(stoppedEnvelope.result.apps).toEqual([]);

      const both = await runSourceAppsList(
        ["apps:list", "--status", "active", "--status", "stopped", "--format=json"],
        env,
        root,
      );
      expect(both.exitCode).toBe(0);
      const bothEnvelope = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ result: AppsListResultSchema })),
      )(both.stdout);
      expect(bothEnvelope.result.apps).toMatchObject([{ appId: "retained", status: "active" }]);

      const jqRoot = await runSourceAppsList(
        ["list", "--jq", '.result.apps[] | select(.appName=="retained") | .appRoot'],
        env,
        root,
      );
      expect(jqRoot.exitCode).toBe(0);
      expect(jqRoot.stdout.trim()).toBe(root);

      const rejected = await runSourceAppsList(["apps:list", "--status", "running"], env, root);
      expect(rejected.exitCode).toBe(2);
      expect(rejected.stderr).toContain("--status");
      expect(rejected.stderr).toContain("active, stopped, unknown");
      expect(rejected.stderr).not.toContain("running");

      const filteredEmpty = await runSourceAppsList(["list", "--status=stopped"], env, root);
      expect(filteredEmpty.exitCode).toBe(0);
      expect(filteredEmpty.stdout).toContain("No Lando apps match the filters.");
      expect(filteredEmpty.stdout).not.toContain("No Lando apps applied on this host.");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "source CLI warns once per provider it cannot observe, with the reason, and still lists its apps",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-list-cli-unobserved-"));
    const paths = makeLandoPaths({
      userDataRoot: join(root, "data"),
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "conf"),
    });
    const server = createServer((_request, response) => {
      response.statusCode = 500;
      response.end(JSON.stringify({ message: "engine is broken" }));
    });
    try {
      const dir = appliedPlansDirectory(paths.roots.userDataRoot);
      await mkdir(dir, { recursive: true });
      await mkdir(dirname(paths.providerSocketPath), { recursive: true });
      for (const id of ["first", "second"])
        await writeFile(join(dir, `${id}.json`), JSON.stringify(makeAppliedPlanEnvelope(id, root)));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(paths.providerSocketPath, resolve);
      });
      const env = {
        ...process.env,
        LANDO_USER_DATA_ROOT: paths.roots.userDataRoot,
        LANDO_USER_CACHE_ROOT: paths.roots.userCacheRoot,
        LANDO_USER_CONF_ROOT: paths.roots.userConfRoot,
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
        DOCKER_HOST: `unix://${paths.providerSocketPath}`,
        XDG_RUNTIME_DIR: root,
      };

      const json = await runSourceAppsList(["list", "--format=json"], env, root);
      expect(json.exitCode).toBe(0);
      const envelope = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({ result: AppsListResultSchema, warnings: Schema.Array(CommandWarning) }),
        ),
      )(json.stdout);
      expect(envelope.result.apps.map(({ appId, status }) => ({ appId, status }))).toEqual([
        { appId: "first", status: "unknown" },
        { appId: "second", status: "unknown" },
      ]);
      expect(envelope.warnings).toEqual([
        {
          code: "LANDO_PROVIDER_NOT_OBSERVED",
          message: expect.stringMatching(/^Provider lando: .*HTTP 500/u),
          remediation: expect.stringContaining("lando doctor"),
          context: { providerId: "lando" },
        },
      ]);

      const text = await runSourceAppsList(["list"], env, root);
      expect(text.exitCode).toBe(0);
      expect(`${text.stdout}${text.stderr}`.match(/Provider lando: .*HTTP 500/gu)).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "source CLI silently ignores missing ownership receipts and warns when the inventory becomes unreadable",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-list-cli-pre-upgrade-"));
    const paths = makeLandoPaths({
      userDataRoot: join(root, "data"),
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "conf"),
    });
    const appRoot = join(root, "legacy-app");
    await mkdir(appRoot, { recursive: true });
    const containers = [
      {
        Id: "legacy-web-id",
        Names: ["/lando-legacy-web"],
        State: "running",
        Labels: {
          "dev.lando.app": "legacy",
          "dev.lando.app-root": appRoot,
          "dev.lando.provider": "lando",
          "dev.lando.service": "web",
        },
      },
      {
        Id: "local-web-id",
        Names: ["/lando-local-web"],
        State: "running",
        Labels: {
          "dev.lando.app": "local",
          "dev.lando.data-root": paths.roots.userDataRoot,
          "dev.lando.app-root": join(root, "local-app"),
          "dev.lando.provider": "lando",
          "dev.lando.service": "web",
        },
      },
      {
        Id: "peer-web-id",
        Names: ["/lando-peer-web"],
        State: "running",
        Labels: {
          "dev.lando.app": "peer",
          "dev.lando.data-root": `${paths.roots.userDataRoot}-peer`,
          "dev.lando.app-root": join(root, "peer-app"),
          "dev.lando.provider": "lando",
          "dev.lando.service": "web",
        },
      },
    ];
    const server = createServer((request, response) => respondMockEngine(request.url, containers, response));
    try {
      const dir = appliedPlansDirectory(paths.roots.userDataRoot);
      await mkdir(dir, { recursive: true });
      await mkdir(dirname(paths.providerSocketPath), { recursive: true });
      await writeFile(join(dir, "legacy.json"), JSON.stringify(makeAppliedPlanEnvelope("legacy", appRoot)));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(paths.providerSocketPath, resolve);
      });
      const env = {
        ...process.env,
        LANDO_USER_DATA_ROOT: paths.roots.userDataRoot,
        LANDO_USER_CACHE_ROOT: paths.roots.userCacheRoot,
        LANDO_USER_CONF_ROOT: paths.roots.userConfRoot,
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
        DOCKER_HOST: `unix://${paths.providerSocketPath}`,
        XDG_RUNTIME_DIR: root,
      };
      const listed = await runSourceAppsList(["apps:list", "--format=json"], env, root);
      expect(listed.exitCode).toBe(0);
      expect(listed.stderr).toBe("");
      const decode = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({ result: AppsListResultSchema, warnings: Schema.Array(CommandWarning) }),
        ),
      );
      const envelope = decode(listed.stdout);
      expect(envelope.result.apps.map(({ appId, status, appRoot }) => ({ appId, status, appRoot }))).toEqual([
        { appId: "legacy", status: "stopped", appRoot },
        { appId: "local", status: "active", appRoot: join(root, "local-app") },
      ]);
      expect(envelope.warnings).toEqual([]);

      const ownershipDir = join(paths.pluginStateDir("@lando/provider-lando"), "resource-ownership");
      await mkdir(ownershipDir, { recursive: true });
      await writeFile(join(ownershipDir, `${appIdentityKey("owner", appRoot)}.json`), "{");

      const partial = await runSourceAppsList(["apps:list", "--format=json"], env, root);
      expect(partial.exitCode).toBe(0);
      const result = decode(partial.stdout);
      expect(result.result.apps.map(({ appId, status }) => ({ appId, status }))).toEqual([
        { appId: "legacy", status: "unknown" },
        { appId: "local", status: "active" },
      ]);
      expect(result.warnings).toMatchObject([
        {
          message: expect.stringMatching(/lando.*ownership inventory/i),
          remediation: expect.stringMatching(/restore.*inventory/i),
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
