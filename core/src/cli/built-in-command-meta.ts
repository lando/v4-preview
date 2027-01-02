/**
 * Pure, Effect-free built-in command metadata — the single source of truth for
 * command IDs, aliases, flags, args, bootstrap tiers, cold help, host-proxy
 * allowlist, MCP eligibility, and command reference docs.
 *
 * MUST NOT import Effect, @lando/sdk runtime modules, @lando/engine runtime
 * modules, or command handlers (cold-start boundary).
 */
import { APP_RECOVERY_COMMAND_META } from "./app-recovery-command-meta";
import { COMPLETION_SHELL_ARGUMENTS } from "./completion/shells";
import type { DestructivePolicy } from "./destructive-policy";
import type { BundledSetupFlagContribution } from "./generated/setup-plugin-flags";
import { BUNDLED_SETUP_FLAG_CONTRIBUTIONS } from "./generated/setup-plugin-flags";
import { nonPromptingYesFlag, yesFlag } from "./spec/confirmation-flag";
import {
  type ArgDefinitions,
  Args,
  type BooleanFlag,
  type FlagDefinitions,
  Flags,
  type OptionFlag,
} from "./spec/metadata";

export type LandoCommandNamespace = "app" | "apps" | "meta";
export type LandoHelpGroup = "common";
export type LandoBootstrapLevel =
  | "none"
  | "minimal"
  | "plugins"
  | "commands"
  | "tooling"
  | "provider"
  | "global"
  | "scratch"
  | "app";

export type LandoDeprecationNotice = {
  readonly since: string;
  readonly removeIn?: string;
  readonly severity: "error" | "info" | "warn";
  readonly replacement?: string;
  readonly note: string;
  readonly docsUrl?: string;
  readonly ticket?: string;
};

export type LandoAliasSpec = string | { readonly name: string; readonly deprecated?: LandoDeprecationNotice };
export type LandoTopLevelAlias = boolean | LandoAliasSpec | ReadonlyArray<LandoAliasSpec>;

export interface BuiltInUnavailablePlan {
  readonly summary: string;
  readonly remediation: string;
}

export interface BuiltInEmbeddingExemption {
  readonly reason: string;
  readonly remediation: string;
}

export interface BuiltInCommandMeta {
  readonly id: string;
  readonly namespace: LandoCommandNamespace;
  readonly summary: string;
  readonly description?: string;
  readonly bootstrap: LandoBootstrapLevel;
  /** Override shared admission for commands whose declared bootstrap does not reflect their runtime. */
  readonly inUseLock?: "shared" | "skip";
  readonly deprecated?: LandoDeprecationNotice;
  readonly mcpAllowed?: boolean;
  /** The command can destroy or overwrite durable state, and this is how it gets consent. */
  readonly destructive?: DestructivePolicy;
  readonly hostProxyAllowed?: boolean;
  readonly onlineAcquisition?: true;
  readonly appIndependent?: true;
  readonly topLevelAlias?: LandoTopLevelAlias;
  readonly aliases?: ReadonlyArray<LandoAliasSpec>;
  readonly examples?: ReadonlyArray<string>;
  readonly usage?: string;
  readonly helpGroup?: LandoHelpGroup;
  readonly hidden?: boolean;
  readonly strict?: boolean;
  readonly flags?: FlagDefinitions;
  readonly args?: ArgDefinitions;
  readonly rendersTable?: true;
  readonly rendersNdjson?: true;
  readonly tail?: "none" | "command" | "all";
  readonly positionalService?: true;
  readonly protocolStdout?: true;
  readonly skipBootstrapPromotion?: true;
  readonly unavailable?: BuiltInUnavailablePlan;
  readonly embeddingExempt?: BuiltInEmbeddingExemption;
}

const isAliasArray = (value: LandoTopLevelAlias): value is ReadonlyArray<LandoAliasSpec> =>
  Array.isArray(value);

export const resolveTopLevelAliases = (
  spec: Pick<BuiltInCommandMeta, "id" | "topLevelAlias" | "aliases">,
): ReadonlyArray<string> => {
  const explicit = (spec.aliases ?? []).map((alias) => (typeof alias === "string" ? alias : alias.name));
  const top = spec.topLevelAlias;

  if (top === false || top === undefined) {
    return explicit;
  }
  if (top === true) {
    const stripped = spec.id.replace(/^[^:]+:/, "");
    return Array.from(new Set([...explicit, stripped]));
  }
  if (typeof top === "string") {
    return Array.from(new Set([...explicit, top]));
  }
  if (!isAliasArray(top)) {
    return Array.from(new Set([...explicit, top.name]));
  }
  return Array.from(
    new Set([...explicit, ...top.map((alias) => (typeof alias === "string" ? alias : alias.name))]),
  );
};

export const SETUP_BUILTIN_FLAGS = {
  yes: yesFlag("Consent to confirmation prompts and privileged host changes. Does not switch providers."),
  "dry-run": Flags.boolean({
    description:
      "Show the host changes setup would make and the administrator access it would need, without changing anything.",
    default: false,
  }),
  "no-interactive": Flags.boolean({
    description: "Do not prompt; fail or use documented non-interactive setup defaults.",
    default: false,
  }),
  provider: Flags.string({
    description: "Choose a provider (e.g. lando, docker, podman). Overrides Landofile/env/config selection.",
  }),
  "skip-provider": Flags.boolean({
    description: "Skip provider setup; continue the other setup steps.",
    default: false,
  }),
  "skip-proxy": Flags.boolean({
    description: "Skip router setup.",
    default: false,
  }),
  "skip-install-ca": Flags.boolean({
    description: "Create the local certificate authority without adding it to the host trust store.",
    default: false,
  }),
  "skip-shell-integration": Flags.boolean({
    description: "Skip SSH service setup and shell profile integration.",
    default: false,
  }),
  "skip-file-sync": Flags.boolean({
    description: "Skip file-sync engine installation during setup on a slow-mount host.",
    default: false,
  }),
} as const;

const contributedSetupFlag = (
  flag: BundledSetupFlagContribution["flag"],
): BooleanFlag<boolean | undefined> | OptionFlag<string | undefined> =>
  flag.type === "boolean"
    ? Flags.boolean({
        ...(flag.description === undefined ? {} : { description: flag.description }),
        default: false,
      })
    : Flags.string({
        ...(flag.description === undefined ? {} : { description: flag.description }),
        ...(flag.options === undefined ? {} : { options: [...flag.options] }),
      });

export const SETUP_COMMAND_FLAGS: FlagDefinitions = Object.freeze({
  ...SETUP_BUILTIN_FLAGS,
  ...Object.fromEntries(
    BUNDLED_SETUP_FLAG_CONTRIBUTIONS.map(({ flag }) => [flag.name, contributedSetupFlag(flag)]),
  ),
});

const indexUrlFlag = () =>
  Flags.string({ description: "Select a reviewed index at a credential-free HTTPS URL." });

const configPath = {
  path: Flags.string({
    description: 'Key selector with dots, [0] for indices, and ["key.with.dots"] for literal keys.',
  }),
};
const appConfigRead = {
  source: Flags.string({
    description: "Inspect raw layers, authored composition, or resolved config.",
    options: ["raw", "merged", "resolved"],
  }),
  ...configPath,
};
const installationConfigRead = {
  source: Flags.string({
    description: "Inspect raw config.yml or resolved config.",
    options: ["raw", "resolved"],
  }),
  ...configPath,
};
const configDryRun = {
  "dry-run": Flags.boolean({ description: "Report the change without writing.", default: false }),
};
const WORKSPACE_TTL =
  "How long the app may run, such as 30m, 2h, or 1d. After that, Lando stops it the next time you create, start, stop, or remove a workspace.";
const WORKSPACE_WAIT =
  "How long to wait for enough free CPUs and memory, such as 30s or 5m, up to 10m (default: don't wait).";

export const CONFIG_VALUE_TYPES = ["string", "number", "boolean", "json", "yaml"] as const;
const configKey = { key: Args.string({ description: "Dot-path key.", required: true }) };
const configSelector = {
  key: Args.string({ required: false, description: "Dot-path key selector; defaults to path." }),
};
const configVerbs = {
  set: {
    args: {
      ...configKey,
      value: Args.string({ description: "Value to set; omit when using --value-file.", required: false }),
    },
    flags: {
      type: Flags.string({
        description: "Value type for set; inferred from the config schema when omitted.",
        options: CONFIG_VALUE_TYPES,
      }),
      "value-file": Flags.string({
        description:
          "Read a nonempty set value from this file instead of the value argument; - reads stdin. Relative paths start in the invocation directory.",
        allowEmpty: true,
      }),
      ...configDryRun,
    },
  },
  unset: { args: configKey, flags: configDryRun },
  edit: { flags: { editor: Flags.string({ description: "Editor binary for edit." }), ...configDryRun } },
  validate: {},
  describe: {
    args: { key: Args.string({ description: "Dot-path key; omit to list root keys.", required: false }) },
  },
};
const localAppConfigFlag = Flags.boolean({
  description: "Target .lando.local.yml instead of the main Landofile (set and unset only).",
});
const appConfigVerbs = {
  ...configVerbs,
  set: {
    args: {
      ...configVerbs.set.args,
      key: Args.string({
        description: "Dot-path key. Omit both arguments with --from-file.",
        required: false,
      }),
    },
    flags: {
      ...configVerbs.set.flags,
      "from-file": Flags.string({
        description:
          "Apply a YAML or JSON mapping of selectors to values in one write. Use - for stdin. Omit the key, value, --type and --value-file.",
        allowEmpty: true,
      }),
      local: localAppConfigFlag,
    },
  },
  unset: { ...configVerbs.unset, flags: { ...configVerbs.unset.flags, local: localAppConfigFlag } },
};

// Only the umbrellas expose --path as an alternative to the positional unset/describe key.
const umbrellaVerbs = (verbs: typeof configVerbs) => ({
  ...verbs,
  unset: { args: configSelector, flags: { ...verbs.unset.flags, ...configPath } },
  describe: { ...verbs.describe, flags: configPath },
});

type ConfigVerbs = Readonly<Record<string, Pick<BuiltInCommandMeta, "args" | "flags">>>;
export const CONFIG_VERB_INPUTS: Readonly<
  Record<"app:config" | "meta:global:config" | "meta:config", ConfigVerbs>
> = {
  "app:config": {
    view: {
      flags: {
        ...appConfigRead,
        summary: Flags.boolean({
          description: "Show only the full view's summary in table output. Use --path to inspect a section.",
        }),
      },
    },
    get: { args: configSelector, flags: appConfigRead },
    ...umbrellaVerbs(appConfigVerbs),
  },
  "meta:global:config": {
    view: { flags: configPath },
    get: { args: configSelector, flags: configPath },
    ...umbrellaVerbs(configVerbs),
  },
  "meta:config": {
    view: { args: configSelector, flags: installationConfigRead },
    get: { args: configSelector, flags: installationConfigRead },
    ...umbrellaVerbs(configVerbs),
    telemetry: {
      args: { key: Args.string({ description: "Telemetry action (status or off)." }) },
      flags: configDryRun,
    },
    translate: {},
  },
};

