import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLIED_STATE_VERSION } from "@lando/container-runtime/applied-state";
import {
  installSupervisedExecFixture,
  supervisedExecFixtureOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { installNonCompensatingExecUmask } from "@lando/container-runtime/testing/exec-umask";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeLandoPaths } from "@lando/paths";
import {
  type DockerApiClient,
  type DockerHttpRequest,
  type DockerHttpResponse,
  makeRuntimeProvider,
  plugin,
} from "@lando/provider-docker";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect, Schema, Stream } from "effect";
import { appliedPlanPath } from "../src/applied-state.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("crossprocessapp");
const appRoot = AbsolutePath.make("/tmp/docker-crossprocess-app");
const webName = ServiceName.make("web");
const containerName = "lando-crossprocessapp--web";

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "cross-process.test",
  runtime: 4 as const,
};

const web: ServicePlan = {
  name: webName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "-e", "setInterval(() => {}, 1000)"],
  environment: {},
  mounts: [],
  endpoints: [{ kind: "internal", port: 31082, protocol: "http", name: "http" }],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const plan: AppPlan = {
  valueModel: 1,
  id: appId,
  name: "Cross Process App",
  slug: "crossprocessapp",
  root: appRoot,
  provider: providerId,
  services: { [web.name]: web },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const fileExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

const makeFakeApi = (daemonId = "persistent-daemon") => {
  const existing = new Set<string>();
  const running = new Set<string>();
  const images = new Set<string>();
  const labels = new Map<string, Readonly<Record<string, string>>>();
  const networks = new Map<
    string,
    {
      readonly Id: string;
      readonly Name: string;
      readonly Driver: string;
      readonly Labels: Readonly<Record<string, string>>;
    }
  >();
  const resolveContainer = (ref: string) =>
    [...existing].find((name) => name === ref || `id-${name}` === ref) ?? ref;
  const calls: DockerHttpRequest[] = [];

  const responseFor = ({ method, path, body }: DockerHttpRequest): DockerHttpResponse => {
    if (path === "/networks/create") {
      const created = Schema.decodeUnknownSync(
        Schema.Struct({
          Name: Schema.String,
          Driver: Schema.String,
          Labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        }),
      )(body);
      const network = {
        Id: `id-${created.Name}`,
        Name: created.Name,
        Driver: created.Driver,
        Labels: created.Labels ?? {},
      };
      networks.set(created.Name, network);
      return { status: 201, body: JSON.stringify({ Id: network.Id }) };
    }
    if (path.startsWith("/networks/") && (method === "GET" || method === "DELETE")) {
      const ref = decodeURIComponent(path.slice("/networks/".length));
      const network = [...networks.values()].find((entry) => entry.Name === ref || entry.Id === ref);
      if (network === undefined) return { status: 404, body: "" };
      if (method === "GET") return { status: 200, body: JSON.stringify(network) };
      networks.delete(network.Name);
      return { status: 204, body: "" };
    }
    if (method === "POST" && path.startsWith("/networks/") && path.endsWith("/connect")) {
      return { status: 200, body: "" };
    }
    if (path === "/volumes/create") return { status: 201, body: "" };
    if (method === "GET" && path.startsWith("/images/") && path.endsWith("/json")) {
      const ref = decodeURIComponent(path.slice("/images/".length, -"/json".length));
      return images.has(ref)
        ? { status: 200, body: '{"Id":"sha256:test"}' }
        : { status: 404, body: '{"message":"No such image"}' };
    }
    if (method === "POST" && path.startsWith("/images/create?")) {
      const params = new URLSearchParams(path.slice(path.indexOf("?") + 1));
      const fromImage = params.get("fromImage") ?? "";
      const tag = params.get("tag") ?? "";
      if (fromImage.length > 0) {
        images.add(fromImage);
        if (tag.length > 0) {
          images.add(`${fromImage}:${tag}`);
          images.add(`${fromImage}@${tag}`);
        }
      }
      return { status: 200, body: '{"status":"Pull complete"}\n' };
    }
    if (method === "GET" && path.startsWith("/containers/") && path.endsWith("/json")) {
      const name = resolveContainer(decodeURIComponent(path.slice("/containers/".length, -"/json".length)));
      if (!existing.has(name)) return { status: 404, body: "" };
      return {
        status: 200,
        body: JSON.stringify({
          Id: `id-${name}`,
          Config: { Labels: labels.get(name) },
          State: { Running: running.has(name), Status: running.has(name) ? "running" : "created" },
        }),
      };
    }
    if (method === "POST" && path.startsWith("/containers/create?")) {
      const created = new URL(`http://localhost${path}`).searchParams.get("name") ?? "";
      existing.add(created);
      labels.set(
        created,
        Schema.decodeUnknownSync(Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }))(body)
          .Labels,
      );
      return { status: 201, body: JSON.stringify({ Id: `id-${created}` }) };
    }
    if (method === "POST" && path.endsWith("/start") && path.startsWith("/containers/")) {
      const name = decodeURIComponent(path.slice("/containers/".length, -"/start".length));
      running.add(name);
      return { status: 204, body: "" };
    }
    if (method === "POST" && path.endsWith("/exec") && path.startsWith("/containers/")) {
      return { status: 201, body: JSON.stringify({ Id: "exec-1" }) };
    }
    if (method === "GET" && path === "/exec/exec-1/json") {
      return { status: 200, body: JSON.stringify({ ExitCode: 0 }) };
    }
    if (method === "POST" && path.endsWith("/stop") && path.startsWith("/containers/")) {
      const name = resolveContainer(decodeURIComponent(path.slice("/containers/".length, -"/stop".length)));
      running.delete(name);
      return existing.has(name) ? { status: 204, body: "" } : { status: 404, body: "" };
    }
    if (method === "DELETE" && path.startsWith("/containers/")) {
      const name = resolveContainer(
        decodeURIComponent(path.slice("/containers/".length).split("?")[0] ?? ""),
      );
      const deleted = existing.delete(name);
      labels.delete(name);
      running.delete(name);
      return { status: deleted ? 204 : 404, body: "" };
    }
    if (method === "GET" && path.startsWith("/containers/json?")) {
      return {
        status: 200,
        body: JSON.stringify(
          Array.from(existing).map((name) => ({
            Id: `${name}-id`,
            Names: [`/${name}`],
            State: running.has(name) ? "running" : "exited",
            Labels: labels.get(name) ?? { "dev.lando.app": "crossprocessapp" },
          })),
        ),
      };
    }
    return { status: 500, body: `unexpected ${method} ${path}` };
  };

  const api: DockerApiClient = {
    info: Effect.succeed({ ID: daemonId }),
    request: (input) => {
      calls.push(input);
      return Effect.succeed(responseFor(input));
    },
    stream: (input) => {
      calls.push(input);
      if (input.method === "POST" && input.path.startsWith("/images/create?")) {
        responseFor(input);
      }
      return Stream.empty;
    },
  };
  installNonCompensatingExecUmask(api);
  installSupervisedExecFixture(api);
  return { api, calls };
};

