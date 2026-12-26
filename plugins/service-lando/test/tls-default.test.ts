import { expect, test } from "bun:test";
import { AbsolutePath, type ServiceConfig } from "@lando/sdk/schema";
import { Effect } from "effect";
import { dotnetServiceType } from "../src/services/dotnet.ts";
import { phpmyadminServiceType } from "../src/services/phpmyadmin.ts";
import { tomcatServiceType } from "../src/services/tomcat.ts";
import { varnishServiceType } from "../src/services/varnish.ts";

const resolve = async (serviceType: typeof dotnetServiceType, service: ServiceConfig) =>
  (
    await Effect.runPromise(
      serviceType.resolve({
        name: "web",
        service: { ...service, ...(serviceType.id === "varnish" ? { backend: "app" } : {}) },
        appRoot: AbsolutePath.make("/srv/apps/myapp"),
        appName: "myapp",
        metadata: { resolvedAt: "2026-08-20T00:00:00Z", source: "/srv/apps/myapp/.lando.yml", runtime: 4 },
      }),
    )
  ).normalizedConfig.tls;

test.each([[phpmyadminServiceType], [tomcatServiceType], [dotnetServiceType], [varnishServiceType]])(
  "$id turns its certificate on beside the app's trusted CAs, and lets the app turn it off",
  async (serviceType) => {
    const ca = { certs: ["./certs/corp.pem"], inherit: false };

    expect(await resolve(serviceType, { tls: { ca } })).toEqual({ ca, cert: true });
    expect(await resolve(serviceType, { tls: { ca, cert: false } })).toEqual({ ca, cert: false });
  },
);