const configUmbrella = (verbs: ConfigVerbs) => ({
  args: {
    subcommand: Args.string({
      options: Object.keys(verbs),
      description: "Subcommand to run (default: view).",
      required: false,
    }),
    key: Args.string({
      description: verbs.telemetry
        ? "Key selector for view/get/set/unset/describe, or telemetry action (status or off)."
        : "Key selector for get/set/unset/describe.",
      required: false,
    }),
    value: Args.string({ description: "Value for set; omit when using --value-file.", required: false }),
  },
  flags: Object.fromEntries(Object.values(verbs).flatMap((verb) => Object.entries(verb.flags ?? {}))),
});

const templateArg = () =>
  Args.string({
    description:
      "Template ID from lando templates, local directory, or Git locator with optional ref and subdirectory.",
    ignoreStdin: true,
  });

const templateDestinationArg = () =>
  Args.string({
    description:
      "Output directory. Defaults to --name or the template ID for new projects, or the project root with --add.",
    ignoreStdin: true,
  });

const TEMPLATE_FLAGS = {
  "index-url": indexUrlFlag(),
  add: Flags.boolean({ description: "Apply the template to an existing project." }),
  name: Flags.string({ description: "Name the project instance." }),
  answer: Flags.string({ description: "Supply a question answer as key=value.", multiple: true }),
  answers: Flags.string({ description: "Read string answers from a JSON file." }),
  yes: Flags.boolean({ char: "y", description: "Use default answers without prompting." }),
  interactive: Flags.boolean({ description: "Prompt for missing answers." }),
  "no-interactive": Flags.boolean({ description: "Never prompt for missing answers." }),
};

const REMOTE_SELECTOR_FLAG = Flags.string({
  description:
    "With several remotes, name one here or in the selector. With --remote=dev, a bare argument names the environment.",
});

const WEB_REPORT_FLAG = Flags.boolean({
  description: "Save a local HTML status report and open it in a browser when running in a desktop terminal.",
});

const PREVIEW_FLAG = Flags.boolean({
  description: "Report what the command would change and which secrets it needs, without changing anything.",
});

const RESTORE_POINT_FLAG = Flags.string({
  description:
    "Database restore point id to go back to if the selected version can't open newer data (repeatable).",
  multiple: true,
});

