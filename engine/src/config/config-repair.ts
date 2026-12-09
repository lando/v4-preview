import { dirname } from "node:path";
import { resolveConfigDiscovery } from "@lando/paths";
import { type ConfigLayer, configRecord, readGlobalConfigSources } from "@lando/paths/config-sources";
import { Effect, Result } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { GlobalConfigSources } from "../services/config.ts";
import { configCommandIds } from "./config-command-ids.ts";
import { decodeGlobalConfigFile, decodeGlobalConfigSources } from "./global-config.ts";
import { withConfigRootResolution } from "./roots.ts";

export const decodeConfigStack = Effect.fnUntraced(function* (
  stack: readonly ConfigLayer[],
  excessKeys: "warn" | "error",
) {
  const inputs = yield* GlobalConfigSources;
  return decodeGlobalConfigSources(stack, {
    excessKeys,
    ...(yield* configCommandIds(stack, inputs, excessKeys)),
  });
});

export const configDiscoveryFile = (inputs: typeof GlobalConfigSources.Service) =>
  (
    inputs.coldConfig?.discovery() ??
    resolveConfigDiscovery({
      ...inputs.rootOverrides,
      env: inputs.env,
      host: inputs.host,
      sources: inputs.sources,
    })
  ).configFile;

export const configSourceStack = Effect.fnUntraced(function* (
  file?: string,
  acquisition: "fresh" | "invocation" = "fresh",
) {
  const inputs = yield* GlobalConfigSources;
  return yield* withConfigRootResolution(() => {
    const path = configDiscoveryFile(inputs);
    if (acquisition === "invocation" && inputs.coldConfig && (file === undefined || file === path))
      return inputs.coldConfig.layers;
    return readGlobalConfigSources(
      file === undefined || file === path
        ? inputs
        : { ...inputs, rootOverrides: { ...inputs.rootOverrides, userConfRoot: dirname(file) } },
    );
  });
});

export const validateConfigCandidate = Effect.fnUntraced(function* (
  input: unknown,
  file: string,
  options: { readonly reportOtherSources?: boolean } = {},
) {
  if (!configRecord(input)) return decodeGlobalConfigFile(input, file);
  const stack = yield* configSourceStack(file);
  const replacement: ConfigLayer = { layer: "config-file", file, tree: input };
  const candidateStack = stack.some((layer) => layer.layer === "config-file")
    ? stack.map((layer) => (layer.layer === "config-file" ? replacement : layer))
    : [stack[0] ?? { layer: "default", tree: {} }, replacement, ...stack.slice(1)];
  const inputs = yield* GlobalConfigSources;
  const commandIds = yield* configCommandIds(candidateStack, inputs, "error");
  const candidate = decodeGlobalConfigFile(input, file, commandIds);
  if (Result.isFailure(candidate) || options.reportOtherSources === false) return candidate;
  const full = decodeGlobalConfigSources(candidateStack, { excessKeys: "error", ...commandIds });
  if (Result.isFailure(full)) {
    yield* publishCommandWarnings([
      {
        code: "LANDO_CONFIG_OTHER_SOURCE_INVALID",
        message: full.failure.message,
        ...(full.failure.issues === undefined ? {} : { issues: full.failure.issues }),
        remediation: full.failure.remediation ?? "Fix the reported configuration source.",
      },
    ]);
  } else {
    yield* publishCommandWarnings(full.success.warnings);
  }
  return candidate;
});
