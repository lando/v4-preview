import { ServiceFeatureError } from "@lando/sdk/errors";
import { PortablePath } from "@lando/sdk/schema";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { REDIS_UNUSED_CREDS, assertCredsMembersUsed, claimsCreds } from "./_creds-helpers.ts";
import { RESERVED_LONG_PORT, type ReservedArgRule, extraArgsCommandOptions } from "./_extra-args.ts";
import {
  commandHealthcheck,
  rootIdentity,
  serviceFeatureApply,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { launcherAuthority, primaryPortSelector, servicePortEndpoints } from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";

export const REDIS_DEFAULT_VERSION = "7";
const DEFAULT_IMAGE = `redis:${REDIS_DEFAULT_VERSION}`;
const VERSIONS = ["7"] as const;
const ARTIFACTS = { "7": DEFAULT_IMAGE } as const;
const DEFAULT_COMMAND = ["redis-server", "--appendonly", "yes"];
const EPHEMERAL_COMMAND = ["redis-server", "--appendonly", "no", "--save", ""];
const AUTH_START =
  'hash=$(printf %s "$REDISCLI_AUTH" | sha256sum); printf "user default on #%s ~* &* +@all\\n" "${hash%% *}" > /tmp/lando-redis.conf; chmod 0444 /tmp/lando-redis.conf; exec docker-entrypoint.sh redis-server /tmp/lando-redis.conf "$@"';
export const REDIS_LISTENER = {
  port: 6379,
  daemon: "Redis",
  when: "All Redis services",
  launcher: { setting: (port: number) => `--port ${port}` },
} as const;
const selectPort = primaryPortSelector(REDIS_LISTENER);
const DATA_TARGET = PortablePath.make("/data");
export const REDIS_FEATURE_ID = "service-lando.redis";

const redisExtraArgsRules = (service: {
  readonly persist?: boolean | undefined;
  readonly creds?: { readonly password?: unknown } | undefined;
}): readonly ReservedArgRule[] => {
  const rules: ReservedArgRule[] = [
    RESERVED_LONG_PORT,
    {
      form: "long",
      name: "appendonly",
      remediation: "Set persist: instead of overriding appendonly in extraArgs.",
      takesValue: true,
    },
  ];
  if (service.persist === false) {
    rules.push({
      form: "long",
      name: "save",
      remediation: "Set persist: instead of overriding save in extraArgs.",
      takesValue: true,
    });
  }
  if (service.creds?.password !== undefined) {
    rules.push(
      {
        form: "long",
        name: "requirepass",
        remediation: "Set creds.password instead of requiring a password in extraArgs.",
        takesValue: true,
      },
      {
        form: "long",
        name: "aclfile",
        remediation: "Lando manages Redis auth through creds.password; remove auth flags from extraArgs.",
        takesValue: true,
      },
    );
  }
  return rules;
};

const applyRedisFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const port = selectPort(service);

  ctx.setArtifact({ kind: "ref", ref: service.image ?? DEFAULT_IMAGE });
  const password = service.creds?.password;
  if (password !== undefined) ctx.addEnv("REDISCLI_AUTH", password);
  const command = [
    ...(service.persist === false ? EPHEMERAL_COMMAND : DEFAULT_COMMAND),
    ...(service.port === undefined ? [] : ["--port", String(port)]),
  ];
  if (service.command !== undefined) {
    ctx.setCommand(service.command);
    ctx.setListenerAuthority(launcherAuthority(REDIS_LISTENER, port));
  } else {
    const launcher =
      password === undefined ? command : ["sh", "-ec", AUTH_START, "redis-auth", ...command.slice(1)];
    ctx.setCommand(launcher, extraArgsCommandOptions(redisExtraArgsRules(service)));
  }
  // The image declares a VOLUME here, so without a mount the engine would still keep files on disk.
  if (service.persist === false) ctx.addMount({ type: "tmpfs", target: DATA_TARGET, readOnly: false });
  else
    ctx.addStorage({
      store: ctx.serviceStoreName("redis-data"),
      target: DATA_TARGET,
      readOnly: false,
    });
  ctx.setHealthcheck(commandHealthcheck(["redis-cli", "-p", String(port), "ping"], 15));

  applyAuthoredProcessFields(ctx, ["entrypoint", "workingDirectory", "user"]);
};

export const redisServiceFeature: ServiceFeatureDefinition = {
  id: REDIS_FEATURE_ID,
  schema: Schema.Unknown,
  priority: 600,
  validateEffective: claimsCreds(REDIS_FEATURE_ID),
  declareEndpoints: (ctx) =>
    Effect.sync(() =>
      servicePortEndpoints(ctx, {
        port: selectPort(ctx.normalizedConfig),
        protocol: "tcp",
      }),
    ),
  apply: (ctx) => {
    const startupOverride =
      ctx.normalizedConfig.command !== undefined
        ? "command"
        : ctx.normalizedConfig.entrypoint !== undefined
          ? "entrypoint"
          : undefined;
    const managedOption =
      ctx.normalizedConfig.creds?.password !== undefined
        ? "creds.password"
        : ctx.normalizedConfig.persist !== undefined
          ? "persist"
          : undefined;
    if (startupOverride !== undefined && managedOption !== undefined)
      return Effect.fail(
        new ServiceFeatureError({
          message: `Redis authored ${startupOverride} cannot be combined with ${managedOption}; remove the startup override or the managed Redis option.`,
          feature: REDIS_FEATURE_ID,
          remediation:
            "Remove the Redis startup override or the managed Redis option so they are not combined, then re-run.",
        }),
      );
    return serviceFeatureApply(
      REDIS_FEATURE_ID,
      "redis service feature failed to apply",
      applyRedisFeature,
    )(ctx);
  },
};

export const redisServiceType: ServiceType = {
  id: "redis",
  name: "redis",
  base: "lando",
  plannedPort: selectPort,
  versions: VERSIONS,
  artifacts: ARTIFACTS,
  identity: rootIdentity(),
  schema: Schema.Unknown,
  resolve: (input) =>
    serviceTypeResolve("redis", "redis service type failed to resolve", () => {
      assertCredsMembersUsed(input.service.creds, REDIS_UNUSED_CREDS);
      const password = input.service.creds?.password;
      const auth = password === undefined ? {} : { REDISCLI_AUTH: password };
      return {
        base: "lando",
        ...(password === undefined ? {} : { nonSqlCreds: { user: "default", password, database: "0" } }),
        keyValueEndpoint: { scheme: "redis", port: selectPort(input.service) },
        normalizedConfig: {
          ...input.service,
          type: "redis",
          ...(input.service.persist === false ? { home: input.service.home ?? false } : {}),
          ...(password === undefined ? {} : { creds: { user: "default", password, database: "0" } }),
          environment: { ...input.service.environment, ...auth },
        },
        features: [{ id: REDIS_FEATURE_ID }],
        tooling: {
          "redis-cli": {
            service: input.name,
            cmd: [
              "redis-cli",
              ...(input.service.port === undefined ? [] : ["-p", String(selectPort(input.service))]),
            ],
            wrapper: true,
            ...(password === undefined ? {} : { env: auth }),
          },
        },
      };
    }),
};
