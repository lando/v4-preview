import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  LANDO_DATA_ROOT_LABEL,
  PortablePath,
  ProviderId,
  type SecretFilePlan,
  SecretReference,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import type { PreviewApplyOptions, ServiceChange, ServiceChangeFact } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Redacted, Stream } from "effect";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { CREATE_CONFIG_LABEL, HOST_PROXY_TRANSPORT_EXTENSION_KEY } from "../src/labels.ts";
import { serviceContainerName } from "../src/plan.ts";
import { previewBringUp } from "../src/podman/bring-up.ts";
import { encodeUstarHeader, endOfArchive, padToBlock } from "../src/tar.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { fixtureHelperOptions } from "./support/exec-supervision.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { json } from "./support/fake-engine-state.ts";
import { tarFiles } from "./support/secret-file-archives.ts";
import { bringUp, commonContainerLabels } from "./support/service-creation.ts";

const provider = ProviderId.make("podman");
const web = ServiceName.make("web");
const job = ServiceName.make("web-prepare");
const root = AbsolutePath.make("/tmp/preview-app");
const target = PortablePath.make("/run/secrets/token");
const ctx = { providerId: provider, env: {}, remediation: "Retry." };
const TOKEN: SecretFilePlan = {
  name: "token",
  target,
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "environment", variable: "TOKEN" },
};

const service = (overrides: Partial<ServicePlan> = {}): ServicePlan =>
  makeServicePlanFixture({
    name: web,
    type: "generic",
    provider,
    artifact: { kind: "ref", ref: "fixture" },
    command: ["serve"],
    ...overrides,
  });
const prepareJob = service({
  name: job,
  extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: web, digest: "steps" } },
});
const appWith = (services: ReadonlyArray<ServicePlan>, dataRoot = false): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make("preview-app"),
    slug: "preview-app",
    root,
    provider,
    ...(dataRoot
      ? {
          identity: {
            appRoot: root,
            ownerKey: appIdentityKey("owner", root),
            dataRoot: AbsolutePath.make("/data/local"),
          },
        }
      : {}),
    services: Object.fromEntries(services.map((planned) => [planned.name, planned])),
    networking: { perAppBridge: { name: "preview-network", driver: "bridge" } },
    primaryService: undefined,
  });

const tarOf = (path: string, content: string): Uint8Array => {
  const bytes = new TextEncoder().encode(content);
  return Buffer.concat([
    encodeUstarHeader({ name: path.slice(1), typeflag: "0", size: bytes.byteLength, mode: 0o444 }),
    bytes,
    new Uint8Array(padToBlock(bytes.byteLength)),
    endOfArchive(),
  ]);
};

interface Seed {
  readonly service: ServicePlan;
  readonly status?: "running" | "exited" | "created";
  readonly exitCode?: number;
  readonly held?: string;
  readonly without?: string;
  readonly image?: string;
}

const engineFor = (plan: AppPlan, seeds: ReadonlyArray<Seed>) => {
  const engine = new FakeEngine();
  engine.assets.images.set("fixture", { Id: "sha256:image", Size: 1, Config: { Labels: {} } });
  for (const { service: seeded, status = "running", exitCode, held, without, image } of seeds) {
    const name = serviceContainerName(plan, seeded.name);
    const { [without ?? ""]: _omitted, ...labels } = commonContainerLabels(plan, seeded);
    engine.seedContainer(name, { Image: image ?? "fixture", Labels: labels });
    const container = engine.containers.get(name);
    if (container === undefined) throw new TypeError(`Missing ${name}`);
    container.status = status;
    if (exitCode !== undefined) container.behavior.exitCode = exitCode;
    if (held !== undefined) container.archives.set("//seeded", tarOf(target, held));
  }
  const api: EngineHttpApi = {
    request: (input) => {
      if (input.method === "HEAD") return Effect.succeed(json(200, {}));
      if (input.method === "GET" && input.path.startsWith("/networks/"))
        return Effect.succeed(json(200, ownedNetworkInspection(plan, "preview-network")));
      if (input.method === "POST" && input.path.endsWith("/stop")) return Effect.succeed(json(204, {}));
      return engine.request(input).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const started = /^\/containers\/([^/]+)\/start$/u.exec(input.path)?.[1];
            const container =
              started === undefined ? undefined : engine.containers.get(decodeURIComponent(started));
            if (container?.name === serviceContainerName(plan, job)) container.status = "exited";
          }),
        ),
      );
    },
    stream: (input) =>
      Stream.suspend(() => {
        const url = new URL(input.path, "http://engine");
        const container = engine.containers.get(decodeURIComponent(url.pathname.split("/")[2] ?? ""));
        const held = [...(container?.archives.values() ?? [])]
          .flatMap(tarFiles)
          .findLast(({ path }) => path === url.searchParams.get("path"));
        return held === undefined ? Stream.empty : Stream.make(held.archive);
      }),
  };
  return { engine, api };
};

const content = (value: string) => [
  { target, uid: 0, gid: 0, mode: 0o444, content: Redacted.make(new TextEncoder().encode(value)) },
];

