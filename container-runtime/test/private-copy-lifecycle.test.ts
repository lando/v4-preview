import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  privateMountsContainerDir,
  privateMountsDir,
  privateMountsOwnerDir,
  privateMountsProviderDir,
} from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  planAppIdentity,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Exit, Scope } from "effect";
import { serviceContainerName } from "../src/container-name.ts";
import { dockerLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpRequest, EngineHttpResponse, PodmanApiClient } from "../src/engine-api.ts";
import { prepareEphemeralServiceRun } from "../src/podman/bring-up.ts";
import { retainProviderPrivateCopies } from "../src/private-copy-retirement.ts";
import { fixtureHelperOptions } from "./support/exec-supervision.ts";
import { bringUp } from "./support/service-creation.ts";

const providerId = ProviderId.make("podman");
const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;

interface CreateBody {
  readonly Labels?: Record<string, string>;
  readonly HostConfig?: {
    readonly Mounts?: readonly { readonly Source?: string; readonly Target: string }[];
    readonly SecurityOpt?: readonly string[];
  };
}

const makeFakeApi = (
  options: {
    readonly failCreate?: boolean;
    readonly onCreate?: (body: CreateBody | undefined) => void;
    readonly onStart?: () => void;
  } = {},
) => {
  const containers = new Map<
    string,
    {
      readonly id: string;
      readonly labels: Record<string, string>;
      readonly mounts: readonly unknown[];
      running: boolean;
    }
  >();
  let nextId = 1;
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request: EngineHttpRequest) =>
      Effect.sync((): EngineHttpResponse => {
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        if (request.method === "GET" && /^\/(libpod\/)?networks\//u.test(request.path)) {
          return { status: 404, body: "{}" };
        }
        if (request.method === "POST" && /^\/(libpod\/)?networks\/create$/u.test(request.path)) {
          return { status: 201, body: "{}" };
        }
        if (request.method === "GET" && /^\/images\/.+\/json$/u.test(request.path)) {
          return { status: 200, body: JSON.stringify({ Config: { User: "root" } }) };
        }
        const containerMatch = request.path.match(/^\/containers\/([^/?]+)(?:\/([^?]+))?/u);
        const name = containerMatch === null ? "" : decodeURIComponent(containerMatch[1] ?? "");
        const action = containerMatch?.[2];
        if (request.method === "GET" && action === "json") {
          const entry = containers.get(name) ?? [...containers.values()].find((c) => c.id === name);
          return entry === undefined
            ? { status: 404, body: "{}" }
            : {
                status: 200,
                body: JSON.stringify({
                  Id: entry.id,
                  Config: { Labels: entry.labels, Env: [] },
                  State: { Running: entry.running },
                  Mounts: entry.mounts,
                }),
              };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          if (options.failCreate) return { status: 500, body: JSON.stringify({ message: "create failed" }) };
          const createdName = new URL(`http://localhost${request.path}`).searchParams.get("name") ?? "";
          const body = request.body as CreateBody | undefined;
          options.onCreate?.(body);
          const mounts = (body?.HostConfig?.Mounts ?? []).map(({ Source, Target }) => ({
            Type: "bind",
            Source,
            Destination: Target,
          }));
          const id = `cid-${nextId++}`;
          containers.set(createdName, { id, labels: body?.Labels ?? {}, mounts, running: false });
          return { status: 201, body: JSON.stringify({ Id: id }) };
        }
        if (request.method === "POST" && action === "start") {
          const entry = [...containers.values()].find((c) => c.id === name) ?? containers.get(name);
          if (entry !== undefined) entry.running = true;
          options.onStart?.();
          return { status: 204, body: "" };
        }
        if (request.method === "POST" && action === "stop") {
          const entry = [...containers.values()].find((c) => c.id === name) ?? containers.get(name);
          if (entry !== undefined) entry.running = false;
          return { status: 204, body: "" };
        }
        if (request.method === "DELETE" && containerMatch !== null) {
          for (const [key, value] of containers.entries()) {
            if (key === name || value.id === name) containers.delete(key);
          }
          return { status: 204, body: "" };
        }
        if (request.method === "PUT" && action === "archive") {
          return { status: 200, body: "" };
        }
        if (request.method === "POST" && request.path.endsWith("/connect")) {
          return { status: 200, body: "{}" };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
  };
  return api;
};

const PROFILE = '{"defaultAction":"SCMP_ACT_ERRNO","syscalls":[]}';

const serviceWith = (name: string, mounts: ServicePlan["mounts"]): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "web",
    provider: providerId,
    artifact: { kind: "ref", ref: "nginx:1.27-alpine" },
    mounts,
  });

