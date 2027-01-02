import { Record, Schema } from "effect";

import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import type { ScanFailureCause } from "./networking.ts";
import type { ValidationIssue } from "./validation-issue-schema.ts";

// ============================================================================
// Warning codes emitted by Lando and its bundled plugins
// ============================================================================

// A code can contain CREDENTIAL. What describes it is SDK documentation, not credential data.
const Documentation = Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true });

export const CommandWarningDescriptor = Schema.Struct({
  summary: Documentation.annotate({ description: "When Lando raises this warning." }),
  remediation: Documentation.annotate({ description: "What to do about the reported condition." }),
  context: Schema.Record(Schema.String, Documentation).annotate({
    description: "Context keys this warning can carry, with the meaning of each value.",
  }),
  owner: Documentation.annotate({ description: "Package responsible for this warning." }),
}).annotate({
  identifier: "CommandWarningDescriptor",
  title: "Command warning descriptor",
  description: "The condition, recovery guidance, context keys, and owner of a Lando warning.",
});
export type CommandWarningDescriptor = typeof CommandWarningDescriptor.Type;

const databaseLogin = {
  service: "Database service name.",
  family: "Database engine family.",
  login: "Which configured login Lando checked.",
  changedMembers: "Comma-separated credential fields that changed since the last activation.",
} as const;

const configLocation = {
  path: "Configuration key path.",
  file: "Path to the config.yml or drop-in file that supplied the key.",
  layer: "Source of the key when it did not come from a file: default, env, or host.",
} as const;

const volumeMount = {
  service: "Service that mounted the previous volume.",
  target: "Previous mount destination in the service.",
  store: "Previous volume store name.",
} as const;

const shutdownIdentity = {
  app: "App identifier.",
  provider: "Provider that observed the shutdown.",
  service: "Observed service.",
  containerId: "Exact container ID, when known.",
} as const;

