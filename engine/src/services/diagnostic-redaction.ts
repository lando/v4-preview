import { type RedactionForProfileOptions, collectHostSecretEnvValues } from "@lando/redaction/service";
import { HostEnvironment } from "@lando/sdk/services";
import { Context, Effect, Redacted } from "effect";
import { HostExecutionDefaults } from "./host-execution-context.ts";

/** Keep only masking values when delegation or an inner override replaces a host environment. */
const DiagnosticTokens = Context.Reference<Redacted.Redacted<readonly string[]> | undefined>(
  "@lando/engine/DiagnosticTokens",
  { defaultValue: () => undefined },
);

export const retainDiagnosticTokens = <Services>(
  host: Context.Context<never>,
  runtime: Context.Context<Services>,
) => {
  const tokens = new Set<string>();
  for (const context of [host, runtime]) {
    const inherited = Context.get(context, DiagnosticTokens);
    if (inherited) for (const token of Redacted.value(inherited)) tokens.add(token);
  }
  const sources = new Set([
    Context.get(host, HostEnvironment),
    Context.get(runtime, HostEnvironment),
    Context.get(host, HostExecutionDefaults)?.env,
    Context.get(runtime, HostExecutionDefaults)?.env,
  ]);
  for (const source of sources) {
    if (source === undefined) continue;
    for (const token of collectHostSecretEnvValues(source)) tokens.add(token);
  }
  return tokens.size === 0 ? runtime : Context.add(runtime, DiagnosticTokens, Redacted.make([...tokens]));
};

/** Diagnostics can contain both a retained service's secret and its invocation override under the same key. */
export const diagnosticRedactionOptions = Effect.fnUntraced(function* (
  tokens: readonly string[] = [],
): Effect.fn.Return<RedactionForProfileOptions> {
  const invocation = yield* HostEnvironment;
  const retained = (yield* HostExecutionDefaults)?.env;
  const hostEnv = invocation ?? retained ?? process.env;
  const captured = yield* DiagnosticTokens;
  const redactionTokens = new Set(tokens);
  if (captured) for (const token of Redacted.value(captured)) redactionTokens.add(token);
  // Ambient values can still appear in diagnostics. Use them only for masking.
  for (const source of new Set([retained, process.env])) {
    if (source === undefined || source === hostEnv) continue;
    for (const token of collectHostSecretEnvValues(source)) redactionTokens.add(token);
  }
  return redactionTokens.size === 0 ? { hostEnv } : { hostEnv, redactionTokens: [...redactionTokens] };
});
