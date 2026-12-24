import { describe, expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AppPlan, ServiceName, encodeUriComponent } from "@lando/sdk/schema";
import { EnvironmentValueResolver, SecretStore } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import {
  materializeLandofileScopesForPlan,
  serviceCredsScopeForPlan,
} from "../../src/planner/landofile-scopes.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { layer as environmentValueResolverLayer } from "../../src/services/environment-value-resolver.ts";
import { registerPlanRedaction } from "../../src/services/plan-redaction.ts";
import * as Planner from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const root = process.cwd();
const URL_SITE = "{{ services.peer.connectionUrl }}";
/** The template apps had to write before the fact existed. */
const byHand = (scheme: string, suffix = "") =>
  `${scheme}://{{ url.encodeComponent(services.peer.creds.user) }}:{{ url.encodeComponent(services.peer.creds.password) }}@peer:{{ services.peer.port }}/{{ url.encodeComponent(services.peer.creds.database) }}${suffix}`;

const planPeer = (
  peer: Readonly<Record<string, unknown>>,
  environment: Readonly<Record<string, string>> = { URL: URL_SITE },
  services: Readonly<Record<string, unknown>> = {},
) =>
  compileTestLandofile(
    {
      name: "url-app",
      services: {
        web: { type: "lando", image: "alpine:3", home: false, environment },
        peer,
        ...services,
      },
    },
    root,
  ).pipe(
    Effect.flatMap((compiled) => planWithCapabilities(compiled, TestRuntimeProvider.capabilities)),
    Effect.provide(Planner.layer.pipe(Layer.provide(pathsServiceLayer()))),
    Effect.provide(Registry.layer),
  );

const environmentOf = (plan: AppPlan, name = "web") => plan.services[ServiceName.make(name)]?.environment;
const creds = { user: "app", password: "secret", database: "shop" };