const RAW_BUILT_IN_COMMAND_META = [
  ...APP_RECOVERY_COMMAND_META,
  {
    id: "app:agent:skills:install",
    namespace: "app",
    summary: "Write the Lando agent skill pack into this app (opt-in, never on start or rebuild).",
    bootstrap: "minimal",
    topLevelAlias: true,
  },
  {
    id: "app:agent:skills:remove",
    destructive: "mcp-only",
    namespace: "app",
    summary: "Delete Lando-owned agent skill files in this app. Adopted or user files stay.",
    bootstrap: "minimal",
    topLevelAlias: true,
    flags: {
      yes: nonPromptingYesFlag,
    },
  },
  {
    id: "app:agent:skills:update",
    namespace: "app",
    summary: "Refresh Lando-owned agent skill files in this app.",
    bootstrap: "minimal",
    topLevelAlias: true,
  },
  {
    id: "app:cache:refresh",
    namespace: "app",
    summary: "Rebuild the app plan, tooling graph, and command index without starting services.",
    bootstrap: "app",
  },
  {
    id: "app:trust",
    namespace: "app",
    summary: "Approve or revoke host access for this project, or list all approved project roots.",
    bootstrap: "plugins",
    topLevelAlias: false,
    args: {
      action: Args.string({
        description:
          "List saved projects (list) or remove this project's approvals (revoke). Omit to approve.",
        required: false,
      }),
    },
    flags: {
      revoke: Flags.boolean({ description: "Remove the project's saved host approvals.", default: false }),
    },
  },
  {
    id: "app:check",
    namespace: "app",
    summary: "Re-run the URL checks for the running app.",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    flags: {
      only: Flags.string({ description: "Run only the check with this id (repeatable).", multiple: true }),
    },
  },
  {
    id: "app:config",
    namespace: "app",
    summary: "Read or write the current app's Landofile.",
    bootstrap: "plugins",
    topLevelAlias: false,
    rendersTable: true,
    ...configUmbrella(CONFIG_VERB_INPUTS["app:config"]),
  },
  {
    id: "app:config:describe",
    namespace: "app",
    summary: "Describe accepted values for a Landofile key.",
    bootstrap: "none",
    topLevelAlias: false,
    mcpAllowed: true,
    rendersTable: true,
    skipBootstrapPromotion: true,
    ...appConfigVerbs.describe,
  },
  {
    id: "app:config:edit",
    namespace: "app",
    summary: "Edit the app's Landofile in $EDITOR.",
    bootstrap: "plugins",
    topLevelAlias: false,
    ...appConfigVerbs.edit,
  },
  {
    id: "app:config:explain",
    namespace: "app",
    summary: "Report recipe provenance and which generated value sites are still managed.",
    bootstrap: "minimal",
    topLevelAlias: false,
  },
  {
    id: "app:config:lint",
    namespace: "app",
    summary:
      "Check the app's Landofile without starting it; report every problem and every check that was skipped.",
    bootstrap: "plugins",
    topLevelAlias: false,
    mcpAllowed: true,
  },
  {
    id: "app:config:migrate",
    destructive: "when-needed",
    namespace: "app",
    summary: "Migrate managed recipe configuration through satisfied recipe history.",
    bootstrap: "minimal",
    topLevelAlias: false,
    flags: {
      "dry-run": Flags.boolean({
        description: "Preview every migration hunk without writing.",
        default: false,
      }),
      yes: yesFlag("Approve selectable migration hunks."),
      "no-interactive": Flags.boolean({
        aliases: ["non-interactive"],
        description: "Never prompt for migration approval.",
        default: false,
      }),
    },
  },
  {
    id: "app:config:set",
    namespace: "app",
    summary: "Set a value or apply a mapping in the app's Landofile.",
    bootstrap: "plugins",
    topLevelAlias: false,
    ...appConfigVerbs.set,
  },
  {
    id: "app:config:translate",
    namespace: "app",
    summary: "Translate a non-canonical config file into a canonical v4 Landofile.",
    bootstrap: "plugins",
    topLevelAlias: false,
    rendersTable: true,
    flags: {
      list: Flags.boolean({
        description: "List installed config translators and their input kinds.",
        default: false,
      }),
      detect: Flags.boolean({
        description: "Detect supported source files without generating a translated Landofile preview.",
        default: false,
      }),
      from: Flags.string({ description: "Force a specific translator by id instead of autodetecting." }),
      to: Flags.string({
        description: "Target encoder id. Only `lando4` may write; other targets are preview-only.",
        default: "lando4",
      }),
      file: Flags.string({
        description: "Translate an explicit source file (repeatable). Scopes translator input.",
        multiple: true,
      }),
      "restore-php-extensions": Flags.boolean({
        description: "Restore supported stock PHP extensions during Lando 3 to Lando 4 conversion.",
        default: false,
      }),
      write: Flags.boolean({
        description:
          "Write the declared v4 Landofile layers through the managed-file transaction; an immutable digest-named backup is kept beside each replaced file.",
        default: false,
      }),
    },
  },
  {
    id: "app:config:unset",
    namespace: "app",
    summary: "Remove a key from the app's Landofile.",
    bootstrap: "plugins",
    topLevelAlias: false,
    ...appConfigVerbs.unset,
  },
  {
    id: "app:config:validate",
    namespace: "app",
    summary: "Validate the app's Landofile against the schema.",
    bootstrap: "plugins",
    topLevelAlias: false,
    ...appConfigVerbs.validate,
  },
  {
    id: "app:destroy",
    destructive: "always",
    namespace: "app",
    summary: "Destroy the current Lando app and its data volumes, including databases.",
    bootstrap: "app",
    topLevelAlias: true,
    helpGroup: "common",
    flags: {
      "dry-run": Flags.boolean({
        description: "Show what would be deleted and kept without tearing down the app.",
      }),
      provider: Flags.string({
        description: "Destroy only this provider's applied app and owned resources.",
      }),
      root: Flags.string({
        description: "Clean up an app whose folder no longer exists, using the path lando doctor prints.",
      }),
      "keep-data": Flags.boolean({
        description: "Keep named data volumes. Cannot be combined with --volumes or --purge.",
        default: false,
      }),
      volumes: Flags.boolean({
        description: "Explicitly remove app and service data volumes (already the default).",
        default: false,
      }),
      purge: Flags.boolean({
        description: "Also delete this folder's snapshots and checkpoints across providers.",
        default: false,
      }),
      "purge-caches": Flags.boolean({
        description: "Remove unused shared cache volumes and this app's unused built images.",
        default: false,
      }),
      yes: yesFlag("Skip the confirmation prompt."),
    },
  },
  {
    id: "app:exec",
    namespace: "app",
    summary: "Run a command in a Lando service.",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    strict: false,
    usage: "[--service SERVICE | SERVICE] -- [COMMAND...]",
    examples: ["lando exec -- echo hello", "lando exec -s db -- psql", "lando exec appserver -- echo hello"],
    rendersNdjson: true,
    positionalService: true,
    args: {
      command: Args.string({
        name: "command",
        multiple: true,
        description: "Command argv after `--`. An optional service name may come first.",
      }),
    },
    flags: {
      service: Flags.string({
        char: "s",
        description: "Service to run the command in (default: the primary service).",
      }),
      user: Flags.string({ char: "u", description: "User to run the command as inside the service." }),
      cwd: Flags.string({ description: "Working directory inside the service." }),
      interactive: Flags.boolean({
        char: "i",
        description:
          "Attach your terminal keyboard to the command (default when stdin and stdout are terminals). Piped stdin is always attached.",
      }),
      "no-interactive": Flags.boolean({
        description:
          "Keep your terminal keyboard detached, even on a terminal. Piped stdin is still attached.",
      }),
    },
  },
  {
    id: "app:includes:update",
    namespace: "app",
    summary: "Refresh includes lockfile entries; scope to named sources and run offline with --no-network.",
    bootstrap: "minimal",
    onlineAcquisition: true,
    strict: true,
    args: {
      source: Args.string({
        description: "Include source to refresh (repeatable). Omit to refresh every source.",
        required: false,
        multiple: true,
      }),
    },
    flags: {
      check: Flags.boolean({
        description: "Report would-be lockfile drift without writing.",
        default: false,
      }),
      "no-network": Flags.boolean({
        description: "Update strictly from cache and lockfile state; never touch the network.",
        default: false,
      }),
    },
  },
  {
    id: "app:includes:verify",
    namespace: "app",
    summary:
      "Verify the includes lockfile pins every remote include and the pinned content matches, without updating it.",
    bootstrap: "minimal",
  },
  {
    id: "app:info",
    namespace: "app",
    summary: "Print provider-neutral runtime info for the current app.",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    flags: {
      deep: Flags.boolean({
        description: "Include the host agent-context env names actually forwarded.",
        default: false,
      }),
      "create-config": Flags.boolean({
        description:
          "Describe the container the next `lando start` would create for each service, without values.",
        default: false,
      }),
      service: Flags.string({
        char: "s",
        description: "Inspect a specific planned service (repeatable).",
        multiple: true,
      }),
      web: WEB_REPORT_FLAG,
    },
  },
  {
    id: "app:logs",
    namespace: "app",
    summary: "Stream logs from the current app.",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    usage: "[--service SERVICE] [--build]",
    rendersNdjson: true,
    flags: {
      service: Flags.string({
        char: "s",
        description: "Filter logs to a specific planned service (repeatable).",
        multiple: true,
      }),
      build: Flags.boolean({ description: "Show saved build output instead of service logs." }),
      follow: Flags.boolean({ char: "f", description: "Stream new log lines until interrupted." }),
      timestamps: Flags.boolean({ char: "t", description: "Show each line's timestamp in text output." }),
      tail: Flags.integer({ description: "Show last N lines per service." }),
      since: Flags.string({
        description: "Only show logs since a duration (e.g. 30s, 15m, 2h) or an RFC3339 timestamp.",
      }),
      source: Flags.string({
        description:
          "Select a declared source id, or `console` for all container logs. Console aliases and redirects select a native stdout/stderr pipe; aliases on the same pipe share its logs.",
      }),
      "no-viewer": Flags.boolean({
        description:
          "Reserved for the interactive log viewer; accepted as a no-op until the viewer exists (does not change follow behavior).",
        default: false,
      }),
    },
  },
  {
    id: "app:open",
    namespace: "app",
    summary: "Open a resolved app URL in the host browser.",
    bootstrap: "app",
    topLevelAlias: true,
    hostProxyAllowed: true,
    args: {
      hostname: Args.string({
        required: false,
        description: "Open this hostname through the route of this app that serves it, exact or wildcard.",
      }),
    },
    flags: {
      service: Flags.string({ char: "s", description: "Scope resolution to a single service's routes." }),
      all: Flags.boolean({
        description:
          "Open all eligible exact routes, or all eligible HTTP(S) publications if no route qualifies.",
      }),
      print: Flags.boolean({ description: "Print the resolved URL(s) instead of opening a browser." }),
      qr: Flags.boolean({ description: "Print the resolved URL(s) and a QR instead of opening a browser." }),
    },
  },
  {
    id: "app:pull",
    destructive: "always",
    namespace: "app",
    summary:
      "Pull remote datasets into the current app. Omit the environment only for a sole choice or unique default.",
    bootstrap: "app",
    topLevelAlias: true,
    onlineAcquisition: true,
    args: {
      env: Args.string({
        description:
          "Remote name or remote@environment, for example dev@test. With --remote, pass the environment.",
        required: false,
      }),
    },
    flags: {
      remote: REMOTE_SELECTOR_FLAG,
      only: Flags.string({ description: "Comma-separated dataset kinds." }),
      "no-snapshot": Flags.boolean({
        description: "Skip the safety snapshot before applying pulled data. Has no effect on push.",
      }),
      force: Flags.boolean({ description: "Confirm protected remote operations." }),
      yes: yesFlag("Answer yes to confirmation prompts."),
      "no-interactive": Flags.boolean({ description: "Disable interactive confirmation prompts." }),
    },
  },
  {
    id: "app:push",
    destructive: "always",
    namespace: "app",
    summary: "Push local datasets to an explicitly selected remote environment.",
    bootstrap: "app",
    topLevelAlias: true,
    onlineAcquisition: true,
    args: {
      env: Args.string({
        description:
          "Specify remote@environment, for example dev@test, or pass test with --remote=dev. Even --yes requires an environment.",
        required: false,
      }),
    },
    flags: {
      remote: REMOTE_SELECTOR_FLAG,
      only: Flags.string({ description: "Comma-separated dataset kinds." }),
      "no-snapshot": Flags.boolean({
        description: "Skip the safety snapshot before applying pulled data. Has no effect on push.",
      }),
      force: Flags.boolean({ description: "Confirm protected remote operations." }),
      yes: yesFlag("Confirm the push. You must still specify the environment."),
      "no-interactive": Flags.boolean({ description: "Disable interactive confirmation prompts." }),
    },
  },
  {
    id: "app:rebuild",
    destructive: "always",
    namespace: "app",
    summary: "Rebuild artifacts and restart the current app.",
    bootstrap: "app",
    topLevelAlias: true,
    helpGroup: "common",
    usage: "[--service SERVICE] [--no-snapshot] [--restore-point ID] [--dry-run] [--yes]",
    rendersNdjson: true,
    flags: {
      "no-snapshot": Flags.boolean({ description: "Skip restore points before databases change version." }),
      "restore-point": RESTORE_POINT_FLAG,
      "dry-run": PREVIEW_FLAG,
      "no-interactive": Flags.boolean({ description: "Never prompt." }),
      yes: yesFlag("Skip the confirmation prompt."),
      service: Flags.string({
        char: "s",
        description: "Rebuild a specific planned service and its prerequisites (repeatable).",
        multiple: true,
      }),
    },
  },
  {
    id: "app:remote:add",
    namespace: "app",
    summary: "Add a remote to the current app Landofile.",
    bootstrap: "app",
    args: {
      name: Args.string({ description: "Remote name.", required: false }),
      source: Args.string({ description: "RemoteSource id.", required: false }),
    },
    flags: {
      set: Flags.string({ description: "Remote config key=value pair.", multiple: true }),
    },
  },
  {
    id: "app:remote:env:list",
    namespace: "app",
    summary: "List environments for a configured remote.",
    bootstrap: "app",
    flags: {
      remote: Flags.string({ description: "Remote name. Required when several remotes are configured." }),
    },
  },
  {
    id: "app:remote:list",
    namespace: "app",
    summary: "List remotes configured for the current app.",
    bootstrap: "app",
    flags: {
      remote: Flags.string({ description: "Remote name." }),
    },
  },
  {
    id: "app:remote:remove",
    destructive: "mcp-only",
    namespace: "app",
    summary: "Remove a remote from the current app Landofile.",
    bootstrap: "app",
    args: {
      name: Args.string({ description: "Remote name.", required: false }),
    },
    flags: {
      remote: Flags.string({ description: "Remote name." }),
      yes: nonPromptingYesFlag,
    },
  },
  {
    id: "app:remote:setup",
    namespace: "app",
    summary: "Run remote setup checks for the current app.",
    bootstrap: "app",
    onlineAcquisition: true,
    args: {
      env: Args.string({ description: "Remote selector, optionally <remote>@<env>.", required: false }),
    },
    flags: {
      remote: REMOTE_SELECTOR_FLAG,
      force: Flags.boolean({ description: "Force remote setup checks." }),
    },
  },
  {
    id: "app:remote:test",
    namespace: "app",
    summary: "Test remote connectivity for the current app.",
    bootstrap: "app",
    args: {
      env: Args.string({ description: "Remote selector, optionally <remote>@<env>.", required: false }),
    },
    flags: {
      remote: REMOTE_SELECTOR_FLAG,
    },
  },
  {
    id: "app:restart",
    namespace: "app",
    summary: "Restart the current app (stop + start).",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    usage: "[--service SERVICE] [--no-snapshot] [--restore-point ID] [--dry-run]",
    flags: {
      "no-snapshot": Flags.boolean({ description: "Skip restore points before databases change version." }),
      "restore-point": RESTORE_POINT_FLAG,
      "dry-run": PREVIEW_FLAG,
      "no-interactive": Flags.boolean({ description: "Never prompt." }),
      service: Flags.string({
        char: "s",
        description: "Restart a specific planned service without pulling in dependencies (repeatable).",
        multiple: true,
      }),
    },
  },
  {
    id: "app:share",
    namespace: "app",
    summary: "Start a public tunnel for the current app.",
    bootstrap: "app",
    topLevelAlias: true,
    onlineAcquisition: true,
    flags: {
      target: Flags.string({ description: "Tunnel target as service[:port], route id, or loopback URL." }),
      provider: Flags.string({ description: "TunnelService provider id." }),
      detach: Flags.boolean({ description: "Record the tunnel as a detached session." }),
      yes: yesFlag("Answer yes to confirmation prompts."),
    },
  },
  {
    id: "app:share:list",
    namespace: "app",
    summary: "List public tunnel sessions for the current app.",
    bootstrap: "app",
    topLevelAlias: "share:list",
    aliases: ["share:list"],
    flags: {
      provider: Flags.string({ description: "TunnelService provider id." }),
    },
  },
  {
    id: "app:share:stop",
    destructive: "mcp-only",
    namespace: "app",
    summary: "Stop a public tunnel session.",
    bootstrap: "app",
    topLevelAlias: "share:stop",
    aliases: ["share:stop"],
    args: {
      session: Args.string({ description: "Tunnel session id." }),
    },
    flags: {
      session: Flags.string({ description: "Tunnel session id." }),
      provider: Flags.string({ description: "TunnelService provider id." }),
      force: Flags.boolean({ description: "Force tunnel stop when supported by the provider." }),
      yes: nonPromptingYesFlag,
    },
  },
  {
    id: "app:shell",
    namespace: "app",
    summary: "Open an interactive host shell for the current app, or a service shell with --service.",
    bootstrap: "app",
    topLevelAlias: true,
    strict: true,
    usage: "[--service SERVICE]",
    flags: {
      service: Flags.string({
        char: "s",
        description: "Open a shell inside this service instead of on the host.",
      }),
      host: Flags.boolean({ description: "Deprecated: host is the default; --host is redundant." }),
      "no-history": Flags.boolean({
        description: "Do not persist shell or client history for this session.",
      }),
      "no-interactive": Flags.boolean({
        description: "Reject interactive shell startup (use app:exec for automation).",
      }),
    },
  },
  {
    id: "app:ssh",
    namespace: "app",
    summary:
      "Open an interactive shell in a Lando service (alias of `exec --tty --interactive` with bash when present, otherwise sh).",
    bootstrap: "app",
    topLevelAlias: true,
    helpGroup: "common",
    strict: false,
    usage: "[--service SERVICE] [COMMAND...]",
    rendersNdjson: true,
    args: {
      command: Args.string({
        name: "command",
        description: "Optional command to run instead of the default shell.",
      }),
    },
    flags: {
      service: Flags.string({ char: "s", description: "Service to open a shell in." }),
      user: Flags.string({ char: "u", description: "User to run the shell as inside the service." }),
      "no-history": Flags.boolean({
        description: "Do not persist shell or client history for this session.",
      }),
      subsystem: Flags.string({ description: "SSH subsystem to invoke; not supported." }),
      sidecar: Flags.boolean({ description: "Open the shell in a per-app SSH sidecar; not supported." }),
    },
  },
  {
    id: "app:start",
    namespace: "app",
    summary: "Start the current Lando app.",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    usage: "[--service SERVICE] [--no-snapshot] [--restore-point ID] [--park] [--dry-run] [--web]",
    rendersNdjson: true,
    flags: {
      "no-snapshot": Flags.boolean({ description: "Skip restore points before databases change version." }),
      "restore-point": RESTORE_POINT_FLAG,
      "dry-run": PREVIEW_FLAG,
      "no-interactive": Flags.boolean({ description: "Never prompt." }),
      service: Flags.string({
        char: "s",
        description: "Service to start, with its prerequisites (repeatable).",
        multiple: true,
      }),
      park: Flags.boolean({
        description:
          "Park the named services: run Lando's holding process instead of each service's own, so you can work in it before its command works. Prerequisites start normally; `lando start` runs the service's own process again.",
      }),
      web: WEB_REPORT_FLAG,
    },
  },
  {
    id: "app:stop",
    namespace: "app",
    summary: "Stop the current Lando app.",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    usage: "[--service SERVICE]",
    flags: {
      service: Flags.string({
        char: "s",
        description: "Service to stop, without stopping its dependents (repeatable)",
        multiple: true,
      }),
    },
  },
  {
    id: "app:storage:list",
    namespace: "app",
    summary: "List planned storage and unused volumes without starting the runtime.",
    bootstrap: "app",
    topLevelAlias: true,
    mcpAllowed: true,
    rendersTable: true,
  },
  {
    id: "app:storage:prune",
    destructive: "when-needed",
    namespace: "app",
    summary: "Delete this app's volumes that no service in the Landofile mounts.",
    bootstrap: "app",
    topLevelAlias: true,
    flags: {
      approve: Flags.string({
        description:
          "Attempt deletion of this volume and its listed leftover containers using an approval token from storage:list (repeatable). Exit 1 if any token matches no candidate.",
        multiple: true,
      }),
      yes: yesFlag("Skip confirmation. Lando takes no snapshot; export wanted data first."),
    },
  },
  {
    id: "app:storage:reset",
    destructive: "always",
    namespace: "app",
    summary: "Replace selected services' data volumes and start on fresh storage.",
    bootstrap: "app",
    topLevelAlias: true,
    usage: "--service SERVICE [--path PATH] [--yes]",
    rendersNdjson: true,
    flags: {
      service: Flags.string({
        char: "s",
        required: true,
        allowEmpty: true,
        description: "Select a service whose storage to reset (repeatable).",
        multiple: true,
      }),
      path: Flags.string({
        description: "Reset only the volume mounted at this container path (repeatable).",
        multiple: true,
      }),
      yes: yesFlag("Skip confirmation. Lando takes no snapshot; export wanted data first."),
    },
  },
  {
    id: "apps:gc",
    destructive: "when-needed",
    namespace: "apps",
    summary:
      "Report or clean up apps whose folders no longer exist and leftovers of deleted Lando data roots.",
    bootstrap: "provider",
    flags: {
      prune: Flags.boolean({
        default: false,
        description:
          "Confirm once, then clean up the reported missing app roots, orphaned data-root leftovers, and verified private runtime storage.",
      }),
      volumes: Flags.boolean({
        default: false,
        description: "Delete data volumes and file-sync copies of app files.",
      }),
      purge: Flags.boolean({
        default: false,
        description:
          "Delete data volumes and file-sync copies, plus listed checkpoints and snapshots unless --provider is set.",
      }),
      "purge-caches": Flags.boolean({
        default: false,
        description: "Delete cache volumes and built images.",
      }),
      provider: Flags.string({ description: "Inspect and clean up only this provider." }),
      approve: Flags.string({
        multiple: true,
        description:
          "With --prune, remove the selected folder's listed backups, orphaned data-root resources or private runtime storage by token (repeatable). Omit --yes to skip general cleanup. Exit 1 if a token matches nothing.",
      }),
      yes: yesFlag(
        "Skip the confirmation prompt for missing app roots. Never approves orphaned data roots or private runtime storage.",
      ),
    },
  },
  {
    id: "apps:create",
    namespace: "apps",
    summary: "Create project files from a bundled, local, or files-only Git template.",
    bootstrap: "plugins",
    topLevelAlias: true,
    aliases: ["create"],
    onlineAcquisition: true,
    strict: false,
    tail: "none",
    embeddingExempt: {
      reason: "Template creation owns interactive prompting and writes to a local destination.",
      remediation: "Run `lando create` through the native CLI.",
    },
    args: {
      template: templateArg(),
      destination: templateDestinationArg(),
    },
    flags: {
      describe: Flags.boolean({
        description: "Show the template's questions, steps, and required approval without planning files.",
      }),
      "dry-run": Flags.boolean({ description: "Plan the output files without writing them." }),
      ...TEMPLATE_FLAGS,
      yes: yesFlag(
        "Use default answers and approve a Git template for this run only (not enough with --add).",
      ),
      approve: Flags.string({
        description:
          "Apply the exact plan produced by --dry-run or templates:validate, identified by its approval.planDigest. Conflicts with --trust, --describe, and --dry-run.",
      }),
      trust: Flags.boolean({
        description:
          "Approve a Git template without selecting defaults; trusts this source revision for new projects at any destination, or this run only with --add.",
      }),
    },
  },
  {
    id: "apps:init",
    namespace: "apps",
    summary: "Generate a new Lando app.",
    bootstrap: "minimal",
    topLevelAlias: true,
    aliases: ["init"],
    onlineAcquisition: true,
    helpGroup: "common",
    embeddingExempt: {
      reason:
        "App initialization owns host filesystem creation and interactive recipe acquisition outside an existing runtime.",
      remediation: "Run `lando init` through the native CLI.",
    },
    args: {
      destination: Args.string({ description: "Output directory.", required: false, ignoreStdin: true }),
    },
    flags: {
      name: Flags.string({ description: "App name (slugified for the project id)." }),
      source: Flags.string({ description: "Remote recipe source (git, tarball, npm, registry)." }),
      url: Flags.string({
        description:
          "Remote recipe source URL (for --source=git/tarball); git accepts @ref (tag, branch, or full commit SHA).",
      }),
      id: Flags.string({ description: "Recipe id for --source=registry." }),
      "registry-url": Flags.string({
        description:
          "Override the registry base URL for --source=registry or --source=npm, including npm recipe parents.",
      }),
      package: Flags.string({ description: "npm package spec <name>[@version] (for --source=npm)." }),
      path: Flags.string({ description: "Subdirectory within a remote recipe source." }),
      checksum: Flags.string({
        description: "Expected SHA-256 of a --source=tarball archive (64 hex chars).",
      }),
      recipe: Flags.string({
        description:
          "Bundled recipe id or local directory (e.g. ./my-recipe). Non-interactive default: empty.",
      }),
      "agent-skills": Flags.boolean({
        description: "Install the Lando agent skill pack into the new app (off by default).",
        default: false,
      }),
      trust: Flags.boolean({ description: "Allow a local recipe.ts and its imports to run on the host." }),
      yes: yesFlag("Accept every prompt's default without asking."),
      "no-interactive": Flags.boolean({
        aliases: ["non-interactive"],
        description:
          "Disable interactive prompting. Missing required answers fail with RecipeMissingAnswerError.",
        default: false,
      }),
      answer: Flags.string({ description: "Recipe answer in key=value form (repeatable).", multiple: true }),
      option: Flags.string({ description: "Recipe option in key=value form (repeatable).", multiple: true }),
      answers: Flags.string({ description: "Path to a JSON answers file." }),
      interactive: Flags.boolean({
        description: "Force interactive prompting even when stdin or stderr is not a terminal.",
        default: false,
      }),
    },
  },
  {
    id: "apps:list",
    namespace: "apps",
    summary: "List Lando apps applied across discovered providers on this host.",
    bootstrap: "minimal",
    topLevelAlias: true,
    aliases: ["list"],
    mcpAllowed: true,
    helpGroup: "common",
    rendersTable: true,
    flags: {
      path: Flags.string({
        description:
          "Match existing paths and apps beneath them; bare words and nonexistent paths match root substrings.",
      }),
      status: Flags.string({
        description: "Filter apps by runtime status (repeatable).",
        options: ["active", "stopped", "unknown"],
        multiple: true,
      }),
      prune: Flags.boolean({
        description: "Remove stale inventory only after provider absence is confirmed.",
      }),
      "include-scratch": Flags.boolean({ description: "Include running scratch apps in the inventory." }),
      all: Flags.boolean({ description: "Include scratch apps along with every discovered user app." }),
    },
  },
  {
    id: "apps:workspace:budget",
    namespace: "apps",
    summary: "Show or change how much CPU and memory the workspaces on this computer may reserve.",
    bootstrap: "minimal",
    appIndependent: true,
    topLevelAlias: true,
    examples: ["lando workspace:budget", "lando workspace:budget --cpus 6 --memory 16GiB"],
    flags: {
      cpus: Flags.string({
        description: "CPUs that all workspaces may reserve together, such as 6 or 1.5.",
      }),
      memory: Flags.string({
        description: "Memory that all workspaces may reserve together, such as 512MiB or 16GiB.",
      }),
      reset: Flags.boolean({
        description: "Go back to the default: every CPU and half the memory of this computer.",
      }),
    },
  },
  {
    id: "apps:workspace:list",
    namespace: "apps",
    summary: "List this project's workspaces and whether each one is running.",
    bootstrap: "minimal",
    appIndependent: true,
    topLevelAlias: true,
    rendersTable: true,
    flags: {},
  },
  {
    id: "apps:workspace:create",
    namespace: "apps",
    summary: "Create a workspace on a new branch, in its own folder beside the project, and start its app.",
    bootstrap: "app",
    appIndependent: true,
    topLevelAlias: true,
    examples: [
      "lando workspace:create fix-cart",
      "lando workspace:create fix-cart --ref main",
      "lando workspace:create fix-cart --cpus 2 --memory 2GiB",
    ],
    args: {
      name: Args.string({
        description:
          "Name for the workspace and its new branch, in lowercase letters, digits, and hyphens. Required unless --request is given.",
        required: false,
      }),
    },
    flags: {
      ref: Flags.string({
        description:
          "Commit, branch, or tag to start from (default: your current commit, if you have no uncommitted changes).",
      }),
      cpus: Flags.string({
        description:
          "Limit each container to this many CPUs, such as 1.5, and reserve them from the workspace budget. Without it, containers get no new limit and Lando reserves up to 2.",
      }),
      memory: Flags.string({
        description:
          "Limit each container to this much memory, such as 512MiB or 4GiB, and reserve it from the workspace budget. Without it, containers get no new limit and Lando reserves up to 4GiB.",
      }),
      ttl: Flags.string({
        description: WORKSPACE_TTL,
      }),
      wait: Flags.string({
        description: WORKSPACE_WAIT,
      }),
      "dry-run": Flags.boolean({
        description: "Check whether the workspace fits on this computer, without creating it.",
        default: false,
      }),
      request: Flags.string({ description: "Continue an interrupted create by its request ID." }),
    },
  },
  {
    id: "apps:workspace:export",
    embeddingExempt: {
      reason: "Workspace export publishes a patch to a local file chosen by the caller.",
      remediation: "Run workspace export directly from the project folder using the native CLI.",
    },
    namespace: "apps",
    summary: "Save a stopped workspace's changes to tracked files as a patch. Linux only.",
    bootstrap: "minimal",
    appIndependent: true,
    topLevelAlias: true,
    examples: ["lando workspace:export fix-cart --output ~/fix-cart.patch"],
    args: {
      workspace: Args.string({
        description: "Workspace name or ID.",
        required: true,
      }),
    },
    flags: {
      output: Flags.string({
        description: "New patch file, in a folder of yours that other users can't write to.",
        required: true,
      }),
      "max-size": Flags.string({
        description: "Largest patch to save, in whole MiB (default 8MiB, max 32MiB).",
      }),
    },
  },
  {
    id: "apps:workspace:fetch",
    namespace: "apps",
    summary: "Bring a workspace's commits into this project without changing its branches or files.",
    bootstrap: "minimal",
    appIndependent: true,
    topLevelAlias: true,
    examples: ["lando workspace:fetch fix-cart"],
    args: {
      workspace: Args.string({
        description: "Workspace name or ID.",
        required: true,
      }),
    },
    flags: {},
  },
  {
    id: "apps:workspace:remove",
    destructive: "when-needed",
    namespace: "apps",
    summary:
      "Bring a workspace's commits into this project, then delete its folder and its app's data. Runs no Landofile events.",
    bootstrap: "app",
    appIndependent: true,
    topLevelAlias: true,
    examples: ["lando workspace:remove fix-cart"],
    args: {
      workspace: Args.string({
        description: "Workspace name or ID. Required unless --request is given.",
        required: false,
      }),
    },
    flags: {
      "include-ignored": Flags.boolean({
        description: "Also delete files that Git ignores, such as installed packages.",
        default: false,
      }),
      request: Flags.string({ description: "Continue an interrupted removal by its request ID." }),
      yes: yesFlag("Skip the confirmation prompt. Ignored files also need --include-ignored."),
    },
  },
  {
    id: "apps:workspace:start",
    namespace: "apps",
    summary: "Start a workspace, or finish a create or start that was interrupted.",
    bootstrap: "app",
    appIndependent: true,
    topLevelAlias: true,
    examples: ["lando workspace:start fix-cart", "lando workspace:start fix-cart --ttl 2h"],
    args: {
      workspace: Args.string({
        description: "Workspace name or ID. Required unless --request is given.",
        required: false,
      }),
    },
    flags: {
      ttl: Flags.string({
        description: WORKSPACE_TTL,
      }),
      wait: Flags.string({
        description: WORKSPACE_WAIT,
      }),
      request: Flags.string({ description: "Continue an interrupted start by its request ID." }),
    },
  },
  {
    id: "apps:workspace:status",
    namespace: "apps",
    summary: "Show a workspace's state, folder, URLs, and limits, and how to finish what was interrupted.",
    bootstrap: "provider",
    appIndependent: true,
    topLevelAlias: true,
    examples: ["lando workspace:status fix-cart"],
    args: {
      workspace: Args.string({
        description: "Workspace name or ID.",
        required: true,
      }),
    },
    flags: {
      request: Flags.string({ description: "Show this request instead of the latest unfinished one." }),
    },
  },
  {
    id: "apps:workspace:stop",
    namespace: "apps",
    summary: "Stop a workspace's app. Its folder, commits, and data stay.",
    bootstrap: "app",
    appIndependent: true,
    topLevelAlias: true,
    examples: ["lando workspace:stop fix-cart"],
    args: {
      workspace: Args.string({
        description: "Workspace name or ID. Required unless --request is given.",
        required: false,
      }),
    },
    flags: {
      request: Flags.string({ description: "Continue an interrupted stop by its request ID." }),
    },
  },
  {
    id: "apps:poweroff",
    destructive: "when-needed",
    namespace: "apps",
    summary: "Stop every Lando-managed service across apps.",
    bootstrap: "scratch",
    topLevelAlias: true,
    aliases: ["poweroff"],
    flags: {
      "keep-global": Flags.boolean({ description: "Do not stop the global app.", default: false }),
      "keep-scratch": Flags.boolean({ description: "Do not stop scratch apps.", default: false }),
      yes: yesFlag("Skip the confirmation prompt for deleting scratch apps."),
    },
  },
  {
    id: "apps:scratch:destroy",
    destructive: "mcp-only",
    namespace: "apps",
    summary: "Destroy a scratch Lando app.",
    bootstrap: "scratch",
    topLevelAlias: "scratch:destroy",
    aliases: ["scratch:destroy"],
    args: {
      id: Args.string({ description: "Scratch app id or the --name it was started with.", required: true }),
    },
    flags: {
      yes: nonPromptingYesFlag,
      "keep-volumes": Flags.boolean({ description: "Keep scratch volumes for inspection.", default: false }),
    },
  },
  {
    id: "apps:scratch:gc",
    destructive: "mcp-only",
    namespace: "apps",
    summary: "Inspect scratch Lando app orphans.",
    bootstrap: "scratch",
    topLevelAlias: "scratch:gc",
    aliases: ["scratch:gc"],
    flags: {
      yes: nonPromptingYesFlag,
      prune: Flags.boolean({
        description: "Reap orphaned scratch resources after reporting them.",
        default: false,
      }),
    },
  },
  {
    id: "apps:scratch:info",
    namespace: "apps",
    summary: "Show information for a scratch Lando app.",
    bootstrap: "scratch",
    topLevelAlias: "scratch:info",
    aliases: ["scratch:info"],
    args: {
      id: Args.string({ description: "Scratch app id or the --name it was started with.", required: false }),
    },
  },
  {
    id: "apps:scratch:list",
    namespace: "apps",
    summary: "List scratch Lando apps.",
    bootstrap: "scratch",
    topLevelAlias: "scratch:list",
    aliases: ["scratch:list"],
    mcpAllowed: true,
    rendersTable: true,
  },
  {
    id: "apps:scratch:logs",
    namespace: "apps",
    summary: "Show logs for a scratch Lando app.",
    bootstrap: "scratch",
    topLevelAlias: "scratch:logs",
    aliases: ["scratch:logs"],
    rendersNdjson: true,
    args: {
      id: Args.string({ description: "Scratch app id or the --name it was started with.", required: false }),
    },
    flags: {
      service: Flags.string({
        char: "s",
        description: "Filter logs to a specific scratch service (repeatable).",
        multiple: true,
      }),
      follow: Flags.boolean({ char: "f", description: "Stream new log lines until interrupted." }),
      timestamps: Flags.boolean({ char: "t", description: "Show each line's timestamp in text output." }),
      tail: Flags.integer({ description: "Show last N lines per service." }),
      since: Flags.string({
        description: "Only show logs since a duration (e.g. 30s, 15m, 2h) or an RFC3339 timestamp.",
      }),
    },
  },
  {
    id: "apps:scratch:run",
    namespace: "apps",
    summary: "Run a one-off command in a disposable scratch app.",
    bootstrap: "scratch",
    topLevelAlias: ["scratch:run", "run"],
    aliases: ["scratch:run", "run"],
    strict: false,
    rendersNdjson: true,
    args: {
      command: Args.string({ multiple: true, description: "Command argv after `--`." }),
    },
    flags: {
      from: Flags.string({
        description: "Bundled recipe id or local directory (e.g. ./my-recipe). Defaults to toolbox.",
      }),
      service: Flags.string({
        description: "Service to run the command in (default: the app's primary service).",
      }),
      "no-mount": Flags.boolean({
        description: "Do not mount the current working directory into the scratch app.",
        default: false,
      }),
      answer: Flags.string({ description: "Recipe answer in key=value form (repeatable).", multiple: true }),
      trust: Flags.boolean({ description: "Allow a local recipe.ts and its imports to run on the host." }),
      keep: Flags.boolean({
        description: "Keep the scratch app after the command exits and print its id.",
        default: false,
      }),
    },
  },
  {
    id: "apps:scratch:start",
    namespace: "apps",
    summary: "Start a scratch Lando app.",
    bootstrap: "scratch",
    topLevelAlias: ["scratch:start", "scratch"],
    aliases: ["scratch:start", "scratch"],
    examples: ["lando scratch --fork --isolate=cwd", "lando scratch --fork --mount-cwd=/workspace"],
    flags: {
      fork: Flags.boolean({ description: "Fork an existing app.", default: false }),
      from: Flags.string({ description: "Bundled recipe id or local directory (e.g. ./my-recipe)." }),
      source: Flags.string({
        helpValue: "path",
        description:
          "Directory to discover the app to fork from. Requires --fork; defaults to the current directory.",
      }),
      detach: Flags.boolean({ description: "Return after acquiring the scratch app.", default: false }),
      name: Flags.string({ description: "Base name for the generated scratch id." }),
      answer: Flags.string({ description: "Recipe answer in key=value form (repeatable).", multiple: true }),
      option: Flags.string({
        description: "Alias for --answer in key=value form (repeatable).",
        multiple: true,
      }),
      answers: Flags.string({ description: "Path to a JSON answers file." }),
      yes: yesFlag("Accept every recipe prompt's default without asking."),
      trust: Flags.boolean({ description: "Allow a local recipe.ts and its imports to run on the host." }),
      interactive: Flags.boolean({
        description: "Force interactive prompting even when stdin or stderr is not a terminal.",
        default: false,
      }),
      "no-interactive": Flags.boolean({
        aliases: ["non-interactive"],
        description: "Never prompt; recipe prompts must be satisfied by defaults or --answer.",
        default: false,
      }),
      isolate: Flags.string({
        options: ["full", "baked", "cwd"],
        description:
          "Scratch isolation mode. Defaults to full for forks and baked for recipes. Use cwd to share app-relative mounts from your working directory; writes can change host files.",
      }),
      "mount-cwd": Flags.string({
        helpValue: "container-path",
        attachedValue: {
          remediation:
            "Use --isolate=cwd to share app-relative mounts, or --mount-cwd=<path> to add one bind.",
        },
        description:
          "Add one writable bind of your working directory in the app's primary service, without changing isolation.",
      }),
      "share-global-storage": Flags.boolean({
        default: false,
        description: "Join the shared cross-app network and expose the global app's storage scope.",
      }),
      exclude: Flags.string({
        description:
          "Add a path pattern to the .lando/fork-ignore and built-in exclusions for a fully isolated fork (repeatable; up to 128 patterns, 512 UTF-8 bytes each).",
        allowEmpty: true,
        multiple: true,
      }),
      "keep-on-failure": Flags.boolean({
        default: false,
        description: "Keep the scratch root and registry entry when startup fails.",
      }),
      "no-local-overrides": Flags.boolean({
        default: false,
        description: "Ignore local and user Landofile layers when forking an app.",
      }),
      "no-hostname-suffix": Flags.boolean({
        default: false,
        description: "Keep every planned route hostname unchanged.",
      }),
      hostname: Flags.string({
        description: "Keep this exact planned route hostname unchanged (repeatable).",
        multiple: true,
      }),
    },
  },
  {
    id: "apps:scratch:stop",
    destructive: "mcp-only",
    namespace: "apps",
    summary: "Stop and destroy a scratch Lando app.",
    description:
      "A scratch app cannot be restarted, so stopping one destroys it the way `scratch:destroy` does: its containers, volumes, and snapshots are removed. Use `scratch:destroy --keep-volumes` to keep its volumes for inspection.",
    bootstrap: "scratch",
    topLevelAlias: "scratch:stop",
    aliases: ["scratch:stop"],
    args: {
      id: Args.string({ description: "Scratch app id or the --name it was started with.", required: true }),
    },
    flags: {
      yes: nonPromptingYesFlag,
    },
  },
  {
    id: "meta:bun",
    namespace: "meta",
    summary: "Proxy to the embedded Bun CLI using the current executable.",
    description: "Proxy to the embedded Bun CLI using the current executable.",
    bootstrap: "minimal",
    topLevelAlias: true,
    strict: false,
    tail: "all",
  },
  {
    id: "meta:completion",
    namespace: "meta",
    summary: "Print the tab completion script for your shell.",
    description:
      "Print the tab completion script for a shell. `lando setup` and `lando shellenv` already turn completion on; use this to install the script yourself.",
    bootstrap: "none",
    topLevelAlias: true,
    skipBootstrapPromotion: true,
    appIndependent: true,
    examples: ["lando completion zsh > ~/.zfunc/_lando", "lando completion fish | source"],
    args: {
      shell: Args.string({
        options: [...COMPLETION_SHELL_ARGUMENTS],
        description: "Shell to print the script for. Defaults to your $SHELL, or PowerShell on Windows.",
      }),
    },
  },
  {
    id: "meta:config",
    inUseLock: "shared",
    namespace: "meta",
    summary: "Read or write the global Lando config.",
    description: "Read or write the global Lando config.",
    bootstrap: "none",
    topLevelAlias: "config",
    rendersTable: true,
    skipBootstrapPromotion: true,
    ...configUmbrella(CONFIG_VERB_INPUTS["meta:config"]),
  },
  {
    id: "meta:doctor",
    inUseLock: "shared",
    namespace: "meta",
    summary: "Run diagnostics for app config, host/provider setup, and plugin-contributed checks.",
    description: "Run diagnostics for app config, host/provider setup, and plugin-contributed checks.",
    bootstrap: "none",
    topLevelAlias: true,
    mcpAllowed: true,
    helpGroup: "common",
    rendersNdjson: true,
    skipBootstrapPromotion: true,
    flags: {
      status: Flags.string({
        description: "Include checks with this status (repeatable).",
        options: ["pass", "warn", "fail"],
        multiple: true,
      }),
      limit: Flags.integer({ description: "Return at most this many checks (1 to 1000).", min: 1 }),
      after: Flags.string({ description: "Return checks strictly after this check id; requires --limit." }),
      section: Flags.string({
        description: "Run only the selected diagnostic sections (repeatable); always report global config.",
        options: [
          "global-config",
          "provider",
          "app-listeners",
          "database-credentials",
          "unused-volumes",
          "certificate-authority",
          "network-trust",
          "subsystems",
          "global-app",
          "mcp",
          "accelerated-starts",
          "lando-roots",
          "state-compatibility",
          "template-consents",
          "missing-app-roots",
          "orphaned-volume-snapshots",
          "legacy-snapshot-catalogs",
          "filesystem-watch",
          "debugger-host",
          "app-version-constraints",
          "deprecations",
          "app-config",
        ],
        multiple: true,
      }),
      provider: Flags.string({
        description:
          "Report what would be selected if `--provider=…` were used (e.g. lando, docker, podman).",
      }),
      fix: Flags.boolean({
        description: "Re-run the setup step of each degraded subsystem whose recovery is safe to automate.",
        default: false,
      }),
      app: Flags.boolean({
        description: "Also lint the current app's Landofile and check its running services' listeners.",
        default: false,
      }),
      deprecations: Flags.boolean({
        description: "Also report deprecated surfaces used by the current app and loaded plugins.",
        default: false,
      }),
      all: Flags.boolean({
        description: "List every check, including passing ones, instead of only degraded checks.",
        default: false,
      }),
    },
  },
  {
    id: "meta:events:follow",
    inUseLock: "skip",
    namespace: "meta",
    summary: "Follow the lifecycle event trace stream for diagnostics and e2e tests.",
    description: "Follow the lifecycle event trace stream for diagnostics and e2e tests.",
    bootstrap: "minimal",
    topLevelAlias: "events",
    unavailable: {
      summary: "Lifecycle-event streaming through `meta:events:follow` is not available.",
      remediation:
        "`meta:events:follow` is not available. Use `--renderer=json` on a specific command to observe its event stream.",
    },
  },
  {
    id: "meta:global:config",
    namespace: "meta",
    summary: "Read or write the host-level global Lando app Landofile stack.",
    description: "Read or write the host-level global Lando app Landofile stack.",
    bootstrap: "plugins",
    topLevelAlias: "global:config",
    rendersTable: true,
    ...configUmbrella(CONFIG_VERB_INPUTS["meta:global:config"]),
  },
  {
    id: "meta:global:config:describe",
    namespace: "meta",
    summary: "Describe accepted values for a global Landofile key.",
    bootstrap: "none",
    topLevelAlias: "global:config:describe",
    rendersTable: true,
    skipBootstrapPromotion: true,
    ...configVerbs.describe,
  },
  {
    id: "meta:global:config:edit",
    namespace: "meta",
    summary: "Edit the global app's Landofile in $EDITOR.",
    description: "Edit the global app's Landofile in $EDITOR.",
    bootstrap: "plugins",
    topLevelAlias: "global:config:edit",
    ...configVerbs.edit,
  },
  {
    id: "meta:global:config:set",
    namespace: "meta",
    summary: "Set a value in the global app's Landofile.",
    description: "Set a value in the global app's Landofile.",
    bootstrap: "plugins",
    topLevelAlias: "global:config:set",
    ...configVerbs.set,
  },
  {
    id: "meta:global:config:unset",
    namespace: "meta",
    summary: "Remove a key from the global app's Landofile.",
    description: "Remove a key from the global app's Landofile.",
    bootstrap: "plugins",
    topLevelAlias: "global:config:unset",
    ...configVerbs.unset,
  },
  {
    id: "meta:global:config:validate",
    namespace: "meta",
    summary: "Validate the global app's Landofile against the schema.",
    description: "Validate the global app's Landofile against the schema.",
    bootstrap: "plugins",
    topLevelAlias: "global:config:validate",
    ...configVerbs.validate,
  },
  {
    id: "meta:global:destroy",
    destructive: "always",
    namespace: "meta",
    summary: "Destroy the host-level global Lando app provider resources.",
    description: "Destroy the host-level global Lando app provider resources.",
    bootstrap: "global",
    topLevelAlias: "global:destroy",
    flags: {
      provider: Flags.string({ description: "Destroy the global app only on this provider." }),
      yes: yesFlag("Skip the confirmation prompt."),
      volumes: Flags.boolean({
        description:
          "Also remove global service- and app-scoped data volumes; built images are released for reuse.",
        default: false,
      }),
      purge: Flags.boolean({
        description: "Also remove global service- and app-scoped data volumes and built images.",
        default: false,
      }),
    },
  },
  {
    id: "meta:global:disable",
    destructive: { acknowledgeWith: "allow-disruption" },
    namespace: "meta",
    summary: "Disable selected global contributions or a plugin's current and future contributions.",
    description:
      "Choose exact contribution ids or plugin packages, or --all. Saved policy is separate from starting services and deleting data.",
    bootstrap: "global",
    topLevelAlias: "global:disable",
    args: {
      selector: Args.string({
        description: "Contribution id or plugin package; repeat for related contributions.",
        multiple: true,
      }),
    },
    flags: {
      all: Flags.boolean({
        description: "Disable every known plugin's current and future global contributions.",
        default: false,
      }),
      "dry-run": Flags.boolean({
        description:
          "Preview policy, dependencies, routes, and unresolved evidence without changing anything.",
        default: false,
      }),
      "allow-disruption": Flags.boolean({
        description:
          "Acknowledge disruption to running apps or unknown consumer evidence. Volumes and resource ownership safeguards are preserved.",
        default: false,
      }),
    },
  },
  {
    id: "meta:global:enable",
    namespace: "meta",
    summary: "Enable selected global contributions or a plugin's current and future contributions.",
    description:
      "Choose exact contribution ids or plugin packages, or --all. Saved policy is separate from starting services and deleting data.",
    bootstrap: "global",
    topLevelAlias: "global:enable",
    args: {
      selector: Args.string({
        description: "Contribution id or plugin package; repeat for related contributions.",
        multiple: true,
      }),
    },
    flags: {
      all: Flags.boolean({
        description: "Enable every known plugin's current and future global contributions.",
        default: false,
      }),
      "dry-run": Flags.boolean({
        description:
          "Preview policy, dependencies, routes, and unresolved evidence without changing anything.",
        default: false,
      }),
    },
  },
  {
    id: "meta:global:info",
    namespace: "meta",
    summary: "Print runtime information for the host-level global Lando app.",
    description: "Print runtime information for the host-level global Lando app.",
    bootstrap: "global",
    topLevelAlias: "global:info",
    rendersTable: true,
    flags: {
      service: Flags.string({
        char: "s",
        description: "Filter to a specific global service (repeatable).",
        multiple: true,
      }),
    },
  },
  {
    id: "meta:global:list",
    namespace: "meta",
    summary:
      "List every contributed global service, its source plugin, enabled state, and per-service commands.",
    description:
      "List every contributed global service, its source plugin, enabled state, and per-service commands.",
    bootstrap: "plugins",
    topLevelAlias: "global:list",
    rendersTable: true,
  },
  {
    id: "meta:global:logs",
    namespace: "meta",
    summary: "Stream logs from the host-level global Lando app.",
    description: "Stream logs from the host-level global Lando app.",
    bootstrap: "global",
    topLevelAlias: "global:logs",
    rendersNdjson: true,
    flags: {
      service: Flags.string({
        char: "s",
        description: "Filter logs to a specific global service (repeatable).",
        multiple: true,
      }),
      follow: Flags.boolean({ char: "f", description: "Stream new log lines until interrupted." }),
      timestamps: Flags.boolean({ char: "t", description: "Show each line's timestamp in text output." }),
      tail: Flags.integer({ description: "Show last N lines per service." }),
      since: Flags.string({
        description: "Only show logs since a duration (e.g. 30s, 15m, 2h) or an RFC3339 timestamp.",
      }),
    },
  },
  {
    id: "meta:global:rebuild",
    destructive: "when-needed",
    namespace: "meta",
    summary: "Rebuild the host-level global Lando app.",
    description: "Rebuild the host-level global Lando app.",
    bootstrap: "global",
    topLevelAlias: "global:rebuild",
    flags: {
      yes: yesFlag("Skip the confirmation prompt."),
    },
  },
  {
    id: "meta:global:reconcile",
    destructive: { acknowledgeWith: "allow-disruption" },
    namespace: "meta",
    summary: "Reconcile saved global policy and retry pending cleanup without starting services.",
    description:
      "Preserve saved choices, regenerate eligible configuration, and retry ownership-verified cleanup for disabled contributions. Named volumes are retained.",
    bootstrap: "global",
    topLevelAlias: "global:reconcile",
    flags: {
      "dry-run": Flags.boolean({
        description: "Preview reconciliation without changing files or resources.",
        default: false,
      }),
      "allow-disruption": Flags.boolean({
        description: "Acknowledge consumer disruption for this cleanup retry. This permission is not saved.",
        default: false,
      }),
    },
  },
  {
    id: "meta:global:restart",
    namespace: "meta",
    summary: "Restart the host-level global Lando app (stop + start).",
    description: "Restart the host-level global Lando app (stop + start).",
    bootstrap: "global",
    topLevelAlias: "global:restart",
  },
  {
    id: "meta:global:start",
    namespace: "meta",
    summary: "Start the host-level global Lando app.",
    description: "Start the host-level global Lando app.",
    bootstrap: "global",
    topLevelAlias: "global:start",
    usage: "[--service SERVICE]",
    flags: {
      service: Flags.string({
        char: "s",
        description: "Start and inspect a specific global service (repeatable).",
        multiple: true,
      }),
    },
  },
  {
    id: "meta:global:status",
    namespace: "meta",
    summary: "Show runtime status for the host-level global Lando app.",
    description: "Show runtime status for the host-level global Lando app.",
    bootstrap: "global",
    topLevelAlias: "global:status",
    usage: "[--service SERVICE]",
    rendersTable: true,
    flags: {
      service: Flags.string({
        char: "s",
        description: "Filter to a specific global service (repeatable).",
        multiple: true,
      }),
    },
  },
  {
    id: "meta:global:stop",
    namespace: "meta",
    summary: "Stop the host-level global Lando app.",
    description: "Stop the host-level global Lando app.",
    bootstrap: "global",
    topLevelAlias: "global:stop",
    usage: "[--service SERVICE]",
    flags: {
      service: Flags.string({
        char: "s",
        description: "Stop a specific global service (repeatable).",
        multiple: true,
      }),
    },
  },
  {
    id: "meta:mcp",
    inUseLock: "skip",
    namespace: "meta",
    summary: "Serve the Model Context Protocol over stdio, or --list the effective tool catalog.",
    bootstrap: "plugins",
    topLevelAlias: true,
    protocolStdout: true,
    flags: {
      allow: Flags.string({
        description: "Allow a command id as an MCP tool; repeat to allow multiple commands.",
        multiple: true,
      }),
      deny: Flags.string({
        description:
          "Deny a command id from the effective MCP tool catalog; repeat to deny multiple commands.",
        multiple: true,
      }),
      tooling: Flags.boolean({ description: "Include tooling-task MCP tools in the effective catalog." }),
      list: Flags.boolean({
        description: "Print the effective MCP tool catalog instead of serving stdio MCP.",
      }),
    },
  },
  {
    id: "meta:plugin:add",
    namespace: "meta",
    summary: "Install a plugin from npm or Git after validating its manifest.",
    bootstrap: "minimal",
    topLevelAlias: ["plugin:add", "plugin:install"],
    onlineAcquisition: true,
    args: {
      spec: Args.string({
        description: "npm name[@version], [github:]owner/repo[/subdir][@ref], or Git URL[@ref][#subdir].",
        required: false,
      }),
    },
    flags: {
      trust: Flags.boolean({
        description: "Allow host code for this install. For npm only, also save that trust by package name.",
        default: false,
      }),
    },
  },
  {
    id: "meta:plugin:build",
    namespace: "meta",
    summary: "Build the current plugin source (authoring command).",
    bootstrap: "minimal",
    topLevelAlias: false,
  },
  {
    id: "meta:plugin:link",
    namespace: "meta",
    summary: "Symlink the current plugin into the user-global plugin store (authoring command).",
    bootstrap: "minimal",
    topLevelAlias: false,
    args: {
      path: Args.string({
        description: "Plugin authoring directory to link (defaults to cwd).",
        required: false,
      }),
    },
  },
  {
    id: "meta:plugin:publish",
    namespace: "meta",
    summary: "Publish the current plugin (authoring command).",
    bootstrap: "minimal",
    topLevelAlias: false,
    flags: {
      tag: Flags.string({ description: "Publish dist-tag (default: latest)." }),
      registry: Flags.string({ description: "Registry URL override." }),
      "dry-run": Flags.boolean({
        description: "Validate and list package contents without publishing.",
        default: false,
      }),
      "no-test": Flags.boolean({ description: "Skip retesting before publish.", default: false }),
      "no-interactive": Flags.boolean({ description: "Never prompt for credentials.", default: false }),
    },
  },
  {
    id: "meta:plugin:remove",
    destructive: "when-needed",
    namespace: "meta",
    summary: "Remove an installed Lando plugin.",
    bootstrap: "minimal",
    topLevelAlias: true,
    args: {
      name: Args.string({ description: "Plugin name.", required: false }),
    },
    flags: {
      "revoke-trust": Flags.boolean({
        description: "Also revoke any saved trust grant for this plugin.",
        default: false,
      }),
      yes: yesFlag("Skip the confirmation prompt."),
    },
  },
  {
    id: "meta:plugin:test",
    namespace: "meta",
    summary: "Run the current plugin's Bun test suite (authoring command).",
    bootstrap: "minimal",
    topLevelAlias: false,
    strict: false,
  },
  {
    id: "meta:plugin:trust",
    namespace: "meta",
    summary: "Manage trusted npm plugins and authoring roots.",
    bootstrap: "minimal",
    topLevelAlias: true,
    args: {
      action: Args.string({ description: "Plugin name, list, or revoke.", required: true }),
      name: Args.string({ description: "Plugin name to revoke.", required: false }),
    },
  },
  {
    id: "meta:plugin:trust-authoring-root",
    namespace: "meta",
    summary: "Authorize an absolute path as a plugin authoring root.",
    bootstrap: "minimal",
    args: {
      path: Args.string({
        description: "Absolute path to mark as a trusted authoring root.",
        required: true,
      }),
    },
  },
  {
    id: "meta:plugin:unlink",
    destructive: "mcp-only",
    namespace: "meta",
    summary: "Remove a previously linked plugin (authoring command).",
    bootstrap: "minimal",
    topLevelAlias: false,
    flags: {
      yes: nonPromptingYesFlag,
    },
    args: {
      name: Args.string({ description: "Plugin name.", required: true }),
    },
  },
  {
    id: "meta:recipes:describe",
    namespace: "meta",
    summary: "Print a recipe's prompts and metadata.",
    bootstrap: "minimal",
    topLevelAlias: "recipes:describe",
    aliases: ["recipes:describe"],
    mcpAllowed: true,
    onlineAcquisition: true,
    args: {
      ref: Args.string({ description: "Recipe ref: a bundled recipe id or a local path.", required: true }),
    },
    flags: {
      trust: Flags.boolean({ description: "Allow a local recipe.ts and its imports to run on the host." }),
      "no-interactive": Flags.boolean({
        aliases: ["non-interactive"],
        description: "Never ask before evaluating a local recipe.ts; without --trust, it is refused.",
        default: false,
      }),
    },
  },
  {
    id: "meta:templates:list",
    namespace: "meta",
    summary: "List bundled and reviewed templates.",
    flags: { "index-url": indexUrlFlag() },
    bootstrap: "plugins",
    topLevelAlias: ["templates", "templates:list"],
    aliases: ["templates", "templates:list"],
    mcpAllowed: true,
  },
  {
    id: "meta:templates:describe",
    namespace: "meta",
    summary: "Describe a bundled, local, or Git template: its questions, steps, and required approval.",
    flags: { "index-url": indexUrlFlag() },
    bootstrap: "plugins",
    topLevelAlias: true,
    aliases: ["templates:describe"],
    args: { template: templateArg() },
  },
  {
    id: "meta:templates:trust",
    namespace: "meta",
    summary: "List or revoke saved template source approvals.",
    bootstrap: "minimal",
    topLevelAlias: true,
    aliases: ["templates:trust"],
    embeddingExempt: {
      reason: "Saved template approvals are managed only through the native CLI.",
      remediation: "Run `lando templates:trust` from the CLI.",
    },
    args: {
      action: Args.string({
        description: "List saved approvals (list, the default) or remove one (revoke).",
        required: false,
      }),
      receipt: Args.string({
        description: "Receipt ID or unique 8+ character hex prefix to revoke.",
        required: false,
      }),
    },
    flags: {
      revoke: Flags.string({
        description: "Revoke the saved approval matching this receipt ID or unique 8+ character hex prefix.",
      }),
      "revoke-all": Flags.boolean({
        default: false,
        description: "Revoke all saved template source approvals.",
      }),
    },
  },
  {
    id: "meta:templates:validate",
    namespace: "meta",
    summary: "Check a bundled, local, or Git template and its planned files.",
    bootstrap: "plugins",
    topLevelAlias: true,
    aliases: ["templates:validate"],
    strict: false,
    tail: "none",
    args: { template: templateArg(), destination: templateDestinationArg() },
    flags: TEMPLATE_FLAGS,
  },
  {
    id: "meta:recipes:list",
    namespace: "meta",
    summary: "List canonical recipes shipped with the binary.",
    bootstrap: "none",
    topLevelAlias: ["recipes:list", "recipes"],
    aliases: ["recipes:list", "recipes"],
    mcpAllowed: true,
    rendersTable: true,
  },
  {
    id: "meta:recipes:validate",
    namespace: "meta",
    summary: "Validate a recipe and lint generated Landofiles across answer variants.",
    bootstrap: "plugins",
    appIndependent: true,
    topLevelAlias: "recipes:validate",
    aliases: ["recipes:validate"],
    mcpAllowed: true,
    onlineAcquisition: true,
    args: {
      path: Args.string({ description: "Path to a recipe source or directory.", required: true }),
    },
    flags: {
      trust: Flags.boolean({ description: "Allow a local recipe.ts and its imports to run on the host." }),
      "no-interactive": Flags.boolean({
        aliases: ["non-interactive"],
        description: "Never ask before evaluating a local recipe.ts; without --trust, it is refused.",
        default: false,
      }),
    },
  },
  {
    id: "meta:setup",
    namespace: "meta",
    summary: "Run host setup (provider, CA, router, shell integration).",
    description: "Run provider, CA, router, and shell-integration setup.",
    bootstrap: "provider",
    topLevelAlias: true,
    onlineAcquisition: true,
    helpGroup: "common",
    embeddingExempt: {
      reason: "Host setup owns process-level installation and privilege boundaries.",
      remediation: "Run `lando setup` through the native CLI.",
    },
    flags: SETUP_COMMAND_FLAGS,
  },
  {
    id: "meta:shellenv",
    namespace: "meta",
    summary: "Print shell-profile snippets to integrate Lando into your PATH.",
    description: "Print shell-profile snippets to integrate Lando into your PATH.",
    bootstrap: "none",
    topLevelAlias: true,
    skipBootstrapPromotion: true,
    embeddingExempt: {
      reason: "Shell environment emission depends on the invoking shell transport.",
      remediation: "Run `lando shellenv` through the native CLI and evaluate its output in the target shell.",
    },
    flags: {
      shell: Flags.string({
        options: ["posix", "sh", "bash", "zsh", "ksh", "powershell", "pwsh", "fish", "csh", "tcsh"],
        description:
          "Your shell, or posix for the syntax sh, bash, zsh, and ksh share. Defaults to PowerShell on Windows and to the syntax of your $SHELL on other platforms.",
      }),
    },
  },
  {
    id: "meta:snapshots:forget",
    destructive: "when-needed",
    namespace: "meta",
    summary:
      "Forget one standalone managed snapshot record in this app without checking or deleting its image.",
    bootstrap: "minimal",
    embeddingExempt: {
      reason: "Releasing snapshot protection requires a separate native CLI invocation.",
      remediation:
        "Review the record with `lando snapshots:forget ID --store STORE --dry-run` from its app folder.",
    },
    topLevelAlias: "snapshots:forget",
    aliases: ["snapshots:forget"],
    args: { id: Args.string({ description: "Exact snapshot ID, never a label.", required: true }) },
    flags: {
      store: Flags.string({ description: "Exact snapshot store name.", required: true }),
      "dry-run": Flags.boolean({
        description: "Preview the record and image protection that would be released.",
      }),
      yes: yesFlag("Release this record's protection without prompting. The image may remain."),
    },
  },
  {
    id: "meta:snapshots:gc",
    destructive: "when-needed",
    namespace: "meta",
    summary: "Inspect orphaned native volume snapshots.",
    bootstrap: "provider",
    topLevelAlias: "snapshots:gc",
    aliases: ["snapshots:gc"],
    flags: {
      yes: yesFlag("With --prune, skip the confirmation prompt."),
      prune: Flags.boolean({
        description: "Remove orphaned snapshot images after rechecking the snapshot index.",
        default: false,
      }),
    },
  },
  {
    id: "meta:sources:gc",
    destructive: "mcp-only",
    namespace: "meta",
    summary: "Inspect unused entries in the remote source cache.",
    bootstrap: "minimal",
    topLevelAlias: "sources:gc",
    aliases: ["sources:gc"],
    flags: {
      yes: nonPromptingYesFlag,
      prune: Flags.boolean({
        description: "Remove eligible source-cache entries after rechecking reachability and leases.",
        default: false,
      }),
      "older-than": Flags.integer({
        description: "Only consider entries unused for at least this many days (default 30).",
        default: 30,
        min: 0,
      }),
    },
  },
  {
    id: "meta:uninstall",
    destructive: { acknowledgeWith: "yes" },
    namespace: "meta",
    summary: "Remove Lando-owned installed files after confirmation.",
    description: "Remove Lando-owned installed files after confirmation.",
    bootstrap: "none",
    topLevelAlias: true,
    skipBootstrapPromotion: true,
    embeddingExempt: {
      reason: "Host uninstall owns process-level removal and privilege boundaries.",
      remediation: "Run `lando uninstall` through the native CLI.",
    },
    flags: {
      "dry-run": Flags.boolean({
        description: "Print the uninstall plan without changing the system.",
        default: false,
      }),
      yes: yesFlag("Confirm destructive uninstall execution after reviewing the plan."),
      "keep-data": Flags.boolean({
        description: "Remove the managed CLI while preserving app data, the managed VM, and runtime tools.",
        default: false,
      }),
      purge: Flags.boolean({
        description:
          "Remove Lando-owned apps, the managed VM, runtime tools, and data roots after confirmation.",
        default: false,
      }),
      undo: Flags.string({
        description:
          "With --purge, also undo this recorded host change, such as provider-lando:enable-linger (repeatable; `all` for every one).",
        multiple: true,
      }),
      "forget-engine": Flags.string({
        description:
          "With --purge, record this engine as gone: drop Lando's records of its resources without removing anything there (repeatable; ids come from --dry-run).",
        multiple: true,
      }),
    },
  },
  {
    id: "meta:install",
    inUseLock: "shared",
    namespace: "meta",
    summary: "Install the running Lando binary.",
    description: "Install this Lando binary in your user bin directory or a directory you choose.",
    bootstrap: "none",
    appIndependent: true,
    skipBootstrapPromotion: true,
    embeddingExempt: {
      reason: "Installation uses the running compiled executable.",
      remediation: "Run `meta:install` from the downloaded Lando executable.",
    },
    flags: {
      dir: Flags.string({ description: "Install into this directory instead of the default." }),
      "allow-downgrade": Flags.boolean({
        description: "Allow replacing a newer installed version.",
        default: false,
      }),
    },
  },
  {
    id: "meta:update",
    namespace: "meta",
    summary: "Update Lando core and plugins.",
    description: "Update Lando core and plugins.",
    bootstrap: "plugins",
    topLevelAlias: true,
    onlineAcquisition: true,
    flags: {
      rollback: Flags.boolean({
        description: "Restore the previous installed Lando binary.",
        default: false,
      }),
      channel: Flags.string({
        description: "Release channel to resolve.",
        options: ["stable", "next", "dev"],
      }),
      only: Flags.string({
        description: "Update only core or installed npm and Git plugins.",
        options: ["core", "plugins"],
      }),
      "trust-git": Flags.string({
        description:
          "Approve one Git plugin update as host code: name@full-commit. Repeat for each reviewed commit.",
        multiple: true,
      }),
      "dry-run": Flags.boolean({
        description: "Preview the update or rollback without replacing the binary.",
        default: false,
      }),
    },
  },
  {
    id: "meta:version",
    namespace: "meta",
    summary: "Print the Lando version.",
    description: "Print the Lando version. Machine output also reports the Bun version and platform.",
    bootstrap: "none",
    topLevelAlias: true,
    aliases: ["--version", "-v"],
    mcpAllowed: true,
    hidden: false,
    skipBootstrapPromotion: true,
  },
  {
    id: "meta:x",
    namespace: "meta",
    summary: "Run a package with the embedded Bun executable (bunx-equivalent).",
    description: "Run a package with the embedded Bun executable (bunx-equivalent).",
    bootstrap: "minimal",
    topLevelAlias: true,
    strict: false,
    usage: "<PACKAGE> [-- <ARGS...>]",
    tail: "all",
    args: {
      spec: Args.string({ description: "Package spec (e.g. prettier@latest, @astrojs/cli)", required: true }),
    },
  },
] as const satisfies ReadonlyArray<BuiltInCommandMeta>;

