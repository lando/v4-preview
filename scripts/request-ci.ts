import { appendFile } from "node:fs/promises";
import {
  type Pull,
  api,
  eligibleDraft,
  liveGuides,
  repository,
  runTitle,
  section,
  workflowPath,
} from "./ci-defer.ts";

type Edit = {
  action: string;
  repository: { full_name: string };
  sender: { login: string; type: string };
  changes?: { body?: { from?: string | null } };
  pull_request: Pull;
};

export const requestedLiveGuides = (event: Edit, actor: string) => {
  const pr = event.pull_request;
  const old = event.changes?.body?.from;
  if (
    event.action !== "edited" ||
    event.repository.full_name !== repository ||
    event.sender.type !== "User" ||
    event.sender.login !== actor ||
    !eligibleDraft(pr, pr.number) ||
    !old ||
    !pr.body
  )
    return false;
  try {
    const before = section(old, pr.number);
    const after = section(pr.body, pr.number);
    return before?.sha === pr.head.sha && after?.sha === pr.head.sha && !before.checked && after.checked;
  } catch {
    return false;
  }
};

const canRequest = (login: string) =>
  /^[a-zA-Z0-9-]+$/.test(login) &&
  ["admin", "write"].includes(api<{ permission: string }>(`collaborators/${login}/permission`).permission);

const retryable = (result: string | null) =>
  result === "failure" || result === "cancelled" || result === "timed_out";

type Run = { id: number; path: string; event: string; display_title: string; conclusion: string | null };

const runStatus = (result: string | null) => {
  if (!result) return "queued or running";
  if (result === "success") return "passed";
  if (retryable(result)) return "stopped. Choose **Re-run all jobs** on the original run to retry";
  return "finished";
};

const required = (key: string) => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing ${key} in GitHub Actions.`);
  return value;
};

const listen = async (verifyOnly: boolean) => {
  const summary = required("GITHUB_STEP_SUMMARY");
  const actor = required("GITHUB_ACTOR");
  const triggeringActor = required("GITHUB_TRIGGERING_ACTOR");
  const runId = required("GITHUB_RUN_ID");
  const attempt = required("GITHUB_RUN_ATTEMPT");
  const output = required("GITHUB_OUTPUT");
  if (!/^[1-9]\d*$/.test(runId) || !/^[1-9]\d*$/.test(attempt))
    throw new Error("Invalid GitHub run or attempt number.");
  const note = (text: string) => appendFile(summary, `${text}\n`);
  const decline = async (reason: string) => {
    await note(reason);
    if (verifyOnly) process.exitCode = 1;
  };
  const event: Edit = await Bun.file(required("GITHUB_EVENT_PATH")).json();
  if (!requestedLiveGuides(event, actor)) {
    if (verifyOnly) await decline("Missing a valid request for this commit.");
    return;
  }
  if (!canRequest(actor) || (triggeringActor !== actor && !canRequest(triggeringActor)))
    return decline("Write access is required. Uncheck the box and ask a maintainer to check it again.");
  const { number, head } = event.pull_request;
  const fresh = api<Pull>(`pulls/${number}`);
  if (!eligibleDraft(fresh, number))
    return decline("Only open drafts from this repository targeting main can run early.");
  if (fresh.head.sha !== head.sha)
    return decline(
      `The draft has a new commit. Refresh with \`bun run ci-defer ${number}\` and check the box again.`,
    );
  // GitHub can rerun only the failed job, reusing outputs from an earlier request.
  // Recheck both actors and the draft before every checkout of PR code.
  if (verifyOnly) return;
  const current = section(fresh.body ?? "", number);
  if (current?.sha !== head.sha || !current.checked)
    return decline("The requested checkbox changed. Check it again to request a run.");

  const { id, label } = liveGuides;
  const receipt = `ci-defer-${number}-${head.sha}-${id}`;
  const { artifacts } = api<{
    artifacts: { name: string; expired: boolean; workflow_run: { id: number } }[];
  }>(`actions/artifacts?name=${receipt}`);
  const prior = artifacts.find((a) => a.name === receipt && a.expired === false);
  const url = `https://github.com/${repository}/actions/runs/`;
  const title = `${label} for ${head.sha.slice(0, 7)}`;
  if (prior) {
    const previous = prior.workflow_run.id;
    if (!Number.isSafeInteger(previous) || previous < 1) throw new Error("Invalid request receipt.");
    const run = api<Run>(`actions/runs/${previous}`);
    if (
      run.id !== previous ||
      run.path !== workflowPath ||
      run.event !== "pull_request" ||
      run.display_title !== runTitle(number, head.sha)
    )
      throw new Error(`Cannot verify the original ${label} run.`);
    if (String(previous) !== runId)
      return note(`[${title}](${url}${previous}) ${runStatus(run.conclusion)}.`);
  }
  if (attempt !== "1") {
    const last = api<Run>(`actions/runs/${runId}/attempts/${Number(attempt) - 1}`);
    if (!retryable(last.conclusion)) return note("Only failed, timed out or canceled runs can be retried.");
  }
  if (!prior) {
    await Bun.write(`${id}.txt`, `${head.sha}\n`);
    await appendFile(output, `receipt=${receipt}\n`);
  }
  await appendFile(output, `${id}=true\n`);
  await note(
    `[${title} requested](${url}${runId}). Follow the build and all three shards here. If interrupted, choose **Re-run all jobs** on this run.`,
  );
};

if (import.meta.main) await listen(Bun.argv[2] === "--verify");