export const COMMAND_WARNING_CODES = {
  LANDO_APP_FOLDER_RENAMED: {
    summary:
      "An app without a `name:` starts for the first time, and a folder beside it that no longer exists held an app whose data may remain, as after a folder rename.",
    remediation:
      "If you renamed that folder to this one, run `lando destroy`, then rename this folder back to keep using that data. Otherwise run `lando apps:gc` to see what the missing folders left behind.",
    context: {
      app: "App identifier.",
      missingRoots: "Up to three missing app folders beside this one, separated by commas.",
      missingRootCount: "Number of missing app folders beside this one.",
    },
    owner: "@lando/engine",
  },
  LANDO_APP_RECORD_NOT_REMOVED: {
    summary:
      "Lando could not remove a host-side record of a destroyed app, such as its certificates, private file-mount copies, caches, or logs.",
    remediation: "Remove that path manually.",
    context: {
      path: "File or directory that remains, or the app folder a remaining file-sync record names.",
    },
    owner: "@lando/engine",
  },
  LANDO_ARTIFACT_REFRESH_FAILED: {
    summary: "An image refresh failed and the service is using the local copy.",
    remediation: "Rebuild once the registry is reachable.",
    context: {
      service: "Service using the image.",
      artifact: "Image reference.",
      cause: "Provider error tag.",
    },
    owner: "@lando/engine",
  },
  LANDO_BUILD_OUTPUT_CLEANUP_FAILED: {
    summary: "Lando could not clean up build output or read the records it needs for cleanup.",
    remediation:
      "Fix the reported access error. Remove a directory manually only if the notice calls for it; a sweep can still contain referenced transcripts.",
    context: {
      provider: "Build provider.",
      owner: "Build record owner.",
      phase: "Record store or composite cleanup phase.",
      path: "Directory being swept or removed.",
    },
    owner: "@lando/engine",
  },
  LANDO_BUILD_PREPARE_NOT_RUN: {
    summary: "A scratch or global app declares build.prepare steps, but Lando runs them only for user apps.",
    remediation:
      "For a global app, move the steps to services.<name>.build.app. For a scratch app, keep them: they run when the user app starts.",
    context: { service: "Service that declares the build.prepare steps." },
    owner: "@lando/engine",
  },
  LANDO_BUILD_PROXY_UNREACHABLE: {
    summary:
      "The configured proxy has a loopback address, which a build container cannot be assumed to reach, so image builds ran without it.",
    remediation:
      "Make the proxy listen on this machine's LAN address or on all interfaces, and set outboundProxy.http and outboundProxy.https to that LAN address. It then works for builds and for services.",
    context: { proxy: "Comma-separated host and port of each proxy left out." },
    owner: "@lando/engine",
  },
  LANDO_BUILD_RESULT_NOT_RECORDED: {
    summary: "A build step failed and its failure could not be saved to the build-results cache.",
    remediation: "Restore access to the build-results cache before rebuilding.",
    context: {
      step: "Build step identifier.",
      service: "Service the step builds.",
      cause: "Redacted error recording the failure.",
    },
    owner: "@lando/engine",
  },
  LANDO_BUILT_IMAGE_CLEANUP_FAILED: {
    summary: "Unused build images could not be reclaimed, or the artifact index could not be read or locked.",
    remediation:
      "Restore access to the named provider for image cleanup, or to the build cache and operation locks for index cleanup.",
    context: {
      phase: "Cleanup phase: image or index.",
      provider: "Provider whose images could not be reclaimed.",
    },
    owner: "@lando/engine",
  },
  LANDO_CA_TRUST_INCOMPLETE: {
    summary:
      "Setup attempted to install CA trust, but a host trust store is not confirmed to trust the local CA.",
    remediation: "Follow the store-specific advice to install or verify the local CA in that store.",
    context: {
      store: "Trust store identifier.",
      location: "Location of the store, when known.",
      state: "Observed trust state.",
      reason: "Reason trust could not be established or verified.",
    },
    owner: "@lando/core",
  },
  LANDO_CONFIG_CONTROL_CHARACTER: {
    summary: "A path-like configuration value contains control characters.",
    remediation:
      "Correct the value at the reported path in the source the warning names, using quotes or escapes that source honors.",
    context: configLocation,
    owner: "@lando/engine",
  },
  LANDO_CONFIG_LINT_FINDINGS: {
    summary:
      "`lando app:config set`, `unset`, or `edit` saved the Landofile, and config lint reports problems in the app's configuration.",
    remediation: "Fix the listed keys. Run `lando app:config:lint` to see every finding.",
    context: {
      file: "Landofile the command saved.",
      severity:
        "Severity of the listed findings: error for any part of the app, or warning at or under a changed key.",
      total: "Number of findings of this severity, including any not listed.",
    },
    owner: "@lando/engine",
  },
  LANDO_CONFIG_OTHER_SOURCE_INVALID: {
    summary: "A configuration repair can proceed, but another configuration source is invalid.",
    remediation: "Fix the other source named in the diagnostic.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_CONFIG_PREEXISTING_ISSUES: {
    summary: "A configuration edit leaves pre-existing validation issues in the file.",
    remediation: "Fix or unset the listed keys, or edit the configuration file.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_CONFIG_UNKNOWN_KEY: {
    summary: "Lando ignored an unrecognized global configuration key.",
    remediation: "Correct the reported key, using the suggested spelling when available.",
    context: configLocation,
    owner: "@lando/engine",
  },
  LANDO_CONFIG_VARIANT_OVERRIDE: {
    summary: "A Landofile variant overrides the edited key when its condition matches.",
    remediation: "Edit the variant selector to change the value in that case.",
    context: { path: "Requested key.", selector: "Overriding variant selector." },
    owner: "@lando/engine",
  },
  LANDO_CONFIG_VARIANT_TARGET: {
    summary: "The service being edited is defined in one Landofile variant only.",
    remediation: "Use the reported selector to address that variant explicitly.",
    context: { path: "Requested key.", selector: "Selected variant key." },
    owner: "@lando/engine",
  },
  LANDO_CRUN_EXEC_DENIED: {
    summary:
      "Rootless Podman before 6.2.1 with crun 1.31 or newer cannot exec when its service inherits a raised oom_score_adj.",
    remediation:
      "Upgrade Podman to 6.2.1 or later, or switch to the Lando-managed runtime with `lando setup --provider=lando`.",
    context: {
      podmanVersion: "Observed Podman version.",
      crunVersion: "Observed crun version.",
      issue: "Upstream issue URL.",
    },
    owner: "@lando/container-runtime",
  },
  LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE: {
    summary: "Lando could not read or initialize its private database administrator seed.",
    remediation:
      "Follow the reported fix for the reported path, or restore the original seed from backup. Do not replace an existing seed.",
    context: {
      reason:
        "Why Lando refused the seed storage: world-writable, shared-group-writable, group-unproven, foreign-owner, not-directory, symlink, unreadable, insecure-mode, not-regular-file, or acl-unverified; missing when the seed is absent, or unavailable when the seed writer could not run.",
      path: "Redacted path the seed writer refused or could not use.",
    },
    owner: "@lando/engine",
  },
  LANDO_DATABASE_CREATED_ON_EXISTING_STORAGE: {
    summary: "Lando created an empty database on existing storage.",
    remediation:
      "Restore the previous database name to use its data, or restore a backup into the new database.",
    context: {
      service: "Database service name.",
      family: "Database engine family.",
      database: "New empty database name.",
    },
    owner: "@lando/engine",
  },
  LANDO_DATABASE_CREDENTIALS_REJECTED: {
    summary: "A database with a custom image or launcher rejected the configured login.",
    remediation: "Restore the previous credentials or update the database account in your image.",
    context: databaseLogin,
    owner: "@lando/engine",
  },
  LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED: {
    summary: "Lando could not verify or apply a service's database credentials.",
    remediation: "Follow the recovery advice for the failed check or mutation before retrying.",
    context: {
      service: "Database service name.",
      family: "Database engine family.",
      reason: "Reason convergence failed.",
      kind: "Failure kind when known: transient, credential-reference, credential-config, or volume-lock.",
      mutation: "Credential mutation that failed.",
      completed: "Comma-separated mutations already completed.",
    },
    owner: "@lando/engine",
  },
  LANDO_DATABASE_CREDENTIAL_RETRY_NOT_RECORDED: {
    summary:
      "Lando could not read or save its record of failed database credential checks. A failed read checks every Lando-managed database the run keeps; a failed save means an unchanged start may not retry a failed check.",
    remediation:
      "Restore access to credential-convergence-failures in your Lando data directory. Until then, restarting a database service checks its credentials again. A newer-format record or a held lock carries the state store's own remediation instead.",
    context: {
      operation: "Record operation that failed: read or write.",
    },
    owner: "@lando/engine",
  },
  LANDO_DATABASE_MIGRATION_NOTES: {
    summary: "Moving a database's data to another version left something out.",
    remediation:
      "Check whether the app needs what the warning names, and set it again for the new version. The restore point, if there is one, has the old data.",
    context: {
      service: "Database service name.",
      from: "Version the data came from.",
      to: "Version the data is in now.",
    },
    owner: "@lando/engine",
  },
  LANDO_DATABASE_MISSING: {
    summary: "The configured database is not accessible to the checked login on a custom image or launcher.",
    remediation: "Restore the previous database name or grant that login access in your image.",
    context: databaseLogin,
    owner: "@lando/engine",
  },
  LANDO_DATABASE_VERSION_UNVERIFIED: {
    summary: "Lando could not tell whether a database's data and its image have the same version.",
    remediation:
      "Check the reported reason, and confirm that the data matches the selected database version.",
    context: { service: "Database service name.", reason: "Why the version could not be verified." },
    owner: "@lando/engine",
  },
  LANDO_DATA_VOLUME_NOT_CARRIED: {
    summary: "A service's new storage layout does not carry over the contents of its previous volume.",
    remediation:
      "Follow the mount or migration advice for this service; do not reattach a replaced dependency environment.",
    context: volumeMount,
    owner: "@lando/engine",
  },
  LANDO_DATA_VOLUME_RECREATED: {
    summary: "A data volume recorded for this app was recreated without its previous contents.",
    remediation:
      "Re-import the data from a backup or export. For a database store on the same engine, `lando db:seed --snapshot <id>` can load a snapshot taken on the same database version and image before anything writes to the new database.",
    context: {
      app: "App identifier.",
      service: "Service that mounts the volume.",
      volume: "Native volume name.",
      target: "Mount destination.",
      engineReplaced: "Whether the engine fingerprint changed.",
      recordedEngine: "Endpoint of the previously recorded engine.",
    },
    owner: "@lando/engine",
  },
  LANDO_DEPENDENCY_STOPPED: {
    summary: "A service is still running after one or more of its dependencies stopped.",
    remediation: "Stop it too, or start the services it depends on.",
    context: { service: "Service left running.", dependencies: "Comma-separated stopped dependencies." },
    owner: "@lando/engine",
  },
  LANDO_DOCKER_PLAINTEXT_ENDPOINT: {
    summary:
      "The Docker provider reaches its engine over unencrypted TCP at an address other than localhost or a loopback IP, so anyone who can reach that address controls the engine.",
    remediation:
      "Use a local socket, or connect with TLS: set DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH, or select a Docker context that stores the engine's CA and a client certificate.",
    context: {
      endpoint: "Engine endpoint, without credentials or a proxy prefix.",
      source: "What selected the endpoint: DOCKER_HOST, option, context, or a test socket variable.",
      contextName: "Docker context name, when a context selected the endpoint.",
    },
    owner: "@lando/provider-docker",
  },
  LANDO_DOTENV_NOT_WRITTEN: {
    summary:
      "A scratch or global app declares a dotenv file, but Lando writes service dotenv files only for user apps.",
    remediation: "Set these values under services.<name>.environment for this app.",
    context: {
      service: "Service that declares the dotenv file.",
      file: "App-relative dotenv file the service declares.",
    },
    owner: "@lando/engine",
  },
  LANDO_DUMP_ADJUSTMENTS_STOPPED: {
    summary:
      "Lando stopped adjusting a MySQL or MariaDB dump at a statement it cannot follow, so that statement and everything after it go to the server as written.",
    remediation:
      "Nothing to do if the load succeeds. If it fails on a DEFINER clause, a replication statement, a collation, or a SQL mode after that byte, fix it in the dump. Then restore the snapshot the failure names, if any, and load the dump with lando db:import.",
    context: {
      service: "Database service name.",
      reason:
        "unknown-statement, session-change, unknown-charset, ambiguous-quote, dollar-quote, client-command, or statement-too-large.",
      byte: "Position of the statement in the uncompressed dump, counted from 1.",
    },
    owner: "@lando/sql",
  },
  LANDO_DUMP_COLLATION_REPLACED: {
    summary:
      "A MySQL or MariaDB dump names a collation the target server does not have, so Lando loads it with the closest one it knows there. Some text can sort or compare differently.",
    remediation:
      "Check sorting and unique keys on text columns if the app depends on them, or import into a database that has the original collation.",
    context: {
      service: "Database service name.",
      from: "Collation named in the dump.",
      to: "Collation used instead.",
      basis: "alias when MariaDB maps one name to the other, otherwise approximation.",
      count: "Number of places changed.",
    },
    owner: "@lando/sql",
  },
  LANDO_ENGINE_RECORDS_FORGOTTEN: {
    summary: "Lando forgot an app's records for an engine without removing resources from that engine.",
    remediation: "Check the reported engine for any listed resources before removing them manually.",
    context: {
      providerId: "Runtime provider identifier.",
      root: "App root.",
      engine: "Forgotten engine fingerprint.",
      endpoint: "Recorded engine endpoint.",
      resources: "Comma-separated resources that may remain.",
    },
    owner: "@lando/engine",
  },
  LANDO_ENV_FILE_WAITING: {
    summary: "An env file is a named pipe, and the program that writes it has not written it yet.",
    remediation: "Unlock the password manager that writes the file, or start the program that does.",
    context: { file: "Path of the env file." },
    owner: "@lando/engine",
  },
  LANDO_EVENTS_SKIPPED: {
    summary: "Lando could not load the app's Landofile events during teardown.",
    remediation: "Check the reported reason and the Landofile at the recorded app root.",
    context: { app: "App identifier.", reason: "Why Lando skipped the events." },
    owner: "@lando/engine",
  },
  LANDO_EVENT_FRAMES_DROPPED: {
    summary: "The event output reader fell behind and missed frames.",
    remediation: "Use a reader that keeps up with the event stream.",
    context: {},
    owner: "@lando/sdk",
  },
  LANDO_EVENT_STEP_FAILED: {
    summary: "A lifecycle event step failed.",
    remediation: "Follow the failed step's instructions, or correct the event invocation cycle or depth.",
    context: {
      app: "App identifier.",
      event: "Lifecycle event name.",
      error: "Tagged event failure.",
      source: "Source of the failed step: host or project.",
      index: "Zero-based step index in its authored event source.",
      chain: "Event and command invocation chain for a cycle or depth-limit failure before a step ran.",
    },
    owner: "@lando/engine",
  },
  LANDO_EVENT_STEP_SKIPPED: {
    summary:
      "A project event step that runs before Lando stops, restarts, rebuilds, or destroys the app was skipped because its service was not running, the app has no such service, its `service` expression could not be resolved or chose `:host`, or an ephemeral post-stop step was skipped because destroy had already removed its service.",
    remediation:
      "Start the service before the command when the step must run, change `service` to one the app has, or run the step on the host.",
    context: {
      app: "App identifier.",
      event: "Lifecycle event name.",
      index: "Zero-based step index in the Landofile event.",
      service:
        "Service the step targets. When Lando can't use the step's `service`: the expression for `unresolved-service`, and empty for `removed`.",
      status:
        "Observed service state, such as absent or exited; `unknown-service` when the app has no such service; `unresolved-service` when the step's `service` has no value, or an expression chose `:host`, which only text may do.",
    },
    owner: "@lando/engine",
  },
  LANDO_EVENT_TARGET_INVALID: {
    summary:
      "A project event step names a service, task, or command the app does not have, a task that is disabled or needs approval, or input its command refuses, so the step will fail when its event runs.",
    remediation:
      "Change the step as the warning says. Run `lando app:config:lint` to see each finding with its file and line.",
    context: {
      path: "Landofile that declares the step.",
      event: "Event name.",
      index: "Zero-based step index in the Landofile event.",
      target: "Service, task, or command the step names, or the flag or argument its command refuses.",
      reason:
        "Why the step will fail: unknown-service, unknown-task, unknown-command, disabled-task, refused-command, needs-yes, unknown-input, missing-input, input-type, input-option, or raw-input.",
    },
    owner: "@lando/engine",
  },
  LANDO_EXEC_CONTAINER_ENDED: {
    summary:
      "The container run an exec belonged to ended while the command was running, so the kernel killed the command with it.",
    remediation:
      "Check the service logs with `lando logs -s <service>` to see why the container stopped or restarted.",
    context: {
      service: "Service whose container run ended while the command was running.",
      state: "Container state the provider observed after that run ended.",
    },
    owner: "@lando/engine",
  },
  LANDO_FILE_SYNC_COPIES_KEPT: {
    summary:
      "Lando removed an app whose folder is gone but kept its file sync copies, because it cannot delete them on this provider yet.",
    remediation: "Nothing to do. `lando apps:gc` keeps listing the app folder.",
    context: {
      path: "App folder the copies belong to.",
      provider: "Provider holding the copies.",
      volumes: "Comma-separated names of the volumes that hold the copies.",
    },
    owner: "@lando/engine",
  },
  LANDO_FRAMEWORK_ENV_SHADOWED: {
    summary:
      "A service sets a framework or test-selector variable in its container environment that overrides project or test-runner defaults.",
    remediation:
      "Remove the variable from services.<name>.environment so the framework or test runner selects its own configuration, or configure a Symfony test database URL under when@test in config/packages/doctrine.yaml.",
    context: {
      service: "Service whose container environment shadows project or test defaults.",
      issue: "Specific framework environment shadowing hazard detected.",
      name: "Environment variable name involved.",
      file: "Project file that conflicts with the container environment, when applicable.",
    },
    owner: "@lando/engine",
  },
  LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN: {
    summary: "Setup could not safely update your global Git ignore file.",
    remediation: "Follow the reported fix for the reason and path, then rerun `lando setup`.",
    context: {
      reason:
        "Why setup did not finish the update: an unsafe target reason (such as world-writable, shared-group-writable, symlink, or relative-path), the same revalidation reason when the file became unsafe before the write committed, commit-refused when the file changed under Lando, write-failed when the write failed before publication, or sync-failed when the file was published but its directory could not be flushed.",
      path: "Offending global Git ignore path or entry, when known.",
      mode: "Octal permission bits of the offending path, when known.",
      targetPath:
        "Resolved global Git ignore file the user should edit by hand when Lando cannot edit it itself, when known.",
      missing:
        "Comma-separated global Git ignore rules Lando could not apply and that must be added to `targetPath` by hand.",
    },
    owner: "@lando/core",
  },
  LANDO_GIT_WORKTREE_FILTERS_SKIPPED: {
    summary:
      "Lando skipped Git checkout filters that tracked files in the new worktree may need. Git LFS files may contain pointers instead of their contents.",
    remediation:
      "If the app needs those files, prepare and verify a separate linked worktree with Git in a trusted repository, then use `lando worktree:create <name> --adopt --path <dir>`.",
    context: {
      reason:
        "Whether tracked files select a configured checkout filter (`matched`) or Git could not verify which files use filters (`unverified`).",
    },
    owner: "@lando/engine",
  },
  LANDO_GIT_WORKTREE_UNLISTED: {
    summary:
      "The app folder is a Git worktree that its repository lists in a different folder, so Lando doesn't mount the repository and git fails in the app's containers.",
    remediation:
      "If the named repository is the right one and the folder was moved, run `git worktree repair` in the app folder on the host, then start the app again.",
    context: {
      app: "App identifier.",
      folder: "Host folder that holds the worktree.",
      repository: "Git directory the folder's `.git` file names.",
    },
    owner: "@lando/engine",
  },
  LANDO_GLOBAL_VOLUMES_RETAINED: {
    summary: "A global mount changed; its replacement store does not inherit the old volume's data.",
    remediation:
      "Keep the old volumes if you need their data. `lando global:destroy --volumes` destroys the global app's containers, networks, and service- and app-scoped data volumes, not just leftovers. Lando will not automatically delete unverified volumes.",
    context: {
      retained: "Comma-separated retained volume names with verified ownership.",
      unverified: "Comma-separated retained volume names without verified ownership.",
    },
    owner: "@lando/engine",
  },
  LANDO_HELPER_COMMANDS_UNAVAILABLE: {
    summary: "A service mount hides Lando helper commands inside the container.",
    remediation: "Move the conflicting mount to another path to use those commands.",
    context: {
      service: "Affected service.",
      mount: "Conflicting mount path.",
      commands: "Helper commands hidden by the mount.",
    },
    owner: "@lando/engine",
  },
  LANDO_HOST_CHANGE_FAILED: {
    summary: "An approved host change did not complete.",
    remediation:
      "Follow the reported reason and manual commands, then rerun `lando setup` to retry the change.",
    context: {
      change: "Host change identifier.",
      reason: "Why the approved change did not complete.",
    },
    owner: "@lando/core",
  },
  LANDO_HOST_CHANGE_SKIPPED: {
    summary: "A recommended host change was not approved.",
    remediation: "To apply it, approve the change in a terminal or use the manual instructions.",
    context: { change: "Host change identifier." },
    owner: "@lando/core",
  },
  LANDO_HOST_SHELL_SYNTAX: {
    summary: "A host tooling command or event step uses syntax that Bun Shell cannot run.",
    remediation: "Apply the suggested syntax change and run `lando app:config:lint` to see all findings.",
    context: { path: "Configuration path of the host command." },
    owner: "@lando/engine",
  },
  LANDO_IMAGE_VOLUME_UNMAPPED: {
    summary:
      "A service has a volume that lasts only as long as its container, usually because its image declares a VOLUME path that neither your Landofile nor the service type gives storage. Files there can be lost when the container is replaced or removed.",
    remediation:
      "If the warning shows a `storage:` entry, add it to your Landofile before you store anything important. Adding it doesn't move existing files. If the data can be recreated, change nothing.",
    context: {
      service: "Affected service.",
      target: "Path inside the container.",
      action:
        "What Lando was about to do: created when the service's new container will keep files at the path only for its own lifetime, or replaced when the container being removed had such a volume.",
    },
    owner: "@lando/container-runtime",
  },
  LANDO_LOCAL_CA_UNTRUSTED: {
    summary:
      "The system trust store does not include the local CA; browsers may warn on the app's HTTPS URLs.",
    remediation: "Run `lando setup` without `--skip-install-ca`.",
    context: { certsTrusted: "System trust result (false)." },
    owner: "@lando/engine",
  },
  LANDO_LOCAL_OVERRIDE_GIT: {
    summary: "Git tracks a local or user Landofile override or does not ignore it.",
    remediation:
      "Add the file to .gitignore. If Git already tracks it, run `git rm --cached` on the file to keep the working copy and stage its removal from the repository.",
    context: {
      file: "Absolute path to the override.",
      layer: "Override layer: local or user.",
      reason: "Git state: local-file-tracked or local-file-not-ignored.",
    },
    owner: "@lando/engine",
  },
  LANDO_LOG_SOURCES_SKIPPED: {
    summary:
      "The provider cannot read log files inside containers, so a logs command skipped optional file sources.",
    remediation:
      "Make the service write the log to stdout or stderr, or run the app on a provider that can read log files inside containers.",
    context: {
      provider: "Provider that cannot read the files.",
      sources: "Comma-separated `service:source` pairs that were skipped.",
    },
    owner: "@lando/engine",
  },
  LANDO_MACHINE_OWNERSHIP_UNVERIFIED: {
    summary: "Unrecognized provider setup state prevents Lando from proving it created an existing machine.",
    remediation:
      "Treat the existing machine as unowned. Do not remove it on the assumption that Lando created it.",
    context: { path: "Provider setup state file.", machine: "Existing machine name." },
    owner: "@lando/provider-lando",
  },
  LANDO_MESSAGE_WARN: {
    summary:
      "A publisher supplied a warning message without a code of its own. Context keys, if present, are supplied by the publisher.",
    remediation: "Read the message and follow the publisher's advice.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_NETWORK_CA_NOT_SHARED: {
    summary:
      "The network re-signs HTTPS with a certificate authority this computer trusts, but Lando does not give it to containers and image builds.",
    remediation: "Run `lando setup --yes`, or run `lando setup` in a terminal and answer yes.",
    context: { ca: "Name of the certificate authority." },
    owner: "@lando/core",
  },
  LANDO_NODE_PACKAGE_MANAGER_STALE: {
    summary:
      "A service was built with a different package manager installation than its current package.json selects.",
    remediation: "Run `lando start` to rebuild the service.",
    context: {
      service: "Affected service.",
      built: "Package manager in the built service.",
      declared: "Package manager currently selected.",
    },
    owner: "@lando/engine",
  },
  LANDO_OWNERSHIP_INVENTORY_UNREADABLE: {
    summary: "Lando could not read a provider's ownership inventory while listing apps.",
    remediation:
      "Check the provider plugin's state permissions or restore the inventory from a trusted backup, then rerun `lando list`.",
    context: { providerId: "Provider whose inventory could not be read." },
    owner: "@lando/core",
  },
  LANDO_PHP_EOL: {
    summary: "A stock PHP service uses a version that no longer receives upstream security fixes.",
    remediation:
      "Choose a PHP version that still receives security fixes and works with your app, then rebuild.",
    context: {
      service: "Stock PHP service.",
      version: "PHP major and minor version.",
      eolDate: "Last UTC day of upstream security support.",
    },
    owner: "@lando/engine",
  },
  LANDO_PHPUNIT_ENV_SHADOWED: {
    summary:
      "A PHP service sets a name in its container environment that the app's phpunit.xml or phpunit.xml.dist also sets for tests, so tests read the container's value; a forced entry leaves the container's value in $_SERVER, which Laravel reads before getenv().",
    remediation:
      "Move a literal value into the service's dotenv values, which Lando writes to .env where the PHPUnit file overrides it, or remove the name from the service's environment. A secret or route value can't be written to .env, so remove it from the environment or stop declaring it in the PHPUnit file.",
    context: {
      service: "PHP service whose environment shadows the test setting.",
      name: "Environment variable name that both the service and PHPUnit set.",
      file: "PHPUnit file Lando read.",
    },
    owner: "@lando/engine",
  },
  LANDO_PLUGIN_COMMAND_DESTRUCTIVE_UNDECLARED: {
    summary: "A plugin authoring command found an apparently destructive command without a declared policy.",
    remediation:
      "Set `destructive` on the command in `package.json#landoPlugin.contributes.commands`, or set it to false if the command is not destructive.",
    context: { commandId: "Canonical id of the command with no declared policy." },
    owner: "@lando/core",
  },
  LANDO_PLUGIN_SUBSCRIBERS_UNAVAILABLE: {
    summary: "Lando could not load a plugin's event subscribers because its state directory was unusable.",
    remediation: "Check that the plugin state path is a real directory and that you can read and write it.",
    context: {
      plugin: "Name of the plugin whose subscribers are unavailable.",
      path: "Affected state path.",
    },
    owner: "@lando/engine",
  },
  LANDO_PROCESS_USER_CHANGED: {
    summary:
      "An applied service starts its main process as the realized project user instead of the image's default user.",
    remediation:
      "If the command needs root, set services.<name>.user: root. For a scheduled job, set the job's user: instead; for a derived worker, the source's user: (which changes both) or a standalone service.",
    context: {
      service: "Service whose main process identity changed.",
      from: "Previous process identity source (image).",
      to: "New project user, as an account name or numeric <uid>:<gid> pair.",
    },
    owner: "@lando/engine",
  },
  LANDO_PROVIDER_NOT_OBSERVED: {
    summary:
      "Lando could not ask a provider which apps are running, so `lando list` shows them as `unknown`.",
    remediation: "Run `lando doctor` to check the provider, then rerun `lando list`.",
    context: { providerId: "Provider that could not be asked." },
    owner: "@lando/engine",
  },
  LANDO_PROXY_NOT_SHARED: {
    summary: "This computer uses a proxy, and no setting says whether app containers may use it too.",
    remediation:
      "Run `lando config set serviceDefaults.outboundProxy.inherit true` to let app containers use it, or `lando config set serviceDefaults.outboundProxy.inherit false` to keep it out of them. Containers can read any username or password in the proxy URL.",
    context: { proxy: "Proxy host and port, without credentials." },
    owner: "@lando/core",
  },
  LANDO_RAILS_DATABASE_CONFIG: {
    summary:
      "A Rails service's container environment or config/database.yml can send tests to the development database or disconnect Lando database commands from the Rails development database.",
    remediation:
      "Remove DATABASE_URL and RAILS_ENV=development from the Rails service environment (use PGHOST, PGPORT, PGUSER, and PGPASSWORD for PostgreSQL), keep development and test database names distinct within 63 UTF-8 bytes in config/database.yml, and align services.database.creds.database with config/database.yml.",
    context: {
      service: "Service affected by the Rails database configuration issue.",
      issue: "Specific Rails database configuration hazard detected.",
      name: "Environment variable or database name involved.",
      file: "Rails database configuration file Lando read.",
    },
    owner: "@lando/engine",
  },
  LANDO_RECIPE_CHECKSUM_UNVERIFIED: {
    summary: "Lando downloaded a tarball recipe without a --checksum to verify it against.",
    remediation: "Pass `--checksum=<sha256>` to verify the archive on future runs.",
    context: {
      source: "Tarball URL, without credentials or query string.",
      sha256: "SHA-256 digest of the downloaded archive.",
    },
    owner: "@lando/core",
  },
  LANDO_RECIPE_OPTION_UNLISTED: {
    summary: "A Landofile option does not match the current bundled recipe.",
    remediation: "Check the option against the listed choices or type.",
    context: { file: "Landofile containing the option.", option: "Recipe option name." },
    owner: "@lando/engine",
  },
  LANDO_RECIPE_OPTION_UNUSED: {
    summary: "An edited recipe option has no references in the loaded Landofile.",
    remediation: "Edit the generated configuration directly.",
    context: { option: "Recipe option name." },
    owner: "@lando/engine",
  },
  LANDO_RECIPE_SOURCE_STALE: {
    summary:
      "Lando could not refresh a git recipe or `extends:` parent on a branch or tag and used the commit it cached earlier.",
    remediation:
      "Check your connection to the Git server and rerun to pick up newer commits. Pin a full commit SHA for a reproducible recipe.",
    context: {
      source: "Git URL, without credentials or query string.",
      ref: "Branch or tag Lando tried to refresh, or HEAD for the default branch.",
      commit: "Cached commit SHA Lando used instead.",
    },
    owner: "@lando/core",
  },
  LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED: {
    summary: "A database mutation completed, but Lando could not prune older recovery snapshots.",
    remediation:
      "Run `lando db:snapshots` to inspect them. Lando retries pruning after the next import, reset, or restore.",
    context: {
      service: "Database service name.",
      operation: "SQLite operation that completed.",
      recoverySnapshot: "Retained SQLite recovery snapshot ID.",
    },
    owner: "@lando/sql",
  },
  LANDO_RESOURCES_SKIPPED: {
    summary: "Protected applied state prevented Lando from acting on observed runtime resources.",
    remediation: "Follow the applied-state diagnostic before retrying cleanup.",
    context: {
      app: "App identifier.",
      provider: "Provider holding the resources.",
      kind: "Kind of the individual inventory resource.",
      resource: "Native name of the individual inventory resource.",
      resources: "Identities of the resources in the affected orphan group.",
    },
    owner: "@lando/engine, @lando/container-runtime",
  },
  LANDO_RESTORE_POINT_NOT_NEEDED: {
    summary: "`--restore-point` named a snapshot, but the selected version could open the database's data.",
    remediation:
      "Nothing needs fixing. To replace the current data with that snapshot anyway, run `lando db:restore <id>`.",
    context: { restorePoint: "Snapshot id that Lando did not use." },
    owner: "@lando/core",
  },
  LANDO_ROUTER_APP_NETWORK_FAILED: {
    summary:
      "The router could not update its membership of app networks, so public hostnames may not resolve, or may still resolve, from Lando containers.",
    remediation:
      "Run `lando doctor` to check the runtime provider, then start an app again to retry. If the same network keeps failing, run `lando destroy --keep-data` in the folder of the app that owns it, or `lando destroy --root <path> --keep-data` if that folder is gone.",
    context: {
      owner: "App whose operation triggered the update, or global for a global service operation.",
      networks: "Comma-separated app networks the router could not join, update or leave.",
    },
    owner: "@lando/engine",
  },
  LANDO_ROUTER_HELPER_CLEANUP_PENDING: {
    summary: "An approved port helper removal did not complete.",
    remediation: "Run `lando setup` or `lando doctor --fix` to retry port helper cleanup.",
    context: { reason: "Why removal did not proceed or finish." },
    owner: "@lando/proxy-traefik",
  },
  LANDO_ROUTER_HELPER_UNAVAILABLE: {
    summary: "The router cannot use its socket helper on the preferred ports.",
    remediation:
      "Follow the instructions for the reported helper condition; check ownership before changing a host helper.",
    context: {
      httpPort: "Chosen HTTP port.",
      httpsPort: "Chosen HTTPS port.",
      reason:
        "Why the helper was unavailable, such as ownership, installation, socket start, or failed forwarding.",
    },
    owner: "@lando/proxy-traefik",
  },
  LANDO_ROUTER_PORTS_UNANSWERED: {
    summary: "At least one advertised proxy port did not answer HTTP.",
    remediation:
      "During setup, run `lando doctor`, then `lando global:restart`. For revalidation, inspect Traefik's startup log and the ports in `lando global:info`.",
    context: {
      httpPort: "Advertised HTTP port.",
      httpsPort: "Advertised HTTPS port.",
      check: "Setup or revalidation probe.",
    },
    owner: "@lando/proxy-traefik",
  },
  LANDO_ROUTER_PORT_OCCUPIED: {
    summary: "The router selected an alternate port because its preferred port was occupied.",
    remediation: "Run `lando info` to see the alternate URL.",
    context: { httpPort: "Chosen HTTP port.", httpsPort: "Chosen HTTPS port." },
    owner: "@lando/proxy-traefik",
  },
  LANDO_ROUTES_NOT_REPUBLISHED: {
    summary:
      "Some or all retained routes were not republished, either because no router was available or because legacy HTTPS routes could not be covered by a certificate.",
    remediation: "Restore the router or update any uncoverable legacy HTTPS route hostnames, then retry.",
    context: { owner: "Route owner ID.", stopped: "Comma-separated services selected for the operation." },
    owner: "@lando/engine",
  },
  LANDO_ROUTES_NOT_WITHDRAWN: {
    summary: "Previously published routes could not be withdrawn and old URLs may still resolve.",
    remediation: "Restore the router or follow the installed router's diagnostic, then retry.",
    context: { owner: "Route owner ID.", cause: "Whether a router failed or no router was available." },
    owner: "@lando/engine",
  },
  LANDO_ROUTE_URL_DRIFT: {
    summary: "A service's recorded environment uses route facts that no longer match the target service.",
    remediation: "Run `lando start` to give the consuming service the current route.",
    context: {
      app: "App identifier.",
      consumer: "Service with stale environment values.",
      target: "Service whose route changed.",
      recorded: "Recorded target URL.",
      current: "Currently resolved target URL.",
    },
    owner: "@lando/engine",
  },
  LANDO_ROUTE_WILDCARD_TIE: {
    summary:
      "Two wildcard routes of an app match some of the same hosts but send them to different backends or through different filters, so which one answers is undefined.",
    remediation:
      "Change a hostname so the two routes stop overlapping, or give one route a longer path prefix.",
    context: {
      app: "App identifier.",
      service: "Service the first route belongs to.",
      hostname: "Hostname pattern of the first route.",
      otherService: "Service the other route belongs to.",
      otherHostname: "Hostname pattern of the other route.",
      scheme: "Scheme both routes serve: http, https, or both.",
      pathPrefix: "Path prefix both routes match.",
    },
    owner: "@lando/engine",
  },
  LANDO_RUN_OUTPUT_TRUNCATED: {
    summary:
      "Run output passed the 1 MiB or 1,024-write buffer limit while a prompt waited for an answer; Lando dropped the rest of this run's output.",
    remediation:
      "Answer the prompt sooner, or supply answers with flags or `--yes` so the command does not wait.",
    context: {},
    owner: "@lando/core",
  },
  LANDO_SCRATCH_CLEANUP_FAILED: {
    summary: "Lando could not clean up a scoped scratch app when its session closed.",
    remediation: "Follow the scratch cleanup diagnostic.",
    context: { scratch: "Scratch app identifier." },
    owner: "@lando/engine",
  },
  LANDO_SCRATCH_FORK_LARGE_COPY: {
    summary: "A full scratch fork copied at least 1 GiB of file content.",
    remediation: "Use .lando/fork-ignore or --exclude to leave out files the fork does not need.",
    context: { bytes: "Bytes of file content copied into the scratch root." },
    owner: "@lando/engine",
  },
  LANDO_SCRATCH_MOUNT_DROPPED: {
    summary: "Scratch isolation dropped a mount whose source escapes the scratch root.",
    remediation: "Use a mount source inside the scratch root if the service needs this mount.",
    context: { service: "Service whose mount was dropped.", target: "Mount destination." },
    owner: "@lando/engine",
  },
  LANDO_SCRATCH_PLAN_CACHE_UNREADABLE: {
    summary: "Lando could not read the scratch plan cache and continued using teardown evidence.",
    remediation: "Follow the scratch plan cache diagnostic.",
    context: {},
    owner: "@lando/engine",
  },
  LANDO_SCRATCH_RESOURCES_MAY_REMAIN: {
    summary: "Scratch resources may remain on a recorded engine that Lando could not reach or verify.",
    remediation:
      "Reconnect to the recorded engine and run `lando scratch:gc --prune` to remove verified orphans.",
    context: { scratch: "Scratch app identifier." },
    owner: "@lando/engine",
  },
  LANDO_SCRATCH_TEARDOWN_STEP_TIMEOUT: {
    summary: "A scratch teardown event did not finish within the cleanup deadline.",
    remediation: "Fix the event step to finish promptly.",
    context: { scratch: "Scratch app identifier.", event: "Lifecycle event name." },
    owner: "@lando/engine",
  },
  LANDO_SCRATCH_VOLUME_RETAINED: {
    summary: "A scratch app was kept because one of its volumes was replaced during removal.",
    remediation: "Inspect the replaced volume, then run the command again.",
    context: {
      scratch: "Scratch app identifier.",
      volume: "Native name of the replaced volume.",
    },
    owner: "@lando/engine",
  },
  LANDO_SCRIPT_INVALID: {
    summary: "A script could not be loaded while Lando refreshed the app command cache.",
    remediation: "Run `lando app:config:lint`, fix the reported source, then retry your command.",
    context: { path: "Script file path." },
    owner: "@lando/core",
  },
  LANDO_SERVICE_CA_TRUST_NOT_INSTALLED: {
    summary:
      "A service's trust-store tool failed to add the local Lando CA; its HTTPS clients that read that store reject the app's own HTTPS URLs.",
    remediation:
      "Read the trust-store error with `lando logs --build` and give the image a writable root filesystem, or point the client at the CA file named by LANDO_LOCAL_CA_CERT. Lando tries again on the next start.",
    context: {
      service: "Service whose trust store was not updated.",
      step: "Build step that tried to update it.",
      transcriptPath: "Build transcript with the step's output.",
    },
    owner: "@lando/engine",
  },
  LANDO_SERVICE_NOT_RESUMED: {
    summary:
      "Lando could not confirm that a service resumed and became ready after a failed SQLite operation.",
    remediation: "Run `lando start` to bring the service back.",
    context: { service: "Service whose return to readiness Lando could not confirm." },
    owner: "@lando/sql",
  },
  LANDO_SECRET_FILE_STALE: {
    summary:
      "A running service keeps the secret file it started with, and the file on this machine now differs.",
    remediation: "Run `lando restart -s <service>` to give the service the current file.",
    context: {
      service: "Service that was left running.",
      files: "Comma-separated names of the secrets whose files differ.",
    },
    owner: "@lando/engine",
  },
  LANDO_SERVICE_OOM_KILLED: {
    summary: "The runtime explicitly reported that the service container was OOMKilled.",
    remediation: "Check the service's memory usage and container memory limit.",
    context: shutdownIdentity,
    owner: "@lando/core",
  },
  LANDO_SERVICE_PARKED: {
    summary:
      "A tooling step ran in a parked service, whose container holds Lando's process instead of the service's own.",
    remediation: "Run `lando start` to run the service's own process.",
    context: {
      service: "Parked service the step ran in.",
    },
    owner: "@lando/engine",
  },
  LANDO_SERVICE_RESTARTING: {
    summary: "A supervised service is restarting during its readiness check.",
    remediation: "Inspect the service logs using the command in the notice.",
    context: {
      service: "Restarting service.",
      reason: "Readiness failure reason.",
      exitCode: "Last known exit code.",
      restartCount: "Policy restart count the runtime reported for the container.",
      logTail: "Redacted tail of the service log.",
    },
    owner: "@lando/engine",
  },
  LANDO_SHELL_PROFILE_NOT_WRITTEN: {
    summary: "Setup left the shell profile unchanged and added no PATH block for this data root.",
    remediation:
      "Fix or remove the reported shellenv block, or set LANDO_SHELL_PROFILE to another file, then rerun `lando setup`.",
    context: {
      path: "Shell profile setup would write.",
      reason:
        "Why setup wrote nothing: malformed (markers do not pair up), unrecognized (a block names no readable data root), foreign (only other data roots' blocks), or other-syntax (this data root's block is in another shell's syntax).",
    },
    owner: "@lando/core",
  },
  LANDO_SHUTDOWN_STATE_UNKNOWN: {
    summary: "Container inspection failed while Lando was observing shutdown.",
    remediation: "Follow the inspection diagnostic before relying on the service's shutdown state.",
    context: { ...shutdownIdentity, error: "Inspection error tag." },
    owner: "@lando/core",
  },
  LANDO_SSH_AGENT_UNAVAILABLE: {
    summary: "Setup or app start continued without SSH agent forwarding.",
    remediation: "Fix the reported SSH agent problem and retry the indicated setup or start command.",
    context: {
      phase: "Setup or start.",
      error: "SSH error tag.",
      reason: "Availability reason or transport stage, when reported.",
    },
    owner: "@lando/engine, @lando/core",
  },
  LANDO_TEMPLATE_ANSWER_IGNORED: {
    summary: "The template skipped a question that had an explicit answer.",
    remediation: "Remove the answer or change the earlier answers that control this question.",
    context: { question: "Question name." },
    owner: "@lando/core",
  },
  LANDO_TEMPLATE_INDEX_UNAVAILABLE: {
    summary:
      "Lando could not load the reviewed template index, so the list shows the last downloaded copy or only bundled templates.",
    remediation: "Fix the network, certificate, or `sources.indexUrl` problem the warning names, then retry.",
    context: {
      kind: "Kind of index failure, such as index-unavailable, index-response, index-url, or invalid-json.",
      reason:
        "Why the fetch failed, such as trust, connection-refused, timeout, or http-status. Absent when the fetch succeeded or never began.",
    },
    owner: "@lando/core",
  },
  LANDO_TOOLING_INVALID: {
    summary: "A tooling task is unavailable while Lando refreshes the app command cache.",
    remediation: "Run `lando app:config:lint`, fix the reported source, then retry your command.",
    context: { path: "Tooling configuration source path.", task: "Unavailable task name." },
    owner: "@lando/core",
  },
  LANDO_TOOLING_SHADOWED: {
    summary:
      "A tooling task does not answer to one of its spellings: a built-in owns its app:<name> id, or its bare name is a built-in id or active alias, `help` or a flag, a Lando namespace, a plugin command id, or a commandAliases.custom binding to another command.",
    remediation:
      "Follow the warning's remediation: rename the task (for a service type's task, set `tooling.<name>: false` and define it under another name), run it by the spelling the warning names, or, when a built-in alias or custom binding takes the name, change that alias under `commandAliases`. Run `lando app:config:lint` to see every finding.",
    context: {
      path: "Tooling configuration source path.",
      task: "Shadowed task name.",
      command: "Command id that runs instead of the task, or the Lando token that keeps the name.",
      reason:
        "Why the task loses the spelling: built-in-command-id, built-in-alias, built-in-command-name, reserved-token, namespace-head, plugin-command-id, or custom-alias.",
    },
    owner: "@lando/engine",
  },
  LANDO_TRUST_INCOMPLETE: {
    summary:
      "`lando app:trust` approved the project's own host code but could not resolve the whole project, so the approval lacks the tasks that service types add.",
    remediation: "Run `lando app:config:lint`, fix the errors it lists, then run `lando app:trust` again.",
    context: { appRoot: "Root of the approved project.", reason: "What Lando could not resolve." },
    owner: "@lando/engine",
  },
  LANDO_URL_UNREACHABLE: {
    summary: "Lando could not reach an app URL during its post-start scan.",
    remediation:
      "Resolve the URL's hostname, trust its certificate or proxy, or make the service listen where the router expects it.",
    context: {
      url: "Unreachable URL.",
      cause:
        "Why the URL was unreachable: dns, connection, proxy, tls, timeout, upstream, or no-route. Absent when Lando could not tell.",
    },
    owner: "@lando/engine",
  },
  LANDO_VERSION_CONSTRAINT_SKIPPED: {
    summary:
      "LANDO_SKIP_VERSION_CONSTRAINT is set and the running Lando version does not satisfy a declared constraint.",
    remediation: "Use a Lando version that satisfies the constraint or update the declared range.",
    context: {
      range: "Required version range.",
      source: "Source declaring the constraint.",
      layer: "Configuration layer.",
      order: "Constraint order.",
      runningVersion: "Running Lando version.",
    },
    owner: "@lando/engine",
  },
  LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED: {
    summary: "Lando could not retire the initialization receipt of a deleted volume.",
    remediation: "No action is needed; a receipt for the deleted generation cannot initialize a new volume.",
    context: { volume: "Native name of the deleted volume." },
    owner: "@lando/engine",
  },
  LANDO_VOLUME_REPLACED_BY_APP_MOUNT: {
    summary: "A path previously backed by a volume now shows app-mount contents instead.",
    remediation:
      "Rerun the dependency install or other setup the service needs there if its build does not do so.",
    context: volumeMount,
    owner: "@lando/engine",
  },
  LANDO_WARNINGS_OMITTED: {
    summary: "The command produced more warnings than the result can retain.",
    remediation: "Fix the reported warnings, then rerun the command to see any that remain.",
    context: { omitted: "Number of additional warnings omitted." },
    owner: "@lando/sdk",
  },
  LANDO_WORKSPACE_FOLDER_KEPT: {
    summary: "Another folder is where a removed workspace was, so Lando left it alone.",
    remediation: "Delete the folder yourself if you do not need it.",
    context: { workspace: "Workspace name." },
    owner: "@lando/engine",
  },
  LANDO_WORKSPACE_LFS_POINTERS: {
    summary:
      "A newly created workspace contains unexpanded Git LFS pointer files because inert checkout disables filters.",
    remediation: "Run `git lfs pull` inside the workspace folder to download the LFS objects.",
    context: { workspace: "Workspace name.", count: "Number of unexpanded Git LFS pointer files." },
    owner: "@lando/engine",
  },
  LANDO_WORKSPACE_NOT_INSPECTED: {
    summary:
      "Lando fetched a stopped workspace's commits but could not check its folder for changes that are not committed.",
    remediation: "Run `git status` in the workspace folder to see what is wrong with it.",
    context: { workspace: "Workspace name." },
    owner: "@lando/engine",
  },
  LANDO_WORKSPACE_UNINITIALIZED_SUBMODULES: {
    summary: "A newly created workspace contains unpopulated Git submodules.",
    remediation: "Run `git submodule update --init --recursive` inside the workspace folder.",
    context: { workspace: "Workspace name.", count: "Number of unpopulated Git submodules." },
    owner: "@lando/engine",
  },
  LANDO_WORKER_NOT_STOPPED: {
    summary:
      "A host worker that served an app could not be stopped during `lando destroy`, so its record was kept.",
    remediation:
      "Run the same command again. If the warning repeats, end the process named in the reported record.",
    context: {
      app: "App identifier.",
      root: "App root.",
      worker: "Worker kind: host-proxy, ssh-agent, or gpg-agent.",
      record: "Path of the worker's record.",
    },
    owner: "@lando/engine",
  },
} as const satisfies Readonly<Record<`LANDO_${string}`, CommandWarningDescriptor>>;

