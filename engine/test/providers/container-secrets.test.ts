import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProviderCapabilities } from "@lando/container-runtime/capabilities";
import { assembleContainerRuntimeProvider } from "@lando/container-runtime/container-provider";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { encodeUstarHeader, endOfArchive, padToBlock } from "@lando/container-runtime/tar";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderUnavailableError, SecretNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  PortablePath,
  ProviderId,
  type SecretFileSource,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import { type EnvironmentValueResolver, type RuntimeProviderShape, SecretStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, type Scope, Stream } from "effect";
import { withOutputRegistration } from "../../src/providers/output-policy.ts";
import { registerProviderOutput } from "../../src/providers/output-redaction.ts";
import { layer as environmentValueResolver } from "../../src/services/environment-value-resolver.ts";
import { runEphemeralToolingInvocation } from "../../src/services/tooling-engine.ts";

const providerId = ProviderId.make("test");
const ROOT = "/apps/masked";
const DATA_ROOT = "/lando-data/mine";

interface FakeContainer {
  readonly id: string;
  readonly service: string;
  readonly name?: string;
  readonly env?: ReadonlyArray<string>;
  /** What the creation label names; no label when unset. */
  readonly secretVariables?: ReadonlyArray<string>;
  readonly files?: Readonly<Record<string, string>>;
  readonly labels?: Readonly<Record<string, string>>;
  /** The engine can't open it, as when a host file it mounts is gone. */
  readonly opens?: false;
  readonly inspects?: false;
  readonly image?: string;
}

