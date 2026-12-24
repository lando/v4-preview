import { describe, expect, test } from "bun:test";
import { ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { PHP_EXTENSIONS_STEP_ID, php83ServiceType, phpServiceFeature } from "../src/services/php.ts";
import { planMysqlApp as planApp } from "./support/mysql-planner.ts";
import { serviceWarnings } from "./support/service-warnings.ts";

const COLLECTOR = "/usr/local/etc/php/conf.d/zz-lando-xhprof.php";
const COLLECTOR_INI = "/usr/local/etc/php/conf.d/zz-lando-xhprof.ini";

type Authored = Readonly<Record<string, unknown>>;

const decode = (input: Authored) => Schema.decodeUnknownSync(ServiceConfig)(input);

const plan = (services: Readonly<Record<string, Authored>>) =>
  planApp(Object.fromEntries(Object.entries(services).map(([name, service]) => [name, decode(service)])));

const service = (services: Readonly<Record<string, ServicePlan | undefined>>, name: string): ServicePlan => {
  const found = services[ServiceName.make(name)];
  if (found === undefined) throw new Error(`planned service ${name} missing`);
  return found;
};

const xhgui = { type: "xhgui" };

const planWeb = async (input: Authored): Promise<ServicePlan> =>
  service((await plan({ web: { type: "php:8.3", ...input }, xhgui })).services, "web");

const inlineTargets = (web: ServicePlan) =>
  web.mounts.flatMap((mount) => (mount.type === "inline" ? [String(mount.target)] : []));

const refusal = async (services: Readonly<Record<string, Authored>>) => {
  const error: unknown = await plan(services).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(typeof error === "object" && error !== null && "issues" in error && Array.isArray(error.issues)))
    throw new Error(`expected planning to fail with issues, got ${String(error)}`);
  return {
    issues: error.issues.map(
      (issue: {
        path: ReadonlyArray<unknown>;
        reason?: unknown;
        message: unknown;
        suggestion?: unknown;
      }) => ({
        path: issue.path.join("."),
        reason: issue.reason,
        text: `${String(issue.message)} ${String(issue.suggestion)}`,
      }),
    ),
    remediation: "remediation" in error ? String(error.remediation) : "",
  };
};

const buildSteps = (web: ServicePlan) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      buildSteps: Schema.Array(
        Schema.Struct({ id: Schema.optionalKey(Schema.String), command: Schema.Unknown }),
      ),
    }),
  )(web.extensions["@lando/core/service-features"]).buildSteps;

const extensionsCommand = (web: ServicePlan): string =>
  String(buildSteps(web).find(({ id }) => id === PHP_EXTENSIONS_STEP_ID)?.command ?? "");

