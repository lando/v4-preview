import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, PortablePath, ProviderId, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { appBuildKeyForStep, buildKeyForService } from "../../src/services/build-key.ts";

const providerId = ProviderId.make("test");

const provider = (input: Partial<Pick<RuntimeProviderShape, "id" | "version" | "platform">> = {}) => ({
  ...TestRuntimeProvider,
  id: input.id ?? providerId,
  version: input.version ?? "1.0.0",
  platform: input.platform ?? "linux",
});

const service = (input: Omit<Partial<ServicePlan>, "connection" | "nonSqlCreds"> = {}): ServicePlan => ({
  name: ServiceName.make("web"),
  type: "node",
  provider: providerId,
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-05-14T00:00:00.000Z"),
    source: "build-key.test",
    runtime: 4,
  },
  extensions: {},
  ...input,
});

const key = (plan: ServicePlan, runtime: RuntimeProviderShape = provider()) =>
  Effect.runPromise(buildKeyForService(runtime, plan));

describe("buildKeyForService", () => {
  test("keeps runtime-only service settings out of the image key", async () => {
    // Given two services whose image inputs match but whose container settings differ.
    const appMount = {
      type: "bind" as const,
      role: "app" as const,
      source: AbsolutePath.make("/workspace/app"),
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "passthrough" as const,
      excludes: [],
      includes: [],
    };
    const base = service({
      artifact: { kind: "ref", ref: "node:22" },
      environment: { ALLOWED_HOSTS: "web.first.lndo.site", TOKEN: "${secret:NPM_TOKEN}" },
      mounts: [appMount],
    });
    const changed = service({
      artifact: { kind: "ref", ref: "node:22" },
      environment: { ALLOWED_HOSTS: "web.second.lndo.site", TOKEN: "${secret:OTHER_TOKEN}", EXTRA: "1" },
      command: ["npm", "run", "dev"],
      entrypoint: ["/lando-entrypoint"],
      workingDirectory: PortablePath.make("/srv"),
      mounts: [
        { ...appMount, includes: [".git"] },
        { ...appMount, source: AbsolutePath.make("/workspace/data"), target: PortablePath.make("/data") },
      ],
    });

    // When deriving the image keys.
    const before = await key(base);
    const after = await key(changed);

    // Then the containers differ but the image they start from is the same.
    expect(after).toBe(before);
  });

  test("keeps the provider-visible environment and bind-mount policy in app-step keys", () => {
    const appMount = {
      type: "bind" as const,
      role: "app" as const,
      source: AbsolutePath.make("/workspace/app"),
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "passthrough" as const,
      excludes: [],
      includes: [],
    };
    const base = service({ environment: { NODE_ENV: "production" }, mounts: [appMount] });
    const appKey = (input: ServicePlan) =>
      appBuildKeyForStep({ command: ["npm", "ci"], service: input, stepId: "install" });

    expect(appKey({ ...base, environment: { NODE_ENV: "development" } })).not.toBe(appKey(base));
    expect(appKey({ ...base, mounts: [{ ...appMount, includes: [".git"] }] })).not.toBe(appKey(base));
    expect(appKey({ ...base, environment: { ...base.environment, LANDO_APP_ROOT: "/tmp/b" } })).toBe(
      appKey({ ...base, environment: { ...base.environment, LANDO_APP_ROOT: "/tmp/a" } }),
    );
  });

  test("invalidates on recipe and service artifact inputs", async () => {
    const context = await mkdtemp(join(tmpdir(), "lando-build-key-input-a-"));
    const otherContext = await mkdtemp(join(tmpdir(), "lando-build-key-input-b-"));
    await writeFile(join(context, "Containerfile"), "FROM alpine\n");
    await writeFile(join(otherContext, "Containerfile"), "FROM busybox\n");
    const baseArtifact = {
      kind: "build" as const,
      context: AbsolutePath.make(context),
      spec: PortablePath.make("Containerfile"),
    };
    const base = service({
      artifact: baseArtifact,
    });

    expect(
      await key({ ...base, artifact: { ...baseArtifact, spec: PortablePath.make("Recipefile") } }),
    ).not.toBe(await key(base));
    expect(
      await key({
        ...base,
        artifact: { ...baseArtifact, context: AbsolutePath.make(otherContext) },
      }),
    ).not.toBe(await key(base));
  });

  test("invalidates on redirect log-source build-step inputs", async () => {
    const withRedirect = service({
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [
            {
              id: "lando-log-redirect:access",
              phase: "build",
              command: ["ln", "-sf", "/dev/stdout", "/var/log/nginx/access.log"],
            },
          ],
        },
      },
    });
    const changedRedirect = service({
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [
            {
              id: "lando-log-redirect:access",
              phase: "build",
              command: ["ln", "-sf", "/dev/stderr", "/var/log/nginx/access.log"],
            },
          ],
        },
      },
    });

    expect(await key(changedRedirect)).not.toBe(await key(withRedirect));
  });

  test("invalidates when resolved artifact identities change without changing command text", async () => {
    // Given
    const withComposerIdentity = (sha256: string) =>
      service({
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [
              {
                id: "composer",
                phase: "build",
                command: "install-composer",
                buildKeyInputs: { composer: { version: "2.10.2", sha256 } },
              },
            ],
          },
        },
      });

    // When
    const pinned = await key(withComposerIdentity("first-sha"));
    const republished = await key(withComposerIdentity("second-sha"));

    // Then
    expect(republished).not.toBe(pinned);
  });

  test("keeps app-phase commands out of artifact cache identity", async () => {
    // Given
    const withInstall = service({
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [{ id: "install", phase: "app", command: { command: ["npm", "install"] } }],
        },
      },
    });
    const withChangedInstall = service({
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [{ id: "install", phase: "app", command: { command: ["bun", "install"] } }],
        },
      },
    });

    // When
    const first = await key(withInstall);
    const changed = await key(withChangedInstall);

    // Then
    expect(changed).toBe(first);
  });

  test("invalidates on base image, build args, and provider identity", async () => {
    const context = await mkdtemp(join(tmpdir(), "lando-build-key-args-"));
    await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
    const base = service({
      artifact: { kind: "ref", ref: "debian:12.11-slim" },
      environment: { NODE_ENV: "production" },
    });

    expect(await key({ ...base, artifact: { kind: "ref", ref: "ubuntu:24.04" } })).not.toBe(await key(base));
    expect(
      await key({
        ...base,
        artifact: {
          kind: "build",
          context: AbsolutePath.make(context),
          args: { FLAVOR: "bookworm" },
        },
      }),
    ).not.toBe(
      await key({
        ...base,
        artifact: {
          kind: "build",
          context: AbsolutePath.make(context),
          args: { FLAVOR: "trixie" },
        },
      }),
    );
    expect(await key(base, provider({ id: "other" }))).not.toBe(await key(base));
    expect(await key(base, provider({ version: "2.0.0" }))).not.toBe(await key(base));
    expect(await key(base, provider({ platform: "darwin" }))).not.toBe(await key(base));
    expect(
      await key({
        ...base,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm", digest: "sha256:first" },
      }),
    ).not.toBe(
      await key({
        ...base,
        artifact: { kind: "ref", ref: "php:8.2-apache-bookworm", digest: "sha256:second" },
      }),
    );
  });

  test("hashes secret reference names in app-step keys without hashing resolved secret values", () => {
    const appKey = (input: ServicePlan) =>
      appBuildKeyForStep({ command: ["true"], service: input, stepId: "app" });
    const token = service({ environment: { TOKEN: "${secret:NPM_TOKEN}" } });
    const sameToken = service({ environment: { TOKEN: "${secret:NPM_TOKEN}" } });
    const otherToken = service({ environment: { TOKEN: "${secret:OTHER_TOKEN}" } });

    expect(appKey(sameToken)).toBe(appKey(token));
    expect(appKey(otherToken)).not.toBe(appKey(token));
  });

  test("retains CA digests in the image key without their host paths or proxy environment", async () => {
    const withInputs = (proxyKey: string, proxyValue: string, caDigest: string, caPath = "/host/a.pem") =>
      service({
        environment: { [proxyKey]: proxyValue, NODE_ENV: "production" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [
              {
                id: "lando.security:trust-store",
                phase: "build",
                command: ":",
                buildKeyInputs: { caDigests: [caDigest] },
                caFiles: [{ path: caPath, digest: caDigest, archiveName: `lando-${caDigest}.crt` }],
              },
            ],
          },
        },
      });

    const uppercase = await key(withInputs("HTTP_PROXY", "http://first.example", "digest-a"));
    const lowercase = await key(withInputs("http_proxy", "http://second.example", "digest-a"));
    const changedCa = await key(withInputs("http_proxy", "http://second.example", "digest-b"));
    const movedCa = await key(
      withInputs("http_proxy", "http://second.example", "digest-a", "/different/host/root/a.pem"),
    );

    expect(lowercase).toBe(uppercase);
    expect(changedCa).not.toBe(lowercase);
    expect(movedCa).toBe(lowercase);
  });

  test("hashes the realized build context instead of the host root", async () => {
    const first = await mkdtemp(join(tmpdir(), "lando-build-key-a-"));
    const second = await mkdtemp(join(tmpdir(), "lando-build-key-b-"));
    await writeFile(join(first, "Dockerfile"), "FROM alpine\n");
    await writeFile(join(second, "Dockerfile"), "FROM alpine\n");
    const base = service({
      artifact: { kind: "build", context: AbsolutePath.make(first), spec: PortablePath.make("Dockerfile") },
    });
    const sameContentOtherRoot = service({
      artifact: { kind: "build", context: AbsolutePath.make(second), spec: PortablePath.make("Dockerfile") },
    });

    expect(await key(sameContentOtherRoot)).toBe(await key(base));

    await writeFile(join(first, "Dockerfile"), "FROM busybox\n");

    expect(await key(base)).not.toBe(await key(sameContentOtherRoot));
  });

  test("changing only specInline changes the build key", async () => {
    // Given: two plans identical except artifact.specInline
    const context = await mkdtemp(join(tmpdir(), "lando-build-key-spec-inline-"));
    await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
    const baseArtifact = {
      kind: "build" as const,
      context: AbsolutePath.make(context),
      specInline: "FROM alpine\n",
    };
    const base = service({ artifact: baseArtifact });
    const changed = service({
      artifact: { ...baseArtifact, specInline: "FROM busybox\n" },
    });

    // When
    const baseKey = await key(base);
    const changedKey = await key(changed);

    // Then
    expect(changedKey).not.toBe(baseKey);
  });
});
