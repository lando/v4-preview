"""Stable names and discriminators for the native projection."""

import re
from typing import Final

NAMES: Final = {
    "AppliedAppPlanEngineIdentity": "EngineIdentity",
    "AppPlanServicesValue": "ServicePlan",
    "AppPlanStores": "DataStorePlan",
    "AppPlanRoutes": "RoutePlan",
    "AppPlanNetworking": "NetworkingPlan",
    "AppPlanMetadata": "PlanMetadata",
    "AppPlanIdentity": "AppIdentity",
    "AppPlanRouter": "RouterPlan",
    "AppPlanRequires": "GlobalRequirements",
    "AppPlanFileSync": "FileSyncPlan",
    "AppPlanFileSyncPolicy": "FileSyncPolicy",
    "FileSyncPolicyServicesValue": "FileSyncServicePolicy",
    "NetworkingPlanPerAppBridge": "PerAppBridgePlan",
    "NetworkingPlanSharedNetworkMembership": "SharedNetworkMembershipPlan",
    "NetworkingPlanAuthoredNetworks": "AuthoredNetworkPlan",
    "RoutePlanBackend": "RouteBackend",
    "RoutePlanEndpoint": "RouteEndpoint",
    "RoutePlanFilters": "RouteFilter",
    "ServicePlanArtifact": "Artifact",
    "ServicePlanCommand": "CommandSpec",
    "ServicePlanEntrypoint": "CommandSpec",
    "ServicePlanMounts": "MountPlan",
    "ServicePlanEndpoints": "EndpointPlan",
    "ServicePlanHealthcheck": "HealthcheckPlan",
    "ServicePlanReadiness": "HealthcheckPlan",
    "HealthcheckPlanCommand": "CommandSpec",
    "HealthcheckWireCommand": "CommandSpec",
    "HealthcheckWireTarget": "HealthcheckPlanTarget",
    "HealthcheckWireExecutionTarget": "HealthcheckPlanExecutionTarget",
    "ServicePlanHostAliases": "HostAliasPlan",
    "ServicePlanDependsOn": "DependencyPlan",
    "ServicePlanRoutes": "RouteRef",
    "ServicePlanLogSources": "LogSource",
    "ServicePlanCerts": "CertificatePlan",
    "ServicePlanMetadata": "PlanMetadata",
    "FileSyncSessionSpecTarget": "FileSyncSessionTarget",
    "FileSyncSessionSpecApp": "AppRef",
    "ServiceCredsPassword": "EnvironmentValue",
    "ServiceCredsRootPassword": "EnvironmentValue",
    "BoundTextParts": "BoundTextPart",
    "RouteTextParts": "RouteTextPart",
    "SecretFileSourceValueValue": "SecretFileValue",
    "ServiceDataVersionSeriesUpgrade": "ServiceDataUpgrade",
    "ServiceFeaturesDataTrees": "ServiceDataTree",
    "ServiceFeaturesBuildSteps": "ServiceBuildStep",
    "ServiceBuildStepCommand": "CommandSpec",
    "ServiceBuildStepAdvisory": "BuildStepAdvisory",
    "ServiceBuildStepCaFiles": "ServiceCaFile",
    "ServiceBuildStepAcquisitions": "ServiceBuildAcquisition",
    "EffectiveToolingTasksValue": "CompiledToolingTask",
    "CompiledToolingTaskCmd": "CommandSpec",
    "InvocationAuthoritySites": "InvocationSite",
    "InvocationAuthorityEnvironmentSites": "InvocationSite",
    "InvocationSiteSource": "SourceLocation",
    "EffectiveToolingProvenanceValueOrigin": "ToolingOrigin",
    "EffectiveToolingProvenanceValueOverridesOrigin": "ToolingOrigin",
    "ToolingOriginKnownSource": "SourceLocation",
}
TAGS: Final = {
    "Artifact": "kind",
    "EndpointPlan": "kind",
    "EnvironmentValue": "_tag",
    "FileSyncSessionTarget": "_tag",
    "ListenerAuthority": "owner",
    "LogSource": "strategy",
    "MountPlan": "type",
    "RouteFilter": "kind",
    "SecretFileSource": "kind",
    "SecretFileValue": "_tag",
    "ServiceHomePlan": "state",
    "ServiceDataTree": "owner",
    "ServiceBuildAcquisition": "kind",
    "ServiceBuildAcquisitionNpmIntegrity": "algorithm",
    "ServiceProcessUser": "source",
    "VolumeRootInitialization": "owner",
    "ToolingOrigin": "_tag",
    "SourceLocation": "layer",
}
VARIANTS: Final = {
    "Artifact": ("Ref", "Build", "InlineBuild"),
    "CommandSpec": ("Shell", "Argv"),
    "CompiledEventStep": (
        "Shell", "Command", "Task", "Lando", "DeferredCommand", "DeferredCommandFlag",
        "DeferredTask", "DeferredLando", "LoopCommand", "LoopTask", "LoopLando", "LoopDeferredCommand",
    ),
    "EndpointPlan": ("Internal", "Unix", "Published"),
    "EventForSelector": ("Values", "Var", "Matrix", "Sources", "Generates"),
    "LogSource": ("File", "Console"),
    "ServiceDataVersionRecord": ("Pattern", "InnodbDictionaryHeader"),
    "ServiceDataUpgrade": ("Marker", "Migration"),
    "ServiceDataTree": ("PlannedUser", "EachWriter", "RecordedPlannedUser"),
    "ServiceBuildAcquisitionNpmIntegrity": ("Sha224", "Sha256", "Sha384", "Sha512"),
    "SourceLocation": ("Landofile", "ProjectFile", "Config", "Script", "Recipe", "Env", "Host", "Default"),
}
PAYLOADS: Final = {
    "ArtifactBuild": "ArtifactBuildSpec",
    "ArtifactInlineBuild": "InlineArtifactBuildSpec",
    "MountPlanBind": "BindMountPlan",
    "MountPlanVolume": "VolumeMountPlan",
    "MountPlanTmpfs": "TmpfsMountPlan",
    "MountPlanInline": "InlineMountPlan",
}
PRIMITIVES: Final = {"string": "str", "boolean": "bool", "integer": "i64", "number": "f64"}
KINDS: Final = {"string": "Str", "boolean": "Bool", "number": "Number", "integer": "Number", "array": "Array"}
RESERVED: Final = {"type", "for", "if", "ref", "from", "as", "loop", "test", "move", "default", "requires"}


def camel(word: str) -> str:
    return "".join(part[:1].upper() + part[1:] for part in re.split(r"[-_]", word))


def field_name(word: str) -> str:
    snake = re.sub(r"(?<=[a-z0-9])[A-Z]", lambda m: "_" + m[0], word).lower()
    return "r#" + snake if snake in RESERVED else snake
