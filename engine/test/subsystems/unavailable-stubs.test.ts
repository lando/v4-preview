import { expect, test } from "bun:test";
import { CaError, ProxyApplyError } from "@lando/sdk/errors";
import { AppId, appIdentityKey } from "@lando/sdk/schema";
import { CertificateAuthority, RouterService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import * as Certs from "../../src/subsystems/certs/api.ts";
import * as Router from "../../src/subsystems/proxy/api.ts";

test.each(["first-app", "second-app"])("unavailable route application retains app id %s", async (id) => {
  const result = await Effect.runPromise(
    Effect.flatMap(RouterService, (router) =>
      router.applyRoutes([], {
        id: AppId.make(id),
        kind: "user" as const,
        ownerKey: appIdentityKey("owner", `/tmp/${id}`),
      }),
    ).pipe(Effect.provide(Router.layerUnavailable), Effect.result),
  );
  expect(result).toEqual(
    Result.fail(
      new ProxyApplyError({
        message:
          "RouterService is not selected. Install and select the bundled Traefik router plugin, then run `lando setup` to provision the global app.",
        proxyId: "unavailable",
        app: id,
        remediation:
          "Install a RouterService plugin and set `defaultRouterService` to an installed router id.",
      }),
    ),
  );
});

test("unavailable certificates preserve setup, root, and issuance errors", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const ca = yield* CertificateAuthority;
      return {
        id: ca.id,
        setup: yield* ca.setup({ force: false }).pipe(Effect.result),
        root: yield* ca.root.pipe(Effect.result),
        issue: yield* ca.issueCert({ cn: "test", sans: ["test"] }).pipe(Effect.result),
      };
    }).pipe(Effect.provide(Certs.layerUnavailable)),
  );
  const failure = Result.fail(
    new CaError({
      message: "CertificateAuthority requires @lando/ca-mkcert. Run `lando setup` to install the CA.",
      caId: "unavailable",
      remediation:
        "Install a certificate-authority plugin with `lando setup` and select it as the active CA, then re-run.",
    }),
  );
  expect(result).toEqual({ id: "unavailable", setup: failure, root: failure, issue: failure });
});