/** An app id of its own per harness: what a container was created with is remembered per process. */
const harness = (
  containers: ReadonlyArray<FakeContainer>,
  {
    lists = true,
    images = {},
  }: {
    readonly lists?: boolean;
    /** Each image's own environment; `undefined` for one whose inspection fails. */
    readonly images?: Readonly<Record<string, ReadonlyArray<string> | undefined>>;
  } = {},
) => {
  const id = AppId.make(`masked-${crypto.randomUUID().slice(0, 8)}`);
  const requests: string[] = [];
  const entries = containers.map((container) => ({
    ...container,
    id: `${container.id}-${id}`,
    labels: {
      "dev.lando.app": String(id),
      "dev.lando.app-root": ROOT,
      ...(container.service === "" ? {} : { "dev.lando.service": container.service }),
      [LANDO_DATA_ROOT_LABEL]: DATA_ROOT,
      ...(container.secretVariables === undefined
        ? {}
        : { "dev.lando.redacted-env": JSON.stringify(container.secretVariables) }),
      ...(container.files === undefined
        ? {}
        : { "dev.lando.secret-files": JSON.stringify(Object.keys(container.files)) }),
      ...container.labels,
    },
  }));
  const find = (path: string) => entries.find((entry) => path.startsWith(`/containers/${entry.id}/`));
  const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
  const api: EngineHttpApi = {
    request: ({ method, path }) =>
      Effect.sync(() => {
        if (path.startsWith("/containers/json?")) {
          requests.push("list");
          if (!lists) return json(500, {});
          return json(
            200,
            entries.map((entry) => ({
              Id: entry.id,
              Names: [`/${entry.name ?? `lando-${id}--${entry.service}`}`],
              Labels: entry.labels,
            })),
          );
        }
        const image = /^\/images\/([^/]+)\/json$/u.exec(path)?.[1];
        if (image !== undefined) {
          requests.push(`image ${image}`);
          if (!(image in images)) return json(404, {});
          return images[image] === undefined ? json(500, {}) : json(200, { Config: { Env: images[image] } });
        }
        const entry = find(path);
        if (method === "HEAD") return json(entry?.opens === false ? 404 : 200, {});
        requests.push(`inspect ${entry?.id.replace(`-${id}`, "") ?? path}`);
        if (entry?.inspects === false) return json(500, {});
        return entry === undefined
          ? json(404, {})
          : json(200, {
              ...(entry.image === undefined ? {} : { Image: `sha256:${entry.image}` }),
              Config: { Env: entry.env ?? [], Labels: entry.labels },
              State: { StartedAt: "2026-01-01T00:00:00Z" },
            });
      }),
    stream: ({ path }) => {
      const entry = find(path);
      const target = new URL(path, "http://engine").searchParams.get("path") ?? "";
      requests.push(`read ${target}`);
      const content = entry?.files?.[target];
      if (entry?.opens === false || content === undefined)
        return Stream.fail(
          new ProviderUnavailableError({
            providerId,
            operation: "stream",
            message: "not found",
            remediation: "Retry.",
            details: { status: 404 },
          }),
        ) as unknown as Stream.Stream<Uint8Array>;
      const bytes = new TextEncoder().encode(content);
      return Stream.make(
        new Uint8Array(
          Buffer.concat([
            encodeUstarHeader({ name: "file", typeflag: "0", size: bytes.length, mode: 0o444 }),
            bytes,
            new Uint8Array(padToBlock(bytes.length)),
            endOfArchive(),
          ]),
        ),
      );
    },
  };
  const { operations } = assembleContainerRuntimeProvider({
    providerId,
    providerName: "test",
    platform: "linux",
    ctx: { providerId, remediation: "Retry.", env: {} },
    api,
    capabilities: buildProviderCapabilities({
      bindMounts: true,
      bindMountPerformance: "native",
      serviceHealth: "none",
      tlsCertificates: "none",
      rootless: true,
      composeSpec: "none",
      providerExtensions: [],
    }),
    dialect: {
      pull: { platformQuery: () => "", auth: () => ({}) } as never,
      wait: {} as never,
      volumeCreationLabels: () => ({}),
    },
    appliedState: {
      load: () => Effect.succeed(undefined),
      persist: () => Effect.void,
      remove: () => Effect.void,
      noPlanError: (_app, operation) =>
        new ProviderUnavailableError({ providerId, operation, message: "no plan", remediation: "Start." }),
    },
  });
  const plan = (
    services: Readonly<Record<string, Partial<ServicePlan>>>,
    overrides: Partial<Pick<AppPlan, "committedLiteralDigests">> = {},
  ): AppPlan =>
    makeAppPlanFixture({
      id,
      name: id,
      slug: id,
      root: AbsolutePath.make(ROOT),
      identity: {
        appRoot: AbsolutePath.make(ROOT),
        dataRoot: AbsolutePath.make(DATA_ROOT),
        ownerKey: appIdentityKey("owner", ROOT),
      },
      services: Object.fromEntries(
        Object.entries(services).map(([name, service]) => [
          name,
          makeServicePlanFixture({ type: "test", ...service, name: ServiceName.make(name) }),
        ]),
      ),
      primaryService: undefined,
      ...overrides,
    });

  /** What a reader sees of `line` when `member` prints it. */
  const shown = (
    member: keyof typeof members,
    line: string,
    options: {
      readonly plan?: AppPlan;
      readonly applied?: ReadonlyArray<AppPlan>;
      readonly service?: string;
      readonly containerId?: string;
      /** What the secret store holds. */
      readonly store?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<string> => {
    const redaction = makeRedactionService();
    const text = redaction.forProfile("secrets").pipe(Effect.map((redactor) => redactor.redactString(line)));
    const bytes = text.pipe(
      Effect.map((value) => ({ kind: "stdout" as const, chunk: new TextEncoder().encode(value) })),
    );
    const runtime: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      ...operations,
      exec: () => text.pipe(Effect.map((stdout) => ({ exitCode: 0, stdout, stderr: "" }))),
      execStream: () => Stream.fromEffect(bytes),
      run: () => text.pipe(Effect.map((stdout) => ({ exitCode: 0, stdout, stderr: "" }))),
      runStream: () => Stream.fromEffect(bytes),
      // As a provider does, it resolves what the container is given before anything prints.
      runEphemeralService: (target) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const service = target.plan.services[target.service];
            if (service !== undefined) {
              yield* target.resolveServiceEnvironment?.(service) ?? Effect.void;
              yield* target.resolveSecretFiles?.(service) ?? Effect.void;
            }
            return Stream.concat(
              Stream.fromEffect(bytes),
              Stream.make({ kind: "exit" as const, exitCode: 0 }),
            );
          }),
        ),
      copyFromService: () => Stream.fromEffect(bytes.pipe(Effect.map(({ chunk }) => chunk))),
      buildArtifact: () => text.pipe(Effect.map((ref) => ({ providerId, ref }))),
      logs: ({ service }) =>
        Stream.fromEffect(text.pipe(Effect.map((value) => ({ service, stream: "stdout", line: value })))),
    };
    const provider = withOutputRegistration(runtime, (target, origin) =>
      registerProviderOutput({
        target,
        origin,
        provider: runtime,
        appliedPlans: options.applied ?? [],
      }).pipe(Effect.provideService(RedactionService, redaction)),
    );
    const target = {
      app: id,
      service: ServiceName.make(options.service ?? "web"),
      ...(options.plan === undefined ? {} : { plan: options.plan }),
      ...(options.containerId === undefined ? {} : { containerId: `${options.containerId}-${id}` }),
    };
    const read: Read = members[member];
    return Effect.runPromise(
      Effect.scoped(read(provider, target)).pipe(
        Effect.provide(environmentValueResolver),
        Effect.provideService(RedactionService, redaction),
        Effect.provideService(SecretStore, {
          id: "test",
          get: (secret) => {
            const value = options.store?.[secret];
            return value === undefined
              ? Effect.fail(new SecretNotFoundError({ secret, message: "Missing.", remediation: "Set it." }))
              : Effect.succeed(value);
          },
          has: () => Effect.succeed(true),
          list: Effect.die("Never lists the store"),
        }),
      ),
    );
  };
  return { id, plan, requests, shown };
};

