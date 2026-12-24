import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAddressedRoute } from "@lando/engine/operations/service-connections";
import { makeLandoPaths } from "@lando/paths";
import { Schema } from "effect";

import {
  binary,
  decodeStart,
  mkcertRootCertificatePath,
  routeCli,
  spawnRouteCommand,
  succeeded,
} from "./route-cli-live-support.ts";

// Setup must already have run on this host. Opting in makes a missing engine a failure, not a skip.
const provider = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Literals(["lando", "docker"])))(
  process.env.LANDO_TEST_APP_LIFECYCLE || undefined,
);

const engineCommand = (): readonly string[] => {
  if (provider === "docker") return ["docker"];
  const paths = makeLandoPaths();
  return process.platform === "win32"
    ? [join(paths.runtimeBinDir, "podman.exe"), "--connection", "lando-root"]
    : [join(paths.runtimeBinDir, "podman"), "--url", `unix://${paths.providerSocketPath}`];
};

const engineRows = async (args: readonly string[], format: string, appName: string) =>
  succeeded(
    await spawnRouteCommand(import.meta.dir, [...engineCommand(), ...args, "--format", format], {
      timeout: 30_000,
    }),
  )
    .split(/\r?\n/u)
    .filter((row) => row.includes(appName));

// The labels name the app where the resource name does not: Windows networks have digest names.
const appResources = async (appName: string) => ({
  containers: await engineRows(["ps", "--all"], "{{.Names}} {{.Labels}}", appName),
  volumes: await engineRows(["volume", "ls"], "{{.Name}} {{.Labels}}", appName),
  networks: await engineRows(["network", "ls"], "{{.Name}} {{.Labels}}", appName),
});

test.skipIf(provider === undefined)(
  "an app starts, serves its route, shares its files, restarts, and leaves nothing behind",
  async () => {
    if (provider === undefined) return;
    const cli = routeCli(binary, { LANDO_PROVIDER: provider });
    const exec = async (cwd: string, script: string) =>
      succeeded(
        await spawnRouteCommand(cwd, [binary, "exec", "web", "--", "sh", "-c", script], {
          timeout: 60_000,
          env: { LANDO_PROVIDER: provider },
        }),
      );
    // Windows runners spell the temp directory with an 8.3 short name.
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-native-app-")));
    const name = `native-${crypto.randomUUID().slice(0, 12)}`;
    const hostname = `${name}.lndo.site`;
    const index = join(root, "public", "index.html");
    let finished = false;
    try {
      await mkdir(join(root, "public"));
      await Bun.write(index, "from the host");
      await Bun.write(
        join(root, ".lando.yml"),
        [
          `name: ${name}`,
          "runtime: 4",
          "services:",
          "  web:",
          "    type: nginx",
          "    webroot: public",
          "    storage:",
          "      - store: data",
          "        target: /data",
          "    routes:",
          `      - hostname: ${hostname}`,
          "",
        ].join("\n"),
      );
      const start = async () => {
        const web = decodeStart(await cli(root, ["start"], 300_000)).servicesStarted.find(
          (service) => service.name === "web",
        );
        const route = web?.routes
          .filter(isAddressedRoute)
          .find((row) => row.host === hostname && row.url.startsWith("https:"));
        if (route === undefined) throw new Error(`start reported no HTTPS route for ${hostname}`);
        return new URL(route.url);
      };
      const rootCertificate = await mkcertRootCertificatePath();
      if (rootCertificate === undefined) throw new Error("lando setup created no root certificate");
      const ca = await readFile(rootCertificate, "utf8");
      const request = async (url: URL) => {
        const response = await fetch(url, { tls: { ca }, signal: AbortSignal.timeout(10_000) });
        return { status: response.status, body: await response.text() };
      };

      const url = await start();
      expect(await request(url)).toEqual({ status: 200, body: "from the host" });
      expect(await exec(root, "cat /app/public/index.html")).toContain("from the host");
      await exec(root, "printf 'from the container' > /app/public/index.html && echo kept > /data/proof");
      expect(await readFile(index, "utf8")).toBe("from the container");
      expect(await request(url)).toEqual({ status: 200, body: "from the container" });

      const running = await appResources(name);
      expect(running.containers).not.toEqual([]);
      expect(running.volumes).not.toEqual([]);
      expect(running.networks).not.toEqual([]);

      await cli(root, ["stop"], 120_000);
      // The file sync helper keeps running while an app is stopped.
      const stillRunning = await engineRows(["ps"], "{{.Names}}", name);
      expect(stillRunning.filter((row) => !row.startsWith("lando-sync-"))).toEqual([]);

      expect(await request(await start())).toEqual({ status: 200, body: "from the container" });
      expect(await exec(root, "cat /data/proof")).toContain("kept");

      await cli(root, ["destroy", "--yes"], 120_000);
      expect(await appResources(name)).toEqual({ containers: [], volumes: [], networks: [] });
      expect(await readFile(index, "utf8")).toBe("from the container");
      finished = true;
    } finally {
      if (!finished)
        await spawnRouteCommand(root, [binary, "destroy", "--yes"], { env: { LANDO_PROVIDER: provider } });
      // After destroy nothing may still hold the project directory. After a failure, report that failure.
      await rm(root, { recursive: true, force: true }).catch((cause: unknown) => {
        if (finished) throw cause;
      });
    }
  },
  900_000,
);
