// Refresh inert default metadata after repository codegen. No host or user plugins.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILT_IN_COMMAND_META } from "../core/src/cli/built-in-command-meta";
import { builtInCommandCatalog } from "../core/src/cli/built-in-command-registry";
import { commandResultFormats, emitsFrames } from "../core/src/cli/spec/format-capabilities";
import { commandHelpPage } from "../core/src/cli/cli-help";
import { HELP_TOPICS, allHelpPage, rootHelpPage, topicHelpPage } from "../core/src/cli/cold-help";
import { buildCommandCatalog, commandView } from "../core/src/cli/command-catalog";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../core/src/cli/generated/bundled-command-descriptors";
import type { HelpPage } from "../core/src/cli/help-page";
import { hasLifecyclePreview } from "../core/src/cli/lifecycle-preview";

const bundled = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
  ...descriptor,
  descriptor,
  inputs: async () => descriptor,
}));
const { entries, namespace } = buildCommandCatalog(bundled, commandView(null, undefined));
const pluginRows = entries
  .filter((entry) => entry.source === "plugin" && !entry.hidden)
  .map(({ id, primary, extras, summary }) => ({ canonicalId: id, primary, extras, summary }));

function page(data: HelpPage) {
  const sections = data.sections.map(({ title, intro = "", rows }) => ({
    title,
    intro,
    rows: rows.map(({ term, summary = "", aside = "" }) => {
      if (Bun.stripANSI(term) !== term) throw Error("Unexpected escape in help term");
      return { term, summary: summary.replace(/\s*\n\s*/gu, " "), aside };
    }),
  }));
  return {
    usage: data.usage,
    sections,
    summary: data.summary ?? "",
    destructive: data.destructive ?? "",
    footer: data.footer,
  };
}

const commands = entries.map(({ id, tokens }) => [id, ...tokens.filter((t) => t !== id)]);

const schemaDirs = [resolve(import.meta.dir, "../core/dist/command-schemas"), resolve(import.meta.dir, "../dist/command-schemas")];
const resultKeys = (id: string): string[] => {
  const slug = id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  for (const dir of schemaDirs) {
    const path = resolve(dir, `${slug}.json`);
    if (!existsSync(path)) continue;
    const schema = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const keys = new Set<string>();
    const collect = (node: unknown) => {
      if (typeof node !== "object" || node === null) return;
      const record = node as Record<string, unknown>;
      const props = record.properties;
      if (typeof props === "object" && props !== null) for (const key of Object.keys(props)) keys.add(key);
      for (const arm of Array.isArray(record.anyOf) ? record.anyOf : Array.isArray(record.oneOf) ? record.oneOf : []) {
        if (typeof arm === "object" && arm !== null && !("$ref" in (arm as object))) collect(arm);
      }
    };
    collect(schema);
    return [...keys].sort();
  }
  return [];
};

const flagMeta = (definitions: Record<string, any> | undefined) =>
  Object.entries(definitions ?? {})
    .filter(([name]) => name !== "format" && name !== "json")
    .map(([name, def]) => {
      const hasDefault = def.default !== undefined;
      return {
        name,
        kind: def.type === "boolean" ? "boolean" : "option",
        value_type: def.valueType ?? "string",
        char: def.char ?? "",
        aliases: def.aliases ?? [],
        multiple: def.multiple === true,
        required: def.required === true,
        options: def.options ?? [],
        has_default: hasDefault,
        default_text: hasDefault ? String(def.default) : "",
        description: def.description ?? "",
        attached: def.attachedValue !== undefined,
        allow_empty: def.allowEmpty === true,
        min: typeof def.min === "number" ? def.min : 0,
        has_min: typeof def.min === "number",
        sensitive: def.sensitive === true,
      };
    });

const argMeta = (definitions: Record<string, any> | undefined) =>
  Object.entries(definitions ?? {}).map(([name, def]) => ({
    name,
    required: def.required === true,
    multiple: def.multiple === true,
    options: def.options ?? [],
    description: def.description ?? "",
    stdio: def.stdio ?? "",
    ignore_stdin: def.ignoreStdin === true,
    sensitive: def.sensitive === true,
  }));

// The reference's operation-level input checks are not all expressed by
// `required` in the public help metadata. Keep those policies with the catalog.
const inputPolicies: Readonly<Record<string, string>> = {
  "app:checkpoint:prune": "keep-count",
  "app:checkpoint:remove": "nonblank-arg",
  "app:checkpoint:restore": "nonblank-arg",
  "app:config:set": "owned",
  "app:config:unset": "owned",
  "app:remote:remove": "remote-name",
  "app:shell": "shell-tty",
  "app:storage:reset": "storage-selection",
  "app:worktree:create": "nonblank-arg",
  "app:worktree:destroy": "nonblank-arg",
  "apps:create": "template-choice",
  "apps:scratch:destroy": "scratch-id",
  "apps:scratch:info": "scratch-id",
  "apps:scratch:logs": "scratch-id",
  "apps:scratch:stop": "scratch-id",
  "meta:global:config:set": "owned",
  "meta:global:config:unset": "owned",
  "meta:global:destroy": "global-confirmation",
  "meta:plugin:add": "plugin-spec",
  "meta:plugin:remove": "plugin-name",
  "meta:plugin:trust": "plugin-trust",
  "meta:plugin:trust-authoring-root": "absolute-path",
  "meta:plugin:unlink": "owned",
  "meta:recipes:describe": "owned",
  "meta:recipes:validate": "owned",
  "meta:templates:describe": "template-choice",
  "meta:templates:validate": "template-choice",
  "meta:x": "owned",
};

