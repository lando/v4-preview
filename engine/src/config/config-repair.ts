import { dirname } from "node:path";
import { acquireColdConfig, resolveConfigDiscovery } from "@lando/paths";
import { type ConfigLayer, configRecord } from "@lando/paths/config-sources";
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
  resolveConfigDiscovery(inputs).configFile;

export const configSourceStack = Effect.fnUntraced(function* (
  file?: string,
  acquisition: "fresh" | "invocation" = "fresh",
) {
  const inputs = yield* GlobalConfigSources;
  return yield* withConfigRootResolution(() => {
    return acquireColdConfig({
      ...inputs,
      ...(file !== undefined && file !== configDiscoveryFile(inputs)
        ? { rootOverrides: { ...inputs.rootOverrides, userConfRoot: dirname(file) } }
        : {}),
      coldConfig: acquisition === "invocation" ? inputs.coldConfig : undefined,
    }).layers;
  });
});

export const validateConfigRevision = Effect.fnUntraced(function* (
  input: unknown,
  file: string,
  role: "candidate" | "baseline",
) {
  if (!configRecord(input)) return decodeGlobalConfigFile(input, file);
  const stack = yield* configSourceStack(file);
  const replacement: ConfigLayer = { layer: "config-file", file, tree: input };
  const persisted = stack.find((layer) => layer.layer === "config-file");
  const candidateStack =
    persisted !== undefined
      ? stack.map((layer) => (layer.layer === "config-file" ? replacement : layer))
      : [stack[0] ?? { layer: "default", tree: {} }, replacement, ...stack.slice(1)];
  const inputs = yield* GlobalConfigSources;
  const commandIds = yield* configCommandIds(candidateStack, inputs, "error");
  const candidate = decodeGlobalConfigFile(input, file, {
    ...commandIds,
    ...(role === "candidate" ? { persistedFileTree: persisted?.tree ?? {} } : {}),
  });
  if (Result.isFailure(candidate) || role === "baseline") return candidate;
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
