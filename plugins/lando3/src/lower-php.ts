import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { serviceCursor } from "./claims.ts";
import { translateComposerVersion } from "./composer-version.ts";
import type { ComposerFacts } from "./contract.ts";
import { lowerXdebugObject, unknownXdebugModes, xdebugMode } from "./lower-xdebug-object.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  asStringArray,
  hasPlainObjectPrototype,
  mapping,
} from "./lowering-contract.ts";
import { recipeValue } from "./recipe-prefix-facts.ts";
import {
  droppedServiceKey,
  generatedService,
  needsReviewServiceKey,
  serviceDiagnostic,
} from "./service-diagnostics.ts";
import { lando3Webroot } from "./unmounted-app.ts";

/** The Composer to use instead of an exact version that the PHP version can't run. */
export const incompatibleComposerPin = (
  pin: unknown,
  php: string | undefined,
  facts: ComposerFacts | undefined,
) => {
  if (
    typeof pin !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(pin) ||
    php === undefined ||
    facts === undefined ||
    facts.exactVersionsFor(php).includes(pin)
  ) {
    return undefined;
  }
  const [value] = Object.entries(facts.majors).find(([, version]) => version === facts.defaultVersion) ?? [];
  return value === undefined
    ? undefined
    : {
        value,
        diagnostic: {
          kind: "needs-review" as const,
          message: `PHP ${php} can't run Composer ${pin}, so this changed to Composer ${value}.`,
          remediation: `If the app needs an exact version, pin one that runs on PHP ${php}.`,
        },
      };
};