const preview = (
  plan: AppPlan,
  { api }: ReturnType<typeof engineFor>,
  options: Partial<PreviewApplyOptions> = {},
) => {
  const { reconcile = false, ...rest } = options;
  return Effect.runPromise(previewBringUp(plan, { ...fixtureHelperOptions, api, ctx, reconcile }, rest));
};

const actionOf = (change: ServiceChange | undefined): unknown =>
  change === undefined
    ? undefined
    : change.action === "replace"
      ? { action: "replaced", reason: change.reason }
      : {
          action: { keep: "kept", start: "started", create: "created", undecided: "undecided" }[
            change.action
          ],
        };

const planned = service();
const withToken = service({ secretFiles: [TOKEN] });
const dataRootReceipt = (plan: AppPlan, engine: FakeEngine) => ({
  kind: "container" as const,
  nativeName: serviceContainerName(plan, web),
  nativeId: engine.containers.get(serviceContainerName(plan, web))?.id ?? "",
  dataRoot: "/data/local",
  providerId: provider,
  appRoot: plan.root,
  appId: plan.id,
});

describe("a preview answers what the apply then does", () => {
  test.each<{
    readonly label: string;
    readonly service: ServicePlan;
    readonly seeds: ReadonlyArray<Seed>;
    readonly afterStop?: true;
    readonly reconcile?: true;
    readonly expected: unknown;
  }>([
    { label: "no container", service: planned, seeds: [], expected: { action: "created" } },
    {
      label: "a running, unchanged container",
      service: planned,
      seeds: [{ service: planned }],
      expected: { action: "kept" },
    },
    {
      label: "a restart that changes nothing",
      service: planned,
      seeds: [{ service: planned }],
      afterStop: true,
      expected: { action: "started" },
    },
    {
      label: "a restart after a setting changed",
      service: service({ command: ["serve", "--new"] }),
      seeds: [{ service: planned }],
      afterStop: true,
      expected: { action: "replaced", reason: "config" },
    },
    {
      label: "a crashed container",
      service: withToken,
      seeds: [{ service: withToken, status: "exited", exitCode: 1, held: "current" }],
      expected: { action: "started" },
    },
    {
      label: "a restart with a rotated secret file",
      service: withToken,
      seeds: [{ service: withToken, held: "earlier" }],
      afterStop: true,
      expected: { action: "replaced", reason: "secret-file" },
    },
    {
      label: "a running container that holds an earlier secret file",
      service: withToken,
      seeds: [{ service: withToken, held: "earlier" }],
      expected: { action: "kept" },
    },
    {
      label: "a container a failed start left without a record of its configuration",
      service: planned,
      seeds: [{ service: planned, status: "created", without: CREATE_CONFIG_LABEL }],
      expected: { action: "replaced", reason: "config" },
    },
    {
      label: "a rebuild",
      service: planned,
      seeds: [{ service: planned }],
      reconcile: true,
      expected: { action: "replaced", reason: "reconcile" },
    },
  ])("$label", async ({ service: desired, seeds, afterStop, reconcile, expected }) => {
    const plan = appWith([desired]);
    const fixture = engineFor(plan, seeds);
    const answer = await preview(plan, fixture, {
      ...(afterStop === undefined ? {} : { afterStop }),
      ...(reconcile === undefined ? {} : { reconcile }),
      resolveSecretFiles: () => Effect.succeed(content("current")),
    });
    expect(actionOf(answer.web?.change)).toEqual(expected);
    expect(fixture.engine.httpRequests.every(({ method }) => method === "GET")).toBe(true);

    if (afterStop === true)
      for (const container of fixture.engine.containers.entries.values()) container.status = "exited";
    const result = await Effect.runPromise(
      bringUp(plan, {
        api: fixture.api,
        ctx,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
        resolveSecretFiles: () => Effect.succeed(content("current")),
        ...(reconcile === undefined ? {} : { reconcile }),
      }),
    );
    expect(result.services?.web).toEqual(expected);
  });

  test("a container from before data-root labels names that as the reason", async () => {
    const plan = appWith([planned], true);
    const fixture = engineFor(plan, [{ service: planned, without: LANDO_DATA_ROOT_LABEL }]);
    const adoptionReceipts = [dataRootReceipt(plan, fixture.engine)];
    const expected = { action: "replaced", reason: "data-root" };
    const answer = await Effect.runPromise(
      previewBringUp(plan, { ...fixtureHelperOptions, api: fixture.api, ctx, adoptionReceipts }, {}),
    );
    expect(actionOf(answer.web?.change)).toEqual(expected);
    const result = await Effect.runPromise(
      bringUp(plan, {
        api: fixture.api,
        ctx,
        adoptionReceipts,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
      }),
    );
    expect(result.services?.web).toEqual(expected);
  });
});

