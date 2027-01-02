import {
  type SecretFileRedaction,
  referenceText,
  secretFileRedaction,
  storeTextRedaction,
} from "@lando/redaction/delivered-secrets";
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
import { ExecutionAdmission, checkSecretSources } from "../execution/admission.ts";
import {
  isSessionReference,
  readSessionCredential,
  recheckSessionCredentials,
} from "../execution/session-credentials.ts";
import { readHostSecret, secretFileTooLarge } from "./secret-file-content.ts";

const OUTPUT_BUDGET = 1_048_576;

export const layer = Layer.effect(
  EnvironmentValueResolver,
  Effect.gen(function* () {
    const store = yield* SecretStore;
    const redaction = yield* RedactionService;
    return EnvironmentValueResolver.of({
      openSession: Effect.fn("EnvironmentValueResolver.openSession")(function* () {
        const register = Effect.fnUntraced(function* ({ substring, wholeToken }: SecretFileRedaction) {
          yield* redaction.registerValues(substring);
          yield* redaction.registerValues(wholeToken, { match: "whole-token" });
        });
        const registerReference = Effect.fnUntraced(function* (raw: string) {
          yield* redaction.registerValues([raw, encodeUriComponent(raw)]);
          yield* register(referenceText(raw));
        });
        // A container that is given these can print them before any container exists to read them back from.
        const references = yield* Cache.make({
          capacity: Number.POSITIVE_INFINITY,
          lookup: (reference: string) => store.get(reference).pipe(Effect.tap(registerReference)),
        });
        yield* Effect.addFinalizer(() => Cache.invalidateAll(references));
        const resolveReference = Effect.fnUntraced(function* (reference: string, used: Set<string>) {
          // Never put owner-local values into the shared store cache.
          if (isSessionReference(reference)) {
            const raw = yield* readSessionCredential(reference);
            used.add(reference);
            yield* registerReference(raw);
            yield* recheckSessionCredentials([reference]);
            return raw;
          }
          // Sessions cache resolved values, while admission belongs to the current invocation.
          const admission = yield* ExecutionAdmission;
          if (admission !== undefined) yield* admission.authorizeSecret(reference);
          return yield* Cache.get(references, reference);
        });
        const renderBoundText = Effect.fnUntraced(function* (value: BoundText, used: Set<string>) {
          const parts: string[] = [];
          for (const part of value.parts) {
            if (typeof part === "string") parts.push(part);
            else {
              const raw = yield* resolveReference(part.reference, used);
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
          used: Set<string>,
          plan: Pick<AppPlanBase, "root" | "metadata">,
          { name, source }: Pick<SecretFilePlan, "name" | "source">,
        ) {
          // Never remembered: an event step can write the file after a relaunch checked that it is there.
          if (source.kind !== "value") {
            yield* checkSecretSources([{ source }]);
            return yield* readHostSecret(plan, { name }, source);
          }
          const text = yield* source.value._tag === "SecretRef"
            ? resolveReference(source.value.reference, used)
            : renderBoundText(source.value, used);
          return new TextEncoder().encode(text);
        });
        const deliveredSecret = Effect.fnUntraced(function* (
          used: Set<string>,
          plan: Pick<AppPlanBase, "root" | "metadata">,
          secret: Pick<SecretFilePlan, "name" | "source">,
        ) {
          const content = yield* secretFileContent(used, plan, secret);
          if (content.byteLength > SECRET_FILE_MAX_BYTES) return yield* secretFileTooLarge(secret.name);
          yield* register(secretFileRedaction(secret.source, content));
          return Redacted.make(content);
        });
        return {
          resolveEnvironment: Effect.fnUntraced(function* (environment: Environment) {
            const used = new Set<string>();
            const resolved: Record<string, string> = {};
            let bytes = 0;
            for (const [variable, value] of Object.entries(environment)) {
              let text: string;
              if (typeof value === "string") {
                text = value;
              } else {
                switch (value._tag) {
                  case "SecretRef":
                    text = yield* resolveReference(value.reference, used);
                    break;
                  case "BoundText":
                    text = yield* renderBoundText(value, used);
                    yield* redaction.registerValues([text]);
                    yield* register(storeTextRedaction(value, text));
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
            if (used.size) yield* recheckSessionCredentials(used);
            return resolved;
          }),
          resolveSecretFiles: Effect.fnUntraced(function* (plan, service) {
            yield* checkSecretSources(service.secretFiles);
            const used = new Set<string>();
            const files: ResolvedSecretFile[] = [];
            for (const file of service.secretFiles ?? []) {
              const content = yield* deliveredSecret(used, plan, file);
              const { target, uid, gid, mode } = file;
              files.push({ target, uid, gid, mode, content });
            }
            if (used.size) yield* recheckSessionCredentials(used);
            return files;
          }),
          resolveBuildSecrets: Effect.fnUntraced(function* (plan, service) {
            yield* checkSecretSources(service.buildSecrets);
            const used = new Set<string>();
            const secrets: ResolvedBuildSecret[] = [];
            for (const secret of service.buildSecrets ?? []) {
              const content = yield* deliveredSecret(used, plan, secret);
              const { id, uid, gid, mode } = secret;
              secrets.push({ id, uid, gid, mode, content });
            }
            if (used.size) yield* recheckSessionCredentials(used);
            return secrets;
          }),
        };
      }),
    });
  }),
);
