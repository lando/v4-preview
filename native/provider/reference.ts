// Invoked by reference.sh in a disposable source tree. Both clients receive
// the same responses over separate local Unix sockets, with no Docker daemon.
import assert from "node:assert/strict";
import { AppId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { engineInfoArchitecture, engineInfoRootless } from "../../container-runtime/src/capabilities.ts";
import { makeSocketDockerApiClient } from "../../container-runtime/src/docker/api-client.ts";
import { makePodmanApiClient } from "../../container-runtime/src/podman/api-client.ts";
import { discoverLabeledContainers, observeUnplannedContainer } from "../../container-runtime/src/podman/discover.ts";

const app = 'demo +é/"';
const labels = { "dev.lando.app": app, "dev.lando.service": "web", "dev.lando.parked": "true" };
const rows = [
  { Id: "c1", State: " Running ", Names: ["/demo"], Labels: labels },
  { Id: "c2", State: "stopped", Labels: { ...labels, "dev.lando.app-root": "/synthetic" } },
  { Id: "c3", State: "initialized", Labels: { ...labels, "dev.lando.provider": "podman" } },
  { Id: "other", Labels: { ...labels, "dev.lando.app": "other" } },
  { Id: "unlabeled" },
];
type Reply = { status: number; body: string; headers?: Record<string, string> };
const success = { status: 200, body: JSON.stringify(rows) };
const info = { status: 200, body: JSON.stringify({ ServerVersion: "28.1.0" }) };
const old = "client version 1.43 is too old";
const minimum = (v: string) => ({ status: 400, body: old + ". Minimum supported API version is " + v });
const id = "0123456789abcdef".repeat(4);
const ok = (value: unknown): Reply => ({ status: 200, body: JSON.stringify(value) });
const listed = ok([...rows, { Id: id, State: "paused", Labels: labels }]);
const inspection = (State: unknown) => ok({ Id: id, Config: { Labels: labels, Env: ["PRIVATE"] }, State });
const healthy = inspection({ Running: true, Health: { Status: " Healthy ", Log: [{ Output: "PRIVATE" }] } });
const podmanInfo = ok({
  host: { arch: "arm64", security: { rootless: false } },
  version: { Version: "6.0.1" },
  Architecture: "amd64",
  SecurityOptions: ["name=rootless"],
});

type Scenario = {
  name: string;
  replies: Reply[];
  backend?: "docker" | "lando" | "podman";
  op?: "info" | "inspect" | "capabilities";
  filter?: string;
  error?: string;
};
const cases: Scenario[] = [
  { name: "unfiltered discovery", replies: [success] },
  { name: "encoded filter + scope", replies: [success], filter: app },
  { name: "info negotiation", op: "info", replies: [minimum("1.44"), info] },
  { name: "discovery retry", replies: [minimum("v1.44"), success], filter: app },
  { name: "second minimum phrase", replies: [
    minimum("unknown. Minimum supported API version is 1.44"), success,
  ] },
  { name: "escaped whitespace", replies: [
    { status: 400, body: JSON.stringify({ message: "Minimum supported API version is\t1.44" }) }, success,
  ] },
  { name: "unrelated client version text", replies: [
    { status: 400, body: "client version is fine but a dependency is too old", headers: { "Min-API-Version": "1.44" } },
  ], error: "ProviderUnavailableError" },
  { name: "range in JSON", replies: [
    { status: 400, body: JSON.stringify({ message: old, MinAPIVersion: "1.44", ApiVersion: "1.51" }) },
    success,
  ] },
  { name: "headers override message", replies: [
    { ...minimum("1.45"), headers: { "Min-API-Version": "1.44", "API-Version": "1.46" } }, success,
  ] },
  { name: "incompatible minimum", replies: [minimum("1.45")], error: "ProviderUnavailableError" },
  { name: "one retry only", replies: [minimum("1.44"), minimum("1.44")], error: "ProviderUnavailableError" },
  { name: "unrelated 400", replies: [{ status: 400, body: "bad filter" }], error: "ProviderUnavailableError" },
  { name: "no minimum supplied", replies: [{ status: 400, body: old }], error: "ProviderUnavailableError" },
  { name: "non-400 rejection", replies: [{ ...minimum("1.44"), status: 500 }], error: "ProviderUnavailableError" },
  { name: "contradictory range", replies: [
    { ...minimum("1.44"), headers: { "Api-Version": "1.43" } },
  ], error: "ProviderUnavailableError" },
  { name: "malformed info", op: "info", replies: [{ status: 200, body: "{" }], error: "ProviderCapabilityError" },
  { name: "malformed list", replies: [{ status: 200, body: "[" }], error: "ProviderInternalError" },
  { name: "invalid schema", replies: [{ status: 200, body: '[{"Id":3}]' }], error: "ProviderInternalError" },
  {
    name: "rootless Docker capabilities",
    op: "capabilities",
    replies: [ok({ ServerVersion: "28.1.0", Architecture: "x86_64", SecurityOptions: [0, "name=rootless"] })],
  },
  { name: "Docker security options empty", op: "capabilities", replies: [ok({ SecurityOptions: [] })] },
  { name: "no evidence in info", op: "capabilities", replies: [ok({})] },
  { name: "Podman native precedence", backend: "podman", op: "capabilities", replies: [podmanInfo] },
  { name: "Lando native precedence", backend: "lando", op: "capabilities", replies: [podmanInfo] },
  { name: "healthy parked service", op: "inspect", replies: [listed, healthy] },
  {
    name: "Podman exit details",
    backend: "podman",
    op: "inspect",
    replies: [listed, inspection({ Status: "stopped", ExitCode: 137, OOMKilled: true })],
  },
  {
    name: "unknown inspection keeps list state",
    op: "inspect",
    replies: [listed, inspection({ Status: "other", Running: true })],
  },
  {
    name: "inspection reuses negotiated prefix",
    op: "inspect",
    replies: [minimum("1.44"), listed, healthy],
  },
];

async function reference(path: string, providerId: string, operation: string, filter?: string) {
  const ctx = { providerId, remediation: "Check fixture.", env: {} };
  const api = providerId === "docker" ? makeSocketDockerApiClient(path, ctx, { env: {} }) : makePodmanApiClient(path, ctx);
  const run = Effect.gen(function* () {
    if (operation === "info") {
      const data = yield* api.info;
      assert(data && typeof data === "object" && "ServerVersion" in data);
      return { providerId: "docker", version: data.ServerVersion };
    }
    if (operation === "capabilities") {
      const data = yield* api.info;
      assert(data && typeof data === "object");
      const version = "version" in data ? data.version : undefined;
      const nativeVersion = version && typeof version === "object" && "Version" in version ? version.Version : undefined;
      const engineVersion = "ServerVersion" in data ? data.ServerVersion : nativeVersion;
      return {
        providerId,
        architecture: engineInfoArchitecture(data),
        engineVersion,
        rootless: engineInfoRootless(data),
      };
    }
    const scope = filter === undefined ? undefined : AppId.make(filter);
    const services = yield* discoverLabeledContainers(api, ctx, scope);
    if (operation === "inspect") {
      const row = services.find((s) => s.app === scope && s.containerId === id);
      assert(row);
      const observed = yield* observeUnplannedContainer(api, ctx, { ...row, containerId: id });
      const { providerId, app, service, containerId, status, parked, health, exitCode, oomKilled } = observed;
      return { providerId, app, service, containerId, status, parked, health, exitCode, oomKilled };
    }
    // Match the runtime's local scope filter and the probe's label suppression.
    return services.filter((s) => scope === undefined || scope === s.app).map((s) => ({ ...s, labels: {} }));
  });
  return Effect.runPromise(Effect.catch(run, (failure) => Effect.succeed({ _tag: failure._tag })));
}

const probe = Bun.argv[2];
assert(probe);
for (const [index, scenario] of cases.entries()) {
  const { name, backend = "docker", op = "list", replies, error } = scenario;
  const filter = op === "inspect" ? app : scenario.filter;
  const requests: string[][] = [[], []];
  let expected: unknown;
  for (const [client, trace] of requests.entries()) {
    const path = `${process.cwd()}/${index}-${client}.sock`;
    const server = Bun.serve({
      unix: path,
      fetch(request) {
        const url = new URL(request.url);
        const reply = replies[trace.length];
        trace.push(request.method + " " + url.pathname + url.search);
        if (!reply) return new Response("unexpected request", { status: 500 });
        return new Response(reply.body, { status: reply.status, headers: { Connection: "close", ...reply.headers } });
      },
    });
    try {
      if (client === 0) {
        expected = await reference(path, backend, op, filter);
        if (error) assert.deepEqual(expected, { _tag: error }, name);
      } else {
        const args = [probe, backend, path, op];
        if (filter !== undefined) args.push(filter);
        if (op === "inspect") args.push(id);
        const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: {} });
        const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
        assert.equal(code, error ? 1 : 0, name + " " + err);
        assert.equal(error ? out : err, "", name);
        if (error) assert.deepEqual({ _tag: JSON.parse(err)._tag }, expected, name);
        else assert.equal(out, JSON.stringify(expected) + "\n", name);
      }
    } finally {
      await server.stop(true);
    }
  }
  assert.equal(requests[0].length, replies.length, name);
  if (op === "inspect" && replies[0]?.status === 400) {
    assert.equal(requests[0].at(-1), `GET /v1.44/containers/${id}/json`, name);
  }
  assert.deepEqual(requests[1], requests[0], name);
  console.log("PASS", name);
}
