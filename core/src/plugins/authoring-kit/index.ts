/**
 * Self-contained plugin authoring: what a Lando build hands a scaffolded plugin project
 * so it typechecks, tests, and builds without a network install or a host toolchain.
 */
export { sdkVendorFileName, sdkVendorSpecifier } from "./catalog.ts";
export { type AuthoringManifestPins, authoringManifestPins } from "./dependencies.ts";
export type { KitDescriptor } from "./descriptor.ts";
export {
  type AuthoringKitOptions,
  type AuthoringProjectState,
  preparePluginAuthoring,
  validatePluginAuthoring,
} from "./prepare.ts";
export { type AuthoringKitSource, loadAuthoringKitSource } from "./source.ts";
