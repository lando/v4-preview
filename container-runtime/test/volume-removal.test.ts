import { expect, test } from "bun:test";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { DATA_HELPER_ROLE, PROVIDER_LABEL, ROLE_LABEL } from "../src/labels.ts";
import { type VolumeRemovalRequest, removeExactVolume } from "../src/volume-removal.ts";

const redactor = {
  redactString: (value: string) => value,
  redactPrefix: (value: string) => ({ text: value, open: undefined }),
  redactValue: (value: unknown) => value,
} satisfies Redactor;

const name = "app_data";

const helperLabels = {
  [ROLE_LABEL]: DATA_HELPER_ROLE,
  [PROVIDER_LABEL]: "test",
};

const holderList = (
  ids: ReadonlyArray<{
    readonly id: string;
    readonly name?: string;
    readonly helper?: true;
  }>,
) =>
  JSON.stringify(
    ids.map(({ id, name: display, helper }) => ({
      Id: id,
      Names: [`/${display ?? id}`],
      Labels: helper === true ? helperLabels : {},
      Mounts: [{ Type: "volume", Name: name }],
    })),
  );

const helperInspect = (id: string) =>
  JSON.stringify({
    Name: id,
    State: { Status: "exited", Running: false, FinishedAt: "2020-01-01T00:00:00Z" },
    Created: "2020-01-01T00:00:00Z",
    Config: { Labels: helperLabels },
  });

const scriptedRequest = (input: {
  readonly volumeDeletes: ReadonlyArray<{ readonly status: number; readonly body: string }>;
  readonly holders: () => ReadonlyArray<{
    readonly id: string;
    readonly name?: string;
    readonly helper?: true;
  }>;
  readonly calls: string[];
}): VolumeRemovalRequest => {
  let deletes = 0;
  return (request) => {
    input.calls.push(`${request.method} ${request.path}`);
    if (request.method === "DELETE" && request.path.startsWith("/volumes/")) {
      const response = input.volumeDeletes[deletes] ?? { status: 500, body: "unexpected delete" };
      deletes += 1;
      return Effect.succeed(response);
    }
    if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
      return Effect.succeed({ status: 200, body: holderList(input.holders()) });
    }
    if (request.method === "GET" && request.path.startsWith("/containers/")) {
      const id = decodeURIComponent(request.path.slice("/containers/".length, -"/json".length));
      return Effect.succeed(
        input.holders().some((holder) => holder.id === id)
          ? { status: 200, body: helperInspect(id) }
          : { status: 404, body: "" },
      );
    }
    if (request.method === "DELETE" && request.path.startsWith("/containers/")) {
      return Effect.succeed({ status: 204, body: "" });
    }
    return Effect.succeed({ status: 500, body: "unexpected request" });
  };
};

const runtime = (request: VolumeRemovalRequest) => ({
  request,
  providerId: "test",
  redactor,
});

test("a recheck that finds the volume absent returns absent without sending a delete", async () => {
  const calls: string[] = [];
  const outcome = await Effect.runPromise(
    removeExactVolume(runtime(scriptedRequest({ volumeDeletes: [], holders: () => [], calls })), {
      name,
      recheck: Effect.succeed("absent"),
      reclaimStaleHolders: true,
    }),
  );

  expect(outcome).toEqual({ outcome: "absent" });
  expect(calls).toEqual([]);
});

test("a recheck that finds another generation returns changed without sending a delete", async () => {
  const calls: string[] = [];
  const outcome = await Effect.runPromise(
    removeExactVolume(runtime(scriptedRequest({ volumeDeletes: [], holders: () => [], calls })), {
      name,
      recheck: Effect.succeed("differs"),
      reclaimStaleHolders: true,
    }),
  );

  expect(outcome).toEqual({ outcome: "changed" });
  expect(calls).toEqual([]);
});

test("a delete that answers not-found returns absent", async () => {
  const calls: string[] = [];
  const outcome = await Effect.runPromise(
    removeExactVolume(
      runtime(
        scriptedRequest({
          volumeDeletes: [{ status: 404, body: "" }],
          holders: () => [],
          calls,
        }),
      ),
      { name, recheck: Effect.succeed("matches"), reclaimStaleHolders: true },
    ),
  );

  expect(outcome).toEqual({ outcome: "absent" });
  expect(calls).toEqual([`DELETE /volumes/${name}`]);
});

