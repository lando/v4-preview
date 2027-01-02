import { expect, test } from "bun:test";
import { LandofileParseError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppliedAppPlan,
  type LandofileShape,
  LoadScopedLandofile,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { infoApp } from "../../src/operations/info.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const mail = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("mail"),
  type: "mailpit",
  endpoints: [
    { kind: "published", port: 8025, protocol: "http", name: "http", publication: { hostPort: 8025 } },
  ],
});
const database = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("database"),
  type: "mariadb",
  endpoints: [{ kind: "internal", port: 3306, protocol: "tcp", name: "db" }],
});
const planned: AppPlan = {
  ...plan,
  services: { [database.name]: database, [web.name]: web, [mail.name]: mail },
};
const applied: AppliedAppPlan = makeAppliedAppPlanFixture(appliedPlanRecord(planned));

const info = async (
  pages: LandofileShape["pages"] | LoadScopedLandofile,
  options: {
    readonly services?: readonly string[];
    readonly stopped?: readonly string[];
    readonly broken?: boolean;
    readonly desired?: AppPlan;
  } = {},
) => {
  const inspected: string[] = [];
  const harness = makeHarness({
    plannedApp: options.desired ?? planned,
    appliedPlans: [applied],
    resolveAppliedPlan: () => Effect.succeed(applied),
    inspect: (target) => {
      inspected.push(target.service);
      const port = target.service === "web" ? 3000 : target.service === "mail" ? 8025 : undefined;
      const running = options.stopped?.includes(target.service) !== true;
      return Effect.succeed({
        app: planned.id,
        service: target.service,
        providerId: planned.provider,
        status: running ? ("running" as const) : ("exited" as const),
        publications: {
          status: "present" as const,
          bindings:
            port === undefined || !running
              ? []
              : [{ port, transport: "tcp" as const, bindAddress: "127.0.0.1", hostPort: port }],
        },
      });
    },
  });
  const landofile = Schema.is(LoadScopedLandofile)(pages)
    ? pages
    : LoadScopedLandofile.make({
        stage: "load-scoped",
        document: { name: planned.name, services: {}, ...(pages === undefined ? {} : { pages }) },
        pendingSites: [],
        context: { appRoot: planned.root, env: {} },
      });
  const broken = new LandofileParseError({
    filePath: `${planned.root}/.lando.yml`,
    line: undefined,
    column: undefined,
    message: "Invalid YAML",
    remediation: "Correct the YAML.",
  });
  const result = await Effect.runPromise(
    withResolvedCwd(
      planned.root,
      infoApp(
        options.services === undefined
          ? {}
          : { services: options.services.map((name) => ServiceName.make(name)) },
      ).pipe(
        Effect.provideService(LandofileService, {
          discover: options.broken === true ? Effect.fail(broken) : Effect.succeed(landofile),
        }),
      ),
    ).pipe(Effect.provide(harness.layer)),
  );
  return { result, inspected };
};

const authored = {
  mail: { service: ServiceName.make("mail"), path: "/inbox?unread=1" },
  admin: "admin/",
  home: "",
  sql: { service: ServiceName.make("database") },
} as const;

test("lists pages in the order written with the URL each opens now", async () => {
  const { result, inspected } = await info(authored);
  expect(result.pages).toEqual([
    { name: "mail", service: "mail", path: "/inbox?unread=1", url: "http://localhost:8025/inbox?unread=1" },
    { name: "admin", path: "admin/", url: "http://localhost:3000/admin/" },
    { name: "home", path: "", url: "http://localhost:3000" },
    { name: "sql", service: "database", path: "" },
  ]);
  // Pages reuse the rows info already observed.
  expect(inspected.sort()).toEqual(["database", "mail", "web"]);
});

test("a stopped or not yet started service leaves its page without a URL", async () => {
  const added = makeServicePlanFixture({ ...mail, name: ServiceName.make("docs") });
  const { result } = await info(
    { mail: authored.mail, docs: { service: added.name }, typo: { service: ServiceName.make("wbe") } },
    {
      stopped: ["mail"],
      desired: { ...planned, services: { ...planned.services, [added.name]: added } },
    },
  );
  expect(result.pages).toEqual([
    { name: "mail", service: "mail", path: "/inbox?unread=1" },
    { name: "docs", service: "docs", path: "" },
    { name: "typo", service: "wbe", path: "" },
  ]);
});

test("a page without a service follows lando open to the next service that answers", async () => {
  const { result } = await info({ admin: "admin/" }, { stopped: ["web"] });
  expect(result.pages).toEqual([{ name: "admin", path: "admin/", url: "http://localhost:8025/admin/" }]);
});

test.each([
  [["mail"], ["mail"]],
  [["web"], ["admin", "home"]],
  [["database"], ["sql"]],
])("selecting %j lists only the pages of those services", async (services, names) => {
  const { result, inspected } = await info(authored, { services });
  expect(result.pages?.map(({ name }) => name)).toEqual(names);
  expect(inspected).toEqual([...services]);
});

test("omits pages when the Landofile names none or does not load", async () => {
  expect((await info(undefined)).result).not.toHaveProperty("pages");
  expect((await info({})).result).not.toHaveProperty("pages");
  expect((await info(authored, { broken: true })).result).not.toHaveProperty("pages");
});

test("resolves expressions in a page's path", async () => {
  const landofile = await Effect.runPromise(
    compileTestLandofile(
      {
        name: planned.name,
        services: {},
        pages: {
          docs: "{{ app.name }}/docs",
          mail: { service: "mail", path: "{{ app.name }}" },
        },
      },
      planned.root,
    ),
  );
  const { result } = await info(landofile);
  expect(result.pages).toEqual([
    { name: "docs", path: `${planned.name}/docs`, url: `http://localhost:3000/${planned.name}/docs` },
    { name: "mail", service: "mail", path: planned.name, url: `http://localhost:8025/${planned.name}` },
  ]);
});
