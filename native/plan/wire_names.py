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
    "EffectiveToolingCurrentTasksValue": "CompiledToolingTask",
    "EffectiveToolingRecordedTasksValue": "CompiledToolingTask",
    "EffectiveToolingCurrentVersion": "EffectiveToolingVersion",
    "EffectiveToolingCurrentLauncherServicesValue": "EffectiveToolingLauncherServicesValue",
    "EffectiveToolingCurrentProvenanceValue": "EffectiveToolingProvenanceValue",
    "RouteHostnameEnvironment": "EnvironmentKeys",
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
# Keys are the wire discriminator, the primitive kind, or the required fields of an untagged arm.
VARIANTS: Final = {
    "Artifact": {"ref": "Ref", "build": "Build", "build:specInline": "InlineBuild"},
    "CommandSpec": {"string": "Shell", "array": "Argv"},
    "CompiledEventStep": {
        "string": "Shell", "cmd": "Command", "task": "Task", "lando": "Lando",
        "defer": "DeferredCommand", "cmd,defer": "DeferredCommandFlag",
        "defer,task": "DeferredTask", "defer,lando": "DeferredLando",
        "cmd,for": "LoopCommand", "for,task": "LoopTask", "for,lando": "LoopLando",
        "defer,for": "LoopDeferredCommand",
    },
    "EndpointPlan": {"internal": "Internal", "internal:socketPath": "Unix", "published": "Published"},
    "EventForSelector": {"array": "Values", "var": "Var", "matrix": "Matrix", "sources": "Sources", "generates": "Generates"},
    "EffectiveTooling": {"connectionClients,internalNames,provenance,tasks,version": "Current",
                         "internalNames,tasks": "Recorded"},
    "LogSource": {"follow,redirect": "File", "console": "Console"},
    "ServiceDataVersionRecord": {"path,pattern": "Pattern", "format,path": "InnodbDictionaryHeader"},
    "ServiceDataUpgrade": {"string": "Marker", "": "Migration"},
    "ServiceDataTree": {"planned-user": "PlannedUser", "each-writer": "EachWriter", "seededOwners,target": "RecordedPlannedUser"},
    "SourceLocation": {
        "base,canonical,dist,local,upstream,user": "Landofile", "project-file": "ProjectFile",
        "config-drop-in,config-file": "Config", "script": "Script", "recipe": "Recipe",
        "env": "Env", "host": "Host", "default": "Default",
    },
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
