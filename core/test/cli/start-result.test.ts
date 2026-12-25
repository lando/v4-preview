import { describe, expect, test } from "bun:test";

import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import type { StartAppResult } from "@lando/sdk/app";
import type { ServiceRoute } from "@lando/sdk/schema";
import type { UiRow, UiSection } from "@lando/sdk/ui";
import { startOptionsFromInput, startSpec } from "../../src/cli/command-specs/app-lifecycle.ts";
import { buildStartSummary, renderStartAppResult } from "../../src/cli/commands/start-result.ts";
import type { RenderContext } from "../../src/cli/renderer-boundary.ts";
import { renderedText } from "../_support/rendered-text.ts";
import { connections, routeRow } from "./connection-fixtures";

const ESC = String.fromCharCode(27);
const PINK = `${ESC}[95m`;
const GREEN = `${ESC}[32m`;

const expectRail = (text: string, width: number): void => {
  expect(text.startsWith("\n")).toBe(true);
  expect(text.startsWith("\n\n")).toBe(false);
  const lines = text
    .split("\n")
    .map((line) => stripAnsi(line))
    .filter((line) => line.length > 0);
  expect(lines.length).toBeGreaterThan(2);
  for (const line of lines) {
    expect(displayWidth(line)).toBeLessThanOrEqual(width);
    expect(line).not.toMatch(/[╮╯┤]/u);
  }
  expect(lines[0]?.startsWith("╭─")).toBe(true);
  expect(lines.some((line) => line.startsWith("╰─"))).toBe(true);
  expect(text).toContain(PINK);
  expect(text).not.toContain("BOOMSHAKALAKA");
};

const sectionRows = (section: UiSection | undefined): ReadonlyArray<UiRow> =>
  section?.blocks.flatMap((block) => (block._tag === "rows" ? block.rows : [])) ?? [];

const sectionEmpty = (section: UiSection | undefined): string | undefined =>
  section?.blocks.find((block) => block._tag === "rows")?.empty;

const visible = (text: string): string => stripAnsi(text);

const decorated = (columns = 80): RenderContext => ({
  colorMode: "auto",
  mode: "lando",
  format: "text",
  columns,
  isTTY: true,
});

const readyResult: StartAppResult = {
  app: "my-app",
  servicesStarted: [
    {
      name: "web",
      state: "running",
      connections: connections(["http://localhost:3000"]),
      routes: [
        routeRow({
          host: "my-app.lndo.site",
          protocol: "https",
          port: 443,
          pathPrefix: "",
          hostMatch: "exact",
          url: "https://my-app.lndo.site",
        }),
      ],
    },
    { name: "database", state: "ready", connections: connections(["tcp://localhost:5432"]), routes: [] },
  ],
};

const mixedResult: StartAppResult = {
  app: "my-app",
  servicesStarted: [
    { name: "web", state: "running", connections: connections(["http://localhost:3000"]), routes: [] },
    {
      name: "database",
      state: "completed",
      connections: connections(["tcp://localhost:5432"], "host", "inactive"),
      routes: [],
    },
  ],
};

const emptyResult: StartAppResult = { app: "my-app", servicesStarted: [] };

test.each([true, false])(
  "start recommends hostname selection only for patterns (present=%s)",
  (hasPattern) => {
    const servicesStarted = readyResult.servicesStarted.map((service) =>
      hasPattern && service.name === "web"
        ? {
            ...service,
            routes: [
              ...service.routes,
              routeRow({
                host: "*.wild.test",
                hostMatch: "pattern",
                protocol: "https",
                port: 443,
                pathPrefix: "",
              }),
            ],
          }
        : service,
    );
    const sections = buildStartSummary({ ...readyResult, servicesStarted }).sections ?? [];
    const sectionsWithHint = sections.filter((section) =>
      section.blocks.some(
        (block) =>
          block._tag === "list" &&
          block.items.some((item) =>
            (typeof item === "string" ? item : item.text).includes("lando open <hostname>"),
          ),
      ),
    );
    expect(sectionsWithHint.map(({ title }) => title)).toEqual(hasPattern ? ["Route patterns"] : []);
  },
);

test("lists both schemes of a pending exact route without linking either", () => {
  const pending: ServiceRoute = {
    host: "demo.lndo.site",
    hostMatch: "exact",
    pathPrefix: "/pending",
    endpoint: { port: 3000, transport: "tcp", names: [], primary: true },
    protocol: "https",
    binding: "pending",
    state: "inactive",
  };
  const summary = buildStartSummary({
    app: "demo",
    servicesStarted: [
      {
        name: "web",
        state: "running",
        connections: [],
        routes: [{ ...pending, protocol: "http" }, pending],
      },
    ],
  });
  expect(sectionRows(summary.sections?.find((section) => section.title === "Host"))).toEqual([
    { label: "demo.lndo.site/pending → 3000/tcp [https; pending · not published; inactive]" },
    { label: "demo.lndo.site/pending → 3000/tcp [http; pending · not published; inactive]" },
  ]);
});

