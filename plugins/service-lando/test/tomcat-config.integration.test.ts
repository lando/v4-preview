import { describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { tomcat10ServiceType, tomcat11ServiceType, tomcat9ServiceType } from "../src/services/tomcat.ts";
import { composeCatalogConfigPlan } from "./support/catalog-config-app.ts";
import { acquireLiveApp, acquireTempAppRoot, execUntil, writeFixture } from "./support/live-app-scope.ts";

describe("Tomcat paired catalog configuration live compatibility", () => {
  for (const serviceType of [tomcat9ServiceType, tomcat10ServiceType, tomcat11ServiceType]) {
    for (const port of [undefined, 9090]) {
      test.skipIf(resolveLiveProviderSocket() === undefined)(
        `${serviceType.id} serves ROOT at ${port ?? 8080} with authored startup`,
        async () => {
          // Given
          const socket = resolveLiveProviderSocket();
          if (socket === undefined)
            throw new TypeError("Tomcat live compatibility requires a provider socket");
          const selectedPort = port ?? 8080;
          const expected = `tomcat-${serviceType.id}-${selectedPort}`;
          const observed = await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const appRoot = yield* acquireTempAppRoot("lando-tomcat-config-");
                yield* writeFixture(appRoot, "public/index.html", expected);
                yield* writeFixture(
                  appRoot,
                  "public/scheme.jsp",
                  '<%@ page contentType="text/plain" %>secure=<%= request.isSecure() %> url=<%= request.getRequestURL() %>',
                );
                const plan = yield* composeCatalogConfigPlan({
                  serviceType,
                  slug: `tc-${crypto.randomUUID().slice(0, 8)}`,
                  serviceName: "web",
                  appRoot,
                  source: "tomcat-config.integration.test",
                  service: {
                    type: serviceType.id,
                    webroot: "public",
                    tls: { cert: false },
                    ...(port === undefined ? {} : { port }),
                    entrypoint: [
                      "bash",
                      "-c",
                      'printf entrypoint > /tmp/lando-entrypoint; exec "$@"',
                      "authored-entrypoint",
                    ],
                    command: [
                      "bash",
                      "-c",
                      "set -eu; test -f /tmp/lando-entrypoint; printf command > /tmp/lando-command; exec catalina.sh run",
                    ],
                  },
                });
                const service = plan.services[ServiceName.make("web")];
                if (service === undefined) throw new TypeError("Tomcat service plan missing");
                // When: the catalog image runs unbuilt with its inline server.xml and ROOT.xml mounts.
                const app = yield* acquireLiveApp({ plan, socketPath: socket.socketPath });
                const response = yield* execUntil({
                  app,
                  service: "web",
                  command: ["curl", "--fail", "--silent", `http://127.0.0.1:${selectedPort}/`],
                  accept: (result) => result.exitCode === 0,
                  timeoutMs: 120_000,
                });
                // A new file under the mounted webroot is deployed through the same ROOT context.
                yield* writeFixture(appRoot, "public/redeploy.txt", "redeployed");
                const redeployed = yield* execUntil({
                  app,
                  service: "web",
                  command: ["curl", "--fail", "--silent", `http://127.0.0.1:${selectedPort}/redeploy.txt`],
                  accept: (result) => result.exitCode === 0,
                  timeoutMs: 60_000,
                });
                const writableConf = yield* app.exec("web", [
                  "sh",
                  "-c",
                  "touch /usr/local/tomcat/conf/lando-writable",
                ]);
                // The router's forwarded headers, as Traefik sends them for https://x.lndo.site:8443.
                const forwarded = yield* app.exec("web", [
                  "curl",
                  "--fail",
                  "--silent",
                  "--header",
                  "Host: x.lndo.site:8443",
                  "--header",
                  "X-Forwarded-Proto: https",
                  "--header",
                  "X-Forwarded-Port: 8443",
                  `http://127.0.0.1:${selectedPort}/scheme.jsp`,
                ]);
                const startup = yield* app.exec("web", [
                  "sh",
                  "-c",
                  "cat /tmp/lando-entrypoint /tmp/lando-command",
                ]);
                const oldPort =
                  port === undefined
                    ? undefined
                    : yield* app.exec("web", ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080"]);
                return { response, redeployed, forwarded, startup, oldPort, writableConf };
              }),
            ),
          );
          // Then
          expect(observed.response.stdout).toBe(expected);
          expect(observed.redeployed).toMatchObject({ exitCode: 0, stdout: "redeployed" });
          expect(observed.writableConf.exitCode).toBe(0);
          expect(observed.forwarded).toMatchObject({
            exitCode: 0,
            stdout: "secure=true url=https://x.lndo.site:8443/scheme.jsp",
          });
          expect(observed.startup).toMatchObject({ exitCode: 0, stdout: "entrypointcommand" });
          if (port !== undefined) expect(observed.oldPort?.exitCode).toBe(1);
        },
        600_000,
      );
    }
  }
});
