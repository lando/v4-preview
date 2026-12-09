import { setupBunAction } from "./_bun-workflow.ts";
import { allowReadyPullRequest } from "./_pull-request-workflow.ts";
import { pinnedAction } from "./action-pins.ts";
import { LINUX_X64_TEST_RUNNER } from "./ci-platforms.ts";
import { CI_JOB_TIERS, jobCondition, tierImplies } from "./ci-selection.ts";

const setup = `      - uses: ${pinnedAction("actions/checkout")}
        with:
          fetch-depth: 0
      - ${setupBunAction}
      - run: bun install --frozen-lockfile`;

const ciResultSteps = `    steps:
${setup}
      - name: Validate selected job results
        env:
          CI_PROFILE: \${{ needs.selection.outputs.profile }}
          CI_BROAD: \${{ needs.selection.outputs.broad }}
          CI_MERGE_QUEUE: \${{ needs.selection.outputs.merge_queue }}
          CI_ARM64_PLANNING_CHANGES: \${{ needs.selection.outputs.arm64_planning_changes }}
          CI_NEEDS: \${{ toJSON(needs) }}
        run: bun run scripts/validate-ci.ts
`;

/** Every job the terminal `ci` gate validates; the isolated-install experiment may fail. */
export const CI_GATE_NEEDS: readonly string[] = [
  "selection",
  ...Object.keys(CI_JOB_TIERS).filter((id) => id !== "bun-install-isolated-experiment"),
];

export const applyCiSelection = (workflow: string): string => {
  const start = workflow.indexOf("jobs:\n") + "jobs:\n".length;
  const jobs = workflow.slice(start).split(/(?=^ {2}[a-z][a-z0-9-]*:\n)/m);
  const selected = jobs
    .map((block) => {
      const id = /^ {2}([a-z][a-z0-9-]*):\n/.exec(block)?.[1];
      if (!id || id === "deploy-docs") return block;
      const tier = CI_JOB_TIERS[id];
      if (!tier) throw new TypeError(`CI job has no selection tier: ${id}`);
      const needsLine = /^ {4}needs: (.+)\n/m.exec(block)?.[1];
      const needs = needsLine
        ? needsLine
            .replace(/[[\]]/g, "")
            .split(",")
            .map((value) => value.trim())
        : [];
      // Accept a skipped prerequisite only when its tier is outside the selected profile.
      const prerequisites = needs.map((need) => {
        const needTier = CI_JOB_TIERS[need];
        if (!needTier) throw new TypeError(`CI prerequisite has no selection tier: ${need}`);
        const result = `needs['${need}'].result`;
        const success = `${result} == 'success'`;
        if (tierImplies(tier, needTier)) return success;
        return `(${success} || (${result} == 'skipped' && !(${jobCondition(needTier)})))`;
      });
      const body = block.replace(/^ {4}needs: .+\n/m, "").replace(/^ {4}if: .+\n/m, "");
      return body.replace(
        `  ${id}:\n`,
        `  ${id}:\n    needs: [selection${needs.map((need) => `, ${need}`).join("")}]\n    if: \${{ always() && !cancelled() && !failure() && needs.selection.result == 'success' && (${jobCondition(tier)})${prerequisites.map((condition) => ` && ${condition}`).join("")} }}\n`,
      );
    })
    .join("");
  return `${workflow.slice(0, start)}
  selection:
    if: \${{ ${allowReadyPullRequest} }}
    runs-on: ${LINUX_X64_TEST_RUNNER}
    timeout-minutes: 5
    outputs:
      profile: \${{ steps.select.outputs.profile }}
      broad: \${{ steps.select.outputs.broad }}
      reason: \${{ steps.select.outputs.reason }}
      provider_changes: \${{ steps.select.outputs.provider_changes }}
      merge_queue: \${{ steps.select.outputs.merge_queue }}
      arm64_planning_changes: \${{ steps.select.outputs.arm64_planning_changes }}
    steps:
${setup}
      - name: Select CI profile
        id: select
        env:
          CI_BASE_SHA: \${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}
          CI_HEAD_SHA: \${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}
        run: bun run scripts/select-ci.ts
${selected}
  ci:
    needs: [${CI_GATE_NEEDS.join(", ")}]
    if: \${{ !cancelled() && (${allowReadyPullRequest}) }}
    runs-on: ${LINUX_X64_TEST_RUNNER}
    timeout-minutes: 5
${ciResultSteps}`;
};