const stayedDownResult: StartAppResult = {
  app: "my-app",
  servicesStarted: [
    { name: "web", state: "running", connections: connections(["http://localhost:3000"]), routes: [] },
  ],
  servicesStayedDown: ["redis", "worker"],
};

const duplicateResult: StartAppResult = {
  app: "my-app",
  servicesStarted: [
    {
      name: "web",
      state: "running",
      connections: connections(["http://localhost:3000", "https://my-app.lndo.site"]),
      routes: [],
    },
    {
      name: "api",
      state: "running",
      connections: connections(["http://localhost:3000", "http://localhost:8080"]),
      routes: [],
    },
  ],
};

const cjkResult: StartAppResult = {
  app: "my-app",
  servicesStarted: [
    {
      name: "你好世界-web",
      state: "running",
      routes: [],
      connections: [
        ...connections(["http://localhost:3000"]),
        ...connections(["http://你好世界-web:3000"], "app"),
      ],
    },
    {
      name: "데이터베이스",
      state: "ready",
      connections: connections(["tcp://데이터베이스:5432"], "app"),
      routes: [],
    },
  ],
};

const oneReadyResult: StartAppResult = {
  app: "my-app",
  servicesStarted: [
    { name: "web", state: "running", connections: connections(["http://localhost:3000"]), routes: [] },
  ],
};

// A moved database port: reachable from other services on the app network only.
const appNetworkResult: StartAppResult = {
  app: "my-app",
  servicesStarted: [
    {
      name: "web",
      state: "running",
      connections: [...connections(["https://my-app.lndo.site"]), ...connections(["http://web:3000"], "app")],
      routes: [],
    },
    { name: "db", state: "ready", connections: connections(["tcp://db:3307"], "app"), routes: [] },
    { name: "worker", state: "completed", connections: [], routes: [] },
  ],
};

describe("renderStartAppResult decorated ready", () => {
  test("renders an open-right rail ready summary when every service is running or ready", () => {
    const out = renderStartAppResult(readyResult, decorated());
    expectRail(out, 80);
    const plain = visible(out);
    expect(plain).toBe(
      [
        "",
        "╭─ Started",
        "│ my-app is ready",
        "│",
        "├─ Host",
        "│ https://my-app.lndo.site",
        "│ http://localhost:3000",
        "│ tcp://localhost:5432",
        "│",
        "├─ Services",
        "│ ✓ web  running",
        "│ ✓ database  ready",
        "│",
        "├─ Next",
        "│ lando info",
        "│ lando logs",
        "│ lando exec <service> -- <command>",
        "╰─ 2 services ready",
      ].join("\n"),
    );
    expect(out).not.toContain("[OK]");
    expect(out).toContain(GREEN);
    expect(plain).not.toContain("STARTING");
    expect(plain).not.toContain("Not fully ready");
    expect(plain).not.toContain("endpoints");
  });

  test("lists unique published endpoints HTTPS-first then HTTP then other", () => {
    const out = visible(renderStartAppResult(duplicateResult, decorated()));
    const httpsUrl = out.indexOf("https://my-app.lndo.site");
    const http3000 = out.indexOf("http://localhost:3000");
    const http8080 = out.indexOf("http://localhost:8080");
    const services = out.indexOf("Services");
    expect(httpsUrl).toBeGreaterThan(-1);
    expect(http3000).toBeGreaterThan(httpsUrl);
    expect(http8080).toBeGreaterThan(http3000);
    expect(services).toBeGreaterThan(http8080);
    expect(out.split("http://localhost:3000").length - 1).toBe(1);
  });

  test("singularizes the ready footer for one service", () => {
    expect(buildStartSummary(oneReadyResult).footer).toBe("1 service ready");
    expect(visible(renderStartAppResult(oneReadyResult, decorated()))).toContain("1 service ready");
  });
});

