import {
  type GlobalRebuildResult,
  GlobalRebuildResultSchema,
  globalRebuild,
} from "@lando/engine/operations/global-lifecycle";
import { renderGlobalRebuildResult } from "../../../commands/meta/global-rebuild";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../../../spec/command-base";
import { nonPromptingYesFlag } from "../../../spec/confirmation-flag";

export const metaGlobalRebuildSpec: LandoCommandSpec<GlobalRebuildResult> = {
  resultSchema: GlobalRebuildResultSchema,
  id: "meta:global:rebuild",
  summary: "Rebuild the host-level global Lando app.",
  description: "Rebuild the host-level global Lando app.",
  namespace: "meta",
  topLevelAlias: "global:rebuild",
  bootstrap: "global",
  flags: { yes: nonPromptingYesFlag },
  run: (input) => {
    const signal = extractSpecAbortSignal(input);
    return globalRebuild(signal === undefined ? {} : { signal });
  },
  render: (result) => renderGlobalRebuildResult(result),
};
