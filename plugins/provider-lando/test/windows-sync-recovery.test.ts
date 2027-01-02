import { describe, expect, test } from "bun:test";
import type { EngineHttpRequest, EngineHttpResponse } from "@lando/container-runtime/engine-api";
import { APP_LABEL, APP_ROOT_LABEL, PROVIDER_LABEL, SERVICE_LABEL } from "@lando/container-runtime/labels";
import { ProviderInternalError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Exit, Result } from "effect";
import { quiesceRetainedWindowsSyncWriters } from "../src/windows-sync-recovery.ts";

const root = AbsolutePath.make("C:\\Users\\me\\demo");
const service = (name: string): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "node",
    provider: ProviderId.make("lando"),
    artifact: { kind: "ref", ref: "node:22-alpine" },
    mounts: [
      {
        type: "bind",
        role: "app",
        source: root,
        target: PortablePath.make("/app"),
        readOnly: false,
        realization: "accelerated",
        excludes: [],
        includes: [],
        mountKey: "app-mount",
      },
    ],
  });
const plan = (): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("demo-id"),
    name: "demo",
    slug: "demo",
    root,
    provider: ProviderId.make("lando"),
    services: { [ServiceName.make("web")]: service("web") },
    fileSync: [
      {
        engineId: "mutagen",
        session: {
          app: { kind: "user", id: AppId.make("demo-id"), root },
          service: ServiceName.make("web"),
          mountKey: "app-mount",
          source: root,
          target: { _tag: "volume", name: "demo-web-app-mount", path: PortablePath.make("/app") },
          mode: "two-way-safe",
          excludes: [".git"],
        },
      },
    ],
  });
type Container = {
  Id: string;
  Config: { Labels: Record<string, string> | null };
  Mounts: { Type: string; Name?: string }[];
  State?: { Status: string; Running: boolean; ExitCode?: number } | undefined;
};
const volume = "demo-web-app-mount";
const helper: Container = {
  Id: "helper-id",
  Config: { Labels: null },
  Mounts: [{ Type: "volume", Name: volume }],
};
const writer = (id = "writer-id"): Container => ({
  Id: id,
  Config: { Labels: { [APP_LABEL]: "demo-id", [APP_ROOT_LABEL]: root, [SERVICE_LABEL]: "web" } },
  Mounts: [{ Type: "volume", Name: volume }],
  State: { Status: "running", Running: true },
});
const targets = [{ containerId: helper.Id, volumeName: volume }];

const fake = (initial: Container[]) => {
  const containers = new Map(initial.map((entry) => [entry.Id, structuredClone(entry)]));
  const calls: EngineHttpRequest[] = [];
  const controls: {
    failDelete?: string;
    failInspect?: string;
    afterDelete?: () => void;
    afterStop?: (id: string) => number;
    beforeList?: () => void;
    beforeInspect?: (id: string) => void;
    malformedList?: boolean;
  } = {};
  const response = (status: number, body: unknown = {}): EngineHttpResponse => ({
    status,
    body: JSON.stringify(body),
  });
  const api = {
    request: (input: EngineHttpRequest) =>
      Effect.sync(() => {
        calls.push(input);
        if (input.method === "GET" && input.path === "/containers/json?all=true") {
          controls.beforeList?.();
          return response(200, controls.malformedList ? {} : [...containers.keys()].map((Id) => ({ Id })));
        }
        const match = /^\/containers\/([^/?]+)(.*)$/u.exec(input.path);
        const id = decodeURIComponent(match?.[1] ?? "");
        if (input.method === "GET") {
          controls.beforeInspect?.(id);
          if (controls.failInspect === id) return response(500);
          return containers.has(id) ? response(200, containers.get(id)) : response(404);
        }
        if (input.method === "POST") {
          const container = containers.get(id);
          if (container === undefined) return response(404);
          if (controls.afterStop !== undefined) return response(controls.afterStop(id));
          container.State = { Status: "exited", Running: false, ExitCode: 0 };
          return response(204);
        }
        if (input.method === "DELETE") {
          if (controls.failDelete === id) return response(500);
          containers.delete(id);
          controls.afterDelete?.();
          return response(204);
        }
        return response(500);
      }),
  };
  return {
    api,
    containers,
    calls,
    controls,
    mutations: () => calls.filter(({ method }) => method !== "GET"),
  };
};

