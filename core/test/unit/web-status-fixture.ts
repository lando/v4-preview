import { SecretNotFoundError } from "@lando/core/errors";
import { SecretStore } from "@lando/core/services";
import { RedactionService } from "@lando/redaction/service";
import { Effect, Layer } from "effect";

export const envSecret = "k7qz9vwx2plm";
const emptySecretStore = Layer.succeed(
  SecretStore,
  SecretStore.of({
    id: "test",
    get: (secret: string) => Effect.fail(new SecretNotFoundError({ secret, message: `missing ${secret}` })),
    has: () => Effect.succeed(false),
    list: Effect.succeed([]),
  }),
);
const redactor = await Effect.runPromise(
  Effect.flatMap(RedactionService, (redaction) =>
    redaction.forProfile("secrets", { sourceEnv: { DEPLOY_TOKEN: envSecret } }),
  ).pipe(Effect.provide(RedactionService.layer), Effect.provide(emptySecretStore)),
);
export const context = (selected = false) => ({ selected, capturedAt: "11:15 UTC", redactor });