export const lowerPhpOptions = (
  service: Record<string, unknown>,
  ctx: ServiceLoweringContext,
  phpVersion?: string,
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  for (const key of ["via", "composer_version", "db_client"]) cursor.take([key]);
  cursor.mapTo(["composer"]);
  cursor.take(["xdebug"]);
  const patch: Record<string, unknown> = {};
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  let companions: Readonly<Record<string, V4Wire>> | undefined;
  const via = service.via;
  const webroot = lando3Webroot(service.webroot) ?? ctx.inherited?.webroot;

  if (Object.hasOwn(service, "via")) {
    if (via === "apache" || (typeof via === "string" && via.startsWith("apache:"))) {
      patch.via = "apache";
      if (via !== "apache") {
        diagnostics.push(
          needsReviewServiceKey({
            ctx,
            relative: ["via"],
            message: "The Apache version suffix was removed from the PHP serving mode.",
            remediation:
              "Review the Apache version supplied by the selected PHP image; via now selects only apache mode.",
          }),
        );
      }
    } else if (via === "cli" || via === "fpm") {
      patch.via = via;
    } else if (via === "nginx" || (typeof via === "string" && via.startsWith("nginx:"))) {
      const companionName = `${ctx.serviceName}-nginx`;
      patch.via = "fpm";
      companions = {
        [companionName]: {
          type: "nginx",
          backend: ctx.serviceName,
          ...(webroot === undefined || webroot === null ? {} : { webroot }),
        },
      };
      diagnostics.push(
        generatedService({
          ctx,
          relative: ["via"],
          message: `Generated nginx service ${companionName} with backend ${ctx.serviceName}.`,
          remediation: `Review ${companionName} as the HTTP frontend for ${ctx.serviceName}.`,
        }),
        needsReviewServiceKey({
          ctx,
          relative: ["via"],
          message:
            "Nginx-fronted PHP was split into PHP-FPM and a separate nginx service with a backend reference.",
          remediation:
            via === "nginx"
              ? `Review routes to use ${companionName} as the frontend.`
              : `The nginx version suffix was discarded; select the desired version on ${companionName} and review routes to use it as the frontend.`,
        }),
      );
    } else {
      diagnostics.push(
        droppedServiceKey({
          ctx,
          relative: ["via"],
          message: "The PHP serving mode cannot be converted to Lando 4.",
          remediation:
            "Choose apache, fpm, or cli, or configure a separate nginx service with a backend reference.",
        }),
      );
    }
  }

  if (Object.hasOwn(service, "webroot")) patch.webroot = lando3Webroot(cursor.mapTo(["webroot"]));

  const composerFacts = ctx.serviceFacts.php?.composer;
  const inherited = mapping(ctx.inherited?.composer).version ?? ctx.inherited?.composer;
  const pin = recipeValue(inherited, ctx.recipeOptions ?? {});
  const fallback =
    !Object.hasOwn(service, "composer_version") &&
    typeof service.type === "string" &&
    ctx.inherited?.type !== `php:${phpVersion}`
      ? incompatibleComposerPin(pin, phpVersion, composerFacts)
      : undefined;
  const composer = Object.hasOwn(service, "composer_version")
    ? translateComposerVersion(service.composer_version, composerFacts, {
        phpVersion,
        key: `services.${ctx.serviceName}.composer.version`,
      })
    : fallback;
  if (composer?.diagnostic !== undefined) {
    diagnostics.push(
      serviceDiagnostic(composer.diagnostic.kind, {
        ctx,
        relative: [fallback === undefined ? "composer_version" : "type"],
        message:
          fallback === undefined || pin === inherited
            ? composer.diagnostic.message
            : `${composer.diagnostic.message} services.${ctx.serviceName}.composer has it now, not recipe.options.composer.`,
        remediation: composer.diagnostic.remediation,
      }),
    );
  }
  // Another file can turn Composer off.
  const isOff = composer === undefined ? ctx.inherited?.composer === false : composer.value === false;
  if (isOff && hasPlainObjectPrototype(service.composer) && Object.keys(service.composer).length > 0)
    diagnostics.push(
      cursor.dropTree(
        ["composer"],
        "Lando 3 could not install these packages, because composer_version: false left Composer out.",
        `To install them, set services.${ctx.serviceName}.composer.version, and the packages under composer.packages.`,
      ),
    );
  if (isOff) {
    if (composer !== undefined) patch.composer = false;
  } else {
    const version = composer?.value;
    const packages = hasPlainObjectPrototype(service.composer)
      ? Object.fromEntries(
          Object.entries(service.composer).map(([name, constraint]) => [name, String(constraint)]),
        )
      : undefined;
    if (version !== undefined || packages !== undefined) {
      patch.composer = {
        ...(version === undefined ? {} : { version }),
        ...(packages === undefined ? {} : { packages }),
      };
    }
  }

  // Lando 3 wrote a list into php.ini as its items with commas between them.
  const modes = asStringArray(service.xdebug);
  const xdebug = Array.isArray(service.xdebug) && modes !== undefined ? modes.join(",") : service.xdebug;
  if (Array.isArray(service.xdebug)) {
    if (modes === undefined) cursor.acceptNoOp(["xdebug"]);
    diagnostics.push(
      modes === undefined
        ? needsReviewServiceKey({
            ctx,
            relative: ["xdebug"],
            message: "This xdebug list holds something other than mode names, so it was left out.",
            remediation: `Set services.${ctx.serviceName}.xdebug to true or to a mode such as debug.`,
          })
        : cursor.rewriteTree(
            ["xdebug"],
            "Joined the Xdebug modes into one value, as Lando 3 did.",
            "Review the Xdebug mode in the generated service.",
          ),
    );
  }
  if (typeof xdebug === "boolean") {
    patch.xdebug = xdebug;
  } else if (typeof xdebug === "string" || typeof xdebug === "number") {
    const mode = String(xdebug);
    patch.xdebug = xdebugMode(mode);
    const unknown = unknownXdebugModes(mode);
    if (unknown.length > 0)
      diagnostics.push(
        needsReviewServiceKey({
          ctx,
          relative: ["xdebug"],
          message: `Lando 3 passed ${JSON.stringify(xdebug)} to Xdebug, which has no mode named ${unknown.join(", ")}${patch.xdebug === false ? ", so Xdebug was off" : ""}. Kept what it ran.`,
          remediation: `To debug with Xdebug, set services.${ctx.serviceName}.xdebug to true.`,
        }),
      );
  } else if (hasPlainObjectPrototype(xdebug)) {
    const lowered = lowerXdebugObject(service, xdebug, { ...ctx, cursor });
    Object.assign(patch, lowered.patch);
    diagnostics.push(...lowered.diagnostics);
  }

  if (Object.hasOwn(service, "db_client")) patch.dbClient = service.db_client;
  return { patch, claims: cursor.claims, ...(companions === undefined ? {} : { companions }), diagnostics };
};
