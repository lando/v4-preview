import { DateTime, Effect, Option, Schema, SchemaIssue, SchemaTransformation } from "effect";

const { Array: List, Boolean: Bool, Int, Literal, NullOr, String: Text, Struct, Union } = Schema;
const Sha = Text.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const Instant = Text.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/),
).pipe(
  Schema.decodeTo(
    Text.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)),
    SchemaTransformation.transformEffect({
      decode: (input) => {
        const instant = DateTime.make(input);
        const wallTime = input.slice(0, 19);
        const local = DateTime.make(`${wallTime}Z`);
        // The date parser can roll an impossible wall date into the following month.
        if (
          Option.isNone(instant) ||
          Option.isNone(local) ||
          DateTime.formatIso(local.value).slice(0, 19) !== wallTime
        ) {
          return Effect.fail(
            new SchemaIssue.InvalidValue({ message: "Expected a valid ISO-8601 timestamp." }, input),
          );
        }
        return Effect.succeed(DateTime.formatIso(instant.value));
      },
      encode: (value) => Effect.succeed(value),
    }),
  ),
);
const Count = Int.check(Schema.isGreaterThanOrEqualTo(0));
const Repo = Struct({ nameWithOwner: Text });
const Actor = Struct({ __typename: Text, login: Text });
const NextPage = Struct({ hasNextPage: Bool, endCursor: NullOr(Text) });
const PreviousPage = Struct({ hasPreviousPage: Bool, startCursor: NullOr(Text) });
const Mergeable = Schema.Literals(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);
const PullState = Schema.Literals(["OPEN", "CLOSED", "MERGED"]);

const Pull = Struct({
  number: Int,
  title: Text,
  isDraft: Bool,
  author: NullOr(Struct({ login: Text })),
  createdAt: Instant,
  headRefOid: Sha,
  headRefName: Text,
  headRepository: NullOr(Repo),
  baseRefOid: Sha,
  baseRefName: Text,
  mergeable: Mergeable,
});
export type Pull = typeof Pull.Type;
export const PullPage = Struct({
  data: Struct({
    repository: Struct({
      defaultBranchRef: NullOr(Struct({ name: Text })),
      pullRequests: Struct({ nodes: List(Pull), pageInfo: NextPage }),
    }),
  }),
});
export const pullQuery = `
  query($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      defaultBranchRef { name }
      pullRequests(states: OPEN, orderBy: {field: CREATED_AT, direction: ASC}, first: 25, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          number title isDraft author { login } createdAt headRefOid headRefName baseRefOid baseRefName mergeable
          headRepository { nameWithOwner }
        }
      }
    }
  }`;

export const MergeabilityPage = Struct({
  data: Struct({
    repository: Schema.Record(
      Text,
      NullOr(
        Struct({
          mergeable: Mergeable,
          state: PullState,
          headRefOid: Sha,
          baseRefOid: Sha,
          baseRefName: Text,
        }),
      ),
    ),
  }),
});

const ClosingIssue = Struct({
  number: Int,
  state: Schema.Literals(["OPEN", "CLOSED"]),
  repository: Repo,
});
const TimelineItem = Union([
  Struct({
    __typename: Literal("PullRequestCommit"),
    commit: Struct({
      oid: Sha,
      committedDate: Instant,
      additions: NullOr(Count),
      deletions: NullOr(Count),
      changedFilesIfAvailable: NullOr(Count),
      parents: Struct({ totalCount: Count }),
    }),
  }),
  Struct({
    __typename: Literal("IssueComment"),
    createdAt: Instant,
    authorAssociation: Text,
    author: NullOr(Actor),
  }),
  Struct({
    __typename: Literal("PullRequestReview"),
    submittedAt: NullOr(Instant),
    authorAssociation: Text,
    author: NullOr(Actor),
  }),
  Struct({
    __typename: Literal("HeadRefForcePushedEvent"),
    createdAt: Instant,
    afterCommit: NullOr(Struct({ oid: Sha })),
  }),
  Struct({
    __typename: Literal("BaseRefChangedEvent"),
    createdAt: Instant,
    previousRefName: Text,
    currentRefName: Text,
  }),
]);
export type TimelineItem = typeof TimelineItem.Type;
export const PullDetails = Struct({
  data: Struct({
    repository: Struct({
      pullRequest: Struct({
        headRefOid: Sha,
        baseRefName: Text,
        state: PullState,
        closingIssuesReferences: Schema.optionalKey(
          NullOr(Struct({ nodes: List(ClosingIssue), pageInfo: Struct({ hasNextPage: Bool }) })),
        ),
        timelineItems: Struct({ nodes: List(TimelineItem), pageInfo: PreviousPage }),
      }),
    }),
  }),
});
export const detailsQuery = `
  query($owner: String!, $repo: String!, $number: Int!, $cursor: String, $includeIssues: Boolean!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        headRefOid baseRefName state
        closingIssuesReferences(first: 50) @include(if: $includeIssues) {
          pageInfo { hasNextPage }
          nodes { number state repository { nameWithOwner } }
        }
        timelineItems(last: 50, before: $cursor,
          itemTypes: [PULL_REQUEST_COMMIT, PULL_REQUEST_REVIEW, ISSUE_COMMENT, HEAD_REF_FORCE_PUSHED_EVENT, BASE_REF_CHANGED_EVENT]) {
          pageInfo { hasPreviousPage startCursor }
          nodes {
            __typename
            ... on PullRequestCommit { commit { oid committedDate additions deletions changedFilesIfAvailable parents(first: 1) { totalCount } } }
            ... on PullRequestReview { submittedAt authorAssociation author { __typename login } }
            ... on IssueComment { createdAt authorAssociation author { __typename login } }
            ... on HeadRefForcePushedEvent { createdAt afterCommit { oid } }
            ... on BaseRefChangedEvent { createdAt previousRefName currentRefName }
          }
        }
      }
    }
  }`;

export const Ref = Struct({ object: Struct({ sha: Sha }) });
export const Comparison = Struct({
  behind_by: Count,
  ahead_by: Count,
  merge_base_commit: Struct({ sha: Sha }),
  files: Schema.optionalKey(List(Struct({ filename: Text, previous_filename: Schema.optionalKey(Text) }))),
});
export const Runs = Struct({
  total_count: Count,
  workflow_runs: List(
    Struct({
      id: Int,
      event: Text,
      run_attempt: Int,
      head_sha: Sha,
      head_branch: NullOr(Text),
      head_repository: NullOr(Struct({ full_name: Text })),
      created_at: Instant,
      status: NullOr(Text),
      conclusion: NullOr(Text),
      pull_requests: NullOr(List(Struct({ number: Int }))),
    }),
  ),
});
export const AttemptJobs = Struct({
  total_count: Count,
  jobs: List(Struct({ completed_at: NullOr(Instant) })),
});
export const RelatedPulls = List(
  Struct({ number: Int, closed_at: NullOr(Instant), merged_at: NullOr(Instant) }),
);
export const OpenIssues = Struct({
  total_count: Count,
  incomplete_results: Bool,
  items: List(Struct({ number: Int, title: Text, state: Text })),
});
export const Workflow = Struct({
  jobs: Schema.Record(
    Text,
    Struct({
      uses: Schema.optionalKey(Text),
      with: Schema.optionalKey(Struct({ name: Schema.optionalKey(Text), branch: Schema.optionalKey(Text) })),
    }),
  ),
});
