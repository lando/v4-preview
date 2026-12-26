import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { bringUp, exec, makePodmanApiClient } from "@lando/provider-lando";
import { AppId, type AppPlan, PortablePath, ProviderId, type ServicePlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema } from "effect";

const socket = resolveLiveProviderSocket()?.socketPath;
const ContainerInspect = Schema.Struct({
  HostConfig: Schema.Struct({ Tmpfs: Schema.Record(Schema.String, Schema.String) }),
  Mounts: Schema.Array(
    Schema.Struct({
      Type: Schema.String,
      Destination: Schema.String,
      Source: Schema.optionalKey(Schema.String),
      RW: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

const mountTable = (text: string) =>
  new Map(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const [mount, filesystem] = line.split(" - ");
        const fields = mount?.split(" ") ?? [];
        const fs = filesystem?.split(" ") ?? [];
        return [
          fields[4],
          { type: fs[0], options: new Set([...(fields[5]?.split(",") ?? []), ...(fs[2]?.split(",") ?? [])]) },
        ];
      }),
  );

test.skipIf(socket === undefined)(
  `live mounts: tmpfs, nested bind, and private file mode${socket === undefined ? " (SKIP: explicit answering LANDO_TEST_PODMAN_SOCKET required)" : ""}`,
  async () => {
    // Given
    if (socket === undefined) throw new TypeError("LANDO_TEST_PODMAN_SOCKET required");
    const api = makePodmanApiClient(socket);
    await withLiveDataRoot({ api, prefix: "lando-live-mounts-" }, async (live) => {
      const root = live.appRoot;
      const name = live.uniqueName("mounts");
      const volume = `${name}-data`;
      const nested = join(root, "nested");
      const config = join(root, "config");
      await writeFile(nested, "nested bind visible\n");
      await writeFile(config, "private config bytes\n", { mode: 0o600 });
      const service: ServicePlan = makeServicePlanFixture({
        type: "alpine",
        provider: ProviderId.make("lando"),
        artifact: { kind: "ref", ref: "docker.io/library/alpine:3.20" },
        command: ["sleep", "infinity"],
        mounts: [
          { type: "tmpfs", target: PortablePath.make("/scratch"), readOnly: false, origin: "authored" },
          {
            type: "tmpfs",
            target: PortablePath.make("/readonly"),
            readOnly: true,
            options: "size=8m",
            origin: "authored",
          },
          {
            type: "volume",
            store: volume,
            target: PortablePath.make("/data"),
            readOnly: false,
            origin: "authored",
          },
          {
            type: "bind",
            source: nested,
            target: PortablePath.make("/data/nested"),
            readOnly: true,
            realization: "passthrough",
            createHostPath: false,
            origin: "authored",
          },
          {
            type: "bind",
            source: config,
            target: PortablePath.make("/config"),
            readOnly: true,
            realization: "passthrough",
            createHostPath: false,
            fileMode: 0o440,
            origin: "authored",
            relativeTo: "app",
          },
        ],
      });
      const plan: AppPlan = makeExecutableAppPlanFixture({
        id: AppId.make(name),
        name,
        slug: name,
        root,
        identity: live.identityFor(),
        provider: service.provider,
        services: { [service.name]: service },
        stores: [{ name: volume, scope: "app", kind: "data" }],
        networking: live.networkingFor(name, [service.name], false),
        primaryService: undefined,
      });
      const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
      const request = api.request;
      if (request === undefined) throw new TypeError("Missing live API request");
      const shell = (command: readonly string[]) =>
        Effect.runPromise(
          exec(plan, { app: plan.id, service: service.name }, { command }, { api, ...helperOptions }),
        );
      const container = serviceContainerName(plan, service.name);
      await Effect.runPromise(acquirePlanImages(plan, api));
      // When
      await Effect.runPromise(bringUp(plan, { api, ...helperOptions, userDataRoot: live.dataRoot }));
      const response = await Effect.runPromise(
        request({ method: "GET", path: `/containers/${container}/json` }),
      );
      expect(response.status).toBe(200);
      const inspected = Schema.decodeUnknownSync(ContainerInspect)(JSON.parse(response.body));
      const mountinfo = await shell(["cat", "/proc/self/mountinfo"]);
      // Then
      expect(mountinfo.exitCode).toBe(0);
      const mounted = mountTable(mountinfo.stdout);
      expect(mounted.get("/scratch")?.type).toBe("tmpfs");
      expect(mounted.get("/scratch")?.options).toContain("rw");
      expect(mounted.get("/readonly")?.type).toBe("tmpfs");
      expect(mounted.get("/readonly")?.options).toContain("ro");
      expect(mounted.get("/readonly")?.options).toContain("size=8192k");
      const scratchOptions = new Set(inspected.HostConfig.Tmpfs["/scratch"]?.split(","));
      const readonlyOptions = new Set(inspected.HostConfig.Tmpfs["/readonly"]?.split(","));
      expect(inspected.HostConfig.Tmpfs).toHaveProperty("/scratch");
      expect(scratchOptions).not.toContain("ro");
      expect(readonlyOptions).toContain("ro");
      expect(readonlyOptions).toContain("size=8m");
      const byTarget = new Map(inspected.Mounts.map((mount) => [mount.Destination, mount]));
      expect(byTarget.get("/data")?.Type).toBe("volume");
      expect(byTarget.get("/data")?.RW).toBe(true);
      expect(byTarget.get("/data/nested")).toMatchObject({ Type: "bind", RW: false, Source: nested });
      expect(byTarget.get("/config")).toMatchObject({ Type: "bind", RW: false });
      expect(byTarget.get("/config")?.Source).not.toBe(config);
      expect(mounted.has("/data")).toBe(true);
      expect(mounted.get("/data/nested")?.options).toContain("ro");
      expect(mounted.get("/config")?.options).toContain("ro");
      expect(await shell(["cat", "/data/nested"])).toMatchObject({
        exitCode: 0,
        stdout: "nested bind visible\n",
      });
      expect(await shell(["stat", "-c", "%a", "/config"])).toMatchObject({ exitCode: 0, stdout: "440\n" });
      expect(await shell(["cat", "/config"])).toMatchObject({
        exitCode: 0,
        stdout: "private config bytes\n",
      });
      expect(
        await shell([
          "sh",
          "-c",
          "touch /scratch/writable && test -f /scratch/writable && ! touch /readonly/rejected && ! echo changed >> /config",
        ]),
      ).toMatchObject({ exitCode: 0 });
    });
  },
  120_000,
);
