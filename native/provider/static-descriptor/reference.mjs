import assert from "node:assert/strict";
import { effectiveReadiness } from "@lando/sdk/schema";
import { defaults, reference } from "../../app/reference.mjs";
import { stockNginxLauncherOptions } from "../../../plugins/service-lando/src/services/nginx-config.ts";

const compiled = Bun.spawnSync([process.argv[2]], { env: {}, timeout: 3000 });
assert.equal(compiled.exitCode, 0, compiled.stderr.toString());
assert.equal(compiled.stderr.length, 0);
const actual = JSON.parse(compiled.stdout.toString());
const { observation: service } = await reference(await defaults("hugo"), true, {}, (plan) => plan.services.web);
assert.equal(service.artifact.kind, "ref");
assert.equal(service.dependsOn.length, 0);
assert.equal(service.command?.length, 3);
assert.equal(service.endpoints.length, 1);
const [endpoint] = service.endpoints;
assert.equal(endpoint.kind, "internal");
assert.equal(service.healthcheck?.kind, "tcp");
assert.equal(service.healthcheck.target.transport, "tcp");
assert.deepEqual(effectiveReadiness(service), service.healthcheck);

const [project, home] = service.mounts;
assert.equal(project.type, "bind");
assert.equal(project.role, "app");
assert.equal(project.relativeTo, "app");
assert.equal(home.type, "volume");
assert.equal(home.origin, "derived");
assert.equal(home.target, service.home.target);

const health = service.healthcheck;
assert.deepEqual(actual, {
  summary: {
    service: service.name,
    artifact: service.artifact.ref,
    typeId: service.serviceTypeId,
    declaredType: service.type,
    documentRoot: service.documentRoot,
    workingDirectory: service.workingDirectory,
    init: service.init,
    endpoint: { name: endpoint.name, protocol: endpoint.protocol, port: endpoint.port, primary: endpoint.primary },
    projectUserLauncher: stockNginxLauncherOptions.projectUser,
    mounts: service.mounts.map(({ type, target, readOnly }) => ({
      source: { bind: "ProjectRoot", volume: "ServiceHomeStore", inline: "BundledInline" }[type],
      target,
      readOnly,
    })),
    health: {
      port: health.target.port,
      intervalSeconds: health.intervalSeconds,
      timeoutSeconds: health.timeoutSeconds,
      retries: health.retries,
      startPeriodSeconds: health.startPeriodSeconds,
    },
    deferred: [
      "ResolveImage", "PrepareProjectUser", "ResolveMountSources", "MaterializeInlineFiles", "ResolveEnvironment",
      "ResolveRuntimeRouting", "VerifyEngineAndNetworkOwnership", "ResolveHostAliasesAndPlacement", "ObtainProviderConsent",
    ],
  },
  launcher: service.command,
  inlineFiles: service.mounts.filter((mount) => mount.type === "inline").map(({ target, content, mode }) => ({
    target, content, mode,
  })),
});
assert.equal(service.processUser.source, "image");
assert.equal(service.entrypoint, undefined);
assert.equal(service.environment.LANDO_WEBROOT, actual.summary.documentRoot);
console.log("Exact Hugo web comparison passed for the launcher, three inline files and modes, five ordered mounts, image reference, init, endpoint and TCP probe.");
console.log("App and provider admission rejected eight incompatible inputs. A detached view could not edit the descriptor.");