type Target = Parameters<RuntimeProviderShape["logs"]>[0];
type Read = (
  provider: RuntimeProviderShape,
  target: Target,
) => Effect.Effect<string, unknown, Scope.Scope | EnvironmentValueResolver>;
const command = { command: ["printenv"] };
const joined = <E, R>(chunks: Stream.Stream<{ readonly chunk: Uint8Array } | { exitCode: number }, E, R>) =>
  Stream.runCollect(chunks).pipe(
    Effect.map((all) =>
      all.map((chunk) => ("chunk" in chunk ? new TextDecoder().decode(chunk.chunk) : "")).join(""),
    ),
  );
const members = {
  exec: (provider, target) => provider.exec(target, command).pipe(Effect.map(({ stdout }) => stdout)),
  // Tooling commands stream.
  execStream: (provider, target) => joined(provider.execStream(target, command)),
  logs: (provider, target) =>
    Stream.runCollect(provider.logs(target, { follow: false })).pipe(
      Effect.map((lines) => lines.map(({ line }) => line).join("\n")),
    ),
  copyFromService: (provider, target) =>
    joined(
      provider
        .copyFromService(target, { sourcePath: PortablePath.make("/data") })
        .pipe(Stream.map((chunk) => ({ chunk }))),
    ),
  run: (provider, { app, plan }) =>
    provider
      .run({ ...command, image: "helper", owner: { app, ...(plan === undefined ? {} : { plan }) } })
      .pipe(Effect.map(({ stdout }) => stdout)),
  runStream: (provider, { app, plan }) =>
    joined(
      provider.runStream({
        ...command,
        image: "helper",
        owner: { app, ...(plan === undefined ? {} : { plan }) },
      }),
    ),
  /** An event step with `ephemeral: true`. */
  ephemeralStep: (provider, { plan, service }) => {
    const run = provider.runEphemeralService;
    if (run === undefined || plan === undefined) throw new TypeError("One-off runs need a plan.");
    const step = { tool: "events.pre-start", service, commands: [["printenv"]] };
    return runEphemeralToolingInvocation(step, plan, provider, run).pipe(Effect.map(({ stdout }) => stdout));
  },
  runEphemeralService: (provider, { plan, ...target }) => {
    const run = provider.runEphemeralService;
    if (run === undefined || plan === undefined) throw new TypeError("One-off runs need a plan.");
    return joined(run({ ...target, plan }, command));
  },
  buildArtifact: (provider, { plan, app, service }) =>
    plan === undefined
      ? Effect.die("A build needs a plan.")
      : provider
          .buildArtifact({ app, plan, service, buildKey: "key", ref: "built", labels: {} })
          .pipe(Effect.map(({ ref }) => ref)),
} as const satisfies Record<string, Read>;
const readers = ["exec", "execStream", "logs", "runEphemeralService"] as const;
const containerReads = ["exec", "execStream", "logs"] as const;
const oneOffs = ["ephemeralStep", "run", "runStream"] as const;

const TARGET = PortablePath.make("/run/secrets/token");
const secretFile = (source: SecretFileSource) => [
  { name: "token", target: TARGET, uid: 0, gid: 0, mode: 0o444, source },
];
const storeReference = (reference: string) => ({ _tag: "SecretRef", reference }) as const;

