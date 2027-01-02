// The ordinary entry still initializes the installed-plugin loader on import.
import "./contribution-builder.ts";

export { pluginCommandCandidates } from "./command-contributions.ts";
export {
  type CertificateAuthorityAcquisition,
  type GraphCertificateAuthorityCandidate,
  type GraphCommandCandidate,
  type LoadedPluginContribution,
  PluginContributionGraph,
  type PluginContributionGraphPolicy,
  type PluginContributionGraphShape,
  type PluginContributionSource,
  globalCertificateAuthorities,
  installedPluginCommands,
  loadedPluginImplementations,
  mergeLoadedPluginSources,
  pluginCertificateAuthorities,
  withPluginLayerOverrides,
} from "./contribution-observations.ts";