describe("retained Windows sync writer quiescence", () => {
  test("preserves the provider inspection cause before quiescing any writer", async () => {
    const cause = new ProviderInternalError({
      providerId: "lando",
      operation: "request",
      message: "The managed Podman API rejected inspection.",
      remediation: "Restore the managed Podman API connection before destroying retained writers.",
    });
    const result = await Effect.runPromise(
      quiesceRetainedWindowsSyncWriters(
        { request: () => Effect.fail(cause) },
        plan(),
        targets,
        "remove",
      ).pipe(Effect.result),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({ _tag: "ProviderUnavailableError", cause });
  });

  test("stops an unfinished writer and retains its writable layer and anonymous volume", async () => {
    const appWriter = writer();
    appWriter.Mounts.push({ Type: "volume", Name: "anonymous-volume" });
    const runtime = fake([helper, appWriter]);
    const result = await Effect.runPromise(
      quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "stop"),
    );
    expect(runtime.mutations().map(({ path }) => path)).toEqual(["/containers/writer-id/stop"]);
    expect(runtime.containers.get(appWriter.Id)?.Mounts).toEqual(appWriter.Mounts);
    expect(result).toMatchObject({
      containers: [{ service: "web", containerId: "writer-id", action: "stopped" }],
      shutdownObservations: [{ service: "web", containerId: "writer-id", status: "exited", exitCode: 0 }],
    });
  });

  test("reports a writer that disappeared between inventory and stop", async () => {
    const runtime = fake([helper, writer()]);
    runtime.controls.afterStop = (id) => {
      runtime.containers.delete(id);
      return 404;
    };
    const result = await Effect.runPromise(
      quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "stop"),
    );
    expect(result).toMatchObject({
      containers: [{ service: "web", containerId: "writer-id", action: "absent" }],
      shutdownObservations: [
        { service: "web", containerId: "writer-id", status: "unknown", reason: "container-absent" },
      ],
    });
    expect(runtime.mutations().map(({ method }) => method)).toEqual(["POST"]);
  });

  test("keeps the native absence receipt when the writer disappears before the stop request", async () => {
    const runtime = fake([helper, writer()]);
    let writerInspections = 0;
    runtime.controls.beforeInspect = (id) => {
      if (id === "writer-id" && ++writerInspections === 2) runtime.containers.delete(id);
    };
    const result = await Effect.runPromise(
      quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "stop"),
    );
    expect(result.containers).toEqual([{ service: ServiceName.make("web"), action: "absent" }]);
    expect(result.shutdownObservations).toMatchObject([
      { service: "web", containerId: "writer-id", status: "unknown", reason: "container-absent" },
    ]);
    expect(runtime.mutations()).toEqual([]);
  });

  test("rejects an idle writer owned by another provider before touching active writers", async () => {
    const other = writer("foreign");
    other.State = { Status: "exited", Running: false };
    other.Config.Labels = { ...other.Config.Labels, [PROVIDER_LABEL]: "docker" };
    const runtime = fake([helper, writer(), other]);
    const result = await Effect.runPromiseExit(
      quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "stop"),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(runtime.mutations()).toEqual([]);
  });

  test.each(["created", "exited"])("verifies a %s writer without stopping it again", async (status) => {
    const idle = writer();
    idle.State = { Status: status, Running: false };
    const unrelated = writer("other");
    unrelated.Mounts = [];
    const runtime = fake([helper, idle, unrelated]);
    const result = await Effect.runPromise(
      quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "stop"),
    );
    expect(runtime.mutations()).toEqual([]);
    expect(result.containers).toEqual([]);
    expect(runtime.containers.get("writer-id")?.State).toEqual(idle.State);
  });

  for (const state of ["running", "unknown", "restarted", "replacement"] as const) {
    test(`retained stop fails closed when the writer is ${state} after stop`, async () => {
      const runtime = fake([helper, writer()]);
      if (state === "running") runtime.controls.afterStop = () => 204;
      if (state === "unknown") {
        runtime.controls.afterStop = (id) => {
          const container = runtime.containers.get(id);
          if (container !== undefined) container.State = undefined;
          return 204;
        };
      }
      if (state === "restarted" || state === "replacement") {
        runtime.controls.beforeList = () => {
          if (runtime.mutations().length === 0) return;
          const id = state === "restarted" ? "writer-id" : "replacement-id";
          runtime.containers.delete("writer-id");
          runtime.containers.set(id, writer(id));
        };
      }
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "stop"),
          ),
        ),
      ).toBe(true);
      expect(runtime.mutations().map(({ path }) => path)).toEqual(["/containers/writer-id/stop"]);
    });
  }

  test("removes exact app writer IDs and leaves helpers and unrelated containers intact", async () => {
    const unrelated = writer("unrelated-id");
    unrelated.Config.Labels = null;
    unrelated.Mounts = [];
    const runtime = fake([helper, writer(), unrelated]);
    const result = await Effect.runPromise(
      quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"),
    );
    expect(result).toMatchObject({
      containers: [{ service: "web", containerId: "writer-id", action: "removed" }],
      shutdownObservations: [{ service: "web", containerId: "writer-id", status: "exited", exitCode: 0 }],
    });
    expect([...runtime.containers.keys()]).toEqual(["helper-id", "unrelated-id"]);
    expect(runtime.mutations().map(({ path }) => path)).toEqual([
      "/containers/writer-id/stop",
      "/containers/writer-id?force=true&v=true",
    ]);
  });

  for (const kind of ["foreign-root", "foreign-app", "unplanned-service", "unlabeled"] as const) {
    test(`rejects ${kind} volume users before removing any valid writer`, async () => {
      const foreign = writer("foreign-id");
      const labels = foreign.Config.Labels ?? {};
      foreign.Config.Labels = labels;
      if (kind === "foreign-root") labels[APP_ROOT_LABEL] = "C:\\other";
      if (kind === "foreign-app") labels[APP_LABEL] = "other";
      if (kind === "unplanned-service") labels[SERVICE_LABEL] = "unknown";
      if (kind === "unlabeled") foreign.Config.Labels = null;
      const runtime = fake([helper, writer(), foreign]);
      const result = await Effect.runPromiseExit(
        quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(runtime.mutations()).toEqual([]);
    });
  }

  test("partial preparation with an owned volume but no helper can quiesce its writers", async () => {
    const runtime = fake([writer()]);
    await Effect.runPromise(
      quiesceRetainedWindowsSyncWriters(runtime.api, plan(), [{ volumeName: volume }], "remove"),
    );
    expect(runtime.containers.size).toBe(0);
  });

  test("an absent target does not exempt a foreign user of its planned volume", async () => {
    const foreign = writer();
    foreign.Config.Labels = null;
    const runtime = fake([foreign]);
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(quiesceRetainedWindowsSyncWriters(runtime.api, plan(), [], "remove")),
      ),
    ).toBe(true);
    expect(runtime.mutations()).toEqual([]);
  });

  test("missing volume names fail closed before removing writers", async () => {
    const foreign = writer("foreign-id");
    foreign.Config.Labels = null;
    foreign.Mounts = [{ Type: "volume" }];
    const runtime = fake([helper, writer(), foreign]);
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"),
        ),
      ),
    ).toBe(true);
    expect(runtime.mutations()).toEqual([]);
  });

  test("a helper identity cannot exempt an unrelated volume mount", async () => {
    const changed = structuredClone(helper);
    changed.Mounts = [{ Type: "volume", Name: "other" }];
    const runtime = fake([changed, writer()]);
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"),
        ),
      ),
    ).toBe(true);
    expect(runtime.mutations()).toEqual([]);
  });

  test("malformed inventory and failed inspection stop before mutation", async () => {
    for (const mode of ["list", "inspect"]) {
      const runtime = fake([helper, writer()]);
      if (mode === "list") runtime.controls.malformedList = true;
      else runtime.controls.failInspect = "writer-id";
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"),
          ),
        ),
      ).toBe(true);
      expect(runtime.mutations()).toEqual([]);
    }
  });

  test("failed exact deletion preserves helpers and can be retried", async () => {
    const runtime = fake([helper, writer()]);
    runtime.controls.failDelete = "writer-id";
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"),
        ),
      ),
    ).toBe(true);
    expect(runtime.containers.has("helper-id")).toBe(true);
    runtime.controls.failDelete = "";
    await Effect.runPromise(quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"));
    expect([...runtime.containers.keys()]).toEqual(["helper-id"]);
  });

  test("a replacement writer after removal fails closed without deleting the replacement", async () => {
    const runtime = fake([helper, writer()]);
    runtime.controls.afterDelete = () => {
      runtime.containers.set("replacement-id", writer("replacement-id"));
    };
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          quiesceRetainedWindowsSyncWriters(runtime.api, plan(), targets, "remove"),
        ),
      ),
    ).toBe(true);
    expect(runtime.containers.has("replacement-id")).toBe(true);
    expect(runtime.mutations().some(({ path }) => path.includes("replacement-id"))).toBe(false);
  });

  test("rejects incomplete plans and ambiguous target identities without API calls", async () => {
    const runtime = fake([helper, writer()]);
    for (const supplied of [targets.concat(targets), [{ volumeName: "foreign" }]]) {
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            quiesceRetainedWindowsSyncWriters(runtime.api, plan(), supplied, "remove"),
          ),
        ),
      ).toBe(true);
    }
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          quiesceRetainedWindowsSyncWriters(runtime.api, { ...plan(), fileSync: [] }, targets, "remove"),
        ),
      ),
    ).toBe(true);
    expect(runtime.calls).toEqual([]);
  });
});