describe("a container created from a plan Lando no longer has", () => {
  test.each(readers)("%s masks a secret that a failed start gave a recorded service", async (member) => {
    const h = harness([
      { id: "keep", service: "web", env: ["SALUTE=walnut-harp-2203"], secretVariables: ["SALUTE"] },
    ]);
    const recorded = h.plan({ web: {} });

    expect(await h.shown(member, "walnut-harp-2203", { plan: recorded, applied: [recorded] })).toBe(
      "[redacted]",
    );
  });

  test.each(containerReads)("%s masks a removed variable when no start ever completed", async (member) => {
    const h = harness([
      {
        id: "first",
        service: "web",
        env: ["SALUTE=walnut-harp-2203", "API_TOKEN=otter-lamp-55210", "NODE_ENV=production"],
        secretVariables: ["SALUTE"],
      },
    ]);

    expect(
      await h.shown(member, "walnut-harp-2203 otter-lamp-55210 production", { plan: h.plan({ web: {} }) }),
    ).toBe("[redacted] [redacted] production");
  });

  test.each(readers)("%s masks a secret file only the container's label names", async (member) => {
    const h = harness([
      { id: "held", service: "web", files: { "/run/secrets/old": "removed-file-canary\n" } },
    ]);

    expect(await h.shown(member, "got removed-file-canary", { plan: h.plan({ web: {} }) })).toBe(
      "got [redacted]",
    );
  });

  test.each(readers)("%s masks the password in a composed value", async (member) => {
    const h = harness([
      {
        id: "composed",
        service: "web",
        env: ["LINK=postgres://app:q%40z%2Fkestrel@db/app", "SHORT=redis://:fig@cache"],
        secretVariables: ["LINK", "SHORT"],
        files: { "/run/secrets/dsn": "mysql://app:heron-pass-7710@db/app\n" },
      },
    ]);

    expect(
      await h.shown(member, "q%40z%2Fkestrel q@z/kestrel fig config heron-pass-7710 app", {
        plan: h.plan({ web: {} }),
      }),
    ).toBe("[redacted] [redacted] [redacted] config [redacted] app");
  });

  test.each(readers)("%s masks what a renamed service's container holds", async (member) => {
    const h = harness([
      { id: "old", service: "node", env: ["SALUTE=walnut-harp-2203"], secretVariables: ["SALUTE"] },
      { id: "new", service: "web" },
    ]);

    expect(await h.shown(member, "walnut-harp-2203", { plan: h.plan({ web: {} }) })).toBe("[redacted]");
  });

  test("a log read by container id needs no plan", async () => {
    const h = harness([
      {
        id: "left",
        service: "gone",
        env: ["SALUTE=walnut-harp-2203", "API_TOKEN=otter-lamp-55210"],
        secretVariables: ["SALUTE"],
      },
    ]);

    expect(
      await h.shown("logs", "walnut-harp-2203 otter-lamp-55210", { service: "gone", containerId: "left" }),
    ).toBe("[redacted] [redacted]");
  });
});

describe("how much of a value is masked", () => {
  type PlanInput = Parameters<ReturnType<typeof harness>["plan"]>;
  const literals = async (...[services = { web: {} }, overrides]: Partial<PlanInput>) => {
    const h = harness([
      {
        id: "literals",
        service: "web",
        env: ["API_TOKEN=drupal", "OTHER_TOKEN=lando", "LONG_TOKEN=committed-literal"],
      },
    ]);
    return h.shown("logs", "/app/drupal-core drupal lando committed-literal-x", {
      plan: h.plan(services, overrides),
    });
  };

  test("a literal no plan names masks a whole word when short, and never a public default", async () => {
    expect(await literals()).toBe("/app/drupal-core [redacted] lando [redacted]-x");
  });

  test("a token count is no secret", async () => {
    const h = harness([
      { id: "counts", service: "web", image: "app", env: ["MAX_TOKENS=128000", "API_TOKEN=drupal"] },
    ]);

    expect(await h.shown("logs", "limit 128000 drupal", { plan: h.plan({ web: {} }) })).toBe(
      "limit 128000 [redacted]",
    );
  });

  test("a literal a plan names keeps that plan's tier", async () => {
    expect(
      await literals(
        { web: { environment: { API_TOKEN: "drupal", LONG_TOKEN: "committed-literal" } } },
        { committedLiteralDigests: [sha256Hex("drupal"), sha256Hex("committed-literal")].sort() },
      ),
    ).toBe("/app/drupal-core [redacted] lando committed-literal-x");
  });

  test("the path of a service's certificate key stays readable", async () => {
    const path = "/etc/lando/certs/leaf/web.key";
    const h = harness([{ id: "certs", service: "web", env: [`LANDO_SERVICE_KEY=${path}`] }]);

    expect(await h.shown("logs", path, { plan: h.plan({ web: {} }) })).toBe(path);
  });

  test("a program can decode what a plan composed with an encoded reference", async () => {
    const h = harness([{ id: "encoded", service: "web", env: ["DSN=pg://q%40z%2Fk@db"] }]);
    const parts = ["pg://", { reference: "PASSWORD", encoding: "uri-component" }, "@db"] as const;
    const plan = h.plan({ web: { environment: { DSN: { _tag: "BoundText", parts } } } });

    expect(await h.shown("logs", "q@z/k and q%40z%2Fk", { plan })).toBe("[redacted] and [redacted]");
  });

  test("host-proxy credentials an older container was given are masked", async () => {
    const h = harness([{ id: "proxied", service: "web", env: ["LANDO_HOST_PROXY_SESSION=session-77"] }]);

    expect(await h.shown("logs", "session-77", { plan: h.plan({ web: {} }) })).toBe("[redacted]");
  });

  test("a container from before the labels is read for the variables a plan names", async () => {
    const h = harness([{ id: "older", service: "web", env: ["SALUTE=walnut-harp-2203"] }]);
    const plan = h.plan({ web: { environment: { SALUTE: { _tag: "SecretRef", reference: "DBPASS" } } } });

    expect(await h.shown("logs", "walnut-harp-2203", { plan })).toBe("[redacted]");
  });
});