export type BuiltInCommandId = (typeof RAW_BUILT_IN_COMMAND_META)[number]["id"];

export const BUILT_IN_COMMAND_META: ReadonlyArray<BuiltInCommandMeta> =
  Object.freeze(RAW_BUILT_IN_COMMAND_META);

export const BUILT_IN_COMMAND_META_BY_ID: Readonly<Record<string, BuiltInCommandMeta>> = Object.freeze(
  Object.fromEntries(BUILT_IN_COMMAND_META.map((meta) => [meta.id, meta])),
);

export const builtInMeta = (id: BuiltInCommandId): BuiltInCommandMeta => {
  const meta = BUILT_IN_COMMAND_META_BY_ID[id];
  if (meta === undefined) throw new TypeError(`Unknown built-in command metadata id: ${id}`);
  return meta;
};

export const BUILT_IN_COMMAND_IDS: ReadonlyArray<string> = Object.freeze(
  BUILT_IN_COMMAND_META.map((meta) => meta.id),
);

/** Each built-in top-level alias and the canonical command id it runs. */
export const BUILT_IN_COMMAND_ALIASES: ReadonlyArray<readonly [alias: string, commandId: string]> =
  Object.freeze(
    BUILT_IN_COMMAND_META.flatMap((meta) =>
      resolveTopLevelAliases(meta).map((alias) => [alias, meta.id] as const),
    ).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

/** Canonical built-in command ids permitted through the container->host runLando channel. */
export const HOST_PROXY_RUNLANDO_ALLOWLIST: ReadonlyArray<string> = Object.freeze(
  BUILT_IN_COMMAND_META.filter((meta) => meta.hostProxyAllowed === true)
    .map((meta) => meta.id)
    .sort((left, right) => left.localeCompare(right)),
);

/** Read-only MCP tool metadata that replaces the write-capable `app:config` umbrella. */
export const APP_CONFIG_MCP_META: ReadonlyArray<BuiltInCommandMeta> = Object.freeze([
  {
    id: "app:config:get",
    namespace: "app",
    summary: "Read one resolved value from the current app's Landofile.",
    bootstrap: "app",
    mcpAllowed: true,
    args: configSelector,
    flags: appConfigRead,
  },
  {
    id: "app:config:view",
    namespace: "app",
    summary: "Read the resolved config for the current app.",
    bootstrap: "app",
    mcpAllowed: true,
    flags: appConfigRead,
  },
]);

/** Read-only MCP template metadata that replaces the write-capable CLI validate flags. */
export const TEMPLATE_MCP_META = Object.freeze([
  {
    id: "meta:templates:validate",
    namespace: "meta",
    summary: "Check a bundled or Git template and its planned files.",
    bootstrap: "plugins",
    mcpAllowed: true,
    args: {
      template: Args.string({
        description:
          "Template ID from meta:templates:list, or HTTPS Git locator with optional ref and subdirectory.",
        required: true,
        ignoreStdin: true,
      }),
      destination: Args.string({
        description: "Relative destination directory inside the MCP session directory.",
        required: true,
        ignoreStdin: true,
      }),
    },
    flags: {
      name: { type: "string", description: "Name the project instance." },
      answers: {
        type: "record",
        description:
          "Typed answers by question address; values are strings, numbers, booleans, or arrays of those.",
      },
    },
  },
] as const);
