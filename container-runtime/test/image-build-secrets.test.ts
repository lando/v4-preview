import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainerBuildHttpRequest, buildContainerArtifact } from "@lando/container-runtime/image-build";
import { AbsolutePath, type BuildSecretPlan, type ServicePlan } from "@lando/sdk/schema";
import type { ResolvedBuildSecret } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Redacted } from "effect";

const VALUE = "build-secret-canary-value";
const planned: BuildSecretPlan = {
  name: "npm_token",
  id: "npm",
  uid: 1000,
  gid: 0,
  mode: 0o400,
  source: { kind: "value", value: { _tag: "SecretRef", reference: "NPM_TOKEN" } },
};
const resolved = (value = VALUE): ResolvedBuildSecret => ({
  id: "npm",
  uid: 1000,
  gid: 0,
  mode: 0o400,
  content: Redacted.make(new TextEncoder().encode(value)),
});
const MOUNT = "--mount=type=secret,id=npm,target=/run/secrets/npm,mode=0400,uid=1000,gid=0,required=true";

interface SentBuild {
  readonly query: URLSearchParams;
  readonly files: ReadonlyMap<string, string>;
}

const filesIn = async (request: ContainerBuildHttpRequest) => {
  const chunks: Uint8Array[] = [];
  if (request.stdin !== undefined) for await (const chunk of request.stdin) chunks.push(chunk);
  const files = await new Bun.Archive(Buffer.concat(chunks)).files();
  return new Map(
    await Promise.all([...files].map(async ([name, file]) => [name, await file.text()] as const)),
  );
};

const engine = (failure?: string) => {
  const requests: ContainerBuildHttpRequest[] = [];
  return {
    request: (entry: ContainerBuildHttpRequest) => {
      if (entry.method === "POST") requests.push(entry);
      return Effect.succeed({
        status: 200,
        body: JSON.stringify(
          entry.method === "GET"
            ? { Config: {} }
            : { aux: { ID: "sha256:base" }, ...(failure === undefined ? {} : { error: failure }) },
        ),
      });
    },
    builds: (): Promise<readonly SentBuild[]> =>
      Promise.all(
        requests.map(async (entry) => ({
          query: new URL(entry.path, "http://engine").searchParams,
          files: await filesIn(entry),
        })),
      ),
    count: () => requests.length,
  };
};

const build = (input: {
  readonly api: ReturnType<typeof engine>;
  readonly artifact?: ServicePlan["artifact"];
  readonly steps?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly plan?: ReadonlyArray<BuildSecretPlan>;
  readonly secrets?: ReadonlyArray<ResolvedBuildSecret>;
  readonly supported?: boolean;
}) => {
  const service = makeServicePlanFixture({
    artifact: input.artifact ?? { kind: "ref", ref: "alpine:3.22" },
    buildSecrets: input.plan ?? [planned],
    extensions: { "@lando/core/service-features": { buildSteps: input.steps ?? [] } },
  });
  return buildContainerArtifact(
    {
      app: makeAppPlanFixture({}).id,
      service: service.name,
      buildKey: "key",
      labels: {},
      ref: "lando-build-web",
      plan: makeAppPlanFixture({ services: { [service.name]: service } }),
      secrets: input.secrets ?? [resolved()],
    },
    {
      providerId: "podman",
      api: { request: input.api.request },
      sourceEnv: {},
      buildSecrets: input.supported ?? true,
    },
  );
};

const authored = (command: unknown) => ({ id: "authored-artifact:1", phase: "build", command });

/** The value each `secrets` query entry names in the uploaded context, by id. */
const delivered = ({ query, files }: SentBuild) =>
  (JSON.parse(query.get("secrets") ?? "[]") as string[]).map((entry) => {
    const [, id, name] = /^id=([^,]+),src=([^,/]+)$/u.exec(entry) ?? [];
    return [id, files.get(name ?? "")];
  });