describe("what plans add", () => {
  test.each(readers)("%s masks the parts of what a planned reference supplied", async (member) => {
    const url = "postgres://app:hazel-dune-3391@db/app";
    const lines = "first-line-canary-1\nline-two-9";
    const h = harness([
      {
        id: "own",
        service: "web",
        env: [`LINK=${url}`, `KEY=${lines}`],
        secretVariables: ["KEY", "LINK"],
        files: { [TARGET]: url.replace("hazel", "maple") },
      },
    ]);
    const plan = h.plan({
      web: {
        environment: { LINK: storeReference("LINK"), KEY: storeReference("KEY") },
        secretFiles: secretFile({ kind: "value", value: storeReference("FILE") }),
      },
    });

    for (const text of ["hazel-dune-3391", "maple-dune-3391", ...lines.split("\n")])
      expect(await h.shown(member, `got: ${text}`, { plan })).toBe("got: [redacted]");
  });

  const stored = { SALUTE: "${secret:DBPASS}" };
  const unlabeled = (service: string) => ({ id: service, service, env: ["SALUTE=walnut-harp-2203"] });

  test("a reference the Landofile replaced still masks what the last start gave the container", async () => {
    const h = harness([unlabeled("web")]);

    expect(
      await h.shown("logs", "walnut-harp-2203", {
        plan: h.plan({ web: { environment: { SALUTE: "now a literal" } } }),
        applied: [h.plan({ web: { environment: stored } })],
      }),
    ).toBe("[redacted]");
  });

  test("a password the last start took from the Landofile is masked once a secret supplies the URL", async () => {
    const h = harness([{ id: "own", service: "web", env: ["LINK=postgres://app:hazel-dune-3391@db/app"] }]);
    const parts = ["postgres://app:hazel-dune-3391@", { reference: "HOST", encoding: "raw" }] as const;

    expect(
      await h.shown("logs", "hazel-dune-3391", {
        plan: h.plan({ web: { environment: { LINK: storeReference("LINK") } } }),
        applied: [h.plan({ web: { environment: { LINK: { _tag: "BoundText", parts } } } })],
      }),
    ).toBe("[redacted]");
  });

  test("a service only the last start had is read for the variables its plan names", async () => {
    const h = harness([{ id: "own", service: "web" }, unlabeled("old")]);

    expect(
      await h.shown("logs", "walnut-harp-2203", {
        plan: h.plan({ web: {} }),
        applied: [h.plan({ web: {}, old: { environment: stored } })],
      }),
    ).toBe("[redacted]");
  });

  test("text that only looks like a reference, and another app's plan, ask for no container", async () => {
    const h = harness([{ id: "own", service: "web" }, unlabeled("other")]);
    const foreign = { ...h.plan({ other: { environment: stored } }), id: AppId.make("foreign") };

    await h.shown("logs", "x", {
      plan: h.plan({ web: {}, other: { environment: { A: "${secret:..}", B: "${secret:one}/suffix" } } }),
      applied: [foreign],
    });

    expect(h.requests.sort()).toEqual(["inspect own", "list"]);
  });
});

