export const pullRequestActivities = "    types: [opened, synchronize, reopened, ready_for_review]";
export const allowReadyPullRequest =
  "github.event_name != 'pull_request' || !github.event.pull_request.draft";
