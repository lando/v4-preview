import * as Schema from "effect/Schema";
import { GitHubCliError, gh } from "./github-cli.ts";
import type { Activity } from "./idle-pr-report-data.ts";
import {
  type Pull,
  PullDetails,
  PullPage,
  type TimelineItem,
  detailsQuery,
  pullQuery,
} from "./idle-pr-report-wire.ts";

export class IdlePrReportError extends Error {
  override readonly name = "IdlePrReportError";
}

export async function rest<S extends Schema.Decoder<unknown>>(schema: S, path: string): Promise<S["Type"]> {
  const output = await gh(["api", "--method", "GET", path], { timeoutMs: 15_000 });
  return Schema.decodeUnknownSync(schema)(JSON.parse(output));
}

export async function optional<T>(get: () => Promise<T>): Promise<T | null> {
  try {
    return await get();
  } catch (error) {
    if (error instanceof GitHubCliError || Schema.isSchemaError(error) || error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

async function graphql<S extends Schema.Decoder<unknown>>(
  schema: S,
  query: string,
  fields: Readonly<Record<string, string | number | boolean>>,
): Promise<S["Type"]> {
  const output = await gh(
    [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      ...Object.entries(fields).flatMap(([key, value]) => [
        typeof value === "string" ? "-f" : "-F",
        `${key}=${value}`,
      ]),
    ],
    { timeoutMs: 15_000 },
  );
  return Schema.decodeUnknownSync(schema)(JSON.parse(output));
}

export type Repository = { readonly owner: string; readonly repo: string; readonly slug: string };

export async function openPulls({ owner, repo }: Repository) {
  const items: Pull[] = [];
  let cursor: string | null = null;
  let defaultBranch: string | null = null;
  for (let page = 0; page < 2; page++) {
    const result = await optional(() =>
      graphql(PullPage, pullQuery, { owner, repo, ...(cursor && { cursor }) }),
    );
    if (result === null) {
      if (page === 0)
        throw new IdlePrReportError("Cannot list open PRs. Check gh auth and repository access.");
      return { items, state: "unknown", defaultBranch } as const;
    }
    const repository = result.data.repository;
    defaultBranch = repository.defaultBranchRef?.name ?? null;
    const { nodes, pageInfo } = repository.pullRequests;
    items.push(...nodes);
    if (!pageInfo.hasNextPage) return { items, state: "complete", defaultBranch } as const;
    if (pageInfo.endCursor === null || pageInfo.endCursor === cursor) {
      return { items, state: "unknown", defaultBranch } as const;
    }
    cursor = pageInfo.endCursor;
  }
  return { items, state: "truncated", defaultBranch } as const;
}

function activity(item: TimelineItem): readonly Activity[] {
  switch (item.__typename) {
    case "PullRequestCommit": {
      const { oid, parents, committedDate, additions, deletions, changedFilesIfAvailable } = item.commit;
      return [
        {
          kind: "commit",
          at: committedDate,
          sha: oid,
          parents: parents.totalCount,
          changed:
            changedFilesIfAvailable === null
              ? (additions ?? 0) + (deletions ?? 0) > 0 || null
              : changedFilesIfAvailable > 0,
        },
      ];
    }
    case "IssueComment":
    case "PullRequestReview": {
      const actor = item.author && { login: item.author.login, type: item.author.__typename };
      const review = item.__typename === "PullRequestReview";
      const at = review ? item.submittedAt : item.createdAt;
      return at === null
        ? []
        : [{ at, actor, association: item.authorAssociation, kind: review ? "review" : "comment" }];
    }
    case "HeadRefForcePushedEvent":
      return item.afterCommit === null
        ? []
        : [{ kind: "head-force-push", at: item.createdAt, sha: item.afterCommit.oid }];
    case "BaseRefChangedEvent":
      return [];
    default:
      return item satisfies never;
  }
}

export async function pullDetails({ owner, repo }: Repository, pr: Pull) {
  const nodes: TimelineItem[] = [];
  let issues: NonNullable<
    typeof PullDetails.Type.data.repository.pullRequest.closingIssuesReferences
  > | null = null;
  let state: "complete" | "truncated" | "unknown" = "unknown";
  let cursor: string | null = null;
  for (let page = 0; page < 3; page++) {
    const result = await optional(() =>
      graphql(PullDetails, detailsQuery, {
        owner,
        repo,
        number: pr.number,
        includeIssues: page === 0,
        ...(cursor && { cursor }),
      }),
    );
    const details = result?.data.repository.pullRequest;
    if (
      details?.headRefOid !== pr.headRefOid ||
      details.baseRefName !== pr.baseRefName ||
      details.state !== "OPEN"
    ) {
      state = "unknown";
      break;
    }
    if (page === 0) issues = details.closingIssuesReferences ?? null;
    nodes.push(...details.timelineItems.nodes);
    const { hasPreviousPage, startCursor } = details.timelineItems.pageInfo;
    if (!hasPreviousPage) {
      state = "complete";
      break;
    }
    if (startCursor === null || cursor === startCursor) {
      state = "unknown";
      break;
    }
    cursor = startCursor;
    state = "truncated";
  }
  const retarget = nodes
    .filter((node) => node.__typename === "BaseRefChangedEvent")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return {
    retarget,
    timeline: { state, items: nodes.flatMap(activity) },
    issues: {
      state: issues === null ? "unknown" : issues.pageInfo.hasNextPage ? "truncated" : "complete",
      items: (issues?.nodes ?? []).map((issue) => ({
        number: issue.number,
        state: issue.state,
        repository: issue.repository.nameWithOwner,
      })),
    },
  } as const;
}
