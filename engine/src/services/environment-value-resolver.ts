import { secretFileRedaction } from "@lando/redaction/delivered-secrets";
import { RedactionService } from "@lando/redaction/service";
import { EnvironmentValueResolutionError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type BoundText,
  type Environment,
  SECRET_FILE_MAX_BYTES,
  type SecretFilePlan,
  encodeUriComponent,
} from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  type ResolvedBuildSecret,
  type ResolvedSecretFile,
  SecretStore,
} from "@lando/sdk/services";
import { Cache, Effect, Layer, Redacted } from "effect";
import { readHostSecret, secretFileTooLarge } from "./secret-file-content.ts";

const OUTPUT_BUDGET = 1_048_576;

export const layer = Layer.effect(
  EnvironmentValueResolver,
  Effect.gen(function* () {
    const store = yield* SecretStore;
    const redaction = yield* RedactionService;
    return EnvironmentValueResolver.of({
      openSession: Effect.fn("EnvironmentValueResolver.openSession")(function* () {
        const references = yield* Cache.make({
          capacity: Number.POSITIVE_INFINITY,
          lookup: (reference: string) =>
            store
              .get(reference)
              .pipe(Effect.tap((raw) => redaction.registerValues([raw, encodeUriComponent(raw)]))),
        });
        // An operation checks a source before it stops anything, then delivers what it checked.
        const hostSecrets = new Map<string, Uint8Array>();
        yield* Effect.addFinalizer(() =>
          Cache.invalidateAll(references).pipe(Effect.andThen(Effect.sync(() => hostSecrets.clear()))),
        );
        const renderBoundText = Effect.fnUntraced(function* (value: BoundText) {
          const parts: string[] = [];
          for (const part of value.parts) {
            if (typeof part === "string") parts.push(part);
            else {
              const raw = yield* Cache.get(references, part.reference);
              switch (part.encoding) {
                case "raw":
                  parts.push(raw);
                  break;
                case "uri-component":
                  parts.push(encodeUriComponent(raw));
                  break;
                default:
                  part.encoding satisfies never;
              }
            }
          }
          return parts.join("");
        });
        const secretFileContent = Effect.fnUntraced(function* (
          plan: Pick<AppPlanBase, "root" | "metadata">,
          { name, source }: Pick<SecretFilePlan, "name" | "source">,
        ) {
          if (source.kind !== "value") {
            const key = JSON.stringify([plan.root, name, source]);
            const known = hostSecrets.get(key);
            if (known !== undefined) return known;
            const read = yield* readHostSecret(plan, { name }, source);
            hostSecrets.set(key, read);
            return read;
          }
          const text = yield* source.value._tag === "SecretRef"
            ? Cache.get(references, source.value.reference)
            : renderBoundText(source.value);
          return new TextEncoder().encode(text);
        });
        const deliveredSecret = Effect.fnUntraced(function* (
          plan: Pick<AppPlanBase, "root" | "metadata">,
          secret: Pick<SecretFilePlan, "name" | "source">,
        ) {
          const content = yield* secretFileContent(plan, secret);
          if (content.byteLength > SECRET_FILE_MAX_BYTES) return yield* secretFileTooLarge(secret.name);
          const { substring, wholeToken } = secretFileRedaction(secret.source, content);
          yield* redaction.registerValues(substring);
          yield* redaction.registerValues(wholeToken, { match: "whole-token" });
          return Redacted.make(content);
        });
        return {
          resolveEnvironment: Effect.fnUntraced(function* (environment: Environment) {
            const resolved: Record<string, string> = {};
            let bytes = 0;
            for (const [variable, value] of Object.entries(environment)) {
              let text: string;
              if (typeof value === "string") {
                text = value;
              } else {
                switch (value._tag) {
                  case "SecretRef":
                    text = yield* Cache.get(references, value.reference);
                    break;
                  case "BoundText":
                    text = yield* renderBoundText(value);
                    yield* redaction.registerValues([text]);
                    break;
                  case "RouteText":
                    return yield* new EnvironmentValueResolutionError({
                      variable,
                      reason: "unresolved-binding",
                      message: "The environment still contains a deferred public URL.",
                      remediation: "Start the app to resolve its public service URLs.",
                    });
                  default:
                    return value satisfies never;
                }
              }
              bytes += new TextEncoder().encode(text).byteLength;
              if (bytes > OUTPUT_BUDGET) {
                return yield* Effect.fail(
                  new EnvironmentValueResolutionError({
                    message: "Resolved environment exceeds the output byte budget.",
                    variable,
                    reason: "budget-exceeded",
                    remediation: "Reduce the environment values supplied to this operation.",
                  }),
                );
              }
              resolved[variable] = text;
            }
            return resolved;
          }),
          resolveSecretFiles: Effect.fnUntraced(function* (plan, service) {
            const files: ResolvedSecretFile[] = [];
            for (const file of service.secretFiles ?? []) {
              const content = yield* deliveredSecret(plan, file);
              const { target, uid, gid, mode } = file;
              files.push({ target, uid, gid, mode, content });
            }
            return files;
          }),
          resolveBuildSecrets: Effect.fnUntraced(function* (plan, service) {
            const secrets: ResolvedBuildSecret[] = [];
            for (const secret of service.buildSecrets ?? []) {
              const content = yield* deliveredSecret(plan, secret);
              const { id, uid, gid, mode } = secret;
              secrets.push({ id, uid, gid, mode, content });
            }
            return secrets;
          }),
        };
      }),
    });
  }),
);