export const CommandWarningCode = Schema.Union(
  Record.keys(COMMAND_WARNING_CODES).map((code) =>
    Schema.Literal(code).annotate({ description: COMMAND_WARNING_CODES[code].summary }),
  ),
).annotate({
  identifier: "CommandWarningCode",
  title: "Command warning code",
  description: "Registered Lando warning codes and the condition each one reports.",
});
export type CommandWarningCode = typeof CommandWarningCode.Type;

type Publishable = Exclude<
  CommandWarningCode,
  "LANDO_WARNINGS_OMITTED" | "LANDO_EVENT_FRAMES_DROPPED" | "LANDO_MESSAGE_WARN"
>;
type ContextFor<C extends Publishable> = Readonly<
  Record<keyof (typeof COMMAND_WARNING_CODES)[C]["context"], string>
>;
type OptionalKeys<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
type LoginContext = OptionalKeys<ContextFor<"LANDO_DATABASE_MISSING">, "changedMembers">;
type ConfigContext =
  | { readonly path: string; readonly file: string; readonly layer?: never }
  | { readonly path: string; readonly layer: "default" | "env" | "host"; readonly file?: never };
type ContextVariants = {
  LANDO_CONFIG_CONTROL_CHARACTER: ConfigContext;
  LANDO_CONFIG_LINT_FINDINGS: ContextFor<"LANDO_CONFIG_LINT_FINDINGS"> & {
    readonly severity: "error" | "warning";
  };
  LANDO_CONFIG_UNKNOWN_KEY: ConfigContext;
  LANDO_EVENT_STEP_FAILED:
    | (Omit<ContextFor<"LANDO_EVENT_STEP_FAILED">, "chain"> & {
        readonly error: "LandofileEventStepFailedError";
        readonly source: "host" | "project";
        readonly chain?: never;
      })
    | (Pick<ContextFor<"LANDO_EVENT_STEP_FAILED">, "app" | "event" | "chain"> & {
        readonly error: "LandofileEventLifecycleReentryError" | "LandofileEventInvocationDepthError";
        readonly source?: never;
        readonly index?: never;
      })
    | (Pick<ContextFor<"LANDO_EVENT_STEP_FAILED">, "app" | "event"> & {
        readonly error: "HostApprovalRequiredError";
        readonly source?: never;
        readonly index?: never;
        readonly chain?: never;
      });
  LANDO_IMAGE_VOLUME_UNMAPPED: ContextFor<"LANDO_IMAGE_VOLUME_UNMAPPED"> & {
    readonly action: "created" | "replaced";
  };
  LANDO_RESOURCES_SKIPPED:
    | (Omit<ContextFor<"LANDO_RESOURCES_SKIPPED">, "resources"> & { readonly resources?: never })
    | (Pick<ContextFor<"LANDO_RESOURCES_SKIPPED">, "app" | "provider" | "resources"> & {
        readonly resource?: never;
        readonly kind?: never;
      });
  LANDO_ROUTER_APP_NETWORK_FAILED: OptionalKeys<ContextFor<"LANDO_ROUTER_APP_NETWORK_FAILED">, "networks">;
  LANDO_ROUTES_NOT_WITHDRAWN: ContextFor<"LANDO_ROUTES_NOT_WITHDRAWN"> & {
    readonly cause: "no-router" | "router-failed";
  };
  LANDO_SERVICE_OOM_KILLED: OptionalKeys<ContextFor<"LANDO_SERVICE_OOM_KILLED">, "containerId">;
  LANDO_URL_UNREACHABLE: { readonly url: string; readonly cause?: ScanFailureCause };
  LANDO_SHUTDOWN_STATE_UNKNOWN: OptionalKeys<ContextFor<"LANDO_SHUTDOWN_STATE_UNKNOWN">, "containerId">;
  LANDO_SSH_AGENT_UNAVAILABLE:
    | (ContextFor<"LANDO_SSH_AGENT_UNAVAILABLE"> & { readonly phase: "start" })
    | (OptionalKeys<ContextFor<"LANDO_SSH_AGENT_UNAVAILABLE">, "reason"> & { readonly phase: "setup" });
  LANDO_DATABASE_MISSING: LoginContext;
  LANDO_DATABASE_CREDENTIALS_REJECTED: LoginContext;
  LANDO_FRAMEWORK_ENV_SHADOWED: OptionalKeys<ContextFor<"LANDO_FRAMEWORK_ENV_SHADOWED">, "file">;
  LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN: OptionalKeys<
    ContextFor<"LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN">,
    "path" | "mode" | "targetPath" | "missing"
  >;
  LANDO_CA_TRUST_INCOMPLETE: OptionalKeys<ContextFor<"LANDO_CA_TRUST_INCOMPLETE">, "reason" | "location">;
  LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED: OptionalKeys<
    ContextFor<"LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED">,
    "kind" | "mutation" | "completed"
  >;
  LANDO_DATA_VOLUME_RECREATED: OptionalKeys<ContextFor<"LANDO_DATA_VOLUME_RECREATED">, "recordedEngine">;
  LANDO_DOCKER_PLAINTEXT_ENDPOINT: OptionalKeys<ContextFor<"LANDO_DOCKER_PLAINTEXT_ENDPOINT">, "contextName">;
  LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED: OptionalKeys<
    ContextFor<"LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED">,
    "operation" | "recoverySnapshot"
  >;
  LANDO_TEMPLATE_INDEX_UNAVAILABLE: OptionalKeys<ContextFor<"LANDO_TEMPLATE_INDEX_UNAVAILABLE">, "reason">;
  LANDO_SERVICE_RESTARTING: OptionalKeys<
    ContextFor<"LANDO_SERVICE_RESTARTING">,
    "exitCode" | "restartCount" | "logTail"
  >;
  LANDO_BUILD_OUTPUT_CLEANUP_FAILED:
    | (Omit<ContextFor<"LANDO_BUILD_OUTPUT_CLEANUP_FAILED">, "path"> & { readonly path?: never })
    | (Pick<ContextFor<"LANDO_BUILD_OUTPUT_CLEANUP_FAILED">, "provider" | "path"> & {
        readonly owner?: never;
        readonly phase?: never;
      });
  LANDO_BUILT_IMAGE_CLEANUP_FAILED:
    | { readonly phase: "index"; readonly provider?: never }
    | (ContextFor<"LANDO_BUILT_IMAGE_CLEANUP_FAILED"> & { readonly phase: "image" });
};

/** Check conditional context fields before spreading them so typos don't escape excess-property checks. */
export type LandoCommandWarning = {
  [C in Publishable]: {
    readonly code: C;
    readonly message: string;
    readonly remediation?: string;
    readonly issues?: readonly ValidationIssue[];
  } & (keyof ContextFor<C> extends never
    ? { readonly context?: never }
    : { readonly context: C extends keyof ContextVariants ? ContextVariants[C] : ContextFor<C> });
}[Publishable];
