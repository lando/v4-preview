import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { AbsolutePath, AppId, type AppPlan, PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { libpodWaitDialect } from "../../src/dialect.ts";
import { containerHostConfigFragment } from "../../src/plan.ts";
import { preparePrivateFileMounts } from "../../src/private-file-mounts.ts";
import { waitNativeContainer } from "../../src/wait-for-exit.ts";
import { ensureImage } from "./native-init.ts";
import { NATIVE_INIT_IMAGE, nativeInitFixture } from "./native-init-fixture.ts";
import { type NativeInitTransport, nativeInitClient } from "./native-init-transport.ts";

const createdId = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ Id: Schema.String })));

// Windows does not deliver the requested 444 yet (#1827). When this fails because 444 arrives, drop the exception.
const expectedMode = process.platform === "win32" ? "555" : "444";

/** Exercise the private-copy bind through the selected Podman API, including machine file sharing. */
export const runInlineMount = async (input: {
  readonly transport: Extract<NativeInitTransport, { kind: "api" }>;
  readonly sharedDirectory: string;
}) => {
  assert.equal(input.transport.provider, "podman", "Inline mount fixture requires a Podman API");
  const api = nativeInitClient(input.transport);
  const ctx = {
    providerId: "lando",
    remediation: "Inspect the selected Podman test endpoint.",
    env: {},
  };
  const root = await mkdtemp(join(input.sharedDirectory, "lando-inline-mount-"));
  try {
    await using fixture = nativeInitFixture(api, `inline-${crypto.randomUUID()}`);
    await ensureImage(fixture.call, input.transport.provider);
    const name = ServiceName.make("probe");
    const provider = ProviderId.make("lando");
    const content = "inline fixture: café\nsecond line\n\n";
    const target = PortablePath.make("/inline-config");
    const plan: AppPlan = makeExecutableAppPlanFixture({
      id: AppId.make(fixture.name),
      name: fixture.name,
      slug: fixture.name,
      root: AbsolutePath.make(root),
      provider,
      services: {
        [name]: makeServicePlanFixture({
          name,
          type: "busybox",
          provider,
          artifact: { kind: "ref", ref: NATIVE_INIT_IMAGE },
          mounts: [{ type: "inline", target, content, mode: 0o444, readOnly: true }],
        }),
      },
    });
    const { plan: prepared } = await Effect.runPromise(preparePrivateFileMounts(plan, ctx, root));
    const service = prepared.services[name];
    assert.ok(service);
    const response = await fixture.call({
      method: "POST",
      path: `/containers/create?name=${fixture.name}`,
      body: {
        Image: NATIVE_INIT_IMAGE,
        User: "0",
        Cmd: [
          "sh",
          "-ec",
          [
            'printf "%s" "$1" | cmp - /inline-config || exit 10',
            'mode="$(stat -c %a /inline-config)"; echo "mode $mode"; test "$mode" = "$2" || exit 11',
            "touch /tmp/write-control && chmod 444 /tmp/write-control && echo changed >> /tmp/write-control || exit 12",
            "if echo changed >> /inline-config; then exit 13; fi",
            'printf "%s" "$1" | cmp - /inline-config || exit 14',
          ].join("\n"),
          "inline-probe",
          content,
          expectedMode,
        ],
        HostConfig: {
          NetworkMode: "none",
          ...Result.getOrThrow(containerHostConfigFragment(prepared, service)),
        },
      },
    });
    const id = createdId(response.body).Id;
    await fixture.call({ method: "POST", path: `/containers/${id}/start` });
    const result = await Effect.runPromise(
      waitNativeContainer(id, { api, ctx, dialect: libpodWaitDialect, signal: AbortSignal.timeout(30_000) }),
    );
    const logs = await fixture.call({
      method: "GET",
      path: `/containers/${id}/logs?stdout=true&stderr=true`,
    });
    assert.deepEqual(
      result,
      { _tag: "Returned", exitCode: 0 },
      `Inline bind byte, mode and write check: ${JSON.stringify(result)} ${logs.body}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
