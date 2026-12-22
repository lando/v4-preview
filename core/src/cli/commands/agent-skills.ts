import {
  type AgentSkillsError,
  type AgentSkillsFileResult,
  type AgentSkillsOptions,
  type AgentSkillsResult,
  type AgentSkillsVerb,
  installAgentSkills as installAgentSkillsOperation,
  removeAgentSkills as removeAgentSkillsOperation,
  resolveAgentSkillsAppRoot,
  updateAgentSkills as updateAgentSkillsOperation,
} from "@lando/engine/operations/agent-skills";
import { ManagedFileServiceFactory, layerFactory } from "@lando/managed-file/service";
import type { ManagedFileAction } from "@lando/sdk/schema";
import { ManagedFileService } from "@lando/sdk/services";
import {
  type UiDiffEntry,
  type UiSection,
  type UiTone,
  uiDiff,
  uiDocument,
  uiKv,
  uiSection,
  worstUiTone,
} from "@lando/sdk/ui";
import { Effect } from "effect";
import { type RenderContext, renderUiResult } from "../ui-render";
import { countFooter } from "./panel-counts";

export {
  AgentSkillsFileResultSchema,
  AgentSkillsResultSchema,
  AgentSkillsVerbSchema,
} from "@lando/engine/operations/agent-skills";
export type {
  AgentSkillsError,
  AgentSkillsFileResult,
  AgentSkillsOptions,
  AgentSkillsResult,
  AgentSkillsVerb,
};

const withAppManagedFiles = Effect.fn("withAppManagedFiles")(
  (
    options: AgentSkillsOptions,
    run: (appRoot: string) => Effect.Effect<AgentSkillsResult, AgentSkillsError, ManagedFileService>,
  ): Effect.Effect<AgentSkillsResult, AgentSkillsError> =>
    Effect.gen(function* () {
      const appRoot = yield* resolveAgentSkillsAppRoot(options);
      const factory = yield* ManagedFileServiceFactory;
      const managed = yield* factory.forBase(appRoot);
      return yield* run(appRoot).pipe(Effect.provideService(ManagedFileService, managed));
    }).pipe(Effect.provide(layerFactory)),
);

export const installAgentSkills = (
  options: AgentSkillsOptions = {},
): Effect.Effect<AgentSkillsResult, AgentSkillsError> =>
  withAppManagedFiles(options, (appRoot) => installAgentSkillsOperation({ ...options, appRoot }));

export const updateAgentSkills = (
  options: AgentSkillsOptions = {},
): Effect.Effect<AgentSkillsResult, AgentSkillsError> =>
  withAppManagedFiles(options, (appRoot) => updateAgentSkillsOperation({ ...options, appRoot }));

export const removeAgentSkills = (
  options: AgentSkillsOptions = {},
): Effect.Effect<AgentSkillsResult, AgentSkillsError> =>
  withAppManagedFiles(options, (appRoot) => removeAgentSkillsOperation({ ...options, appRoot }));

const ACTION_GLYPH: Readonly<Record<ManagedFileAction, string>> = {
  create: "+",
  update: "~",
  "skip-unchanged": "=",
  "skip-adopted": "!",
  conflict: "!",
};

const presentEntry = (
  verb: AgentSkillsVerb,
  action: ManagedFileAction,
): { readonly glyph: string; readonly label: string } => {
  if (verb === "remove" && action === "update") {
    return { glyph: "-", label: "remove" };
  }
  return { glyph: ACTION_GLYPH[action], label: action };
};

const verbLabel = (verb: AgentSkillsVerb): string => {
  switch (verb) {
    case "install":
      return "Installed";
    case "update":
      return "Updated";
    case "remove":
      return "Removed";
  }
};

const ACTION_TONE: Readonly<Record<ManagedFileAction, UiTone>> = {
  create: "ok",
  update: "ok",
  "skip-unchanged": "info",
  "skip-adopted": "warn",
  conflict: "error",
};

const diffKindFor = (verb: AgentSkillsVerb, action: ManagedFileAction): UiDiffEntry["kind"] => {
  if (verb === "remove" && (action === "update" || action === "create")) return "remove";
  if (action === "create") return "add";
  if (action === "update" || action === "conflict") return "change";
  return "unchanged";
};

const buildAgentSkillsDiffBlock = (result: AgentSkillsResult) =>
  uiDiff(
    result.entries.map((entry): UiDiffEntry => {
      const presented = presentEntry(result.verb, entry.action);
      return {
        kind: diffKindFor(result.verb, entry.action),
        path: entry.path,
        after: presented.label,
      };
    }),
    {
      empty:
        result.verb === "remove"
          ? "No Lando-owned agent skill files to remove."
          : "No agent skill files written.",
    },
  );

const agentSkillsTone = (result: AgentSkillsResult): UiTone =>
  result.entries.length === 0
    ? "info"
    : worstUiTone(result.entries.map((entry) => ACTION_TONE[entry.action]));

export const buildAgentSkillsSection = (result: AgentSkillsResult): UiSection =>
  uiSection("Agent skills", [buildAgentSkillsDiffBlock(result)], { tone: agentSkillsTone(result) });

export const renderAgentSkillsResult = (result: AgentSkillsResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiDocument({
      title: result.verb === "remove" ? "Agent skills removed" : `${verbLabel(result.verb)} agent skills`,
      tone: agentSkillsTone(result),
      blocks: [uiKv([{ label: "App root", value: result.appRoot }]), buildAgentSkillsDiffBlock(result)],
      ...countFooter(result.entries.length, "file"),
    }),
    ctx,
    () => {
      const heading =
        result.verb === "remove"
          ? `Processed agent skill removal in ${result.appRoot}`
          : `${verbLabel(result.verb)} agent skills in ${result.appRoot}`;
      const lines = [`${heading} (${result.entries.length} file${result.entries.length === 1 ? "" : "s"}).`];
      for (const entry of result.entries) {
        const presented = presentEntry(result.verb, entry.action);
        lines.push(`  ${presented.glyph} ${entry.path} (${presented.label})`);
      }
      if (result.entries.length === 0) {
        lines.push(
          result.verb === "remove"
            ? "  (no Lando-owned agent skill files to remove)"
            : "  (no agent skill files written)",
        );
      }
      return lines.join("\n");
    },
  );
