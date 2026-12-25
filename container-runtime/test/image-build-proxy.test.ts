import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { type ContainerBuildHttpRequest, buildContainerArtifact } from "@lando/container-runtime/image-build";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit } from "effect";
import { ContainerTransportError } from "../src/transport-error.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("proxy-build-app");
const serviceName = ServiceName.make("web");
const PROXY = "http://user:p%40ss-word@proxy.example.test:8080";

const requestFor = (artifact: NonNullable<ServicePlan["artifact"]>) => ({
  app: appId,
  service: serviceName,
  plan: makeAppPlanFixture({
    id: appId,
    provider: providerId,
    services: {
      [serviceName]: makeServicePlanFixture({
        name: serviceName,
        type: "node",
        provider: providerId,
        artifact,
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [
              {
                phase: "build",
                command: "install-cas",
                laterStepEnvironment: { NODE_EXTRA_CA_CERTS: "/ca.pem" },
              },
              { phase: "build", command: "npm install -g tool" },
            ],
          },
        },
      }),
    },
  }),
  buildKey: "proxy",
  labels: { "dev.lando.test": "proxy" },
  ref: "lando-build-docker-web-proxy",
  proxy: { http: PROXY, https: PROXY, noProxy: ["localhost"] },
});

interface Build {
  readonly parameters: readonly string[];
  readonly args: unknown;
  readonly labels: string | null;
  readonly context: string;
}

const dispatch = async (
  request: ReturnType<typeof requestFor>,
  docker?: { readonly firstAnswer: string },
): Promise<readonly Build[]> => {
  const builds: Build[] = [];
  await Effect.runPromise(
    buildContainerArtifact(request, {
      providerId,
      sourceEnv: {},
      ...(docker === undefined ? {} : { engine: "docker" as const }),
      api: {
        request: (http: ContainerBuildHttpRequest) =>
          Effect.promise(async () => {
            if (http.method === "GET")
              return {
                status: 200,
                body: '{"Id":"sha256:base","Os":"linux","Architecture":"amd64","Config":{}}',
              };
            if (!http.path.startsWith("/build?")) return { status: 200, body: "[]" };
            const chunks: Uint8Array[] = [];
            for await (const chunk of http.stdin ?? []) chunks.push(chunk);
            const query = new URLSearchParams(http.path.split("?")[1]);
            builds.push({
              parameters: [...query.keys()].sort(),
              args: JSON.parse(query.get("buildargs") ?? "null"),
              labels: query.get("labels"),
              context: Buffer.concat(chunks).toString("utf8"),
            });
            if (docker !== undefined && builds.length === 1) return { status: 200, body: docker.firstAnswer };
            return { status: 200, body: '{"aux":{"ID":"sha256:base"}}' };
          }),
      },
    }),
  );
  return builds;
};

const BOTH_CASES = {
  HTTP_PROXY: PROXY,
  http_proxy: PROXY,
  HTTPS_PROXY: PROXY,
  https_proxy: PROXY,
  NO_PROXY: "localhost",
  no_proxy: "localhost",
};

test("passes the proxy to Lando's own build only as build args", async () => {
  const builds = await dispatch(requestFor({ kind: "ref", ref: "debian:12" }));

  expect(builds.map(({ args }) => args)).toEqual([BOTH_CASES]);
  for (const { context, labels, parameters } of builds) {
    // `httpproxy` would also hand the build every proxy variable of the engine's own environment.
    expect(parameters).toEqual(["buildargs", "dockerfile", "forcerm", "labels", "t"]);
    expect(context).not.toContain("proxy.example.test");
    expect(labels).not.toContain("proxy.example.test");
  }
});

test("passes the proxy to an authored build and keeps the author's proxy arg for both builds", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-image-proxy-"));
  try {
    await writeFile(join(root, "Dockerfile"), "FROM alpine\n");
    const artifact = {
      kind: "build" as const,
      context: AbsolutePath.make(root),
      spec: PortablePath.make("Dockerfile"),
      args: { NODE_VERSION: "22", https_proxy: "http://mine.example.test:1" },
    };

    const builds = await dispatch(requestFor(artifact));

    const { HTTPS_PROXY: _, ...shared } = { ...BOTH_CASES, https_proxy: "http://mine.example.test:1" };
    expect(builds.map(({ args }) => args)).toEqual([{ ...shared, NODE_VERSION: "22" }, shared]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps the proxy when Docker builds again with an older Dockerfile frontend", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-image-proxy-"));
  try {
    await writeFile(join(root, "Dockerfile"), "# syntax=docker/dockerfile:1\nFROM scratch\n");
    const artifact = {
      kind: "build" as const,
      context: AbsolutePath.make(root),
      spec: PortablePath.make("Dockerfile"),
    };

    const builds = await dispatch(requestFor(artifact), {
      firstAnswer: '{"error":"Get \\"http://build-context-abc123\\": context not found"}',
    });

    expect(builds.map(({ args }) => args)).toEqual([
      BOTH_CASES,
      { ...BOTH_CASES, BUILDKIT_SYNTAX: "docker/dockerfile:1.10" },
      BOTH_CASES,
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("gives later build steps a step's environment without saving it in the image", async () => {
  const [build] = await dispatch(requestFor({ kind: "ref", ref: "debian:12" }));

  const lines = build?.context.split("\n") ?? [];
  const at = (line: string) => lines.findIndex((candidate) => candidate.endsWith(line));
  expect(at("ARG NODE_EXTRA_CA_CERTS=/ca.pem")).toBeGreaterThan(at("RUN install-cas"));
  expect(at("ARG NODE_EXTRA_CA_CERTS=/ca.pem")).toBeLessThan(at("RUN npm install -g tool"));
  expect(lines.some((line) => line.startsWith("ENV "))).toBe(false);
});

test("keeps the proxy password out of a failed build request's whole error", async () => {
  const exit = await Effect.runPromiseExit(
    buildContainerArtifact(requestFor({ kind: "ref", ref: "debian:12" }), {
      providerId,
      sourceEnv: {},
      api: {
        request: ({ method, path }) => {
          const details = { method, path };
          return Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation: "buildArtifact",
              message: `request ${path} failed for ${PROXY}`,
              details,
              remediation: "test",
              cause: new ContainerTransportError({
                kind: "write",
                operation: "build",
                message: "Failed to write.",
                details,
              }),
            }),
          );
        },
      },
    }),
  );

  if (!Exit.isFailure(exit)) throw new Error("expected the build to fail");
  const report = `${inspect(Cause.squash(exit.cause), { depth: 10 })}`;
  expect(report).toContain("Failed to write.");
  expect(report).not.toMatch(/p%40ss-word|p%2540ss-word|p@ss-word/u);
});