describe("renderStartAppResult completed jobs", () => {
  test("renders completed jobs as a successful rail summary", () => {
    const out = renderStartAppResult(mixedResult, decorated());
    expectRail(out, 80);
    const plain = visible(out);
    expect(plain).toBe(
      [
        "",
        "╭─ Started",
        "│ my-app is ready",
        "│",
        "├─ Host",
        "│ http://localhost:3000",
        "│ tcp://localhost:5432 [inactive]",
        "│",
        "├─ Services",
        "│ ✓ web  running",
        "│ ✓ database  completed",
        "│",
        "├─ Next",
        "│ lando info",
        "│ lando logs",
        "│ lando exec <service> -- <command>",
        "╰─ 1 service ready; 1 completed",
      ].join("\n"),
    );
    expect(sectionRows(buildStartSummary(mixedResult).sections?.[1])[1]?.tone).toBe("ok");
    expect(out).not.toContain("[OK]");
  });

  test("notes an empty service list in a successful empty app", () => {
    const out = renderStartAppResult(emptyResult, decorated());
    expectRail(out, 80);
    const plain = visible(out);
    expect(plain).toContain("my-app is ready");
    expect(plain).toContain("Started");
    expect(plain).toContain("No services were started.");
    expect(plain).toContain("No published endpoints.");
    expect(plain).toContain("0 services ready");
  });

  test("uses successful rebuild output for completed jobs", () => {
    const summary = buildStartSummary(mixedResult, "rebuild");
    expect(summary.title).toBe("Rebuilt");
    expect(summary.tone).toBe("ok");
    expect(summary.footer).toBe("1 service ready; 1 completed");
  });
});

describe("buildStartSummary service rows", () => {
  test("omits per-service endpoint fields because URLs already list them", () => {
    const web = sectionRows(buildStartSummary(readyResult).sections?.[1])[0];
    expect(web?.fields).toBeUndefined();
    expect(web?.detail).toBeUndefined();
    expect(web?.label).toBe("web");
    expect(web?.value).toBe("running");
  });

  test("uses Started and URLs/Services labels when fully ready", () => {
    const summary = buildStartSummary(readyResult);
    expect(summary.nextCommands).toEqual(["info", "logs", "exec"]);
    expect(summary.nextSteps).toBeUndefined();
    expect(summary.title).toBe("Started");
    expect(summary.subtitle).toBe("my-app is ready");
    expect(summary.sections?.map((section) => section.title)).toEqual(["Host", "Services"]);
  });

  test("uses Started when a job completed successfully", () => {
    const summary = buildStartSummary(mixedResult);
    expect(summary.nextCommands).toEqual(["info", "logs", "exec"]);
    expect(summary.nextSteps).toBeUndefined();
    expect(summary.title).toBe("Started");
    expect(summary.subtitle).toBe("my-app is ready");
  });
});

describe("renderStartAppResult app-network addresses", () => {
  test("lists app-network addresses under each service row, apart from host URLs", () => {
    const out = renderStartAppResult(appNetworkResult, decorated());
    expectRail(out, 80);
    expect(visible(out)).toBe(
      [
        "",
        "╭─ Started",
        "│ my-app is ready",
        "│",
        "├─ Host",
        "│ https://my-app.lndo.site",
        "│",
        "├─ Services",
        "│ ✓ web  running",
        "│   App Network: http://web:3000",
        "│",
        "│ ✓ db  ready",
        "│   App Network: tcp://db:3307",
        "│",
        "│ ✓ worker  completed",
        "│",
        "├─ Next",
        "│ lando info",
        "│ lando logs",
        "│ lando exec <service> -- <command>",
        "╰─ 2 services ready; 1 completed",
      ].join("\n"),
    );
  });

  test("keeps an internal-only database out of the URL section", () => {
    const summary = buildStartSummary(appNetworkResult);
    expect(sectionRows(summary.sections?.[0]).map((row) => row.label)).toEqual(["https://my-app.lndo.site"]);
    expect(sectionRows(summary.sections?.[1])).toEqual([
      {
        label: "web",
        tone: "ok",
        value: "running",
        fields: [{ label: "App Network", value: "http://web:3000" }],
      },
      { label: "db", tone: "ok", value: "ready", fields: [{ label: "App Network", value: "tcp://db:3307" }] },
      { label: "worker", tone: "ok", value: "completed" },
    ]);
  });

  test("notes missing host URLs even when every service has an app-network address", () => {
    const summary = buildStartSummary({
      app: "my-app",
      servicesStarted: [
        { name: "db", state: "ready", connections: connections(["tcp://db:3307"], "app"), routes: [] },
      ],
    });
    expect(sectionRows(summary.sections?.[0])).toEqual([]);
    expect(sectionEmpty(summary.sections?.[0])).toBe("No published endpoints.");
    expect(sectionRows(summary.sections?.[1])[0]?.fields).toEqual([
      { label: "App Network", value: "tcp://db:3307" },
    ]);
  });

  test("keeps the plain one-liner host-first with internal addresses after", () => {
    expect(renderStartAppResult(appNetworkResult)).toBe(
      "ready: my-app - web (running) Host: https://my-app.lndo.site App Network: http://web:3000; db (ready) App Network: tcp://db:3307; worker (completed) no endpoints",
    );
  });

  test("wraps app-network fields within a small terminal width", () => {
    expectRail(renderStartAppResult(appNetworkResult, decorated(36)), 36);
  });
});

