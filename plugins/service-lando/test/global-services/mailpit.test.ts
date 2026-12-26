import { describe, expect, test } from "bun:test";
import { ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import mailpitGlobalService from "../../src/global-services/mailpit.ts";
import {
  MAILPIT_DASHBOARD_HOSTNAME_EXPRESSION,
  MAILPIT_IMAGE,
  MAILPIT_SHARED_NETWORK_HOST,
  MAILPIT_SMTP_PORT,
  MAILPIT_WEB_PORT,
} from "../../src/mailpit-constants.ts";

const decodeConfig = async (): Promise<ServiceConfig> => {
  const value = await Effect.runPromise(mailpitGlobalService);
  return Schema.decodeUnknownSync(Schema.toType(ServiceConfig))(value);
};

describe("mailpit global service ServiceConfig", () => {
  test("default export is an Effect producing a valid ServiceConfig", async () => {
    const config = await decodeConfig();
    expect(config.api).toBe(4);
    expect(config.type).toBe("compose");
  });

  test("uses a pinned Mailpit image", async () => {
    const config = await decodeConfig();
    expect(config.image).toBe(MAILPIT_IMAGE);
    expect(MAILPIT_IMAGE.startsWith("docker.io/axllent/mailpit:v")).toBe(true);
  });

  test("opts out of the per-app source mount", async () => {
    const config = await decodeConfig();
    expect(config.appMount).toBe(false);
  });

  test("declares SMTP and web UI as internal endpoints reached over the shared network and Traefik route", async () => {
    const config = await decodeConfig();
    const endpoints = config.endpoints ?? [];
    expect(endpoints).toContainEqual({ kind: "internal", port: MAILPIT_SMTP_PORT, protocol: "tcp" });
    expect(endpoints).toContainEqual({ kind: "internal", port: MAILPIT_WEB_PORT, protocol: "http" });
    expect(MAILPIT_SMTP_PORT).toBe(1025);
    expect(MAILPIT_WEB_PORT).toBe(8025);
  });

  test("declares the shared SMTP network hostname", async () => {
    const config = await decodeConfig();
    expect(MAILPIT_SHARED_NETWORK_HOST).toBe("mailpit.global.internal");
    expect(config.hostnames).toContain(MAILPIT_SHARED_NETWORK_HOST);
  });

  test("leaves the web UI domain expression for the global planner", async () => {
    const config = await decodeConfig();
    const routes = config.routes ?? [];
    const webRoute = routes.find(
      (route): route is Exclude<(typeof routes)[number], string> =>
        typeof route !== "string" && route.hostname === MAILPIT_DASHBOARD_HOSTNAME_EXPRESSION,
    );
    expect(webRoute).toBeDefined();
    expect(webRoute?.hostname).toBe("mailpit.{{ router.defaultDomain }}");
    expect(webRoute?.endpoint).toBe(MAILPIT_WEB_PORT);
  });
});
