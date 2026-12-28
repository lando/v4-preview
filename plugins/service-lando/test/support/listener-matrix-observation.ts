import { expect } from "bun:test";
import { classifyTcpListeners, parseTcpListeners } from "@lando/container-runtime/listener-parser";
import { runProbe } from "@lando/sdk/probe";
import { PortNumber, ServiceName } from "@lando/sdk/schema";
import { Duration, Effect } from "effect";
import type { ListenerContract } from "../../src/services/_port-helpers.ts";
import type { ListenerApp } from "./listener-cli.ts";

export const observeMatrixListener = Effect.fnUntraced(function* (
  app: ListenerApp,
  target: { readonly contract: ListenerContract; readonly family: string; readonly port: number },
) {
  const { contract, family, port } = target;
  const allowed = new Set([
    port,
    ...(contract.reserved ?? []).map((entry) => entry.port),
    ...(contract.derived ?? []).map((entry) => port + entry.offset),
  ]);
  // The reviewed OpenSearch image includes its performance-analyzer infrastructure agent.
  // This is not the application endpoint or the transport listener (9300 is contract-reserved).
  if (family === "opensearch") allowed.add(9600);

  const result = yield* runProbe(
    {
      id: `listener-matrix/${family}/${port}`,
      policy: { maxAttempts: 60, delay: Duration.seconds(1), timeout: Duration.seconds(90) },
    },
    Effect.gen(function* () {
      const stdout = yield* app.exec("subject", ["cat", "/proc/net/tcp", "/proc/net/tcp6"]);
      const bindings = parseTcpListeners(stdout);
      if (bindings === undefined)
        return yield* Effect.fail(new Error(`Listener observation unavailable for ${family}:${port}`));
      const observation = classifyTcpListeners(
        {
          service: ServiceName.make("subject"),
          port: PortNumber.make(port),
          basis: "primary-endpoint",
          transport: "tcp",
        },
        bindings,
      );
      if (observation.state !== "listening")
        return yield* Effect.fail(
          new Error(`${family}:${port} ${observation.state}: ${JSON.stringify(bindings)}`),
        );
      return bindings;
    }).pipe(Effect.timeout("15 seconds")),
  );
  if (result.outcome !== "green")
    return yield* Effect.fail(
      new Error(`Listener matrix probe exhausted for ${family}:${port}: ${String(result.lastError)}`),
    );
  // Re-read the complete table after convergence: classification intentionally caps its diagnostic list.
  const stdout = yield* app.exec("subject", ["cat", "/proc/net/tcp", "/proc/net/tcp6"]);
  const bindings = parseTcpListeners(stdout);
  if (bindings === undefined)
    return yield* Effect.fail(new Error(`Listener observation unavailable for ${family}:${port}`));
  expect(
    bindings.some((binding) => binding.port === port && !binding.loopback),
    stdout,
  ).toBe(true);
  expect(
    bindings.filter((binding) => !allowed.has(binding.port)),
    stdout,
  ).toEqual([]);
  if (port !== contract.port)
    expect(
      bindings.filter((binding) => binding.port === contract.port),
      stdout,
    ).toEqual([]);
});

/** What a corporate proxy and CA put in the container: the CA in the bundle its clients read, and the proxy. */
export const observeInjectedTrust = Effect.fnUntraced(function* (
  app: ListenerApp,
  expected: { readonly ca: string; readonly proxy: string },
) {
  const bundle = yield* app.exec("subject", ["sh", "-c", 'cat "$SSL_CERT_FILE"']);
  expect(bundle.replace(/\s/gu, "")).toContain(expected.ca.replace(/\s/gu, ""));
  const variables = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"];
  const printed = yield* app.exec("subject", [
    "sh",
    "-c",
    variables.map((name) => `echo "${name}=$${name}"`).join("; "),
  ]);
  const environment = Object.fromEntries(
    printed.split("\n").map((line) => {
      const [name = "", ...value] = line.trim().split("=");
      return [name, value.join("=")];
    }),
  );
  for (const name of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"])
    expect(environment[name], printed).toBe(expected.proxy);
  for (const name of ["NO_PROXY", "no_proxy"])
    expect(environment[name]?.split(","), printed).toEqual(
      expect.arrayContaining(["localhost", "subject", ".internal"]),
    );
});
