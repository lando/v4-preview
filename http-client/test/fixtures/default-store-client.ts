/**
 * One GET through the real client, in a process whose `NODE_EXTRA_CA_CERTS` extends the default
 * trust store. Bun reads that variable at startup, so a test cannot set it for its own process.
 */
import { HttpTrustError } from "@lando/sdk/errors";
import { Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { RequestPolicy, layer } from "../../src/live.ts";
import { NetworkTrust } from "../../src/network-trust.ts";

const [origin = "", transport, trustHost] = process.argv.slice(2);

const outcome = await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(`${origin}/`);
    return { body: yield* response.text };
  }).pipe(
    Effect.catchTag("HttpClientError", ({ reason }) =>
      Effect.succeed(
        reason.cause instanceof HttpTrustError
          ? { failure: reason.cause._tag, kind: reason.cause.kind }
          : { failure: String(reason.cause) },
      ),
    ),
    Effect.provide(layer),
    Effect.provideService(NetworkTrust, {
      proxy: { noProxy: [] },
      caPems: [],
      trustHost: trustHost === "true",
    }),
    Effect.provideService(
      RequestPolicy,
      transport === "direct" ? { connectionTarget: { address: "127.0.0.1", origin } } : {},
    ),
  ),
);
process.stdout.write(JSON.stringify(outcome));