describe("xhprof: true", () => {
  test("installs the extension once, mounts the collector and points it at the app's XHGui service", async () => {
    const web = await planWeb({ xhprof: true });

    expect(extensionsCommand(web)).toContain("xhprof");
    expect(extensionsCommand(await planWeb({ xhprof: true, extensions: ["xhprof"] }))).toBe(
      extensionsCommand(web),
    );
    expect(inlineTargets(web)).toEqual(expect.arrayContaining([COLLECTOR, COLLECTOR_INI]));
    expect(web.environment.LANDO_XHGUI_URL).toBe("http://xhgui:80");
  });

  test("lets the site start and run without XHGui", async () => {
    const web = await planWeb({ xhprof: true });

    expect(web.dependsOn).toContainEqual(
      expect.objectContaining({ service: "xhgui", condition: "service_started", required: false }),
    );
  });

  test("leaves a service without it untouched, including beside an XHGui service", async () => {
    for (const web of [
      await planWeb({}),
      await planWeb({ xhprof: false }),
      await planWeb({ extensions: ["xhprof"] }),
    ]) {
      expect(inlineTargets(web)).not.toContain(COLLECTOR);
      expect(inlineTargets(web)).not.toContain(COLLECTOR_INI);
      expect(web.environment.LANDO_XHGUI_URL).toBeUndefined();
      expect(web.dependsOn.map((dependency) => String(dependency.service))).not.toContain("xhgui");
    }
  });

  test("finds the XHGui service whatever its name and port are, for every PHP service that profiles", async () => {
    const { services } = await plan({
      web: { type: "php:8.3", xhprof: true },
      api: { type: "php:8.4", via: "fpm", xhprof: true },
      profiles: { type: "xhgui", port: 8142 },
    });

    expect(service(services, "web").environment.LANDO_XHGUI_URL).toBe("http://profiles:8142");
    expect(service(services, "api").environment.LANDO_XHGUI_URL).toBe("http://profiles:8142");
  });

  test("gives a worker that copies the service the same collector and optional dependency", async () => {
    const { services } = await plan({
      web: { type: "php:8.3", xhprof: true },
      worker: { from: "web", command: "php worker.php" },
      xhgui,
    });
    const worker = service(services, "worker");

    expect(inlineTargets(worker)).toEqual(expect.arrayContaining([COLLECTOR, COLLECTOR_INI]));
    expect(worker.environment.LANDO_XHGUI_URL).toBe("http://xhgui:80");
    expect(worker.dependsOn).toContainEqual(expect.objectContaining({ service: "xhgui", required: false }));
  });

  test("builds XHProf in one step with the listed extensions, after the baseline and before what can use them", async () => {
    const { services } = await plan({
      web: {
        type: "php:8.3",
        xhprof: true,
        extensions: ["redis", "igbinary"],
        xdebug: true,
        composer: { packages: { "phpstan/phpstan": "^1.11" } },
        build: { artifact: ["php -m"] },
      },
      worker: { from: "web", command: "php worker.php" },
      xhgui,
    });
    const web = service(services, "web");
    const steps = buildSteps(web).map(({ id }) => id);
    const command = extensionsCommand(web);

    expect(steps.filter((id) => id === PHP_EXTENSIONS_STEP_ID)).toHaveLength(1);
    const order = [
      "service-lando.php:composer",
      PHP_EXTENSIONS_STEP_ID,
      "service-lando.php:xdebug",
      "service-lando.php:composer-packages",
    ].map((id) => steps.indexOf(id));
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
    expect(steps.at(-1)).not.toStartWith("service-lando.php:");

    const enabled = [...command.matchAll(/docker-php-ext-enable (\S+)/gu)].map(([, name]) => name);
    expect(enabled).toEqual(["igbinary", "redis", "xhprof"]);
    // The XHProf release keeps its source one directory down.
    expect(command).toMatch(/cd \/tmp\/xhprof-[\d.]+\/extension && phpize/u);
    expect(extensionsCommand(service(services, "worker"))).toBe(command);
  });

  test("works together with ini:, xdebug: and a read-only app mount", async () => {
    const web = await planWeb({
      xhprof: true,
      xdebug: true,
      ini: { memory_limit: "256M" },
      appMount: { target: "/app", readOnly: true },
    });

    expect(inlineTargets(web)).toEqual(expect.arrayContaining([COLLECTOR, COLLECTOR_INI]));
  });
});