describe("services.<name>.connectionUrl", () => {
  test.each([
    [{ type: "postgres", creds }, "postgresql://app:secret@peer:5432/shop"],
    [{ type: "mysql", creds }, "mysql://app:secret@peer:3306/shop"],
    [{ type: "mariadb", creds, port: 3310 }, "mysql://app:secret@peer:3310/shop"],
    [{ type: "mongodb", creds }, "mongodb://app:secret@peer:27017/shop?authSource=admin"],
    [{ type: "redis" }, "redis://peer:6379"],
    [{ type: "redis", creds: { password: "p@ss" }, port: 6380 }, "redis://:p%40ss@peer:6380"],
    [{ type: "valkey" }, "redis://peer:6379"],
  ])("is the URL a client in another service uses for %j", async (peer, url) => {
    const plan = await Effect.runPromise(planPeer(peer));
    expect(environmentOf(plan)?.URL).toBe(url);
  });

  test("encodes reserved characters and unicode in every credential part", async () => {
    const plan = await Effect.runPromise(
      planPeer({
        type: "postgres",
        creds: { user: "us@er:1", password: "p@ss:w/o%rdé", database: "sh/op ü" },
      }),
    );
    expect(environmentOf(plan)?.URL).toBe(
      "postgresql://us%40er%3A1:p%40ss%3Aw%2Fo%25rd%C3%A9@peer:5432/sh%2Fop%20%C3%BC",
    );
  });

  test.each([
    ["postgres", "postgresql", ""],
    ["mysql", "mysql", ""],
    ["mongodb", "mongodb", "?authSource=admin"],
  ])("a %s secret password stays the deferred binding a hand-built URL has", async (type, scheme, suffix) => {
    const plan = await Effect.runPromise(
      planPeer(
        { type, creds: { ...creds, password: "${secret:DB_PASSWORD}" } },
        { URL: URL_SITE, BY_HAND: byHand(scheme, suffix) },
      ),
    );
    const environment = environmentOf(plan);
    expect(environment?.URL).toEqual({
      _tag: "BoundText",
      parts: [
        `${scheme}://app:`,
        { reference: "DB_PASSWORD", encoding: "uri-component" },
        `@peer:${type === "postgres" ? 5432 : type === "mysql" ? 3306 : 27017}/shop${suffix}`,
      ],
    });
    expect(environment?.URL).toEqual(environment?.BY_HAND);
  });

  test("a Redis secret password stays a deferred binding", async () => {
    const plan = await Effect.runPromise(
      planPeer({ type: "redis", creds: { password: "${secret:REDIS_PASSWORD}" } }),
    );
    expect(environmentOf(plan)?.URL).toEqual({
      _tag: "BoundText",
      parts: ["redis://:", { reference: "REDIS_PASSWORD", encoding: "uri-component" }, "@peer:6379"],
    });
  });

  test("text can follow the URL", async () => {
    const plan = await Effect.runPromise(
      planPeer({ type: "postgres", creds }, { URL: `${URL_SITE}?serverVersion=16&charset=utf8` }),
    );
    expect(environmentOf(plan)?.URL).toBe(
      "postgresql://app:secret@peer:5432/shop?serverVersion=16&charset=utf8",
    );
  });

  test.each([
    [{ type: "postgres", creds }],
    [{ type: "redis", creds: { password: "secret" } }],
    [{ type: "valkey" }],
  ])("tooling reads the same URL from a stored plan for %j", async (peer) => {
    const planned = await Effect.runPromise(planPeer(peer));
    const stored = Schema.decodeUnknownSync(AppPlan)(
      JSON.parse(JSON.stringify(Schema.encodeSync(AppPlan)(planned))),
      { onExcessProperty: "error" },
    );
    const tooling = await Effect.runPromise(
      compileTestLandofile(
        { name: "url-app", tooling: { check: { cmd: "check", env: { URL: URL_SITE } } } },
        root,
      ).pipe(
        Effect.flatMap((landofile) =>
          materializeLandofileScopesForPlan(
            { landofile, appRoot: root, landofilePath: `${root}/.lando.yml`, globalConfig: undefined },
            stored,
          ),
        ),
      ),
    );
    const url = environmentOf(planned)?.URL;
    expect(typeof url).toBe("string");
    expect(tooling.document.tooling?.check).toMatchObject({ env: { URL: url } });
  });

  test("waits for its service like any other published fact", async () => {
    // `web` is declared before `peer`, and `peer` itself reads another service.
    const plan = await Effect.runPromise(
      planPeer(
        {
          type: "postgres",
          creds: { ...creds, database: "{{ services.other.creds.database }}" },
        },
        undefined,
        { other: { type: "mariadb", creds: { ...creds, database: "shared" } } },
      ),
    );
    expect(environmentOf(plan)?.URL).toBe("postgresql://app:secret@peer:5432/shared");
  });

  test("a service cannot read its own URL", async () => {
    const error = await Effect.runPromise(
      Effect.flip(planPeer({ type: "postgres", creds, environment: { SELF: URL_SITE } })),
    );
    expect(error).toMatchObject({
      _tag: "ConfigExpressionError",
      path: ["services", "peer", "environment", "SELF"],
      message: "Service peer cannot read its own published facts.",
    });
  });

  test("a reference cycle names its members", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        planPeer({
          type: "postgres",
          creds,
          environment: { WEB: "{{ services.web.creds.user }}" },
        }),
      ),
    );
    expect(error).toMatchObject({ _tag: "ConfigExpressionError" });
    expect(error.message).toMatch(/cycle involving (web, peer|peer, web)/);
  });

  test.each([[{ type: "mssql" }], [{ type: "rabbitmq" }], [{ type: "memcached" }], [{ type: "nginx" }]])(
    "fails with a next step where no standard URL exists: %j",
    async (peer) => {
      const error = await Effect.runPromise(Effect.flip(planPeer(peer)));
      expect(error).toMatchObject({
        _tag: "ConfigExpressionError",
        path: ["services", "web", "environment", "URL"],
        message: expect.stringContaining("services.peer.connectionUrl is not available"),
        remediation: expect.stringContaining("services.peer.creds"),
      });
    },
  );

  test("a literal password inside the URL is masked in output, raw and encoded", async () => {
    const password = "canary:p@ss/w%rd";
    const plan = await Effect.runPromise(
      planPeer(
        { type: "postgres", creds: { ...creds, password } },
        { URL: URL_SITE, BY_HAND: byHand("postgresql") },
      ),
    );
    const redaction = makeRedactionService();
    await Effect.runPromise(
      registerPlanRedaction(plan).pipe(Effect.provide(Layer.succeed(RedactionService, redaction))),
    );
    const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
    const { URL, BY_HAND } = environmentOf(plan) ?? {};
    expect(URL).toBe(BY_HAND as string);
    expect(redactor.redactString(`connecting to ${URL}`)).not.toContain("canary");
    expect(redactor.redactString(`password ${encodeUriComponent(password)}`)).not.toContain("canary");
  });

  test("a resolved secret inside the URL is masked in output, raw and encoded", async () => {
    const secret = "canary:p@ss/w%rd";
    const plan = await Effect.runPromise(
      planPeer({ type: "postgres", creds: { ...creds, password: "${secret:DB_PASSWORD}" } }),
    );
    expect(JSON.stringify(Schema.encodeSync(AppPlan)(plan))).not.toContain("canary");
    const redaction = makeRedactionService();
    const store = SecretStore.of({
      id: "test",
      get: () => Effect.succeed(secret),
      has: () => Effect.succeed(true),
      list: Effect.die("not enumerated"),
    });
    const resolved = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* EnvironmentValueResolver).openSession();
          return yield* session.resolveEnvironment(environmentOf(plan) ?? {});
        }),
      ).pipe(
        Effect.provide(
          environmentValueResolverLayer.pipe(
            Layer.provide(
              Layer.mergeAll(Layer.succeed(SecretStore, store), Layer.succeed(RedactionService, redaction)),
            ),
          ),
        ),
      ),
    );
    expect(resolved.URL).toBe("postgresql://app:canary%3Ap%40ss%2Fw%25rd@peer:5432/shop");
    const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
    expect(redactor.redactString(`connecting to ${resolved.URL} with ${secret}`)).not.toContain("canary");
    expect(redactor.redactString(encodeUriComponent(secret))).not.toContain("canary");
  });

  test("does not reach the plan as another copy of the password", async () => {
    const plan = await Effect.runPromise(planPeer({ type: "postgres", creds }, {}));
    expect(serviceCredsScopeForPlan(plan).peer?.connectionUrl).toBe("postgresql://app:secret@peer:5432/shop");
    expect(JSON.stringify(Schema.encodeSync(AppPlan)(plan))).not.toContain("postgresql://");
  });
});