test("a 409 with a stale helper reclaims it, rechecks, and deletes once more", async () => {
  const calls: string[] = [];
  const rechecks: Array<"matches" | "differs" | "absent"> = ["matches", "matches"];
  const outcome = await Effect.runPromise(
    removeExactVolume(
      runtime(
        scriptedRequest({
          volumeDeletes: [
            { status: 409, body: "volume is in use" },
            { status: 204, body: "" },
          ],
          holders: () => [{ id: "helper-1", helper: true }],
          calls,
        }),
      ),
      {
        name,
        recheck: Effect.suspend(() => Effect.succeed(rechecks.shift() ?? "differs")),
        reclaimStaleHolders: true,
      },
    ),
  );

  expect(outcome).toEqual({ outcome: "removed" });
  expect(calls.filter((call) => call.startsWith("DELETE /containers/"))).toEqual([
    "DELETE /containers/helper-1?force=true&v=true",
  ]);
  expect(calls.filter((call) => call === `DELETE /volumes/${name}`)).toHaveLength(2);
});

test("a volume replaced during stale-holder reclaim returns changed after one delete", async () => {
  const calls: string[] = [];
  const rechecks: Array<"matches" | "differs" | "absent"> = ["matches", "differs"];
  const outcome = await Effect.runPromise(
    removeExactVolume(
      runtime(
        scriptedRequest({
          volumeDeletes: [
            { status: 409, body: "volume is in use" },
            { status: 204, body: "" },
          ],
          holders: () => [{ id: "helper-1", helper: true }],
          calls,
        }),
      ),
      {
        name,
        recheck: Effect.suspend(() => Effect.succeed(rechecks.shift() ?? "differs")),
        reclaimStaleHolders: true,
      },
    ),
  );

  expect(outcome).toEqual({ outcome: "changed" });
  expect(calls.filter((call) => call === `DELETE /volumes/${name}`)).toHaveLength(1);
});

test("a final 409 returns in-use with the fresh holder listing", async () => {
  const calls: string[] = [];
  let listed = 0;
  const rechecks: Array<"matches" | "differs" | "absent"> = ["matches", "matches"];
  const request = scriptedRequest({
    volumeDeletes: [
      { status: 409, body: "volume is in use" },
      { status: 409, body: "still in use" },
    ],
    holders: () => {
      listed += 1;
      return listed === 1
        ? [{ id: "helper-1", helper: true as const }]
        : [{ id: "blocker", name: "blocker-container" }];
    },
    calls,
  });
  const outcome = await Effect.runPromise(
    removeExactVolume(runtime(request), {
      name,
      recheck: Effect.suspend(() => Effect.succeed(rechecks.shift() ?? "differs")),
      reclaimStaleHolders: true,
    }),
  );

  expect(outcome).toEqual({
    outcome: "in-use",
    holders: [{ id: "blocker", name: "blocker-container" }],
    response: { status: 409, body: "still in use" },
  });
});

test("a shared cache 409 returns in-use without reclaiming holders", async () => {
  const calls: string[] = [];
  const outcome = await Effect.runPromise(
    removeExactVolume(
      runtime(
        scriptedRequest({
          volumeDeletes: [{ status: 409, body: "volume is in use" }],
          holders: () => [{ id: "blocker", name: "blocker-container" }],
          calls,
        }),
      ),
      { name, recheck: Effect.succeed("matches"), reclaimStaleHolders: false },
    ),
  );

  expect(outcome).toMatchObject({
    outcome: "in-use",
    holders: [{ id: "blocker", name: "blocker-container" }],
  });
  expect(calls.some((call) => call.startsWith("DELETE /containers/"))).toBe(false);
});

test("an in-use answer that is not a 409 fails with the caller-neutral failure", async () => {
  const calls: string[] = [];
  const result = await Effect.runPromise(
    removeExactVolume(
      runtime(
        scriptedRequest({
          volumeDeletes: [{ status: 500, body: "volume is in use" }],
          holders: () => [],
          calls,
        }),
      ),
      { name, recheck: Effect.succeed("matches"), reclaimStaleHolders: true },
    ).pipe(Effect.result),
  );

  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ProviderUnavailableError",
      operation: "removeVolume",
      message: `Could not remove volume ${name} (HTTP 500). volume is in use`,
      details: { name, status: 500, body: "volume is in use" },
    },
  });
});