const fileModeBind = (source: string): ServicePlan["mounts"][number] => ({
  type: "bind",
  source: AbsolutePath.make(source),
  target: PortablePath.make("/etc/custom.ini"),
  readOnly: true,
  realization: "passthrough",
  fileMode: 0o444,
});

const planFor = (id: string, root: string, services: ReadonlyArray<ServicePlan>): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make(id),
    name: id,
    slug: id,
    root: AbsolutePath.make(root),
    provider: providerId,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    primaryService: services[0]?.name,
  });

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-private-lifecycle-"));
  const userDataRoot = join(root, "data");
  const appRoot = join(root, "app");
  await mkdir(appRoot, { recursive: true });
  const configFile = join(appRoot, "custom.ini");
  await writeFile(configFile, "v1\n");
  return {
    root,
    userDataRoot,
    appRoot,
    configFile,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
};

describe("private copy bringUp and ephemeral lifecycle", () => {
  test("editing a config file then starting again leaves exactly one copy for that service", async () => {
    await using f = await fixture();
    const api = makeFakeApi();
    const mount = fileModeBind(f.configFile);
    const plan = planFor("demo", f.appRoot, [serviceWith("web", [mount])]);
    const serviceDir = privateMountsContainerDir(
      f.userDataRoot,
      planAppIdentity(plan).ownerKey,
      "podman",
      serviceContainerName(plan, "web"),
    );

    await Effect.runPromise(bringUp(plan, { api, ctx, userDataRoot: f.userDataRoot }));
    const firstEntries = await readdir(serviceDir);
    expect(firstEntries).toHaveLength(1);

    await writeFile(f.configFile, "v2\n");
    await Effect.runPromise(bringUp(plan, { api, ctx, userDataRoot: f.userDataRoot }));
    const secondEntries = await readdir(serviceDir);
    expect(secondEntries).toHaveLength(1);
    expect(secondEntries[0]).not.toBe(firstEntries[0]);
    expect(await Bun.file(join(serviceDir, secondEntries[0] ?? "")).text()).toBe("v2\n");
  });

  test("a failed apply keeps the old copy instead of pruning it", async () => {
    await using f = await fixture();
    const mount = fileModeBind(f.configFile);
    const plan = planFor("demo", f.appRoot, [serviceWith("web", [mount])]);
    const serviceDir = privateMountsContainerDir(
      f.userDataRoot,
      planAppIdentity(plan).ownerKey,
      "podman",
      serviceContainerName(plan, "web"),
    );

    await Effect.runPromise(bringUp(plan, { api: makeFakeApi(), ctx, userDataRoot: f.userDataRoot }));
    const [firstKey = ""] = await readdir(serviceDir);
    expect(firstKey).not.toBe("");

    await writeFile(f.configFile, "v2\n");
    const exit = await Effect.runPromiseExit(
      bringUp(plan, { api: makeFakeApi({ failCreate: true }), ctx, userDataRoot: f.userDataRoot }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const afterFailure = await readdir(serviceDir);
    expect(afterFailure).toContain(firstKey);
    expect(afterFailure).toHaveLength(2);
  });

  test("an apply cancelled while its service starts keeps the old copy", async () => {
    await using f = await fixture();
    const plan = planFor("demo", f.appRoot, [serviceWith("web", [fileModeBind(f.configFile)])]);
    const serviceDir = privateMountsContainerDir(
      f.userDataRoot,
      planAppIdentity(plan).ownerKey,
      "podman",
      serviceContainerName(plan, "web"),
    );
    const cancel = new AbortController();
    let cancelOnStart = false;
    const api = makeFakeApi({
      onStart: () => {
        if (cancelOnStart) cancel.abort();
      },
    });
    const apply = bringUp(plan, { api, ctx, userDataRoot: f.userDataRoot, signal: cancel.signal });

    await Effect.runPromise(apply);
    const [firstKey = ""] = await readdir(serviceDir);
    expect(firstKey).not.toBe("");

    await writeFile(f.configFile, "v2\n");
    cancelOnStart = true;
    await Effect.runPromiseExit(apply);
    expect(cancel.signal.aborted).toBe(true);
    expect(await readdir(serviceDir)).toContain(firstKey);
  });

  test("later activations preserve retained copies but still prune their own superseded copies", async () => {
    await using f = await fixture();
    const plan = planFor("demo", f.appRoot, [serviceWith("web", [fileModeBind(f.configFile)])]);
    const { ownerKey } = planAppIdentity(plan);
    const directory = privateMountsContainerDir(
      f.userDataRoot,
      ownerKey,
      "podman",
      serviceContainerName(plan, "web"),
    );
    const apply = () =>
      Effect.runPromise(bringUp(plan, { api: makeFakeApi(), ctx, userDataRoot: f.userDataRoot }));

    await apply();
    await retainProviderPrivateCopies({ userDataRoot: f.userDataRoot, ownerKey }, "podman");
    await writeFile(f.configFile, "v2\n");
    await apply();
    await writeFile(f.configFile, "v3\n");
    await apply();

    const copies = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => Bun.file(join(directory, entry.name)).text());
    expect((await Promise.all(copies)).sort()).toEqual(["v1\n", "v3\n"]);
  });

  test("an unselected sibling's older copy survives a selected-service apply", async () => {
    await using f = await fixture();
    const api = makeFakeApi();
    const mount = fileModeBind(f.configFile);
    const web = serviceWith("web", [mount]);
    const worker = serviceWith("worker", [mount]);
    const fullPlan = planFor("demo", f.appRoot, [web, worker]);
    const ownerKey = planAppIdentity(fullPlan).ownerKey;
    const webDir = privateMountsContainerDir(
      f.userDataRoot,
      ownerKey,
      "podman",
      serviceContainerName(fullPlan, "web"),
    );
    const workerDir = privateMountsContainerDir(
      f.userDataRoot,
      ownerKey,
      "podman",
      serviceContainerName(fullPlan, "worker"),
    );

    await Effect.runPromise(bringUp(fullPlan, { api, ctx, userDataRoot: f.userDataRoot }));
    const [workerV1 = ""] = await readdir(workerDir);

    await writeFile(f.configFile, "v2\n");
    const selectedWebPlan = planFor("demo", f.appRoot, [web]);
    await Effect.runPromise(
      bringUp(selectedWebPlan, { api, ctx, userDataRoot: f.userDataRoot, completionPlan: fullPlan }),
    );

    expect(await readdir(webDir)).toHaveLength(1);
    expect(await Bun.file(join(webDir, (await readdir(webDir))[0] ?? "")).text()).toBe("v2\n");
    expect(await readdir(workerDir)).toEqual([workerV1]);
    expect(await Bun.file(join(workerDir, workerV1)).text()).toBe("v1\n");
  });

  test("two apps with identical content own disjoint directories and do not affect each other", async () => {
    await using f = await fixture();
    const appBRoot = join(f.root, "app-b");
    await mkdir(appBRoot, { recursive: true });
    const inlineMount: ServicePlan["mounts"][number] = {
      type: "inline",
      target: PortablePath.make("/etc/php.ini"),
      content: "memory_limit = 512M\n",
      mode: 0o444,
      readOnly: true,
    };
    const planA = planFor("app-a", f.appRoot, [serviceWith("web", [inlineMount])]);
    const planB = planFor("app-b", appBRoot, [serviceWith("web", [inlineMount])]);
    const ownerA = privateMountsOwnerDir(f.userDataRoot, planAppIdentity(planA).ownerKey);
    const dirB = privateMountsContainerDir(
      f.userDataRoot,
      planAppIdentity(planB).ownerKey,
      "podman",
      serviceContainerName(planB, "web"),
    );

    await Effect.runPromise(bringUp(planA, { api: makeFakeApi(), ctx, userDataRoot: f.userDataRoot }));
    await Effect.runPromise(bringUp(planB, { api: makeFakeApi(), ctx, userDataRoot: f.userDataRoot }));

    await rm(ownerA, { recursive: true, force: true });
    const entriesB = await readdir(dirB);
    expect(entriesB).toHaveLength(1);
    expect(await Bun.file(join(dirB, entriesB[0] ?? "")).text()).toBe("memory_limit = 512M\n");
  });

  test("a renamed app keeps the copies its old containers still bind", async () => {
    await using f = await fixture();
    const api = makeFakeApi();
    const web = serviceWith("web", [fileModeBind(f.configFile)]);
    const before = planFor("demo", f.appRoot, [web]);
    const directory = (plan: AppPlan) =>
      privateMountsContainerDir(
        f.userDataRoot,
        planAppIdentity(plan).ownerKey,
        "podman",
        serviceContainerName(plan, "web"),
      );
    await Effect.runPromise(bringUp(before, { api, ctx, userDataRoot: f.userDataRoot }));
    const bound = await readdir(directory(before));
    expect(bound).toHaveLength(1);

    await writeFile(f.configFile, "v2\n");
    const renamed = planFor("renamed", f.appRoot, [web]);
    await Effect.runPromise(bringUp(renamed, { api, ctx, userDataRoot: f.userDataRoot }));
    expect(await readdir(directory(before))).toEqual(bound);
    expect(await readdir(directory(renamed))).toHaveLength(1);
  });

  test("a service that drops its only private file loses the copy on its next start", async () => {
    await using f = await fixture();
    const api = makeFakeApi();
    const plan = planFor("demo", f.appRoot, [
      serviceWith("web", [
        {
          type: "inline",
          target: PortablePath.make("/etc/web.ini"),
          content: "web = 1\n",
          mode: 0o444,
          readOnly: true,
        },
      ]),
    ]);
    const webDir = privateMountsContainerDir(
      f.userDataRoot,
      planAppIdentity(plan).ownerKey,
      "podman",
      serviceContainerName(plan, "web"),
    );
    await Effect.runPromise(bringUp(plan, { api, ctx, userDataRoot: f.userDataRoot }));
    expect(await readdir(webDir)).toHaveLength(1);

    const without = planFor("demo", f.appRoot, [serviceWith("web", [])]);
    // The failed attempt already removed the container that used the copy.
    const failed = await Effect.runPromiseExit(
      bringUp(without, { api: makeFakeApi({ failCreate: true }), ctx, userDataRoot: f.userDataRoot }),
    );
    expect(Exit.isFailure(failed)).toBe(true);
    expect(await readdir(webDir)).toHaveLength(1);
    await Effect.runPromise(bringUp(without, { api: makeFakeApi(), ctx, userDataRoot: f.userDataRoot }));
    expect(await readdir(webDir)).toEqual([]);
  });

  test("Podman reads a seccomp profile from a private copy, which goes when the service drops it", async () => {
    await using f = await fixture();
    const created: unknown[] = [];
    const api = makeFakeApi({ onCreate: (body) => created.push(body?.HostConfig?.SecurityOpt) });
    const apply = (web: ServicePlan) =>
      Effect.runPromise(
        bringUp(planFor("demo", f.appRoot, [web]), { api, ctx, userDataRoot: f.userDataRoot }),
      );
    const web = serviceWith("web", []);
    const profiled = {
      ...web,
      extensions: { compose: { security_opt: ["label=disable", `seccomp=${PROFILE}`] } },
    };
    const plan = planFor("demo", f.appRoot, [profiled]);
    const webDir = privateMountsContainerDir(
      f.userDataRoot,
      planAppIdentity(plan).ownerKey,
      "podman",
      serviceContainerName(plan, "web"),
    );

    await apply(profiled);
    const [copy = ""] = await readdir(webDir);
    expect(created).toEqual([["label=disable", `seccomp=${join(webDir, copy)}`]]);
    expect(await Bun.file(join(webDir, copy)).text()).toBe(PROFILE);

    await apply(web);
    expect(created.slice(1)).toEqual([undefined]);
    expect(await readdir(webDir)).toEqual([]);
  });

  test("Docker takes a seccomp profile as text, so nothing is copied", async () => {
    await using f = await fixture();
    const created: unknown[] = [];
    const api = makeFakeApi({ onCreate: (body) => created.push(body?.HostConfig?.SecurityOpt) });
    const web = {
      ...serviceWith("web", []),
      extensions: { compose: { security_opt: [`seccomp=${PROFILE}`] } },
    };
    await Effect.runPromise(
      bringUp(planFor("demo", f.appRoot, [web]), {
        api,
        ctx,
        dialect: dockerLifecycleDialect,
        userDataRoot: f.userDataRoot,
      }),
    );
    expect(created).toEqual([[`seccomp=${PROFILE}`]]);
    expect(existsSync(privateMountsDir(f.userDataRoot))).toBe(false);
  });

  test("a one-off run of a service gets its own copy of the seccomp profile", async () => {
    await using f = await fixture();
    const plan = planFor("demo", f.appRoot, [
      { ...serviceWith("web", []), extensions: { compose: { security_opt: [`seccomp=${PROFILE}`] } } },
    ]);
    const providerDir = privateMountsProviderDir(f.userDataRoot, planAppIdentity(plan).ownerKey, "podman");
    const { hostConfig, profile } = await Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* prepareEphemeralServiceRun(
          plan,
          { service: ServiceName.make("web") },
          { command: ["echo", "hi"] },
          { ...fixtureHelperOptions, api: makeFakeApi(), ctx, userDataRoot: f.userDataRoot },
        );
        const [directory = ""] = yield* Effect.promise(() => readdir(providerDir));
        const [copy = ""] = yield* Effect.promise(() => readdir(join(providerDir, directory)));
        return {
          hostConfig: run.create.request("step").hostConfig,
          profile: join(providerDir, directory, copy),
        };
      }).pipe(Effect.scoped),
    );
    expect(hostConfig).toMatchObject({ SecurityOpt: [`seccomp=${profile}`] });
    expect(await readdir(providerDir)).toEqual([]);
  });

  test("an app without private copies creates no private-mounts directory", async () => {
    await using f = await fixture();
    const plan = planFor("plain", f.appRoot, [serviceWith("web", [])]);
    await Effect.runPromise(bringUp(plan, { api: makeFakeApi(), ctx, userDataRoot: f.userDataRoot }));
    expect(existsSync(privateMountsDir(f.userDataRoot))).toBe(false);
  });

  test("prepareEphemeralServiceRun prepares only the target service into a dir removed when its scope closes", async () => {
    await using f = await fixture();
    const api = makeFakeApi();
    const webMount: ServicePlan["mounts"][number] = {
      type: "inline",
      target: PortablePath.make("/etc/web.ini"),
      content: "web = 1\n",
      mode: 0o444,
      readOnly: true,
    };
    const workerMount: ServicePlan["mounts"][number] = {
      type: "inline",
      target: PortablePath.make("/etc/worker.ini"),
      content: "worker = 1\n",
      mode: 0o444,
      readOnly: true,
    };
    const plan = planFor("demo", f.appRoot, [
      serviceWith("web", [webMount]),
      serviceWith("worker", [workerMount]),
    ]);
    const ownerKey = planAppIdentity(plan).ownerKey;
    const providerDir = privateMountsProviderDir(f.userDataRoot, ownerKey, "podman");
    const webDir = privateMountsContainerDir(
      f.userDataRoot,
      ownerKey,
      "podman",
      serviceContainerName(plan, "web"),
    );
    const workerDir = privateMountsContainerDir(
      f.userDataRoot,
      ownerKey,
      "podman",
      serviceContainerName(plan, "worker"),
    );

    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(
      prepareEphemeralServiceRun(
        plan,
        { service: ServiceName.make("web") },
        { command: ["echo", "hi"] },
        { ...fixtureHelperOptions, api, ctx, userDataRoot: f.userDataRoot },
      ).pipe(Scope.provide(scope)),
    );
    // Persistent service directories were untouched (neither web nor worker).
    expect(existsSync(webDir)).toBe(false);
    expect(existsSync(workerDir)).toBe(false);
    const ephemeralEntries = (await readdir(providerDir)).filter((name) => name.startsWith(".e-"));
    expect(ephemeralEntries).toHaveLength(1);
    const ephemeralDir = join(providerDir, ephemeralEntries[0] ?? "");
    // Only web's mount was prepared (1 file, not worker's).
    expect(await readdir(ephemeralDir)).toHaveLength(1);

    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(existsSync(ephemeralDir)).toBe(false);
  });
});