const currentProjectCommands = new Set([
  "app:check",
  "app:exec",
  "app:includes:update",
  "app:includes:verify",
  "app:open",
  "app:pull",
  "app:push",
  "app:remote:env:list",
  "app:remote:remove",
  "app:remote:setup",
  "app:remote:test",
  "app:shell",
  "app:ssh",
  "app:storage:list",
  "app:storage:prune",
  "app:storage:reset",
  "db:creds:apply",
  "db:import",
  "db:reset",
  "db:restore",
  "db:seed",
  "db:snapshot",
  "profile:list",
  "profile:show",
  "schedule:list",
  "schedule:run",
]);
const projectLookup = (id: string) =>
  id === "app:config:lint"
    ? "lint-current"
    : currentProjectCommands.has(id)
    ? "current"
    : id === "db:snapshots" || id === "db:snapshots:prune"
      ? "unless-source"
      : id === "app:logs"
        ? "applied-or-current"
        : undefined;

const builtInStreams = new Map(
  await Promise.all(
    BUILT_IN_COMMAND_META.filter((meta) => meta.rendersNdjson === true).map(async ({ id }) =>
      [id, emitsFrames(await builtInCommandCatalog[id]?.load())] as const
    ),
  ),
);

const metaById = new Map(
  entries.map((entry) => {
    const pluginRow = BUNDLED_COMMAND_DESCRIPTORS.find((row) => row.id === entry.id) as any;
    const builtin = BUILT_IN_COMMAND_META.find((row) => row.id === entry.id);
    const source = builtin ?? pluginRow ?? {};
    const flags = flagMeta(source.flags);
    const args = argMeta(source.args);
    const formats = builtin
      ? commandResultFormats(builtin)
      : commandResultFormats(pluginRow);
    const streaming = builtin ? builtInStreams.get(entry.id) === true : emitsFrames(pluginRow);
    const deprecation = source.deprecated as Record<string, unknown> | undefined;
    return [entry.id, {
      id: entry.id,
      spellings: entry.tokens,
      summary: entry.summary,
      hidden: entry.hidden === true,
      usage: source.usage ?? "",
      examples: source.examples ?? [],
      flags,
      args,
      formats,
      streaming,
      plugin_stream: (streaming && builtin === undefined) || undefined,
      tail:
        source.tail ??
        (source.strict === false && source.args?.command !== undefined ? "command" : "none"),
      strict: source.strict !== false,
      positional_service: source.positionalService === true,
      cold: source.bootstrap === "none",
      in_use_lock: builtin?.inUseLock,
      lifecycle_preview: hasLifecyclePreview(entry.id) || undefined,
      input_policy: inputPolicies[entry.id],
      project_lookup: projectLookup(entry.id),
      result_keys: resultKeys(entry.id),
      destructive: source.destructive !== undefined && source.destructive !== false,
      deprecation: deprecation === undefined ? null : {
        since: deprecation.since ?? "",
        severity: deprecation.severity ?? "warn",
        note: deprecation.note ?? "",
        replacement: deprecation.replacement ?? "",
      },
      unavailable: source.unavailable === undefined ? null : {
        summary: source.unavailable.summary ?? "",
        remediation: source.unavailable.remediation ?? "",
      },
    }];
  }),
);
const commandsMeta = Object.fromEntries(metaById);
const pages = {
  "": page(rootHelpPage()),
  "--all": page(allHelpPage({ pluginRows })),
  ...Object.fromEntries(HELP_TOPICS.map((topic) => [topic, page(topicHelpPage(topic))])),
};
const builtins = Object.fromEntries(
  BUILT_IN_COMMAND_META.map((meta) => {
    const entry = entries.find((row) => row.id === meta.id);
    if (!entry) throw Error(meta.id);
    return [meta.id, page(commandHelpPage(meta, entry))];
  }),
);
const fixed = entries.flatMap((entry) =>
  entry.tokens.filter((token) => {
    const owner = namespace.lookup(token);
    return owner.kind === "command" && (owner.spelling === "reserved" || owner.spelling === "fixed");
  }),
);
console.log(JSON.stringify({ commands, commandsMeta, pages, builtins, fixed }, null, 2));
