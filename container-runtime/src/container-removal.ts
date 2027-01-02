import { Effect } from "effect";
import type { EngineHttpRequest, EngineHttpResponse, ProviderErrorContext } from "./engine-api.ts";
import { buildContainerRemoveRequest } from "./engine-api.ts";
import { apiResponseFailure, missingApi } from "./engine-errors.ts";
import { parseJsonOrUndefined } from "./engine-json.ts";

const missingManagedNetworkEndpoint = (ctx: ProviderErrorContext, response: EngineHttpResponse) => {
  if (ctx.providerId !== "lando" || response.status !== 500) return false;
  const body = parseJsonOrUndefined(response.body);
  return (
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    typeof body.message === "string" &&
    /(?:^|: )netavark: failed to delete container veth [\w.-]+: Netlink error: No such device$/u.test(
      body.message,
    )
  );
};

export const removeRuntimeContainer = Effect.fn("ContainerRemoval.remove")(function* <E>(
  api: { readonly request?: (input: EngineHttpRequest) => Effect.Effect<EngineHttpResponse, E> },
  rawReference: string,
  ctx: ProviderErrorContext & { readonly operation: string },
) {
  if (api.request === undefined) return yield* Effect.fail(missingApi(ctx, ctx.operation));
  const response = yield* api.request(buildContainerRemoveRequest(rawReference));
  switch (response.status) {
    case 200:
    case 204:
      return true;
    case 404:
      return false;
    default: {
      const missingEndpoint = missingManagedNetworkEndpoint(ctx, response);
      return yield* Effect.fail(
        apiResponseFailure(
          missingEndpoint
            ? {
                ...ctx,
                remediation:
                  "Run `lando doctor` to inspect the managed runtime. Check its Podman network namespace and whether the container still exists before retrying this command.",
              }
            : ctx,
          ctx.operation,
          response,
          missingEndpoint
            ? "The managed Podman runtime could not find the container's network endpoint during removal."
            : "Container removal failed.",
        ),
      );
    }
  }
});

export const containerRemovalArgs = (refs: readonly string[]): readonly string[] => [
  "rm",
  "-f",
  "--volumes",
  ...refs,
];
