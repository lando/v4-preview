import { resolveServiceInherit } from "@lando/http-client/network-trust";
import { ConfigService } from "@lando/sdk/services";
import { Effect } from "effect";

import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";
import { resolveSecretsRedactor } from "./secrets-redactor";
import { resolveSetupNetworkTrust } from "./setup-network-trust";

export const networkTrustDoctorStatus = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<DoctorFinding, never, ConfigService> {
  const configService = yield* ConfigService;
  const config = yield* configService.load;
  const proxyUrls: ReadonlyArray<string | undefined> = [
    config.outboundProxy?.http ?? undefined,
    config.outboundProxy?.https ?? undefined,
  ];
  const redactionOptions = {
    sourceEnv: env,
    proxyUrls,
  };
  const { redactor } = yield* resolveSecretsRedactor(redactionOptions);

  const inherit = resolveServiceInherit(config.serviceDefaults);
  return yield* resolveSetupNetworkTrust(config, env).pipe(
    Effect.match({
      onFailure: (error): DoctorFinding => {
        const message = redactor.redactString(error.message);
        const remediation = redactor.redactString(error.remediation);
        return warnCheck({
          name: "network-trust",
          recovery: "manual",
          context: {
            failure: error.kind,
            message,
            remediation,
          },
          solutions: [{ kind: "manual", description: remediation, command: "lando setup" }],
        });
      },
      onSuccess: ({ tls, outboundProxy }): DoctorFinding =>
        passCheckNamed({
          name: "network-trust",
          recovery: "manual",
          context: {
            caConfigured: String(tls.ca.certs.length > 0),
            caCount: String(tls.ca.certs.length),
            caLoaded: String(tls.ca.loadedCerts.length),
            caTrustHost: String(tls.ca.trustHost),
            caInherit: String(inherit.tlsCa),
            proxyConfigured: String(outboundProxy.http !== undefined || outboundProxy.https !== undefined),
            proxyInherit: String(inherit.outboundProxy),
            noProxyCount: String(outboundProxy.noProxy.length),
          },
        }),
    }),
  );
});