describe("refuses xhprof: true", () => {
  test.each([
    ["with its own image", { image: "acme/php:1" }, "Remove image:"],
    ["with its own build", { build: { context: "." } }, "Remove the build context"],
  ])("%s", async (_case, input, fix) => {
    const { issues } = await refusal({ web: { type: "php:8.3", xhprof: true, ...input }, xhgui });

    expect(issues).toEqual([
      expect.objectContaining({
        path: "services.web.xhprof",
        reason: "xhprof.author-owned-runtime",
        text: expect.stringContaining(fix),
      }),
    ]);
  });

  test("when ini: sets auto_prepend_file, which loads the collector", async () => {
    const authored = { type: "php:8.3", ini: { auto_prepend_file: "/app/prepend.php" } };

    const { issues } = await refusal({ web: { ...authored, xhprof: true }, xhgui });

    expect(issues).toEqual([
      expect.objectContaining({
        path: "services.web.ini.auto_prepend_file",
        reason: "settings.managed-key",
        text: expect.stringContaining("set xhprof: false"),
      }),
    ]);
    await expect(plan({ web: authored })).resolves.toBeDefined();
  });

  test("when open_basedir would keep PHP from reading the collector", async () => {
    const withBasedir = (open_basedir: string) => ({
      web: { type: "php:8.3", xhprof: true, ini: { open_basedir } },
      xhgui,
    });

    const { issues } = await refusal(withBasedir("/app:/tmp"));

    expect(issues).toEqual([
      expect.objectContaining({
        path: "services.web.ini.open_basedir",
        reason: "xhprof.open-basedir",
        text: expect.stringContaining('"/app:/tmp:/usr/local/etc/php/conf.d"'),
      }),
    ]);
    await expect(plan(withBasedir("/app:/tmp:/usr/local/etc/php/conf.d"))).resolves.toBeDefined();
  });

  test("when an authored mount would hide the collector", async () => {
    const { issues } = await refusal({
      web: {
        type: "php:8.3",
        xhprof: true,
        mounts: [{ type: "bind", source: "./conf.d", target: "/usr/local/etc/php/conf.d" }],
      },
      xhgui,
    });

    expect(issues).toEqual([
      expect.objectContaining({ path: "services.web.xhprof", reason: "settings.reserved-mount" }),
    ]);
  });

  test("without an XHGui service, and shows the lines to add", async () => {
    const { issues, remediation } = await refusal({
      web: { type: "php:8.3", xhprof: true },
      api: { type: "php:8.4", xhprof: true },
    });

    expect(issues.map(({ path }) => path)).toEqual(["services.web.xhprof", "services.api.xhprof"]);
    expect(remediation).toContain("  xhgui:\n    type: xhgui");
  });

  test("with two XHGui services, and names both", async () => {
    const { issues } = await refusal({ web: { type: "php:8.3", xhprof: true }, xhgui, second: xhgui });

    expect(issues).toEqual([
      expect.objectContaining({
        path: "services.web.xhprof",
        text: expect.stringMatching(/xhgui.*second|second.*xhgui/u),
      }),
    ]);
  });
});

test("warns on a service that serves no web requests", async () => {
  const reasons = async (input: Authored) =>
    (
      await serviceWarnings(php83ServiceType, phpServiceFeature, { type: "php:8.3", xhprof: true, ...input })
    ).map(({ reason }) => reason);

  expect(await reasons({ via: "cli" })).toContain("xhprof.no-web-requests");
  expect(await reasons({ via: "cli", command: "php -S 0.0.0.0:80" })).not.toContain("xhprof.no-web-requests");
  expect(await reasons({})).not.toContain("xhprof.no-web-requests");
});

test("adds lando xhprof commands only to a profiled service", async () => {
  const tooling = async (input: Authored) =>
    Object.keys(
      (
        await Effect.runPromise(
          php83ServiceType.resolve({
            name: "web",
            service: decode({ type: "php:8.3", ...input }),
            appRoot: "/srv/apps/xhprof",
            metadata: { resolvedAt: "2026-12-24T00:00:00Z", source: "php-xhprof.test", runtime: 4 },
          }),
        )
      ).tooling ?? {},
    ).filter((name) => name !== "composer");

  expect(await tooling({ xhprof: true })).toEqual(["xhprof", "xhprof:web"]);
  expect(await tooling({ xhprof: true, xdebug: true })).toEqual(
    expect.arrayContaining(["xdebug", "xhprof", "xhprof:web"]),
  );
  expect(await tooling({})).toEqual([]);
});
