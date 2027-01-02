import { AppFeatureMutationConflictError, AppFeatureSelectorMatchedNothingError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { Effect } from "effect";

import { MAILPIT_SMTP_PORT } from "../mailpit-constants.ts";
import { featureError } from "../services/_feature-helpers.ts";
import { PHP_FEATURE_ID } from "../services/php-feature.ts";
import { phpIniDirectory, scanPhpIniDirectory } from "../services/php-ini-delivery.ts";
import { phpMailMount } from "../services/php-mail.ts";
import { readPhpRuntimePolicy } from "../services/php-runtime-policy.ts";

export const mailpitWireFeature: AppFeatureDefinition = {
  id: "service-lando.mailpit.wire",
  priority: 100,
  activatedBy: { services: { type: "mailpit" } },
  selectors: { types: ["mailpit"], hasFeature: [PHP_FEATURE_ID] },
  mutates: { hasFeature: [PHP_FEATURE_ID] },
  apply: Effect.fn("MailpitWireFeature.apply")(function* (ctx) {
    const php = ctx.selected
      .filter((service) => service.featureIds.includes(PHP_FEATURE_ID))
      .map((service) => service.serviceName);
    const wiring = [];
    // Every sender is checked before any is changed.
    for (const mail of ctx.selected.filter((service) => service.serviceType === "mailpit")) {
      const { mailFrom, port = MAILPIT_SMTP_PORT } = mail.normalizedConfig;
      for (const name of mailFrom === false ? [] : (mailFrom ?? php)) {
        const sender = php.includes(name) ? ctx.select(name) : undefined;
        if (sender === undefined) {
          return yield* new AppFeatureSelectorMatchedNothingError({
            message: `Mailpit service ${mail.serviceName} mailFrom target ${name} is not a resolved PHP service.`,
            feature: ctx.featureId,
            remediation:
              "Choose existing PHP service names in mailFrom, omit it for all PHP services, or set it to false.",
          });
        }
        const other = wiring.find((wired) => wired.name === name)?.host;
        if (other !== undefined) {
          return yield* new AppFeatureMutationConflictError({
            message: `Both ${other} and ${mail.serviceName} receive mail from ${name}, which can send to only one of them.`,
            feature: ctx.featureId,
            service: name,
            field: "mailFrom",
            existing: other,
            incoming: mail.serviceName,
            remediation: `Split the PHP services between them: list the senders of each in services.${other}.mailFrom and services.${mail.serviceName}.mailFrom, or set one of them to false.`,
          });
        }
        const config = sender.service.normalizedConfig;
        const policy = yield* readPhpRuntimePolicy(sender.service, ctx.featureId);
        const directory = phpIniDirectory(policy, config.environment);
        const host = mail.serviceName;
        const mount = yield* Effect.try({
          try: () => phpMailMount({ directory, sender: name, config, mail: { host, port } }),
          catch: (cause) => featureError(ctx.featureId, cause, "Mailpit could not wire a PHP sender.", name),
        });
        wiring.push({ name, sender, host, port, directory, mount });
      }
    }
    for (const { sender, host, port, directory, mount } of wiring) {
      sender.addEnv("LANDO_MAIL_HOST", host);
      sender.addEnv("LANDO_MAIL_PORT", String(port));
      scanPhpIniDirectory(sender, directory);
      sender.addMount(mount);
      sender.addDependency({
        service: ServiceName.make(host),
        condition: "service_started",
        required: true,
      });
    }
  }),
};
