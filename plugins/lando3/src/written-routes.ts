import { isLandofileOverride, isLandofileReset, override, reset } from "@lando/sdk/landofile";
import { typeId } from "./catalog.ts";
import { addressesOf } from "./frontend-move.ts";
import { type V4Wire, asList } from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";

/** Either part of the list, once this file wrote its part. */
const settled = (written: unknown, held: unknown): readonly unknown[] => {
  if (isLandofileReset(written)) return [];
  return isLandofileOverride(written)
    ? asList(mapping(written).value)
    : [...asList(held), ...asList(written)];
};

/**
 * A converted service with the routes of its own beside the default address. Lando 3 added an app's `proxy`
 * routes to the recipe's, and a Lando 4 file adds its `routes` to the ones below it.
 */
export const withRoutes = (
  service: V4Wire,
  /** What this file writes about the routes of its own. */
  own: unknown,
  /** The service as the files below and the recipe have it, with only the default address in `routes`. */
  below: V4Wire,
  ownBelow: unknown,
): V4Wire => {
  const { routes: shared, ...rest } = service;
  if ([shared, own].every((written) => written === undefined || Array.isArray(written)))
    return { ...rest, routes: [...asList(shared), ...asList(own)] };
  const routes = [...settled(shared, below.routes), ...settled(own, ownBelow)];
  return { ...rest, routes: routes.length === 0 ? reset() : override(routes) };
};

/**
 * What a PHP service with `via: cli` needs, because Lando 4 refuses routes there. Lando 3 sent them to whatever
 * the app's own command or image served, which `via: apache` can run too.
 */
export const withoutCliRoutes = (
  name: string,
  service: V4Wire,
  routes: { readonly below: unknown; readonly own: unknown; readonly recipeAddress: string | undefined },
):
  | {
      readonly patch: V4Wire | undefined;
      /** Whether the address the recipe gives every app goes here too, beside the app's own. */
      readonly keepsRecipeAddress: boolean;
      readonly message: string;
      readonly remediation: string;
    }
  | undefined => {
  const all = settled(routes.own, routes.below);
  if (typeId(service.type) !== "php" || service.via !== "cli" || all.length === 0) return undefined;
  const { build, command, entrypoint, image, port } = service;
  if ([command, entrypoint, image, mapping(build).context].every((own) => own === undefined))
    return {
      patch: undefined,
      keepsRecipeAddress: false,
      message: `Removed ${addressesOf(all)} from the routes of ${name}. With via: cli it runs no web server, so nothing answered there in Lando 3 either.`,
      remediation: `To serve pages from ${name}, set services.${name}.via to apache and add the addresses to services.${name}.routes. With a server of your own, also set services.${name}.port to its port.`,
    };
  const keepsRecipeAddress =
    routes.recipeAddress !== undefined &&
    !all.some((route) => {
      const { hostname, pathPrefix } = mapping(route);
      return hostname === routes.recipeAddress && pathPrefix === undefined;
    });
  // Start waits for this port, and the recipe's address goes there. The app's own addresses name it best.
  const ports = new Set(all.map((route) => mapping(route).endpoint ?? 80));
  const [served, ...others] = ports;
  return {
    keepsRecipeAddress,
    patch: { via: "apache", ...(port === undefined && others.length === 0 ? { port: served } : {}) },
    message: `Lando 4 gives a service with via: cli no routes, so ${name} has via: apache. Your own command or image still runs instead of Apache.`,
    remediation: `Check that services.${name}.port is the port it listens on.`,
  };
};