describe("which containers are read", () => {
  const secret = { env: ["SALUTE=walnut-harp-2203"], secretVariables: ["SALUTE"] } as const;

  test.each([
    ["another checkout's same-named app", { "dev.lando.app-root": "/apps/other" }],
    ["another Lando install's app", { [LANDO_DATA_ROOT_LABEL]: "/lando-data/theirs" }],
  ])("not %s", async (_label, labels) => {
    const h = harness([
      { id: "own", service: "web" },
      { id: "foreign", service: "web", name: "foreign", labels, ...secret },
    ]);

    expect(await h.shown("logs", "walnut-harp-2203", { plan: h.plan({ web: {} }) })).toBe("walnut-harp-2203");
    expect(h.requests).toEqual(["list", "inspect own"]);
  });

  test("not a data helper, but a one-off copy of a service that got its secrets", async () => {
    const helper = { labels: { "dev.lando.role": "data-helper" }, service: "" };
    const h = harness([
      { id: "own", service: "web" },
      { id: "helper", ...helper, env: ["SALUTE=otter-lamp-55210"] },
      { id: "copy", ...helper, ...secret },
    ]);

    expect(await h.shown("logs", "walnut-harp-2203 otter-lamp-55210", { plan: h.plan({ web: {} }) })).toBe(
      "[redacted] otter-lamp-55210",
    );
    expect(h.requests.sort()).toEqual(["inspect copy", "inspect own", "list"]);
  });

  test("the container whose output is shown, whoever it belongs to", async () => {
    const h = harness([
      { id: "foreign", service: "web", labels: { "dev.lando.app-root": "/apps/other" }, ...secret },
    ]);

    expect(await h.shown("logs", "walnut-harp-2203", { plan: h.plan({ web: {} }) })).toBe("[redacted]");
  });

  test.each(["opens", "inspects"] as const)(
    "a leftover that never %s does not block another service's output",
    async (reason) => {
      const h = harness([
        { id: "own", service: "web", ...secret },
        { id: "left", service: "gone", files: { "/run/secrets/old": "x" }, [reason]: false },
      ]);

      expect(await h.shown("logs", "walnut-harp-2203", { plan: h.plan({ web: {} }) })).toBe("[redacted]");
    },
  );

  test.each(
    (["exec", "execStream", "logs", "copyFromService"] as const).flatMap((member) => [
      [member, "opens"] as const,
      [member, "inspects"] as const,
    ]),
  )("%s shows nothing of a container that never %s", async (member, reason) => {
    const h = harness([{ id: "own", service: "web", files: { "/run/secrets/x": "x" }, [reason]: false }]);

    for (const target of [{ plan: h.plan({ web: {} }) }, { service: "web", containerId: "own" }])
      await expect(h.shown(member, "anything", target)).rejects.toMatchObject({
        _tag: "ProviderUnavailableError",
      });
  });

  test("a container the engine can't open does not stop the build that replaces it", async () => {
    const source = { kind: "environment", variable: "UNSET_HERE" } as const;
    const target = PortablePath.make("/run/secrets/token");
    const secretFiles = [{ name: "token", target, uid: 0, gid: 0, mode: 0o444, source }];
    const h = harness([
      { id: "broken", service: "web", files: { [target]: "unread" }, opens: false },
      { id: "healthy", service: "healthy", files: { [target]: "healthy-canary" } },
    ]);
    const plan = h.plan({ web: { secretFiles }, healthy: { secretFiles } });

    expect(await h.shown("buildArtifact", "got healthy-canary", { plan })).toBe("got [redacted]");
    await expect(h.shown("logs", "anything", { service: "healthy", plan })).rejects.toMatchObject({
      message: expect.stringContaining("can't open web's container"),
    });
  });

  test.each(oneOffs)("%s runs when the service's old container can't be opened", async (member) => {
    const h = harness([
      { id: "broken", service: "web", files: { [TARGET]: "unread" }, ...secret, opens: false },
      { id: "healthy", service: "healthy", files: { [TARGET]: "healthy-canary" } },
      // Created before the labels existed.
      { id: "older", service: "older", env: ["GREETING=otter-lamp-55210"] },
    ]);
    const plan = h.plan({
      web: { secretFiles: secretFile({ kind: "value", value: storeReference("NEW") }) },
      healthy: { secretFiles: secretFile({ kind: "value", value: storeReference("NEW") }) },
      older: { environment: { GREETING: storeReference("NEW") } },
    });

    // The broken container's environment is still read: only its files need it opened.
    expect(
      await h.shown(member, "healthy-canary walnut-harp-2203 otter-lamp-55210", {
        plan,
        store: { NEW: "new-canary" },
      }),
    ).toBe("[redacted] [redacted] [redacted]");
    expect(h.requests.filter((request) => request === "list")).toHaveLength(1);
  });

  test.each([...oneOffs, "buildArtifact"] as const)(
    "%s runs when no container can be listed",
    async (member) => {
      const h = harness([], { lists: false });
      const plan = h.plan({ web: { environment: { TOKEN: storeReference("NEW") } } });

      expect(await h.shown(member, "ran", { plan, store: { NEW: "new-canary" } })).toBe("ran");
      await expect(h.shown("exec", "ran", { plan })).rejects.toMatchObject({
        _tag: "ProviderUnavailableError",
      });
    },
  );

  test("a build whose plans name no secret reads nothing", async () => {
    const h = harness([{ id: "own", service: "web", ...secret }]);
    await h.shown("buildArtifact", "x", { plan: h.plan({ web: {} }) });
    expect(h.requests).toEqual([]);
  });

  test("a one-off run inspects only labeled containers", async () => {
    const h = harness([
      { id: "own", service: "web" },
      { id: "labeled", service: "labeled", ...secret },
    ]);
    await h.shown("runEphemeralService", "x", { plan: h.plan({ web: {} }) });
    expect(h.requests).toEqual(["list", "inspect labeled"]);
  });

  const services = (count: number) => Array.from({ length: count }, (_, index) => `s${index}`);
  test.each(containerReads)(
    "%s lists once and inspects only its own container and labeled ones",
    async (member) => {
      for (const count of [0, 1, 10]) {
        const others = services(count);
        const h = harness([
          { id: "own", service: "web" },
          ...others.map((service) => ({ id: service, service, env: ["API_TOKEN=unread-literal-1"] })),
          { id: "labeled", service: "labeled", files: { "/run/secrets/a": "a" }, ...secret },
        ]);
        const plan = h.plan(Object.fromEntries(["web", ...others].map((name) => [name, {}])));

        await h.shown(member, "x", { plan });

        expect([...h.requests].sort()).toEqual([
          "inspect labeled",
          "inspect own",
          "list",
          "read /run/secrets/a",
        ]);
        // A second command of the same process asks again only about files, which a restart can change.
        h.requests.length = 0;
        await h.shown(member, "x", { plan });
        expect([...h.requests].sort()).toEqual(["inspect labeled", "list"]);
      }
    },
  );

  test("an app without containers costs one list", async () => {
    const h = harness([]);
    await h.shown("logs", "x", { plan: h.plan({ web: {} }) });
    expect(h.requests).toEqual(["list"]);
  });
});