describe("build secrets", () => {
  test("reach authored steps in both command forms, and no other step", async () => {
    const api = engine();
    await Effect.runPromise(
      build({
        api,
        steps: [
          { id: "lando.packages", phase: "build", command: "install-packages" },
          { phase: "build", command: "echo authored-artifact:1" },
          authored("npm ci"),
          authored(["sh", "-c", "npm ci"]),
        ],
      }),
    );
    const [sent] = await api.builds();
    if (sent === undefined) throw new Error("no build was sent");
    expect(sent.files.get("Dockerfile")?.split("\n").slice(1, 5)).toEqual([
      "RUN install-packages",
      "RUN echo authored-artifact:1",
      `RUN ${MOUNT} npm ci`,
      `RUN ${MOUNT} ["sh","-c","npm ci"]`,
    ]);
    expect(delivered(sent)).toEqual([["npm", VALUE]]);
    expect(decodeURIComponent([...sent.query.values()].join())).not.toContain(VALUE);
  });

  test("reach a Dockerfile build and the authored steps after it under separate names", async () => {
    const context = await mkdtemp(join(tmpdir(), "lando-build-secrets-"));
    try {
      await writeFile(join(context, "Dockerfile"), "FROM alpine\n");
      const api = engine();
      await Effect.runPromise(
        build({
          api,
          artifact: { kind: "build", context: AbsolutePath.make(context) },
          steps: [authored("npm ci")],
        }),
      );
      const builds = await api.builds();
      expect(builds.map(delivered)).toEqual([[["npm", VALUE]], [["npm", VALUE]]]);
      expect(builds[0]?.files.get("Dockerfile")).toBe("FROM alpine\n");
      expect(new Set(builds.map(({ query }) => query.get("secrets"))).size).toBe(2);
      // The engine's layer cache does not see secret content.
      expect(builds.map(({ query }) => query.get("nocache"))).toEqual(["true", "true"]);
    } finally {
      await rm(context, { recursive: true, force: true });
    }
  });

  test("are left out of a request whose steps are all Lando's", async () => {
    const api = engine();
    await Effect.runPromise(build({ api, steps: [{ id: "lando.x", phase: "build", command: "true" }] }));
    const [sent] = await api.builds();
    expect([sent?.query.has("secrets"), sent?.query.has("nocache")]).toEqual([false, false]);
    expect([...(sent?.files.values() ?? [])].join()).not.toContain(VALUE);
  });

  test("a service without any sends the same request as before", async () => {
    const api = engine();
    await Effect.runPromise(build({ api, plan: [], secrets: [], steps: [authored("true")] }));
    const [sent] = await api.builds();
    expect([...(sent?.query.keys() ?? [])]).toEqual(["t", "labels", "dockerfile", "forcerm"]);
    expect([...(sent?.files.keys() ?? [])]).toEqual(["Dockerfile"]);
  });

  test.each([
    ["a long value", VALUE, `RUN failed: x${VALUE}x`],
    ["a short value from a host file", "hunter2", "RUN failed: hunter2 rejected"],
  ])("mask %s in the build's error", async (_label, value, output) => {
    const exit = await Effect.runPromiseExit(
      build({
        api: engine(output),
        steps: [authored("npm ci")],
        plan: [{ ...planned, source: { kind: "environment", variable: "NPM_TOKEN" } }],
        secrets: [resolved(value)],
      }),
    );
    if (exit._tag !== "Failure") throw new Error("the build succeeded");
    expect(Cause.pretty(exit.cause)).toContain("[redacted]");
    expect(JSON.stringify(exit.cause)).not.toContain(value);
  });

  test.each([
    ["an engine that would leave them in the context", { supported: false }],
    ["a planned secret nobody resolved", { secrets: [] }],
  ])("refuse %s before anything is sent", async (_label, override) => {
    const api = engine();
    const error = await Effect.runPromise(
      Effect.flip(build({ api, steps: [authored("npm ci")], ...override })),
    );
    expect(error._tag).toBe("ProviderInternalError");
    expect(api.count()).toBe(0);
  });
});
