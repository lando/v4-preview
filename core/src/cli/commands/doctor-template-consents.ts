import { join } from "node:path";
import { listTemplateConsents } from "@lando/engine/templates/consent-receipts";
import { PathsService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";

export const templateConsentsDoctor = Effect.fnUntraced(function* (redact: (text: string) => string) {
  const consents = yield* listTemplateConsents().pipe(Effect.result);
  if (Result.isSuccess(consents)) return [passCheckNamed({ name: "template-consents", context: {} })];
  const error = consents.failure;
  const path = redact(error.path ?? join((yield* PathsService).roots.userConfRoot, "template-consents.json"));
  return [
    warnCheck({
      name: "template-consents",
      recovery: "manual",
      context: {
        path,
        reason: error.reason,
        ...(error.storedVersion === undefined ? {} : { storedVersion: String(error.storedVersion) }),
        ...(error.supportedVersion === undefined ? {} : { supportedVersion: String(error.supportedVersion) }),
        ...(error.writtenBy === undefined ? {} : { writtenBy: redact(error.writtenBy) }),
      },
      solutions: [{ kind: "manual", description: redact(error.remediation) }],
    }),
  ];
});
