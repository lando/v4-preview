#!/usr/bin/env bun
import { join } from "node:path";
import {
  DEFAULT_PHP_VERSION,
  ELASTICSEARCH_DEFAULT_IMAGE,
  NGINX_DEFAULT_IMAGE,
  PHP_VIA_MODES,
  SUPPORTED_PHP_VERSIONS,
  VARNISH_IMAGES,
  phpImageFor,
} from "@lando/service-lando/services/default-images";
import { TRAEFIK_IMAGE } from "../plugins/proxy-traefik/src/global-services/traefik-image.ts";
import nodeReleases from "../plugins/service-lando/node/releases.json" with { type: "json" };
import { XHGUI_IMAGE } from "../plugins/service-lando/src/services/xhgui.ts";
import { PROVIDER_IMAGES } from "./build-provider-images.ts";

type PrepullMode = "provider-matrix" | "standard" | "nightly-guides";

const IDENTITY_IMAGES = [
  ...SUPPORTED_PHP_VERSIONS.flatMap((version) => PHP_VIA_MODES.map((via) => phpImageFor(version, via))),
  ...Object.values(VARNISH_IMAGES),
].map((image) => `docker.io/library/${image}`);

const COMMON_IMAGES = [
  "docker.io/library/alpine:3.21",
  ...nodeReleases.releases.map(({ major }) => `docker.io/library/node:${major}`),
  "docker.io/library/node:22-alpine",
  "docker.io/library/adminer:6",
  "quay.io/keycloak/keycloak:26.8",
  "docker.io/library/postgres:16",
  "docker.io/library/postgres:16-alpine",
  "docker.io/library/postgres:18",
  "docker.io/library/httpd:2.4-alpine",
  "docker.io/library/redis:7",
  "docker.io/library/redis:8",
  "docker.io/library/ruby:3.3-slim",
  "docker.io/library/python:3.12-slim",
  "docker.io/library/busybox:1.37",
  "docker.io/library/debian:13-slim",
  "docker.io/library/golang:1.26",
  "docker.io/library/golang:1.27",
  ELASTICSEARCH_DEFAULT_IMAGE,
  "docker.io/getmeili/meilisearch:v1.11",
  "docker.io/axllent/mailpit:v1.30.1",
  "docker.io/library/mariadb:10.11",
  "docker.io/library/mariadb:11.4",
  "docker.io/library/mariadb:11.8",
  "docker.io/library/memcached:1.6",
  "docker.io/library/mongo:7",
  "docker.io/library/mysql:8.0",
  `docker.io/library/${NGINX_DEFAULT_IMAGE}`,
  "docker.io/opensearchproject/opensearch:2",
  "docker.io/library/solr:9",
  `docker.io/library/${TRAEFIK_IMAGE}`,
  "docker.io/valkey/valkey:8",
];

// Images each provider-integration-linux-x64-runner matrix suite pulls on top of COMMON_IMAGES.
export const PROVIDER_SUITE_IMAGES: ReadonlyMap<string, readonly string[]> = new Map([
  ["providers", []],
  ["core-live-2", []],
  ["core-live-3", []],
  ["engine", []],
  ["engine-2", [`docker.io/library/${phpImageFor("8.3", "apache")}`]],
  [
    "services",
    [
      ...IDENTITY_IMAGES,
      "docker.io/library/mysql:8.0.36",
      "docker.io/library/mysql:8.4",
      "docker.io/library/mysql:9.7",
      "docker.io/library/postgres:9.6",
      "docker.io/library/postgres:10",
      "docker.io/library/postgres:13",
      "docker.io/library/postgres:14",
      "docker.io/library/postgres:15",
      "docker.io/library/postgres:17",
      "docker.io/library/postgres:17-alpine",
      "docker.io/library/postgres:19",
      "docker.io/pgvector/pgvector:pg18",
      "docker.io/postgis/postgis:17-3.5",
    ],
  ],
  ["services-2", [...IDENTITY_IMAGES, XHGUI_IMAGE]],
]);

const NIGHTLY_GUIDE_IMAGES = [
  "docker.io/library/mariadb:10.3",
  "docker.io/library/mysql:8.4",
  "docker.io/library/postgres:17",
  "docker.io/library/postgres:19",
  "docker.io/library/mongo:8.0",
  "docker.io/library/mongo:8.3",
  ...[...new Set(["8.4", DEFAULT_PHP_VERSION] as const)].map(
    (version) => `docker.io/library/${phpImageFor(version, "apache")}`,
  ),
  XHGUI_IMAGE,
];

const pinnedHelperImageRef = (name: "sqliteHelper" | "dataHelper"): string => {
  const helper = PROVIDER_IMAGES.images[name];
  if (helper === undefined) throw new Error(`PROVIDER_IMAGES is missing the ${name} pin`);
  return `${helper.image}@${helper.digest}`;
};