const withStateDir = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "docker-crossprocess-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const makeProvider = (stateDir: string, dockerApi: DockerApiClient) =>
  Effect.runPromise(
    makeRuntimeProvider({
      platform: "linux",
      env: {},
      dockerApi,
      ...supervisedExecFixtureOptions(dockerApi),
      appliedPlanState: makePluginStateStore(
        makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
        AbsolutePath.make(stateDir),
        ownerOnlyFileAccess,
      ),
      appliedPlanStateDir: stateDir,
      sanitizeAppliedPlan: (applied) => applied,
    }),
  );

const applyPlan = async (stateDir: string, dockerApi: DockerApiClient) => {
  const provider = await makeProvider(stateDir, dockerApi);
  await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
};

const isUnavailableExec = (error: unknown): boolean => {
  if (!(error instanceof ProviderUnavailableError)) return false;
  return error.message.includes("does not implement exec");
};

describe("provider-docker cross-process state", () => {
  test("an unusable context cannot report clean while this installation has recorded resources", async () => {
    await withStateDir(async (dataRoot) => {
      const stateDir = makeLandoPaths({ userDataRoot: dataRoot }).pluginStateDir(plugin.name);
      const provider = await makeProvider(stateDir, makeFakeApi().api);
      await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
      const purge = plugin.runtimeProviders?.get(providerId)?.purge;
      if (!purge) throw new Error("Missing Docker purge hook");
      const attempt = () =>
        purge({
          platform: "linux",
          dataRoot,
          buildStore: "test",
          env: { DOCKER_HOST: "tcp://127.0.0.1:2376", DOCKER_TLS_VERIFY: "1" },
        });
      const listed = await Effect.runPromise(attempt());
      if (listed?.kind !== "skipped") throw new Error("Expected the unusable context to be skipped");
      expect(listed.unverifiedClaims?.map((claim) => claim.endpoint)).toContain(
        "unix:///var/run/docker.sock",
      );
      const blocked = await Effect.runPromise(listed.sweep?.() ?? Effect.die("no sweep"));
      expect(blocked.retained.join(" ")).toContain("unix:///var/run/docker.sock");
      expect(blocked.retained.join(" ")).toContain("--forget-engine");
      await Effect.runPromise(provider.bringDown({ app: plan.id }, { containers: "remove", volumes: false }));
      expect(await fileExists(appliedPlanPath(stateDir, plan.id))).toBe(false);
      // Forgetting the engine's records completes the same purge without contacting it.
      const waiver = await Effect.runPromise(
        purge({
          platform: "linux",
          dataRoot,
          buildStore: "test",
          env: { DOCKER_HOST: "tcp://127.0.0.1:2376", DOCKER_TLS_VERIFY: "1" },
          forgetEngines: [(listed.unverifiedClaims ?? [])[0]?.id ?? ""],
        }),
      );
      if (waiver === undefined) throw new Error("Expected the waiver to be accepted");
      const forgotten = await Effect.runPromise(waiver.sweep?.() ?? Effect.die("no sweep"));
      expect(forgotten.retained).toEqual([]);
      expect(forgotten.forgotten?.map((entry) => entry.endpoint)).toEqual(["unix:///var/run/docker.sock"]);
      expect(forgotten.forgotten?.[0]?.resources).toEqual([
        "lando-crossprocessapp--web",
        "lando-crossprocessapp",
      ]);
    });
  });

  test("apply with appliedPlanState writes the current applied-state envelope", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakeApi();
      await applyPlan(stateDir, fake.api);

      const path = appliedPlanPath(stateDir, plan.id);
      expect(await fileExists(path)).toBe(true);
      const raw = JSON.parse(await readFile(path, "utf8"));
      expect(raw.version).toBe(APPLIED_STATE_VERSION);
      expect(raw.data.engineIdentity).toMatchObject({
        endpoint: "unix:///var/run/docker.sock",
        fingerprint: expect.any(String),
      });
      const replacement = await makeProvider(stateDir, makeFakeApi("replacement").api);
      await Effect.runPromise(Effect.scoped(replacement.apply(plan, { reconcile: true })));
      expect(replacement.engineIdentity?.fingerprint).not.toBe(raw.data.engineIdentity.fingerprint);
      expect(JSON.parse(await readFile(path, "utf8")).data.engineIdentity).toEqual(
        replacement.engineIdentity,
      );
    });
  });

  test("a fresh provider can exec without a plan after reload", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakeApi();
      await applyPlan(stateDir, fake.api);
      const execCalls = () =>
        fake.calls.filter(
          (call) => call.method === "POST" && call.path === `/containers/${containerName}/exec`,
        );
      const execCallsBefore = execCalls().length;

      const providerB = await makeProvider(stateDir, fake.api);
      const result = await Effect.runPromiseExit(
        providerB.exec({ app: plan.id, service: web.name }, { command: ["true"] }),
      );

      if (result._tag === "Failure") {
        expect(isUnavailableExec(result.cause)).toBe(false);
      }
      expect(result._tag).toBe("Success");
      expect(execCalls().length).toBeGreaterThan(execCallsBefore);
    });
  });

  test("a fresh provider can inspect without a plan after reload", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakeApi();
      await applyPlan(stateDir, fake.api);

      const providerB = await makeProvider(stateDir, fake.api);
      const snapshot = await Effect.runPromise(providerB.inspect({ app: plan.id, service: web.name }));

      expect(snapshot.app).toBe(plan.id);
      expect(snapshot.service).toBe(web.name);
      expect(snapshot.status).toBe("running");
    });
  });

  test("destroy without a plan removes the persisted applied-plan file", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakeApi();
      await applyPlan(stateDir, fake.api);
      const path = appliedPlanPath(stateDir, plan.id);
      expect(await fileExists(path)).toBe(true);

      const providerB = await makeProvider(stateDir, fake.api);
      await Effect.runPromise(
        providerB.bringDown({ app: plan.id }, { containers: "remove", volumes: false }),
      );

      expect(await fileExists(path)).toBe(false);
    });
  });

  test("stop-style destroy keeps the persisted applied-plan file", async () => {
    await withStateDir(async (stateDir) => {
      const fake = makeFakeApi();
      await applyPlan(stateDir, fake.api);
      const path = appliedPlanPath(stateDir, plan.id);
      expect(await fileExists(path)).toBe(true);

      const providerB = await makeProvider(stateDir, fake.api);
      await Effect.runPromise(
        providerB.bringDown({ app: plan.id }, { containers: "remove", volumes: false, removeState: false }),
      );

      expect(await fileExists(path)).toBe(true);
    });
  });
});
