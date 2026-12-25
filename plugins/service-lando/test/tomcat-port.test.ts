import { describe, expect, test } from "bun:test";
import { PortablePath, ServiceConfig } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";
import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { TOMCAT_CATALOG } from "../src/services/generated/tomcat-catalog.ts";
import {
  TOMCAT_ROOT_CONTEXT_PATH,
  TOMCAT_SERVER_XML_PATH,
  tomcat10ServiceType,
  tomcat11ServiceType,
  tomcat9ServiceType,
  tomcatServiceType,
} from "../src/services/tomcat.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { buildStepsOf, inlineMountFrom } from "./support/error-pages.ts";

const planTomcat = (definition: unknown, serviceType: ServiceType = tomcatServiceType) =>
  composeServicePlan({
    serviceType,
    service: Schema.decodeUnknownSync(ServiceConfig)(definition),
    appRoot: "/srv/apps/tomcat",
    metadata: { resolvedAt: "2026-10-15T00:00:00Z", source: "/srv/apps/tomcat/.lando.yml", runtime: 4 },
  });

const serverXmlMount = (plan: Awaited<ReturnType<typeof planTomcat>>) =>
  inlineMountFrom(plan, TOMCAT_SERVER_XML_PATH);

describe("Tomcat authored HTTP port", () => {
  test.each([undefined, 8080, 9090, 65535])(
    "delivers the owned configuration as an inline mount at port %p",
    async (port) => {
      // Given: an owned catalog image, including the omitted-port path.
      const selectedPort = port ?? 8080;
      const plan = await planTomcat({ type: "tomcat", ...(port === undefined ? {} : { port }) });

      // Then: both catalog files arrive as read-only inline mounts, with no image build.
      expect(serverXmlMount(plan)).toEqual({
        type: "inline",
        target: PortablePath.make(TOMCAT_SERVER_XML_PATH),
        content: TOMCAT_CATALOG["11"].serverXml.replace("{{HTTP_PORT}}", String(selectedPort)),
        mode: 0o444,
        readOnly: true,
        origin: "service",
      });
      expect(inlineMountFrom(plan, TOMCAT_ROOT_CONTEXT_PATH)).toEqual({
        type: "inline",
        target: PortablePath.make(TOMCAT_ROOT_CONTEXT_PATH),
        content: '<Context docBase="/app"><Resources cachingAllowed="false"/></Context>\n',
        mode: 0o444,
        readOnly: true,
        origin: "service",
      });
      expect(buildStepsOf(plan)).toEqual([]);
      expect(plan.endpoints).toContainEqual({
        kind: "internal",
        port: selectedPort,
        protocol: "http",
        name: "web",
        primary: true,
      });
      expect(plan.healthcheck).toEqual(tcpProbe(selectedPort, 20));
    },
  );

  test.each([
    ["tomcat:9", TOMCAT_CATALOG["9"].image, tomcat9ServiceType],
    ["tomcat:10", TOMCAT_CATALOG["10"].image, tomcat10ServiceType],
    ["tomcat:11", TOMCAT_CATALOG["11"].image, tomcat11ServiceType],
  ] as const)("owns the planner-stamped catalog image for %s", async (type, image, serviceType) => {
    // Given / When: a versioned catalog image stamped into the service by the planner.
    const plan = await planTomcat({ type, image, port: 9090 }, serviceType);
    // Then: the paired configuration still belongs to Lando.
    const content = serverXmlMount(plan)?.content;
    expect(content).toContain('<Connector port="9090" protocol="HTTP/1.1"');
    const active = content?.replace(/<!--[\s\S]*?-->/gu, "");
    expect(active?.includes('maxParameterCount="1000"')).toBe(type !== "tomcat:11");
  });

  test.each([
    { type: "tomcat", image: "tomcat:11-jre21", port: 9090 },
    { type: "tomcat", image: "acme/tomcat:custom", port: 9090 },
    { type: "tomcat", build: { context: "." }, port: 9090 },
  ])("leaves the connector alone for %j", async (definition) => {
    // Given / When: an author-owned image configuration.
    const plan = await planTomcat(definition);
    // Then: no listener mutation is scheduled.
    expect(serverXmlMount(plan)).toBeUndefined();
    expect(inlineMountFrom(plan, TOMCAT_ROOT_CONTEXT_PATH)).toBeUndefined();
  });

  test("preserves authored process fields when it moves the catalog listener", async () => {
    // Given: a catalog service with an explicit launcher and debug command.
    const command = ["catalina.sh", "jpda", "run"];
    const entrypoint = ["/custom-entrypoint"];
    // When: its authored port is planned.
    const plan = await planTomcat({ type: "tomcat", port: 9090, command, entrypoint });
    // Then: Lando's listener configuration does not replace the author's process.
    expect(serverXmlMount(plan)).toBeDefined();
    expect(plan.command).toEqual(command);
    expect(plan.entrypoint).toEqual(entrypoint);
  });

  test("rejects catalog primary port colliding with the shutdown listener", async () => {
    await expect(planTomcat({ type: "tomcat", port: 8005 })).rejects.toMatchObject({
      issues: [
        {
          path: ["port"],
          message: expect.stringContaining("shutdown listener"),
          suggestion: "Set port: to another TCP port number.",
        },
      ],
    });
  });

  test.each([
    { type: "tomcat", image: "acme/tomcat:custom", port: 8005 },
    { type: "tomcat", build: { context: "." }, port: 8005 },
    { type: "tomcat", port: 8005, volumes: ["./server.xml:/usr/local/tomcat/conf/server.xml"] },
    { type: "tomcat", port: 8005, volumes: ["./conf:/usr/local/tomcat/conf"] },
    {
      type: "tomcat",
      port: 8005,
      mounts: [{ type: "bind", source: "./conf", target: "/usr/local/tomcat/conf" }],
    },
  ])("allows reclaiming 8005 when server.xml is author-owned: %j", async (definition) => {
    const plan = await planTomcat(definition);
    expect(serverXmlMount(plan)).toBeUndefined();
    expect(plan.endpoints).toContainEqual(expect.objectContaining({ port: 8005, primary: true }));
    expect(plan.listenerAuthority).toMatchObject({
      owner: "image",
      daemon: "Tomcat",
      setting: '<Connector port="8005">',
      file: "server.xml",
      port: 8005,
    });
  });

  test("keeps shutdown reserved when the catalog image is explicitly authored", async () => {
    await expect(
      planTomcat({ type: "tomcat:11", image: TOMCAT_CATALOG["11"].image, port: 8005 }, tomcat11ServiceType),
    ).rejects.toMatchObject({
      issues: [{ path: ["port"], message: expect.stringContaining("shutdown listener") }],
    });
  });

  test("hints custom images about the HTTP connector", async () => {
    const plan = await planTomcat({ type: "tomcat", image: "acme/tomcat:custom", port: 9090 });
    expect(plan.listenerAuthority).toMatchObject({
      owner: "image",
      daemon: "Tomcat",
      setting: '<Connector port="9090">',
      file: "server.xml",
      port: 9090,
    });
  });

  test.each([
    ["server.xml", "./server.xml:/usr/local/tomcat/conf/server.xml"],
    ["its directory", "./conf:/usr/local/tomcat/conf"],
  ])("hints an authored mount over %s about the HTTP connector", async (_label, volume) => {
    const plan = await planTomcat({ type: "tomcat", port: 9090, volumes: [volume] });
    expect(serverXmlMount(plan)).toBeUndefined();
    expect(plan.listenerAuthority).toMatchObject({
      owner: "image",
      daemon: "Tomcat",
      setting: '<Connector port="9090">',
      file: "server.xml",
      port: 9090,
    });
  });

  test("claims no authority when an authored mount replaces only the ROOT context", async () => {
    const plan = await planTomcat({
      type: "tomcat",
      port: 9090,
      volumes: [`./ROOT.xml:${TOMCAT_ROOT_CONTEXT_PATH}`],
    });
    expect(serverXmlMount(plan)).toBeDefined();
    expect(plan.listenerAuthority).toBeUndefined();
  });
});
