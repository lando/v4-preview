import { PortNumber } from "@lando/sdk/schema";
import { TomcatServiceConfig } from "@lando/sdk/schema/services/tomcat";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import {
  rootIdentity,
  serviceFeatureApply,
  serviceFeatureValidateEffective,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { addInlineFileMounts, authorMountsOver } from "./_inline-mounts.ts";
import {
  type ListenerContract,
  assertListenerConfig,
  imageAuthority,
  primaryPortSelector,
  servicePortEndpoints,
} from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { tcpProbe } from "./_tcp-probe.ts";
import { resolveWebroot } from "./_webroot.ts";
import { TOMCAT_CATALOG } from "./generated/tomcat-catalog.ts";

export const DEFAULT_PORT = Schema.decodeUnknownSync(PortNumber)(8080);
export const TOMCAT_LISTENER = {
  port: DEFAULT_PORT,
  daemon: "Tomcat",
  when: "All Tomcat services; catalog images own server.xml; custom images, builds, and mounts over server.xml own their listener",
  reserved: [{ port: 8005, use: "shutdown listener" }],
  image: {
    setting: (port: number) => `<Connector port="${port}">`,
    file: "server.xml",
  },
} as const satisfies ListenerContract;
export const APP_MOUNT_TARGET = "/app";
const TomcatMajor = Schema.Literals(["9", "10", "11"]);
const TomcatFeatureConfig = Schema.Union([
  Schema.Struct({ ownsImageConfig: Schema.Literal(true), webroot: Schema.String, major: TomcatMajor }),
  Schema.Struct({ ownsImageConfig: Schema.Literal(false), major: TomcatMajor }),
]);
const VERSIONS = ["9", "10", "11"] as const;
const ARTIFACTS = {
  "9": TOMCAT_CATALOG["9"].image,
  "10": TOMCAT_CATALOG["10"].image,
  "11": TOMCAT_CATALOG["11"].image,
} as const;

export const TOMCAT_FEATURE_ID = "service-lando.tomcat";
// Every catalog image sets CATALINA_HOME=/usr/local/tomcat; scripts/tomcat-registry.ts verifies it on update.
export const TOMCAT_SERVER_XML_PATH = "/usr/local/tomcat/conf/server.xml" as const;
export const TOMCAT_ROOT_CONTEXT_PATH = "/usr/local/tomcat/conf/Catalina/localhost/ROOT.xml" as const;

const tomcatListener = (landoServerXml: boolean): ListenerContract =>
  landoServerXml ? TOMCAT_LISTENER : { port: TOMCAT_LISTENER.port, daemon: TOMCAT_LISTENER.daemon };

const applyTomcatFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const config = Schema.decodeUnknownSync(TomcatFeatureConfig)(ctx.config);
  const landoServerXml = config.ownsImageConfig && !authorMountsOver(ctx, TOMCAT_SERVER_XML_PATH);
  assertListenerConfig(service, tomcatListener(landoServerXml));
  const port = selectPort(service);

  ctx.setArtifact({ kind: "ref", ref: service.image ?? ARTIFACTS["11"] });
  ctx.setHealthcheck(tcpProbe(port, 20));
  if (config.ownsImageConfig) {
    addInlineFileMounts(ctx, [
      {
        target: TOMCAT_SERVER_XML_PATH,
        content: TOMCAT_CATALOG[config.major].serverXml.replace("{{HTTP_PORT}}", String(port)),
      },
      {
        target: TOMCAT_ROOT_CONTEXT_PATH,
        content: `<Context docBase="${config.webroot}"><Resources cachingAllowed="false"/></Context>\n`,
      },
    ]);
  }
  if (!landoServerXml) ctx.setListenerAuthority(imageAuthority(TOMCAT_LISTENER, port));

  applyAuthoredProcessFields(ctx);
};

export const tomcatServiceFeature: ServiceFeatureDefinition = {
  id: TOMCAT_FEATURE_ID,
  schema: TomcatFeatureConfig,
  priority: 600,
  validateEffective: serviceFeatureValidateEffective(TOMCAT_FEATURE_ID, (ctx) => {
    const { ownsImageConfig } = Schema.decodeUnknownSync(TomcatFeatureConfig)(ctx.config);
    // Only compiled mounts show who owns server.xml, so apply decides whether 8005 is reserved.
    assertListenerConfig(ctx.normalizedConfig, tomcatListener(false));
    return { handledServiceFields: ownsImageConfig ? ["webroot"] : [] };
  }),
  declareEndpoints: (ctx) =>
    Effect.sync(() =>
      servicePortEndpoints(ctx, {
        port: selectPort(ctx.normalizedConfig),
        protocol: "http",
      }),
    ),
  apply: serviceFeatureApply(TOMCAT_FEATURE_ID, "tomcat service feature failed to apply", applyTomcatFeature),
};

const selectPort = primaryPortSelector(TOMCAT_LISTENER);
const makeTomcatServiceType = (id: string, major: (typeof VERSIONS)[number]): ServiceType => ({
  id,
  name: "tomcat",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION("Tomcat server.xml and environment"),
  versions: VERSIONS,
  artifacts: ARTIFACTS,
  identity: rootIdentity(),
  schema: TomcatServiceConfig,
  resolve: (input) => {
    return serviceTypeResolve(id, `Failed to resolve ${id}`, () => {
      const resolveRoot = () => resolveWebroot("tomcat", input.service.webroot, input.service.appMount);
      const ownsImageConfig =
        !(input.service.build !== undefined && "context" in input.service.build) &&
        (input.service.image === undefined || input.service.image === ARTIFACTS[major]);
      const tomcatConfig = ownsImageConfig
        ? { ownsImageConfig, webroot: resolveRoot(), major }
        : { ownsImageConfig, major };
      // A custom image or build without the app mount gets no ROOT context and no LANDO_WEBROOT,
      // so nothing uses webroot; leaving it unclaimed rejects an authored one as unused.
      const webroot = tomcatConfig.webroot ?? (input.service.appMount === false ? undefined : resolveRoot());
      return {
        base: "lando",
        normalizedConfig: {
          ...input.service,
          type: "tomcat",
          image: input.service.image ?? ARTIFACTS[major],
          certs: input.service.certs ?? true,
        },
        features: [
          {
            id: TOMCAT_FEATURE_ID,
            config: tomcatConfig,
          },
          { id: "lando.env", config: webroot === undefined ? {} : { webroot } },
          {
            id: "lando.app-mount",
            config: {
              target: APP_MOUNT_TARGET,
              // Only Lando's ROOT context serves webroot; a custom image just reads LANDO_WEBROOT.
              ...(tomcatConfig.ownsImageConfig ? { documentRoot: tomcatConfig.webroot } : {}),
            },
          },
        ],
      };
    });
  },
});

export const tomcat9ServiceType = makeTomcatServiceType("tomcat:9", "9");
export const tomcat10ServiceType = makeTomcatServiceType("tomcat:10", "10");
export const tomcat11ServiceType = makeTomcatServiceType("tomcat:11", "11");
export const tomcatServiceType = makeTomcatServiceType("tomcat", "11");