describe("renderStartAppResult non-decorated compatibility", () => {
  test("keeps the ready: one-liner without context", () => {
    expect(renderStartAppResult(readyResult)).toBe(
      "ready: my-app - web (running) Host: http://localhost:3000, https://my-app.lndo.site; database (ready) Host: tcp://localhost:5432",
    );
  });

  test("uses ready: for running services and completed jobs", () => {
    expect(renderStartAppResult(mixedResult)).toBe(
      "ready: my-app - web (running) Host: http://localhost:3000; database (completed) Host: tcp://localhost:5432 [inactive]",
    );
  });

  test("uses ready: when an empty app succeeds", () => {
    expect(renderStartAppResult(emptyResult)).toBe("ready: my-app");
  });

  test("lists services that stayed down on a selected start", () => {
    expect(renderStartAppResult(stayedDownResult)).toBe(
      "ready: my-app - web (running) Host: http://localhost:3000; stayed down: redis, worker",
    );
    const plain = visible(renderStartAppResult(stayedDownResult, decorated()));
    expect(plain).toContain("Stayed down");
    expect(plain).toContain("redis");
    expect(plain).toContain("worker");
    expect(plain).toContain("lando start");
  });

  test("stays a plain line in non-TTY lando mode", () => {
    const out = renderStartAppResult(readyResult, {
      colorMode: "auto",
      mode: "lando",
      format: "text",
      columns: 80,
      isTTY: false,
    });
    expect(out).toBe(
      "ready: my-app - web (running) Host: http://localhost:3000, https://my-app.lndo.site; database (ready) Host: tcp://localhost:5432",
    );
    expect(out).not.toContain("╭─");
  });

  test("stays a plain line in plain TTY mode", () => {
    const out = renderStartAppResult(readyResult, {
      colorMode: "auto",
      mode: "plain",
      format: "text",
      columns: 80,
      isTTY: true,
    });
    expect(out.startsWith("ready: my-app")).toBe(true);
    expect(out).not.toContain("╭─");
  });
});

describe("renderStartAppResult wrapping", () => {
  test("stays within a small terminal width", () => {
    expectRail(renderStartAppResult(readyResult, decorated(36)), 36);
  });

  test("keeps CJK service names readable", () => {
    const out = renderStartAppResult(cjkResult, decorated(60));
    expectRail(out, 60);
    const plain = visible(out);
    expect(plain).toContain("你好世界-web");
    expect(plain).toContain("데이터베이스");
    expect(plain).toContain("Started");
  });
});

describe("startSpec render wiring", () => {
  test("returns a declarative UiDocumentResult that paints the rail start summary", () => {
    const out = renderedText(startSpec.render?.(readyResult), decorated(72));
    expect(out).toBeDefined();
    expectRail(out ?? "", 72);
    expect(visible(out ?? "")).toContain("Started");
  });
});

describe("parked start", () => {
  const parkedResult: StartAppResult = {
    app: "my-app",
    servicesStarted: [
      { name: "db", state: "ready", connections: [], routes: [] },
      { name: "web", state: "running", parked: true, connections: [], routes: [] },
    ],
  };

  test("never calls an app with a parked service ready and says how to run its own process", () => {
    const line = renderStartAppResult(parkedResult);
    expect(line.startsWith("started: my-app")).toBe(true);
    expect(line).toContain("web (running, parked)");
    expect(line).toContain("run `lando start`");
    const summary = visible(renderStartAppResult(parkedResult, decorated()));
    expect(summary).not.toContain("is ready");
    expect(summary).toContain("Parked");
    expect(summary).toContain("lando start");
  });

  test("--park carries into the start options only when set", () => {
    expect(startOptionsFromInput({ flags: { service: ["web"], park: true } })).toMatchObject({
      services: ["web"],
      park: true,
    });
    expect(startOptionsFromInput({ flags: { service: ["web"] } })).not.toHaveProperty("park");
  });

  test.each([
    { flags: { park: true }, refused: true },
    { flags: { park: true, service: ["web"] }, refused: false },
    { flags: {}, refused: false },
  ])("--park without --service is refused before the command runs ($flags)", ({ flags, refused }) => {
    const error = startSpec.validateInput({ flags });
    if (!refused) {
      expect(error).toBeUndefined();
      return;
    }
    expect(error).toMatchObject({ _tag: "CommandInputValidationError", field: "park", target: "app:start" });
  });
});
