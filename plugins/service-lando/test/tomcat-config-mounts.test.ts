import { describe, expect, test } from "bun:test";
import { PortablePath, ServiceConfig, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";
import { TOMCAT_CATALOG } from "../src/services/generated/tomcat-catalog.ts";
import {
  TOMCAT_ROOT_CONTEXT_PATH,
  TOMCAT_SERVER_XML_PATH,
  tomcat10ServiceType,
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

const inlineMountTargets = (plan: ServicePlan): ReadonlyArray<string> =>
  plan.mounts.filter((mount) => mount.type === "inline").map((mount) => mount.target);

describe("Tomcat configuration mounts", () => {
  test.each([
    [{}, "/app"],
    [{ webroot: "target/myapp" }, "/app/target/myapp"],
    [{ appMount: { target: "/site" } }, "/site"],
    [{ webroot: "/srv/www" }, "/srv/www"],
    [{ command: ["catalina.sh", "jpda", "run"] }, "/app"],
    [{ appMount: false, webroot: "/srv/www" }, "/srv/www"],
  ])("writes the ROOT context for %j", async (definition, docBase) => {
    // Given: a Tomcat service using the catalog image.
    // When: its runtime plan is composed.
    const plan = await planTomcat({ type: "tomcat", ...definition });
    // Then: an inline ROOT mount points at the webroot beside Lando's server config.
    expect(inlineMountFrom(plan, TOMCAT_ROOT_CONTEXT_PATH)).toEqual({
      type: "inline",
      target: PortablePath.make(TOMCAT_ROOT_CONTEXT_PATH),
      content: `<Context docBase="${docBase}"><Resources cachingAllowed="false"/></Context>\n`,
      mode: 0o444,
      readOnly: true,
      origin: "service",
    });
    expect(inlineMountFrom(plan, TOMCAT_SERVER_XML_PATH)).toBeDefined();
    expect(buildStepsOf(plan)).toEqual([]);
    if ("appMount" in definition && definition.appMount === false) {
      expect(plan.environment.LANDO_WEBROOT).toBeUndefined();
    } else {
      expect(plan.environment.LANDO_WEBROOT).toBe(docBase);
    }
    if ("command" in definition) expect(plan.command).toEqual(definition.command);
  });

  test("an authored mount replaces and suppresses Lando's inline config mounts", async () => {
    const plan = await planTomcat({
      type: "tomcat",
      mounts: [{ source: "./server.xml", target: TOMCAT_SERVER_XML_PATH, readOnly: true }],
    });
    expect(inlineMountTargets(plan)).toEqual([TOMCAT_ROOT_CONTEXT_PATH]);
    expect(plan.mounts).toContainEqual(
      expect.objectContaining({ type: "bind", origin: "authored", target: TOMCAT_SERVER_XML_PATH }),
    );

    const ancestor = await planTomcat({
      type: "tomcat",
      mounts: [{ source: "./conf", target: "/usr/local/tomcat/conf", readOnly: true }],
    });
    expect(inlineMountTargets(ancestor)).toEqual([]);
    expect(ancestor.mounts).toContainEqual(
      expect.objectContaining({ origin: "authored", target: "/usr/local/tomcat/conf" }),
    );
  });

  test("leaves configuration in an authored custom image untouched", async () => {
    // Given: an image outside the catalog.
    // When: its Tomcat service is planned.
    const plan = await planTomcat({ type: "tomcat", image: "acme/tomcat:custom" });
    // Then: Lando does not assume ownership of the image's configuration.
    expect(inlineMountTargets(plan)).toEqual([]);
    expect(buildStepsOf(plan)).toEqual([]);
  });

  test("configures ROOT when the catalog image is explicitly authored", async () => {
    // Given / When: an explicitly authored image equal to the selected catalog image.
    const plan = await planTomcat(
      { type: "tomcat:10", image: TOMCAT_CATALOG["10"].image },
      tomcat10ServiceType,
    );
    // Then: the image retains Lando-owned configuration.
    expect(plan.mounts).toContainEqual(
      expect.objectContaining({
        type: "inline",
        target: PortablePath.make(TOMCAT_ROOT_CONTEXT_PATH),
        content: '<Context docBase="/app"><Resources cachingAllowed="false"/></Context>\n',
      }),
    );
  });
});