describe("a one-off container on a first start, when no container exists to read", () => {
  const VARIABLE = "LANDO_ONE_OFF_SECRET_TEST";
  const PASSWORD = "p@ss/word-7731";
  const encoded = encodeURIComponent(PASSWORD);
  const url = `postgres://app:${encoded}@db/app`;
  const lines = "first-line-canary-1\nline-two-9";
  const bound = (reference: string, encoding: "raw" | "uri-component") =>
    ({ _tag: "BoundText", parts: ["postgres://app:", { reference, encoding }, "@db/app"] }) as const;
  const value = (source: ReturnType<typeof bound> | ReturnType<typeof storeReference>) =>
    ({ kind: "value", value: source }) as const;
  const environment = (GREETING: ServicePlan["environment"][string]) => ({ environment: { GREETING } });
  const store = {
    TOKEN: "otter-55",
    PASSWORD,
    URL: url,
    REST: url.slice("postgres://".length),
    LINES: lines,
  };
  let root = "";
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "lando-one-off-secrets-")));
    await writeFile(join(root, "url"), `${url}\n`);
    process.env[VARIABLE] = url;
  });
  afterAll(async () => {
    delete process.env[VARIABLE];
    await rm(root, { recursive: true, force: true });
  });

  test.each<readonly [string, () => Partial<ServicePlan>, ReadonlyArray<string>]>([
    ["a reference", () => environment(storeReference("TOKEN")), ["otter-55"]],
    ["a referenced URL", () => environment(storeReference("URL")), [url, encoded, PASSWORD]],
    ["a composed value", () => environment(bound("PASSWORD", "uri-component")), [url, encoded, PASSWORD]],
    ["a URL composed into a value", () => environment(bound("URL", "raw")), [url, encoded, PASSWORD]],
    ["lines composed into a value", () => environment(bound("LINES", "raw")), lines.split("\n")],
    [
      "the rest of a URL composed into a value",
      () =>
        environment({ _tag: "BoundText", parts: ["postgres://", { reference: "REST", encoding: "raw" }] }),
      [url, encoded, PASSWORD],
    ],
    [
      "a literal under a secret name",
      () => ({ environment: { API_TOKEN: "literal-0042" } }),
      ["literal-0042"],
    ],
    [
      "a file",
      () => ({ secretFiles: secretFile({ kind: "file", path: AbsolutePath.make(join(root, "url")) }) }),
      [url, encoded, PASSWORD],
    ],
    [
      "a host variable",
      () => ({ secretFiles: secretFile({ kind: "environment", variable: VARIABLE }) }),
      [url, encoded, PASSWORD],
    ],
    [
      "a reference as content",
      () => ({ secretFiles: secretFile(value(storeReference("URL"))) }),
      [url, encoded, PASSWORD],
    ],
    [
      "composed content",
      () => ({ secretFiles: secretFile(value(bound("PASSWORD", "uri-component"))) }),
      [encoded, PASSWORD],
    ],
  ])("masks each part of %s", async (_label, service, printed) => {
    const h = harness([]);
    const plan = { ...h.plan({ web: service() }), root: AbsolutePath.make(root) };

    // Printed one at a time, so no value is masked only because another one contains it.
    for (const text of printed)
      expect(await h.shown("ephemeralStep", `got: ${text}`, { plan, store })).toBe("got: [redacted]");
    expect(new Set(h.requests)).toEqual(new Set(["list"]));
  });
});

