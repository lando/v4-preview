import type { IncludeUpdateReport, IncludeVerifyReport } from "@lando/landofile/includes";
import type { StateStore } from "@lando/sdk/services";
import { builtInMeta } from "../built-in-command-meta";
import {
  type AgentSkillsError,
  type AgentSkillsResult,
  AgentSkillsResultSchema,
  installAgentSkills,
  removeAgentSkills,
  renderAgentSkillsResult,
  updateAgentSkills,
} from "../commands/agent-skills";
import {
  type AppIncludesUpdateError,
  AppIncludesUpdateResultSchema,
  appIncludesUpdate,
  renderIncludesUpdateResult,
} from "../commands/app-includes-update";
import {
  type AppIncludesVerifyError,
  AppIncludesVerifyResultSchema,
  appIncludesVerify,
  renderIncludesVerifyResult,
} from "../commands/app-includes-verify";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specArgsOf, specFlagsOf } from "../spec/input-coercion";

const sourcesFromInput = (input: unknown): ReadonlyArray<string> => {
  const source = specArgsOf(input).source;
  return Array.isArray(source) ? source.filter((value): value is string => typeof value === "string") : [];
};

export const appIncludesUpdateSpec: LandoCommandSpec<
  IncludeUpdateReport,
  AppIncludesUpdateError,
  StateStore
> = {
  ...builtInMeta("app:includes:update"),
  resultSchema: AppIncludesUpdateResultSchema,
  run: (input) =>
    appIncludesUpdate({
      check: booleanFlag(specFlagsOf(input), "check"),
      noNetwork: booleanFlag(specFlagsOf(input), "no-network"),
      sources: sourcesFromInput(input),
    }),
  completion: (result) => ({ ok: true, exitCode: result.checkMode && result.drift ? 1 : 0 }),
  render: (result, _input, ctx) => renderIncludesUpdateResult(result, "text", ctx),
};

export const appIncludesVerifySpec: LandoCommandSpec<
  IncludeVerifyReport,
  AppIncludesVerifyError,
  StateStore
> = {
  ...builtInMeta("app:includes:verify"),
  resultSchema: AppIncludesVerifyResultSchema,
  run: () => appIncludesVerify(),
  completion: (result) => ({ ok: true, exitCode: result.ok ? 0 : 1 }),
  render: (result, _input, ctx) => renderIncludesVerifyResult(result, "text", ctx),
};

export const appAgentSkillsInstallSpec: LandoCommandSpec<AgentSkillsResult, AgentSkillsError> = {
  ...builtInMeta("app:agent:skills:install"),
  resultSchema: AgentSkillsResultSchema,
  run: () => installAgentSkills(),
  render: (result, _input, ctx) => renderAgentSkillsResult(result, ctx),
};

export const appAgentSkillsUpdateSpec: LandoCommandSpec<AgentSkillsResult, AgentSkillsError> = {
  ...builtInMeta("app:agent:skills:update"),
  resultSchema: AgentSkillsResultSchema,
  run: () => updateAgentSkills(),
  render: (result, _input, ctx) => renderAgentSkillsResult(result, ctx),
};

export const appAgentSkillsRemoveSpec: LandoCommandSpec<AgentSkillsResult, AgentSkillsError> = {
  ...builtInMeta("app:agent:skills:remove"),
  resultSchema: AgentSkillsResultSchema,
  run: () => removeAgentSkills(),
  render: (result, _input, ctx) => renderAgentSkillsResult(result, ctx),
};