describe("a one-shot job", () => {
  const plan = appWith([planned, prepareJob]);
  const finished: Seed = { service: prepareJob, status: "exited", exitCode: 0 };

  test("is left alone while its service keeps its container", async () => {
    const answer = await preview(plan, engineFor(plan, [{ service: planned }, finished]));
    expect(answer[job]).toEqual({ change: { action: "keep" }, idle: true });
  });

  test("runs again when its service gets a new container", async () => {
    const earlier = service({ command: ["earlier"] });
    const answer = await preview(plan, engineFor(plan, [{ service: earlier }, finished]), {
      afterStop: true,
    });
    expect(answer[job]).toEqual({ change: { action: "start" } });
  });

  test("without a container asks for no environment while its service keeps running", async () => {
    const install = service({
      name: ServiceName.make("web-install"),
      extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "npm", consumers: [web] } },
    });
    const running = appWith([planned, install]);
    const { api } = engineFor(running, [{ service: planned }]);
    const asked: string[] = [];
    const result = await Effect.runPromise(
      bringUp(running, {
        api,
        ctx,
        platform: "linux",
        resolveServiceEnvironment: ({ name }) =>
          Effect.sync(() => {
            asked.push(name);
            return {};
          }),
      }),
    );
    expect(asked).toEqual([]);
    expect(result.changed).toBe(false);
  });

  test("is undecided while its service is", async () => {
    const earlier = service({ command: ["earlier"] });
    const answer = await preview(plan, engineFor(plan, [{ service: earlier }, finished]), {
      open: { web: ["image-build"] },
    });
    expect(answer[job]).toEqual({
      change: { action: "undecided", otherwise: "keep", open: ["image-build"] },
      idle: true,
    });
  });
});

describe("an unsettled fact", () => {
  const changed = service({ command: ["serve", "--new"] });

  test.each<ServiceChangeFact>(["image-build", "route-urls"])(
    "%s keeps a changed configuration from being proof",
    async (fact) => {
      const plan = appWith([changed]);
      const answer = await preview(plan, engineFor(plan, [{ service: planned }]), {
        open: { web: [fact] },
      });
      expect(answer.web?.change).toEqual({ action: "undecided", otherwise: "keep", open: [fact] });
    },
  );

  test("host-proxy does not hide a changed configuration", async () => {
    const plan = appWith([changed]);
    const answer = await preview(plan, engineFor(plan, [{ service: planned }]), {
      open: { web: ["host-proxy"] },
      afterStop: true,
    });
    expect(answer.web?.change).toEqual({ action: "replace", reason: "config" });
  });

  test("host-proxy leaves a container that carries a contract undecided", async () => {
    const overlaid = service({
      extensions: { [HOST_PROXY_TRANSPORT_EXTENSION_KEY]: { contractDigest: "0123456789abcdef" } },
    });
    const plan = appWith([planned]);
    const answer = await preview(plan, engineFor(plan, [{ service: overlaid }]), {
      open: { web: ["host-proxy"] },
      afterStop: true,
    });
    expect(answer.web?.change).toEqual({ action: "undecided", otherwise: "start", open: ["host-proxy"] });
  });

  test("an image Lando has to build under another name proves the replacement", async () => {
    const built = (ref: string) => service({ artifact: { kind: "ref", ref, origin: "build" } });
    const plan = appWith([built("lando-build-store-podman-web-new")]);
    const seeded = built("lando-build-store-podman-web-old");
    const open = { web: ["image-build"] as const };
    const other = engineFor(plan, [{ service: seeded, image: "localhost/lando-build-store-podman-web-old" }]);
    expect((await preview(plan, other, { open })).web?.change).toEqual({
      action: "replace",
      reason: "config",
    });
    const same = engineFor(plan, [
      { service: seeded, image: "localhost/lando-build-store-podman-web-new:latest" },
    ]);
    expect((await preview(plan, same, { open })).web?.change.action).toBe("undecided");
  });

  test("a secret file no one can read is named", async () => {
    const plan = appWith([withToken]);
    const answer = await preview(plan, engineFor(plan, [{ service: withToken, held: "earlier" }]), {
      afterStop: true,
      resolveSecretFiles: () => Effect.succeed(undefined),
    });
    expect(answer.web?.change).toEqual({ action: "undecided", otherwise: "start", open: ["secret-files"] });
  });

  test("a mounted private file that is gone is named", async () => {
    const plan = appWith([
      service({
        mounts: [
          {
            type: "bind",
            source: "/nonexistent/preview-file",
            target: PortablePath.make("/etc/private"),
            readOnly: true,
            realization: "passthrough",
            fileMode: 0o600,
          },
        ],
      }),
    ]);
    const answer = await preview(plan, engineFor(plan, [{ service: planned }]));
    expect(answer.web?.change).toEqual({
      action: "undecided",
      otherwise: "keep",
      open: ["private-file-copies"],
    });
  });
});

test("a secret reference is judged by its source, and is never asked for", async () => {
  const referenced = service({
    environment: { TOKEN: { _tag: "SecretRef", reference: SecretReference.make("TOKEN") } },
  });
  const plan = appWith([referenced]);
  const answer = await preview(plan, engineFor(plan, [{ service: referenced }]), { afterStop: true });
  expect(answer.web?.change).toEqual({ action: "start" });
});
