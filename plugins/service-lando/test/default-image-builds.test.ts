import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { dispatchesArtifactBuild } from "@lando/engine/services/build-artifact-runner";
import { artifactBuildStepsFor } from "@lando/engine/services/build-key";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { makeLandoPaths } from "@lando/paths";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Predicate, Schema } from "effect";

import { serviceTypes } from "../src/index.ts";

// Bundled log files linked to stdout/stderr.
const LOG_REDIRECTS = [
  "lando-log-redirect-mkdir:access",
  "lando-log-redirect:access",
  "lando-log-redirect:error",
] as const;
const PHP = [
  "service-lando.php:baseline", // php.ini baseline
  "service-lando.php:prerequisites", // pinned apt packages and common extensions
  "service-lando.php:composer", // verified Composer phar
  "service-lando.php:apache-default-site", // Apache vhost serving the webroot
  "service-lando.http-errors:pages", // Lando error pages
  "service-lando.apache:ssl-ports", // HTTPS listener ports
  "lando.storage:own-data-trees", // ownership of the project user's persisted trees
] as const;
const TOMCAT = [
  "service-lando.tomcat:server-config", // server.xml with the planned HTTP port
  "service-lando.tomcat:root-context", // ROOT context pointing at the webroot
] as const;
const STATIC_NGINX = ["service-lando.http-errors:pages", "service-lando.nginx:default-site"] as const;
const OWN_DATA_TREES = ["lando.storage:own-data-trees"] as const; // data-volume ownership for the service user
const NODE = ["service-lando.node-package-cache:preload"] as const; // package-cache root 0:0 1777 and preload script, #3654

/**
 * Stock service types that build a derived image at default config, and the image
 * steps that force it. Every other type must run its published image unbuilt: a
 * derived build costs each user a layer build per service on first start.
 */
const DEFAULT_IMAGE_BUILD_BUDGET: Readonly<Record<string, ReadonlyArray<string>>> = {
  adminer: ["service-lando.adminer"], // Adminer login plugin file
  "adminer:6": ["service-lando.adminer"],
  apache: ["service-lando.apache:ssl-module", ...LOG_REDIRECTS], // mod_ssl, logs to stdout/stderr
  desktop: ["service-lando.desktop:packages", "service-lando.desktop:viewer", "service-lando.desktop:files"], // X stack, noVNC, launcher
  elasticsearch: OWN_DATA_TREES,
  "elasticsearch:8": OWN_DATA_TREES,
  mssql: OWN_DATA_TREES,
  "mssql:2019": OWN_DATA_TREES,
  "mssql:2022": OWN_DATA_TREES,
  nginx: [...STATIC_NGINX, ...LOG_REDIRECTS], // error pages, default site, logs to stdout/stderr
  node: NODE,
  "node:22": NODE,
  "node:24": NODE,
  "node:26": NODE,
  "node:lts": NODE,
  "php:8.1": PHP,
  "php:8.2": PHP,
  "php:8.3": PHP,
  "php:8.4": PHP,
  "php:8.5": PHP,
  "php:8.6": PHP,
  "python:3.12": ["service-lando.python:uv"], // pinned uv toolchain
  solr: OWN_DATA_TREES,
  "solr:9": OWN_DATA_TREES,
  static: STATIC_NGINX, // error pages and default site
  "static:caddy": ["service-lando.http-errors:pages"], // error pages
  "static:nginx": STATIC_NGINX,
  tomcat: TOMCAT,
  "tomcat:9": TOMCAT,
  "tomcat:10": TOMCAT,
  "tomcat:11": TOMCAT,
};

// The default managed `lando` provider on Linux maps the project user with a user
// namespace, so planning adds no host-dependent image-renumber step.
const capabilities = {
  ...TestRuntimeProvider.capabilities,
  artifactBuild: true,
  artifactPull: true,
  projectUserMapping: "userns-keep-id" as const,
};

// The smallest app each type plans in: raw bases and MinIO ship no default image,
// and admin UIs and Varnish refuse to plan without a sibling to serve.
const companions = (family: string): Readonly<Record<string, unknown>> => {
  switch (family) {
    case "adminer":
    case "phpmyadmin":
      return { db: { type: "mariadb" } };
    case "varnish":
      return { web: { type: "nginx" } };
    default:
      return {};
  }
};
const defaultConfig = (family: string): Readonly<Record<string, unknown>> => {
  switch (family) {
    case "compose":
    case "lando":
      return { image: "docker.io/library/alpine:3.20" };
    case "minio":
      return { image: "quay.io/minio/minio:latest" };
    case "varnish":
      return { backend: "web" };
    default:
      return {};
  }
};

let appRoot = "";
beforeAll(async () => {
  appRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-default-image-builds-")));
  // A bare `node` type infers its version from the project; every other type ignores this file.
  await writeFile(join(appRoot, ".nvmrc"), "22\n");
});
afterAll(() => rm(appRoot, { recursive: true, force: true }));

const familyOf = (typeId: string): string => typeId.split(":")[0] ?? typeId;

const imageStepIds = async (typeId: string): Promise<ReadonlyArray<string> | undefined> => {
  const document = Schema.decodeUnknownSync(LandofileShape)({
    name: "default-image-builds",
    services: {
      ...companions(familyOf(typeId)),
      svc: { type: typeId, ...defaultConfig(familyOf(typeId)) },
    },
  });
  const landofile = Effect.runSync(
    loadAuthoredDocuments(
      [{ file: `${appRoot}/.lando.yml`, value: Schema.encodeSync(LandofileShape)(document) }],
      { appRoot, file: `${appRoot}/.lando.yml` },
    ),
  );
  const plan = await Effect.runPromise(
    planWithCapabilities(landofile, capabilities).pipe(
      Effect.tapError((e) =>
        Effect.sync(() =>
          console.log(
            "PLANFAIL",
            typeId,
            e.message,
            JSON.stringify((e as { issues?: unknown }).issues ?? ""),
          ),
        ),
      ),
      Effect.provide(
        AppPlannerLayer.layer.pipe(
          Layer.provide(Layer.merge(Layer.succeed(PathsService, makeLandoPaths()), BunFileSystem.layer)),
        ),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );
  const service = plan.services[ServiceName.make("svc")];
  if (service === undefined) throw new Error(`Planning ${typeId} produced no svc service.`);
  if (!dispatchesArtifactBuild(service)) return undefined;
  return artifactBuildStepsFor(service).map((step) =>
    Predicate.isObject(step) && typeof step.id === "string" ? step.id : JSON.stringify(step),
  );
};

test("stock service types build a derived image at default config only within the reviewed budget", async () => {
  // Given every bundled service type at its default config.
  const typeIds = [...serviceTypes.keys()].sort();

  // When each is planned.
  const building: Record<string, ReadonlyArray<string>> = {};
  for (const typeId of typeIds) {
    const steps = await imageStepIds(typeId);
    if (steps !== undefined) building[typeId] = steps;
  }

  // Then only budgeted types build, and only with their budgeted steps.
  expect(
    building,
    "A stock service type's default image build changed. Make the new image step conditional or deliver its files through a mount, so default services keep running their published image; or, if the build is necessary, record the type and its step ids in DEFAULT_IMAGE_BUILD_BUDGET with a one-line reason for review.",
  ).toEqual(DEFAULT_IMAGE_BUILD_BUDGET);
});
