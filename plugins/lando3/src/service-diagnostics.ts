import { type ConfigTranslateDiagnostic, ConfigTranslateSourceId } from "@lando/sdk/schema";
import type { Lando3Path, LegacyOccurrence } from "./contract.ts";
import type { ServiceLoweringContext } from "./lowering-contract.ts";

type ServiceLocation = {
  readonly ctx: Pick<ServiceLoweringContext, "keyPath" | "occurrenceAt" | "fallbackSourceId">;
  readonly relative: Lando3Path;
};

type ServiceDiagnosticInput = ServiceLocation & {
  readonly message: string;
  readonly remediation: string;
};

export const spanOf = (occurrence: LegacyOccurrence | undefined): Pick<ConfigTranslateDiagnostic, "span"> =>
  occurrence?.span === undefined
    ? {}
    : {
        span: {
          start: { line: occurrence.span.start.line, column: occurrence.span.start.column },
          end: { line: occurrence.span.end.line, column: occurrence.span.end.column },
        },
      };

export const serviceDiagnostic = (
  kind: ConfigTranslateDiagnostic["kind"],
  args: ServiceDiagnosticInput,
): ConfigTranslateDiagnostic => {
  const occurrence = args.ctx.occurrenceAt(args.relative);
  return {
    kind,
    sourceId: occurrence?.sourceId ?? ConfigTranslateSourceId.make(args.ctx.fallbackSourceId),
    keyPath: occurrence === undefined ? [...args.ctx.keyPath, ...args.relative] : [...occurrence.keyPath],
    ...spanOf(occurrence),
    message: args.message,
    remediation:
      args.remediation.trim() === "" ? "Review this setting in the generated Landofile." : args.remediation,
  };
};

export const droppedServiceKey = (args: ServiceDiagnosticInput): ConfigTranslateDiagnostic =>
  serviceDiagnostic("dropped", args);

export const unsupportedServiceKey = (args: ServiceDiagnosticInput): ConfigTranslateDiagnostic =>
  serviceDiagnostic("unsupported", args);

export const rewrittenServiceKey = (args: ServiceDiagnosticInput): ConfigTranslateDiagnostic =>
  serviceDiagnostic("rewritten", args);

export const nonPortableServiceKey = (args: ServiceDiagnosticInput): ConfigTranslateDiagnostic =>
  serviceDiagnostic("non-portable", args);

export const needsReviewServiceKey = (args: ServiceDiagnosticInput): ConfigTranslateDiagnostic =>
  serviceDiagnostic("needs-review", args);

export const generatedService = (args: ServiceDiagnosticInput): ConfigTranslateDiagnostic =>
  serviceDiagnostic("generated", args);

export const droppedMoreHttpPorts = (args: ServiceLocation): ConfigTranslateDiagnostic =>
  droppedServiceKey({
    ...args,
    message: "moreHttpPorts has no Lando 4 target.",
    remediation:
      "Declare each extra HTTP port as an endpoint on the service, and route it by hand if needed.",
  });

export const rewrittenMeUser = (args: Pick<ServiceLocation, "ctx">): ConfigTranslateDiagnostic =>
  rewrittenServiceKey({
    ctx: args.ctx,
    relative: ["meUser"],
    message: "Rewrote meUser as the service user.",
    remediation: "Review user in the generated service.",
  });

export const unsupportedVersion = (
  args: ServiceLocation & {
    readonly type: string;
    readonly version: string;
    readonly supported: ReadonlyArray<string>;
  },
): ConfigTranslateDiagnostic =>
  unsupportedServiceKey({
    ...args,
    message: `${args.type} version ${args.version === "" ? "(unspecified)" : args.version} is not available in Lando 4.`,
    remediation: `${
      args.supported.length === 0
        ? `${args.type} publishes no versions; use its bare type or add an image.`
        : `Choose a supported ${args.type} version: ${args.supported.join(", ")}.`
    } Lando will not build an image for an unavailable version.`,
  });

export const missingImage = (args: { readonly ctx: ServiceLoweringContext }): ConfigTranslateDiagnostic =>
  unsupportedServiceKey({
    ...args,
    relative: [],
    message: `Service ${args.ctx.serviceName} has no image to convert.`,
    remediation:
      "Add the service's Lando 3 type, such as type: php:8.3, or an image to this service, then convert again.",
  });

export const rejectedComposeKey = (
  args: ServiceLocation & {
    readonly key: string;
  },
): ConfigTranslateDiagnostic =>
  unsupportedServiceKey({
    ...args,
    message: `Compose field ${args.key} cannot be converted to Lando 4.`,
    remediation:
      "This field shapes container execution and has no Lando 4 equivalent, so the service is not converted. Author an equivalent service by hand.",
  });

export const unsupportedRemoteContext = (args: ServiceLocation): ConfigTranslateDiagnostic =>
  unsupportedServiceKey({
    ...args,
    message: "The build source cannot be converted safely: Lando 4 does not fetch remote build contexts.",
    remediation:
      "Use a local build source inside the app root, or add an image and configure the build by hand. If the image build needs a git repository, Lando can fetch it on your host and copy its files into the image: add it to the sources: list of a build.artifact step (git: git@github.com:acme/tool.git, path: /opt/tool). That copies a repository to an image directory; it is not a drop-in replacement for a remote Dockerfile build context.",
  });

export const unsupportedBuildSsh = (args: ServiceLocation): ConfigTranslateDiagnostic =>
  unsupportedServiceKey({
    ...args,
    message: "Lando 4 image builds cannot use your SSH agent or keys, so RUN --mount=type=ssh fails.",
    remediation:
      "Move the private clone out of the Dockerfile: add the repository to the sources: list of a build.artifact step (git: git@github.com:acme/tool.git, path: /opt/tool), and Lando fetches it on your host with your own git and SSH setup. Or clone it once the service is up: Lando connects your SSH agent to every service except those on the l337 base, such as type: compose, so a post-start event can run git clone git@github.com:acme/private.git vendor/acme there, and so can a build.app step. A Lando 3 l337 or raw Compose service converts to type: compose, which gets no SSH agent: clone the repository on your host into the app folder the service mounts.",
  });
