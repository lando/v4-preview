import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { LandofileParseError } from "@lando/sdk/errors";
import {
  type AppPlan,
  LoadScopedLandofile,
  type PagePlan,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { REDACTED } from "@lando/sdk/secrets";
import { LandofileService } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { infoApp } from "../../src/operations/info.ts";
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

const info = async (
  pages: readonly PagePlan[] | undefined,
  options: {
    readonly services?: readonly string[];
    readonly stopped?: readonly string[];
    readonly broken?: boolean;
    /** What the edited Landofile plans; the app runs as `pages` recorded it. */
    readonly desired?: AppPlan;
    readonly unstarted?: boolean;
    readonly secret?: string;
  } = {},
) => {
  const inspected: string[] = [];
  const recorded: AppPlan = { ...planned, ...(pages === undefined ? {} : { pages }) };
  const applied =
    options.unstarted === true ? undefined : makeAppliedAppPlanFixture(appliedPlanRecord(recorded));
  const harness = makeHarness({
    plannedApp: options.desired ?? recorded,
    appliedPlans: applied === undefined ? [] : [applied],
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
  const landofile = LoadScopedLandofile.make({
    stage: "load-scoped",
    document: { name: planned.name, services: {} },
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
  const redaction = makeRedactionService();
  if (options.secret !== undefined) Effect.runSync(redaction.registerValues([options.secret]));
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
        Effect.provideService(RedactionService, redaction),
      ),
    ).pipe(Effect.provide(harness.layer)),
  );
  return { result, inspected };
};

const mailName = ServiceName.make("mail");
const authored: readonly PagePlan[] = [
  { name: "mail", service: mailName, path: "/inbox?unread=1" },
  { name: "admin", path: "admin/" },
  { name: "home", path: "" },
  { name: "sql", service: ServiceName.make("database"), path: "" },
];

test("lists pages in the order written with the URL each opens now", async () => {
  const { result, inspected } = await info(authored);
  expect(result.pages).toEqual([
    { name: "mail", service: mailName, path: "/inbox?unread=1", url: "http://localhost:8025/inbox?unread=1" },
    { name: "admin", path: "admin/", url: "http://localhost:3000/admin/" },
    { name: "home", path: "", url: "http://localhost:3000" },
    { name: "sql", service: ServiceName.make("database"), path: "" },
  ]);
  // Pages reuse the rows info already observed.
  expect(inspected.sort()).toEqual(["database", "mail", "web"]);
});

test("a stopped or not yet started service leaves its page without a URL", async () => {
  const pages: readonly PagePlan[] = [
    { name: "mail", service: mailName, path: "/inbox?unread=1" },
    { name: "docs", service: ServiceName.make("docs"), path: "" },
  ];
  expect((await info(pages, { stopped: ["mail"] })).result.pages).toEqual(pages);
});

test("lists what the last start recorded, not pages added to the Landofile since", async () => {
  const desired = { ...planned, pages: [{ name: "added", path: "new/" }] };
  expect((await info([{ name: "home", path: "" }], { desired })).result.pages).toEqual([
    { name: "home", path: "", url: "http://localhost:3000" },
  ]);
});

test("lists the planned pages before the first start", async () => {
  const { result } = await info(authored, { unstarted: true, stopped: ["web", "mail"] });
  expect(result.pages).toEqual(authored);
});

// The URL parser writes this secret as `p@ss%20canary`, a spelling output redaction does not look for.
test.each([
  ["reset/p@ss canary", "p@ss canary"],
  ["reset?t=p%40ss+canary", "p@ss canary"],
])("hides page path %j, which holds a known secret", async (path, secret) => {
  const { result } = await info([{ name: "login", path }], { secret });
  expect(result.pages).toEqual([{ name: "login", path: REDACTED, url: `http://localhost:3000/${REDACTED}` }]);
  expect(JSON.stringify(result)).not.toContain("canary");
});

test("a page without a service follows lando open to the next service that answers", async () => {
  const { result } = await info([{ name: "admin", path: "admin/" }], { stopped: ["web"] });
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

test("omits pages when the app names none, and keeps the recorded ones when the Landofile breaks", async () => {
  expect((await info(undefined)).result).not.toHaveProperty("pages");
  const [page = { name: "admin", path: "admin/" }] = authored;
  expect((await info([page], { broken: true })).result.pages).toMatchObject([page]);
});
