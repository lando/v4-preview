import { mapFailures } from "@lando/sdk/command-result";
import { ServiceTypeError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { MailpitServiceConfig } from "@lando/sdk/schema/services/mailpit";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import {
  commandHealthcheck,
  rootIdentity,
  serviceFeatureApply,
  serviceFeatureDeclareEndpoints,
  serviceFeatureValidateEffective,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { mailpitPlannedPort, resolveMailListeners } from "./_mail-listeners.ts";

export { MAILPIT_LISTENER } from "./_mail-listeners.ts";

import { MAILPIT_IMAGE, MAILPIT_READINESS_COMMAND } from "../mailpit-constants.ts";
import { IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";

export const MAILPIT_FEATURE_ID = "service-lando.mailpit";
const MailpitServiceName = ServiceName.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u)));

const applyMailpitFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;

  ctx.setArtifact({ kind: "ref", ref: service.image ?? MAILPIT_IMAGE });
  ctx.addEnv("MP_SMTP_BIND_ADDR", resolveMailListeners(service, "mailpit").smtpAddress);
  ctx.setHealthcheck(commandHealthcheck([...MAILPIT_READINESS_COMMAND], 15));

  applyAuthoredProcessFields(ctx);
};

export const mailpitServiceFeature: ServiceFeatureDefinition = {
  id: MAILPIT_FEATURE_ID,
  schema: Schema.Unknown,
  priority: 600,
  validateEffective: serviceFeatureValidateEffective(MAILPIT_FEATURE_ID, (ctx) => {
    resolveMailListeners(ctx.normalizedConfig, "mailpit");
    return { handledServiceFields: [] };
  }),
  declareEndpoints: serviceFeatureDeclareEndpoints(
    MAILPIT_FEATURE_ID,
    (ctx) => resolveMailListeners(ctx.normalizedConfig, "mailpit").endpoints,
  ),
  apply: serviceFeatureApply(
    MAILPIT_FEATURE_ID,
    "mailpit service feature failed to apply",
    applyMailpitFeature,
  ),
};

export const mailpitServiceType: ServiceType = {
  id: "mailpit",
  name: "mailpit",
  base: "lando",
  plannedPort: mailpitPlannedPort,
  extraArgsRemediation: IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION("Mailpit environment"),
  artifacts: { default: MAILPIT_IMAGE },
  identity: rootIdentity(),
  schema: MailpitServiceConfig,
  resolve: (input) =>
    Schema.decodeUnknownEffect(MailpitServiceName)(input.name).pipe(
      mapFailures(
        () =>
          new ServiceTypeError({
            serviceType: "mailpit",
            issues: [
              {
                path: [],
                message:
                  "Mailpit service names must start with a letter, digit, or underscore and contain only letters, digits, underscores, dots, or hyphens.",
              },
            ],
            message:
              "Mailpit service names must start with a letter, digit, or underscore and contain only letters, digits, underscores, dots, or hyphens.",
            remediation:
              "Rename the mailpit service so it starts with a letter, digit, or underscore and uses only letters, digits, underscores, dots, or hyphens.",
          }),
      ),
      Effect.flatMap(() =>
        serviceTypeResolve("mailpit", "mailpit service type failed to resolve", () => {
          return {
            base: "lando" as const,
            normalizedConfig: {
              ...input.service,
              type: "mailpit",
              ...(input.service.mailFrom === undefined || input.service.mailFrom === false
                ? {}
                : { mailFrom: [...new Set(input.service.mailFrom)] }),
              image: input.service.image ?? MAILPIT_IMAGE,
            },
            features: [{ id: MAILPIT_FEATURE_ID }],
          };
        }),
      ),
    ),
};