const DOCKER_IMAGES = [
  "docker.io/library/node:22-alpine",
  "docker.io/library/node:22",
  "docker.io/library/alpine:3.20",
  "docker.io/library/mariadb:11.4",
  pinnedHelperImageRef("dataHelper"),
  pinnedHelperImageRef("sqliteHelper"),
];

const pullWithRetry = async (
  cmd: readonly string[],
  env: Record<string, string | undefined>,
): Promise<void> => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const proc = Bun.spawn([...cmd], { env, stdout: "inherit", stderr: "inherit" });
    if ((await proc.exited) === 0) return;
    if (attempt === 3) throw new Error(`Failed to pull after 3 attempts: ${cmd.join(" ")}`);
    await Bun.sleep(attempt * 5_000);
  }
};

const pullPool = async (
  images: readonly string[],
  workers: number,
  pullOne: (image: string) => Promise<void>,
): Promise<void> => {
  let cursor = 0;
  const workerCount = Math.min(workers, images.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        const image = images[index];
        if (image === undefined) return;
        await pullOne(image);
      }
    }),
  );
};

const readLaunchRuntimeDir = async (dataRoot: string): Promise<string | undefined> => {
  const launchState = Bun.file(join(dataRoot, "runtime/run/podman.pid.launch.json"));
  if (!(await launchState.exists())) return undefined;
  try {
    const parsed: unknown = await launchState.json();
    if (typeof parsed !== "object" || parsed === null || !("env" in parsed)) return undefined;
    const { env } = parsed;
    if (typeof env !== "object" || env === null || !("XDG_RUNTIME_DIR" in env)) return undefined;
    return typeof env.XDG_RUNTIME_DIR === "string" && env.XDG_RUNTIME_DIR.length > 0
      ? env.XDG_RUNTIME_DIR
      : undefined;
  } catch {
    return undefined;
  }
};

const parseArgs = (argv: readonly string[]): { readonly mode: PrepullMode; readonly suite: string } => {
  let mode = "";
  let suite = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--mode") mode = argv[++i] ?? "";
    else if (argv[i] === "--suite") suite = argv[++i] ?? "";
  }
  if (mode !== "provider-matrix" && mode !== "standard" && mode !== "nightly-guides") {
    throw new Error(`Expected --mode <provider-matrix|standard|nightly-guides>, got: ${mode || "<none>"}`);
  }
  return { mode, suite };
};

const main = async (): Promise<void> => {
  const { mode, suite } = parseArgs(process.argv.slice(2));
  const dataRoot = process.env.LANDO_USER_DATA_ROOT;
  if (!dataRoot) throw new Error("LANDO_USER_DATA_ROOT is required");

  const podman = join(dataRoot, "runtime/bin/podman");
  const podmanArgs = [
    "--root",
    join(dataRoot, "runtime/storage"),
    "--runroot",
    join(dataRoot, "runtime/run"),
    "--config",
    join(dataRoot, "runtime/config"),
  ];
  const xdgRuntimeDir = await readLaunchRuntimeDir(dataRoot);
  const podmanEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(xdgRuntimeDir ? { XDG_RUNTIME_DIR: xdgRuntimeDir } : {}),
  };

  if (mode === "provider-matrix") {
    const runnerTemp = process.env.RUNNER_TEMP ?? "/tmp";
    const registriesPath = join(runnerTemp, "ci-registries.conf");
    const baseRegistries = await Bun.file(join(dataRoot, "runtime/config/registries.conf")).text();
    await Bun.write(
      registriesPath,
      `${baseRegistries}\n[[registry]]\nlocation = "docker.io"\n\n[[registry.mirror]]\nlocation = "mirror.gcr.io"\n`,
    );
    podmanEnv.CONTAINERS_REGISTRIES_CONF = registriesPath;
  }

  const podmanImages: string[] = [];
  if (mode === "provider-matrix") {
    const suiteImages = PROVIDER_SUITE_IMAGES.get(suite);
    if (suiteImages === undefined) {
      throw new Error(`Unknown provider-matrix suite: ${suite || "<none>"}; add it to PROVIDER_SUITE_IMAGES`);
    }
    podmanImages.push(...suiteImages, ...COMMON_IMAGES);
  } else {
    podmanImages.push(...COMMON_IMAGES);
    if (mode === "nightly-guides") podmanImages.push(...NIGHTLY_GUIDE_IMAGES);
  }

  const workers = mode === "provider-matrix" ? 4 : 1;
  await pullPool(podmanImages, workers, (image) =>
    pullWithRetry([podman, ...podmanArgs, "pull", image], podmanEnv),
  );
  for (const image of DOCKER_IMAGES) {
    await pullWithRetry(["docker", "pull", image], process.env);
  }
};

if (import.meta.main) await main();
