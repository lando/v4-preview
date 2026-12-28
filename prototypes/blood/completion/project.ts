// Offline adapter for trusted disposable fixtures. Never invoked by the native binary.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { buildCommandCatalog, commandView } from "../../../core/src/cli/command-catalog";
import { commandNameCandidates } from "../../../core/src/cli/completion/names";
import { encodeCompletionReply } from "../../../core/src/cli/completion/protocol";
import { landoFlagValues } from "../../../core/src/cli/completion/values";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../../core/src/cli/generated/bundled-command-descriptors";
import { LANDO_FLAGS } from "../../../core/src/cli/lando-flags";
import { RESULT_FORMATS } from "../../../core/src/cli/spec/format-capabilities";
import { readColdAppCommandIndex } from "../../../engine/src/cache/command-index-cold";
import { appToolingCompilationCachePath } from "../../../engine/src/cache/paths";
import { CORE_VERSION } from "../../../engine/src/version";
import { landofileLayerPaths } from "../../../landofile/src/traversal-policy";

const bundled = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
  ...descriptor,
  descriptor,
  inputs: async () => descriptor,
}));

function commands(view = commandView(null, undefined)) {
  const catalog = buildCommandCatalog(bundled, view);
  const groups = ["help\tShow help for Lando or a command."];
  for (const entry of catalog.entries) {
    const tokens = [...new Set([entry.primary, ...entry.extras, ...entry.tokens])].filter(
      (token) =>
        entry.tokens.includes(token) && commandNameCandidates(catalog, token).some((c) => c.value === token),
    );
    if (!tokens.length) continue;
    const line = encodeCompletionReply({
      fallback: "none",
      candidates: [{ value: tokens.join(" "), description: entry.summary }],
    }).split("\n")[1];
    if (!line) throw Error("Unsafe command");
    groups.push(line);
  }
  return groups;
}

function fingerprint(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.size > 1048576n) throw Error("Expected small regular fixture file");
  return `${stat.mtimeNs}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

const arg = process.argv[2];
if (arg === "--catalog") {
  console.log(`namespace completion\n\npriv fn version() -> str { "${CORE_VERSION}" }\n`);
  console.log(
    'priv fn flags() -> str { r#"' +
      LANDO_FLAGS.filter((f) => f.role !== "reserved")
        .map((f) => `${f.spelling}\t${f.summary}`)
        .join("\n") +
      '"# }',
  );
  const choices = LANDO_FLAGS.flatMap((f) =>
    landoFlagValues(f.spelling, RESULT_FORMATS).map(
      (c) => `${f.spelling}=${c.value}${c.description ? `\t${c.description}` : ""}`,
    ),
  );
  console.log(`priv fn choices() -> str { r#"${choices.join("\n")}"# }`);
  console.log(`priv fn defaults() -> str { r#"${commands().join("\n")}"# }`);
} else {
  const env = process.env;
  const cwd = realpathSync(arg);
  const { LANDO_USER_CACHE_ROOT: cache, LANDO_USER_DATA_ROOT: data, BLOOD_COMPLETION_INDEX: output } = env;
  if (!cache || !data || !output || ![cache, data, output].every(isAbsolute))
    throw Error("Provide absolute fixture cache, data and new projection paths");
  const source = join(cwd, ".lando.yml");
  const index = appToolingCompilationCachePath(cache, cwd);
  const stamp = () => {
    for (const layer of landofileLayerPaths(cwd)) {
      for (const path of [layer.yamlPath, layer.typescriptPath]) {
        if (path !== source && lstatSync(path, { throwIfNoEntry: false }))
          throw Error("Expected only .lando.yml");
      }
    }
    return [fingerprint(source), fingerprint(index)].join("/");
  };
  const before = stamp();
  const result = await readColdAppCommandIndex({ cwd, env, paths: { env } });
  if (result.status !== "fresh" || result.appRoot !== cwd) throw Error("Expected a fresh fixture index");
  const p = result.payload;
  if (
    p.sourceFile !== source ||
    p.sourceEnvironment._tag !== "Names" ||
    p.sourceEnvironment.names.length ||
    p.sourceLocalIncludePaths?.length !== 0 ||
    p.sourceReferencedFiles?.length !== 0 ||
    p.sourceProjectFiles.some((f) => f.present || !["package.json", ".yarnrc.yml"].includes(f.path)) ||
    p.sourceScripts?.length ||
    p.versionConstraints?.length ||
    p.entries.some((e) => e.sourceKind !== "tooling") ||
    p.aliasPolicy ||
    existsSync(join(data, "app-data-identity")) ||
    existsSync(join(cwd, ".lando.lock.yml")) ||
    stamp() !== before
  )
    throw Error("Unsupported fixture dependencies");
  const projection = JSON.stringify({
    version: CORE_VERSION,
    cwd,
    cache,
    data,
    stamp: before,
    services: p.services,
    groups: commands(commandView(p, undefined)),
  });
  writeFileSync(output, projection, { flag: "wx", mode: 0o600 });
  console.log(createHash("sha256").update(projection).digest("hex"));
}