describe("a value the image itself ships", () => {
  const PHP = ["GPG_KEYS=E60913E4DF209907D8E30D96659A97C9CF2A795A", "PHP_VERSION=8.4.1"];
  const MINIO = ["MINIO_ACCESS_KEY_FILE=access_key", "MINIO_SECRET_KEY_FILE=secret_key"];
  const printed = (env: ReadonlyArray<string>) => env.map((entry) => entry.split("=")[1]).join(" ");

  test.each(containerReads)("%s shows it", async (member) => {
    const h = harness(
      [
        { id: "own", service: "web", image: "php", env: PHP },
        {
          id: "store",
          service: "store",
          image: "minio",
          env: [...MINIO, "SALUTE=x"],
          secretVariables: ["SALUTE"],
        },
      ],
      { images: { php: PHP, minio: MINIO } },
    );
    const plan = h.plan({ web: {}, store: {} });

    expect(await h.shown(member, printed([...PHP, ...MINIO]), { plan })).toBe(printed([...PHP, ...MINIO]));
    expect(h.requests.filter((request) => request.startsWith("image ")).sort()).toEqual([
      "image minio",
      "image php",
    ]);
  });

  test("a value the container was given over the image's is masked", async () => {
    const h = harness(
      [{ id: "own", service: "web", image: "php", env: ["GPG_KEYS=walnut-harp-literal-2203"] }],
      {
        images: { php: PHP },
      },
    );

    expect(await h.shown("logs", "walnut-harp-literal-2203", { plan: h.plan({ web: {} }) })).toBe(
      "[redacted]",
    );
  });

  test("a value a secret supplied is masked although it equals the image's", async () => {
    const env = ["API_TOKEN=walnut-harp-2203", "DEPLOY_KEY=otter-lamp-55210"];
    const h = harness([{ id: "own", service: "web", image: "app", env, secretVariables: ["API_TOKEN"] }], {
      images: { app: env },
    });
    const plan = h.plan({ web: { environment: { DEPLOY_KEY: storeReference("KEY") } } });

    expect(await h.shown("logs", printed(env), { plan })).toBe("[redacted] [redacted]");
  });

  test.each([
    ["is gone", {}],
    ["can't be inspected", { php: undefined }],
  ])("everything is masked, and shown, when the image %s", async (_label, images) => {
    const h = harness([{ id: "own", service: "web", image: "php", env: PHP }], { images });

    expect(await h.shown("logs", printed(PHP), { plan: h.plan({ web: {} }) })).toBe("[redacted] 8.4.1");
  });

  test("an image is inspected once, and only for a literal under a secret name that no plan explains", async () => {
    const services = ["s1", "s2", "s3"];
    const run = async (env: ReadonlyArray<string>, service: Partial<ServicePlan> = {}) => {
      const h = harness(
        ["web", ...services].map((name) => ({
          id: name,
          service: name,
          image: "shared",
          env,
          secretVariables: ["X"],
        })),
        { images: { shared: PHP } },
      );
      const plan = h.plan(Object.fromEntries(["web", ...services].map((name) => [name, service])));
      await h.shown("logs", "x", { plan });
      await h.shown("logs", "x", { plan });
      return h.requests.filter((request) => request.startsWith("image "));
    };

    expect(await run(PHP)).toEqual(["image shared"]);
    expect(await run(["X=walnut-harp-2203", "PHP_VERSION=8.4.1"])).toEqual([]);
    expect(await run(["MAX_TOKENS=128000"])).toEqual([]);
    expect(await run(["API_TOKEN=literal-0042"], { environment: { API_TOKEN: "literal-0042" } })).toEqual([]);
  });
});
