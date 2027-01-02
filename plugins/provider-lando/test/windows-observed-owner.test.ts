import { expect, test } from "bun:test";
import { win32 } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppId,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeRuntimeProvider, podmanMarkerResponseFor } from "./provider-fixture.ts";

const configured = "D:\\a\\_temp/lando-data";
const canonical = win32.resolve(configured);
const root = AbsolutePath.make("C:\\temp\\gone");
const app = AppId.make("gone");
const service = ServiceName.make("job");

test.each([
  { label: canonical, owned: true },
  { label: "D:\\a\\_temp\\lando-data-peer", owned: false },
  { label: "E:\\a\\_temp\\lando-data", owned: false },
  { label: canonical.toLowerCase(), owned: false },
  { label: "D:\\a\\_temp\\peer\\..\\lando-data", owned: false },
  { label: configured, owned: false },
  { label: undefined, owned: false },
])("observed Windows removal keeps installation labels exact: $label", async ({ label, owned }) => {
  const paths = makeLandoPaths({
    platform: "win32",
    sources: { user: false, env: true },
    home: "C:\\Users\\runneradmin",
    env: { LANDO_USER_DATA_ROOT: configured },
  });
  expect(paths.roots.userDataRoot).toBe(configured);
  const mutations: string[] = [];
  const provider = await Effect.runPromise(
    makeRuntimeProvider({
      platform: "win32",
      userDataRoot: paths.roots.userDataRoot,
      providerSocketPath: "\\\\.\\pipe\\podman-lando",
      sanitizeAppliedPlan: appliedPlanRecord,
      podmanApi: {
        ping: Effect.void,
        info: Effect.succeed({}),
        request: (request) =>
          Effect.sync(() => {
            const marker = podmanMarkerResponseFor(request);
            if (marker !== undefined) return marker;
            const { method, path } = request;
            if (method === "GET") {
              expect(path).toBe("/containers/job-id/json");
              return {
                status: 200,
                body: JSON.stringify({
                  Id: "job-id",
                  Name: "/lando-gone--job",
                  State: { Status: "exited", ExitCode: 7 },
                  Config: {
                    Labels: {
                      "dev.lando.provider": "lando",
                      "dev.lando.app": app,
                      "dev.lando.app-root": root,
                      "dev.lando.service": service,
                      [LANDO_DATA_ROOT_LABEL]: label,
                    },
                  },
                }),
              };
            }
            mutations.push(`${method} ${path}`);
            return { status: 204, body: "" };
          }),
      },
    }),
  );
  const result = await Effect.runPromise(
    Effect.result(
      provider.bringDownObserved(
        {
          app,
          appRoot: root,
          providerId: ProviderId.make("lando"),
          service,
          status: "exited",
          containerId: "job-id",
          publications: { status: "unknown" },
        },
        "remove",
      ),
    ),
  );
  if (owned) {
    expect(result).toMatchObject({ _tag: "Success", success: { action: "removed", containerId: "job-id" } });
    expect(mutations).toEqual([
      "POST /containers/job-id/stop",
      "DELETE /containers/job-id?force=true&v=true",
    ]);
  } else {
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ProviderUnavailableError",
        operation: "bringDownObserved",
        details: { label: LANDO_DATA_ROOT_LABEL },
      },
    });
    expect(mutations).toEqual([]);
  }
});
