import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { COMMAND_REGISTRY_MANIFEST } from "./generated/command-registry-manifest";
import { builtInCommandNames } from "./help-names";
import {
  HELP_TOPICS,
  type ManifestCommand,
  aliasNamespaceOf,
  isDeferred,
  isFixedHelpTopic,
} from "./root-help-topics";
import type { ToolingAvailability } from "./tooling-route";

export type ThisAppHelpRow = {
  readonly canonicalId: string;
  readonly primary: string;
  readonly extras: ReadonlyArray<string>;
  readonly summary: string;
  readonly availability?: ToolingAvailability;
  /** The command that answers this task's canonical id instead; no spelling reaches the task. */
  readonly shadowedBy?: string;
};

const HELP_TOPIC_SET: ReadonlySet<string> = new Set(HELP_TOPICS);

declare const helpTopicBrand: unique symbol;
export type HelpTopic = string & { readonly [helpTopicBrand]: true };

export const isHelpTopic = (token: string): token is HelpTopic => HELP_TOPIC_SET.has(token);

export const COMMON_COMMAND_IDS = [
  "app:start",
  "app:stop",
  "app:restart",
  "app:rebuild",
  "app:destroy",
  "app:info",
  "app:check",
  "app:logs",
  "app:exec",
  "app:ssh",
  "apps:init",
  "apps:list",
  "meta:setup",
  "meta:doctor",
] as const;

const COMMON_ID_SET: ReadonlySet<string> = new Set(COMMON_COMMAND_IDS);

const AUTHORING_ORDER = [
  "meta:plugin:new",
  "meta:plugin:test",
  "meta:plugin:build",
  "meta:plugin:link",
  "meta:plugin:unlink",
  "meta:plugin:publish",
  "meta:plugin:trust-authoring-root",
] as const;

const AUTHORING_IDS: ReadonlySet<string> = new Set(AUTHORING_ORDER);
const AUTHORING_RANK = new Map<string, number>(AUTHORING_ORDER.map((id, index) => [id, index]));

const assertNever = (value: never): never => {
  throw new Error(`Unexpected help topic: ${String(value)}`);
};

const isHidden = (entry: ManifestCommand): boolean => entry.hidden;
const isCommon = (entry: ManifestCommand): boolean => COMMON_ID_SET.has(entry.spec.id);

const toRow = (entry: ManifestCommand, aliasPolicy?: CommandAliasPolicy): ThisAppHelpRow => {
  const name = builtInCommandNames(entry.spec.id, aliasPolicy);
  return {
    canonicalId: entry.spec.id,
    primary: name.primary,
    extras: name.extras,
    summary: entry.spec.summary,
  };
};

const catalogEntries = (): readonly ManifestCommand[] => Object.values(COMMAND_REGISTRY_MANIFEST.commands);

const visibleEntries = (): readonly ManifestCommand[] => catalogEntries().filter((entry) => !isHidden(entry));

export const visibleHelpRows = (aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] =>
  visibleEntries().map((entry) => toRow(entry, aliasPolicy));

export const commonRows = (aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] => {
  const byId = new Map(visibleEntries().map((entry) => [entry.spec.id, entry] as const));
  return COMMON_COMMAND_IDS.flatMap((id) => {
    const entry = byId.get(id);
    return entry === undefined ? [] : [toRow(entry, aliasPolicy)];
  });
};

const topicEntries = (topic: HelpTopic): readonly ManifestCommand[] => {
  const entries = visibleEntries().filter((entry) => !isDeferred(entry));
  if (!isFixedHelpTopic(topic)) return entries.filter((entry) => aliasNamespaceOf(entry) === topic);
  switch (topic) {
    case "app":
      return entries.filter((entry) => entry.spec.id.startsWith("app:") && !isCommon(entry));
    case "apps":
      return entries.filter(
        (entry) =>
          entry.spec.id.startsWith("apps:") && entry.spec.id !== "apps:init" && entry.spec.id !== "apps:list",
      );
    case "meta":
      // Plugin, global, and recipe commands have their own topics.
      return entries.filter(
        (entry) =>
          entry.spec.id.startsWith("meta:") &&
          !/^meta:(?:plugin|global|recipes):/u.test(entry.spec.id) &&
          !isCommon(entry),
      );
    case "plugin":
      return entries.filter(
        (entry) => entry.spec.id.startsWith("meta:plugin:") && !AUTHORING_IDS.has(entry.spec.id),
      );
    case "global":
      return entries.filter((entry) => entry.spec.id.startsWith("meta:global:"));
    case "recipes":
      return entries.filter((entry) => entry.spec.id.startsWith("meta:recipes:"));
    case "scratch":
      return entries.filter((entry) => entry.spec.id.startsWith("apps:scratch:"));
    default:
      return assertNever(topic);
  }
};

export const authoringRows = (aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] =>
  visibleEntries()
    .filter((entry) => AUTHORING_IDS.has(entry.spec.id) && !isDeferred(entry))
    .map((entry) => toRow(entry, aliasPolicy))
    .toSorted((left, right) => {
      const leftRank = AUTHORING_RANK.get(left.canonicalId) ?? Number.MAX_SAFE_INTEGER;
      const rightRank = AUTHORING_RANK.get(right.canonicalId) ?? Number.MAX_SAFE_INTEGER;
      return leftRank - rightRank;
    });

export const topicRows = (topic: HelpTopic, aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] =>
  topicEntries(topic).map((entry) => toRow(entry, aliasPolicy));
