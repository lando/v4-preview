/**
 * Self-contained plugin authoring: what a Lando build hands a scaffolded plugin project
 * so it typechecks, tests, and builds without a network install or a host toolchain.
 */
export { sdkVendorFileName } from "./catalog.ts";
export { authoringManifestPins } from "./dependencies.ts";
export { refusedWrite } from "./manifest.ts";
export { preparePluginAuthoring, validatePluginAuthoring } from "./prepare.ts";
export { type AuthoringKitSource, loadAuthoringKitSource } from "./source.ts";
