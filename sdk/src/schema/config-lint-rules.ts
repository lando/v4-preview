import { Record, Schema } from "effect";

// ============================================================================
// Registered config diagnostic metadata
// ============================================================================

export const ConfigLintSeverity = Schema.Literals(["error", "warning", "info"]);

export const ConfigLintRuleDescriptor = Schema.Struct({
  stages: Schema.NonEmptyArray(
    Schema.Literals([
      "fragment",
      "load",
      "effective",
      "resolve",
      "planning",
      "global-config",
      "discovery",
      "script",
    ]),
  ).annotate({ description: "Validation stages that can report this rule." }),
  severities: Schema.NonEmptyArray(ConfigLintSeverity).annotate({
    description: "Severities emitted by this rule's producers.",
  }),
  summary: Schema.String.annotate({ description: "What the rule checks." }),
  examplePaths: Schema.NonEmptyArray(Schema.String).annotate({
    description: "Representative paths, written the way `lando app:config:lint` prints them.",
  }),
  reasons: Schema.optionalKey(
    Schema.NonEmptyArray(
      Schema.Struct({
        id: Schema.String.annotate({ description: "Stable cause id within the rule." }),
        summary: Schema.String.annotate({ description: "What triggers this reason." }),
      }),
    ),
  ).annotate({ description: "Documented machine-readable causes within the rule, not an exhaustive enum." }),
}).annotate({
  identifier: "ConfigLintRuleDescriptor",
  title: "Config lint rule descriptor",
  description: "Stages, severities, purpose, and representative paths of a registered config diagnostic.",
});
export type ConfigLintRuleDescriptor = typeof ConfigLintRuleDescriptor.Type;

export const CONFIG_LINT_RULES = {
  "script.front-matter": {
    stages: ["script"],
    severities: ["error"],
    summary:
      "Script read failures, empty files, missing or invalid front matter, unsupported metadata or service targets, conflicting inputs, duplicate canonical ids, and script names Lando keeps, which fail the app's command index.",
    examplePaths: [".lando/scripts/deploy.bun.sh", ".lando/scripts/deploy.bun.sh:flags.verbose"],
    reasons: [
      {
        id: "built-in-command-id",
        summary: "A built-in command owns the script's `app:<name>` id. Only renaming the script fixes it.",
      },
      {
        id: "built-in-alias",
        summary:
          "An active built-in top-level alias takes the script's name. Rename the script, bind the name with `commandAliases.custom`, or list it under `commandAliases.excludes`.",
      },
      {
        id: "reserved-token",
        summary:
          "The script's name is `help` or a flag spelling, which Lando reads itself. Only renaming fixes it.",
      },
    ],
  },
  "script.host-shell": {
    stages: ["script"],
    severities: ["error"],
    summary:
      "An enabled, unshadowed .bun.sh script uses a form Bun Shell cannot run. The finding carries its physical line and column and the supported replacement.",
    examplePaths: [".lando/scripts/deploy.bun.sh"],
  },
  "landofile.validation": {
    stages: ["fragment", "effective", "planning"],
    severities: ["error"],
    summary:
      "Unknown keys, invalid service keys, wrong literal types, and missing required fields in authored files, effective configuration, or the final plan; malformed expressions, expressions naming an unknown scope or helper, and expressions whose result a field does not accept; unsupported planning operations.",
    examplePaths: ["services.web.imgae"],
    reasons: [
      { id: "environment.bare-entry", summary: "An environment list entry has no `=`." },
      { id: "environment.empty-name", summary: "An environment map key or assignment name is empty." },
      {
        id: "environment.reserved-name",
        summary: "An environment map key or assignment name is `__proto__`.",
      },
      {
        id: "environment.equals-in-name",
        summary:
          "An environment map key contains `=`, which the container would read as the end of the name.",
      },
      { id: "environment.null-value", summary: "An environment map entry has a null value." },
      { id: "build.unsupported-key", summary: "The build object contains an unsupported key." },
      {
        id: "build.dockerfile-conflict",
        summary: "The build object sets both `dockerfile` and `dockerfile_inline`.",
      },
      {
        id: "build.dockerfile-missing-from",
        summary: "The resolved inline Dockerfile has no `FROM` instruction.",
      },
      { id: "build.empty", summary: "The build object has no keys." },
      {
        id: "build.git-locator",
        summary:
          "A build.artifact git source is not a URL scheme host Git fetches, an scp-style host:path, or an absolute path, or it has surrounding spaces, hidden characters, a query, or a fragment.",
      },
      {
        id: "build.git-credentials",
        summary: "A build.artifact git source carries a user name, password, or token in its locator.",
      },
      {
        id: "build.git-relative-path",
        summary: "A build.artifact git source names a local repository by a relative path.",
      },
      {
        id: "image.invalid-reference",
        summary: "A service `image` is not a valid OCI container image reference.",
      },
      {
        id: "key.renamed",
        summary: "An authored key uses a removed spelling; the suggestion names the canonical key.",
      },
      {
        id: "settings.key",
        summary:
          "A settings map (`ini`, `cnf`, or `conf`) has a key that is not a setting name of the target program.",
      },
      {
        id: "settings.nested-map",
        summary:
          "A settings map (`ini`, `cnf`, or `conf`) nests a map under a key. Names are flat: write `date.timezone` as one key, and write MySQL options directly under `cnf` without a `[mysqld]` section.",
      },
    ],
  },
  "landofile.compose-rejection": {
    stages: ["fragment"],
    severities: ["error"],
    summary: "Compose keys Lando rejects, including network attachment fields other than `aliases`.",
    examplePaths: ["services.web.deploy.replicas", "services.web.networks.backend.ipv4_address"],
  },
  "landofile.load": {
    stages: ["load"],
    severities: ["error"],
    summary:
      "Layer parse errors, failed load or recipe and env expressions, `${secret:...}` references where Lando takes none, invalid include conditions, include and tooling include failures, lock mismatches, and invalid `lando:` ranges. `reason` names the cause: a nested rule such as `unsupported-expression`, or the load failure's tag.",
    examplePaths: ["includes[1].when", "includes[0]", "lando"],
  },
  "landofile.expression": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary: "`{{ }}` sites that cannot be resolved, or whose value has the wrong type after evaluation.",
    examplePaths: ["tooling.t.cmd"],
  },
  "landofile.service": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary:
      "Service configuration: an unknown app primary service, native port variables, reserved ports, unsupported versions, storage scopes, duplicate log source ids, `appMount`, `webroot`, `ini`, `cnf`, `conf`, `extensions`, or `xhprof` on a type without support, settings a service type cannot render, and endpoint declarations.",
    examplePaths: [
      "services.db.environment.PGPORT",
      "services.web.endpoints",
      "primary",
      "services.appserver.ini",
      "services.appserver.extensions[1]",
    ],
    reasons: [
      {
        id: "unknown-primary-service",
        summary: "The app primary names a service the effective app does not define.",
      },
      {
        id: "settings.key",
        summary: "A settings key the service type's file format cannot hold as a directive name.",
      },
      {
        id: "settings.value",
        summary:
          "A settings value the directive cannot take, such as an `error_reporting` string that is not a constant expression, or an empty list.",
      },
      {
        id: "settings.unrepresentable",
        summary:
          "A settings value or key the file format cannot write literally, such as text with a control character, or PHP text with both a single quote and `${`.",
      },
      {
        id: "settings.not-repeatable",
        summary:
          "A list for a directive that takes one value (for PHP only `extension` and `zend_extension` repeat), or one database setting under two spellings: a `cnf` option with `-` and with `_`, or a `conf` setting in two letter cases.",
      },
      {
        id: "settings.managed-key",
        summary:
          "A settings key Lando manages through another field, such as `xdebug.mode` while `xdebug:` is enabled or `auto_prepend_file` while `xhprof:` is.",
      },
      {
        id: "settings.reserved-mount",
        summary: "An authored mount would replace or hide the file Lando writes the service's settings to.",
      },
      {
        id: "settings.unproven-runtime",
        summary:
          "Settings on a custom image or build whose layout Lando cannot prove, so it does not know where the runtime reads them.",
      },
      {
        id: "extensions.unknown",
        summary: "An `extensions` entry is not a PHP extension Lando can install or its image already loads.",
      },
      {
        id: "extensions.unsupported-version",
        summary: "An `extensions` entry Lando knows cannot be installed on the service's PHP version.",
      },
      {
        id: "extensions.managed",
        summary: "An `extensions` entry names Xdebug, which Lando installs through `xdebug:`.",
      },
      {
        id: "extensions.author-owned-runtime",
        summary:
          "`extensions` on a service with its own image or build. Lando installs PHP extensions only in its own PHP image.",
      },
      {
        id: "xhprof.author-owned-runtime",
        summary:
          "`xhprof:` on a service with its own image or build. Lando sets up XHProf only in its own PHP image.",
      },
      {
        id: "xhprof.open-basedir",
        summary:
          "`ini.open_basedir` leaves out a directory PHP must read while `xhprof:` is set, so every web request would fail.",
      },
    ],
  },
  "landofile.hostname": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary:
      "Each `hostnames:` entry is a plain DNS name, and each `extra_hosts` host name is a host-alias name of letters, digits, hyphens, and underscores, after evaluation.",
    examplePaths: ["services.web.hostnames[0]", "services.web.extra_hosts.my_db"],
  },
  "landofile.dns-name": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary:
      "Derived internal service names must fit within 253 characters. Network names must not collide across services, ignoring case. Container names must be unique, and the shape `lando-<app>--<service>` is reserved.",
    examplePaths: ["services.web", "services.api.hostnames[0]"],
  },
  "landofile.route": {
    stages: ["resolve", "planning"],
    severities: ["error", "warning"],
    summary:
      "Route syntax, final generated hostnames, authored HTTP endpoint selection, app and host router provider alignment, and HTTPS routes with a wildcard below the leftmost label or over a single-label domain, which no certificate can cover. A warning flags two wildcard routes that match the same host with no rule to pick one.",
    examplePaths: ["services.web.routes[1]", "services.web.routes[0].hostname"],
    reasons: [
      {
        id: "wildcard-tie",
        summary:
          "Two wildcard routes with the same scheme and path prefix match some of the same hosts but send them to different backends or through different filters, so which one answers is undefined. `related` names the other route. Change a hostname so they stop overlapping, or give one route a longer path prefix.",
      },
    ],
  },
  "landofile.secret": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary:
      "A top-level `secrets:` entry has a usable name, is not `external`, sets exactly one of `content`, `file`, and `environment`, and has no literal `content`.",
    examplePaths: ["secrets.api_key", "secrets.api_key.content"],
  },
  "landofile.network": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary:
      "Service `networks:` keys are declared at the top level, no `networks.default`, `name` only with `external: true`, no `driver` on an external network, and valid keys.",
    examplePaths: ["services.web.networks.backend", "networks.backend.name"],
  },
  "service.projectUser": {
    stages: ["planning"],
    severities: ["warning"],
    summary:
      "A project user the plan deliberately did not realize: an explicit `projectUser: false` opt-out, or a provider that cannot map one container id to the host user.",
    examplePaths: ["services.web.projectUser"],
  },
  "service.settings": {
    stages: ["resolve"],
    severities: ["warning"],
    summary:
      "Valid service settings that probably do not do what the author meant, as reported by the features of the service's type. Plugins can report their own.",
    examplePaths: ["services.appserver.ini.post_max_size", "services.web.uploadDirs[0]"],
    reasons: [
      {
        id: "settings.upload-exceeds-post",
        summary:
          "PHP `post_max_size` is below `upload_max_filesize`, so the largest allowed upload arrives with no form data.",
      },
      {
        id: "settings.post-exceeds-memory",
        summary: "PHP `memory_limit` is below `post_max_size`, so a large request can exhaust memory.",
      },
      {
        id: "settings.fixed-at-creation",
        summary:
          "A `cnf` option such as `lower_case_table_names` must keep the value the database was created with.",
      },
      {
        id: "upload-dirs.repeats-webroot",
        summary:
          "An `uploadDirs` entry starts with the webroot's own path, but entries are already relative to the webroot.",
      },
    ],
  },
  "service.php-eol": {
    stages: ["planning"],
    severities: ["warning"],
    summary: "A stock PHP service uses a version that no longer receives upstream security fixes.",
    examplePaths: ["services.appserver.type"],
  },
  "service.phpunit-env": {
    stages: ["planning"],
    severities: ["warning"],
    summary:
      "A PHP service sets a name in its container environment that the app's `phpunit.xml` or `phpunit.xml.dist` also sets for tests. A non-forced entry leaves the container's value winning; a forced entry leaves the container's value in `$_SERVER`, which Laravel reads before `getenv()`. An `<env>` without a `value` attribute declares nothing; an explicit `value=\"\"` warns unless the name is one of Drupal core's environment-supplied placeholders.",
    examplePaths: ["services.appserver.environment.DB_CONNECTION"],
  },
  "service.rails-database": {
    stages: ["planning"],
    severities: ["warning"],
    summary:
      "A Rails service (`framework: rails`) with `config/database.yml` sets `DATABASE_URL` or `RAILS_ENV=development` in its container environment, configures colliding `development` and `test` database names (including after PostgreSQL's 63-byte UTF-8 truncation), or targets a different PostgreSQL development database than the app's PostgreSQL service `creds.database`.",
    examplePaths: [
      "services.web.environment.DATABASE_URL",
      "services.web.environment.RAILS_ENV",
      "services.database.creds.database",
    ],
  },
  "service.framework-env": {
    stages: ["planning"],
    severities: ["warning"],
    summary:
      "A service exports a framework or test-selector environment variable that shadows project or test-runner defaults: `DJANGO_SETTINGS_MODULE` on a Python service when `pytest.ini`, `pyproject.toml`, `setup.cfg`, `tox.ini`, or `manage.py` selects settings; `FLASK_APP` on a Python service when `.flaskenv` sets it or `FLASK_APP=app` disagrees with `wsgi.py`; `NODE_ENV=development` on a Node service; or `DATABASE_URL` on a PHP service when `.env.test` or `.env.test.local` sets `DATABASE_URL`.",
    examplePaths: [
      "services.web.environment.DJANGO_SETTINGS_MODULE",
      "services.web.environment.FLASK_APP",
      "services.api.environment.NODE_ENV",
      "services.appserver.environment.DATABASE_URL",
    ],
    reasons: [
      {
        id: "django-settings-module",
        summary:
          "A Python service exports `DJANGO_SETTINGS_MODULE`, shadowing `pytest.ini`, `pyproject.toml`, `setup.cfg`, `tox.ini`, or `manage.py`.",
      },
      {
        id: "flask-app",
        summary:
          "A Python service exports `FLASK_APP`, shadowing `.flaskenv` or Flask's `wsgi.py` auto-discovery.",
      },
      {
        id: "node-env-development",
        summary:
          "A Node service exports `NODE_ENV=development`, preventing test runners from defaulting `NODE_ENV` to `test`.",
      },
      {
        id: "php-test-database-url",
        summary:
          "A PHP service exports `DATABASE_URL`, overriding `DATABASE_URL` in `.env.test` or `.env.test.local`.",
      },
    ],
  },
  "service.system-database": {
    stages: ["planning"],
    severities: ["error"],
    summary:
      "A database service's `creds.database` names a system database of its family, such as `mysql` on MySQL or `admin` on MongoDB. Lando refuses to converge credentials on it and to reset, import, or seed it.",
    examplePaths: ["services.db.creds.database"],
  },
  "landofile.capability": {
    stages: ["resolve", "planning"],
    severities: ["error", "warning"],
    summary:
      "Compose fields, routes, published ports, bind mounts, builds, storage ownership, native `init`, agent forwarding, and file-sync selection the selected provider cannot realize, checked against its offline capability declaration and final plan. Missing declarations and an unset `init` on a provider without native init are warnings; other findings are errors.",
    examplePaths: ["services.web.networks.default.aliases", "services.web.ports", "services.web.init"],
  },
  "landofile.healthcheck": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary:
      "Invalid native healthcheck policy, such as a missing HTTP URL, TCP listener port, or command, or a duration a container engine cannot take.",
    examplePaths: [
      "services.web.healthcheck.url",
      "services.web.healthcheck.port",
      "services.web.healthcheck.interval",
    ],
    reasons: [
      {
        id: "duration-out-of-range",
        summary:
          "A native `interval`, `timeout`, `start_period`, or `start_interval` (or its `...Seconds` spelling) is positive but under 1 ms, or past the nanosecond range a container engine accepts. 0 is allowed.",
      },
    ],
  },
  "landofile.readiness": {
    stages: ["resolve", "planning"],
    severities: ["error"],
    summary: "Invalid startup readiness policy, such as a missing HTTP URL, TCP listener port, or command.",
    examplePaths: ["services.web.readiness.url", "services.web.readiness.port"],
  },
  "landofile.event": {
    stages: ["resolve", "planning"],
    severities: ["error", "warning"],
    summary:
      "Each key under `events:` is a lifecycle event or the `pre-` or `post-` bracket of a tooling task. An `ephemeral: true` step cannot target `:host` or run in `post-destroy`. A lint-only warning flags a container step in an event that runs while its service is down. Lint-only target checks report a step whose service, task, or command does not exist or would be refused; planning does not fail on them, and one is a warning when `ignoreError` hides the failure.",
    examplePaths: ["events.pre-buidl", "events.pre-start[0]", "events.post-start[0].service"],
    reasons: [
      {
        id: "unknown-service",
        summary:
          "A step's `service` names no service in the app. This is a warning when final planning did not run, because services that plugins add could not be checked.",
      },
      {
        id: "unknown-task",
        summary: "A step's `task` names no tooling task and no `.bun.sh` script in the app.",
      },
      {
        id: "unknown-command",
        summary:
          "A step's `lando` is not the full id of a built-in command, plugin command, tooling task, or script. Aliases such as `start` are not accepted; write `app:start`.",
      },
      {
        id: "disabled-task",
        summary: "A step runs a task or script that is disabled, which Lando refuses.",
      },
      {
        id: "needs-yes",
        summary:
          "A step runs a destructive task, script, or command without `flags.yes` set to `true`, so Lando refuses it.",
      },
      {
        id: "refused-command",
        summary:
          "A `lando` step names a command that exists but that Lando refuses here: one no event step can run, such as `db:creds:apply`, or one that would start the event it runs in again, such as `app:start` or `app:restart` in `post-start`.",
      },
      {
        id: "host-choice",
        summary:
          'A step that runs on your computer uses `event.*` where only text belongs, and so could run something you never approved. It may use `event.*` in `if`, in `for`, and in `env` variables whose names start with `LANDO_EVENT_`, and `event.plan` only in `if`. The same goes for every part of a task the step runs, if any part of it runs on your computer, for a `task` or `lando` name that the `for` items don\'t settle, and for a `for` item that is `":host"`. Lando does not start or trust the app until you fix it.',
      },
      {
        id: "unknown-input",
        summary:
          "A `lando` step sets a flag or argument its command does not declare. Lando checks an installed plugin's command only after the plugin's inputs have been recorded, reports it as a warning, and never checks a value that holds an expression.",
      },
      {
        id: "missing-input",
        summary: "A `lando` step leaves out a flag or argument its command requires.",
      },
      {
        id: "input-type",
        summary:
          "A `lando` step gives a flag or argument the wrong kind of value, such as a string for a boolean flag.",
      },
      {
        id: "input-option",
        summary: "A `lando` step gives a flag or argument a value outside the ones its command accepts.",
      },
      {
        id: "raw-input",
        summary: "A `lando` step sets `raw` for a command that does not accept raw arguments.",
      },
      {
        id: "container-step-unavailable",
        summary:
          'A `pre-start`, `post-stop`, or `post-destroy` step runs in a service container, but Lando runs those events while the service is not running and event steps never start a service. In `pre-start` or `post-stop`, set `ephemeral: true` to run it in a one-off container of the service. Otherwise move the command to `services.<name>.build.app`, `post-start`, `pre-stop`, or `pre-destroy`, or set `service: ":host"`.',
      },
    ],
  },
  "landofile.tooling": {
    stages: ["resolve", "planning"],
    severities: ["error", "warning"],
    summary:
      "No enabled tooling task takes `run`, `scratch`, a `scratch:*` name, `init`, or `create`, which belong to built-in commands, or a name whose `pre-` or `post-` events Lando reserves, such as `start` or `pull`; no `commandAliases` entry remaps or disables one of those built-in names or a fixed alias such as `start`, which always runs `app:start`. A task that does not answer to one of its spellings is a warning naming what runs instead and the spelling that still reaches the task. Lint-only declaration checks require valid flag aliases, defaults, positional ordering, wrappers, service selectors, and environments without reserved runtime keys. Lint-only invocation checks require declared flags/args references, safe raw argument placement, and var definitions and task placement independent of shell-computed vars.",
    examplePaths: ["tooling.run", "tooling.info"],
    reasons: [
      {
        id: "unknown-service",
        summary:
          "A task's `service`, a `cmds` entry's `service`, a computed var's `service`, or an inherited `toolingDefaults.service` names no service in the app, or a command reads a public URL value of a service that does not exist. For a `service` value this is a warning when final planning did not run, because services that plugins add could not be checked.",
      },
      {
        id: "built-in-command-id",
        summary:
          "A built-in command owns the task's `app:<name>` id, so the built-in runs instead and no spelling or `commandAliases` setting reaches the task.",
      },
      {
        id: "built-in-alias",
        summary:
          "An active built-in top-level alias takes the task's bare name; the task still runs as `app:<name>`.",
      },
      {
        id: "built-in-command-name",
        summary:
          "The task's bare name is a built-in command id, such as `apps:list`; the task still runs as `app:<name>`.",
      },
      {
        id: "reserved-token",
        summary:
          "The task's bare name is `help` or a flag spelling, which Lando reads itself; the task still runs as `app:<name>`.",
      },
      {
        id: "namespace-head",
        summary:
          "The task's bare name is a Lando command namespace or help topic, such as `global` or `sources`, or starts with `app:`; the task still runs as `app:<name>`.",
      },
      {
        id: "plugin-command-id",
        summary:
          "An installed plugin's command id equals the task's bare name, such as `db:export`; the task still runs as `app:<name>`.",
      },
      {
        id: "custom-alias",
        summary:
          "The app's `commandAliases.custom` binds the task's bare name to another command; the task still runs as `app:<name>`.",
      },
      {
        id: "reserved-alias",
        summary:
          "A `commandAliases.custom` key or `commandAliases.excludes` entry names `run`, `scratch`, a `scratch:*` name, `init`, or `create`, which keep their built-in under every alias policy.",
      },
      {
        id: "fixed-alias",
        summary:
          "A `commandAliases.custom` key or `commandAliases.excludes` entry names a fixed alias: the short name of an `app:` built-in, such as `start`, `destroy`, or `share:list`, which always runs `app:<name>`.",
      },
    ],
  },
  "landofile.host-access": {
    stages: ["fragment", "resolve", "script"],
    severities: ["info"],
    summary:
      "The project reaches the host, so it needs approval with `lando app:trust`. Lint lists each entry that needs approval, whether or not you already approved it, and never whether it will run.",
    examplePaths: ["tooling.deploy.cmd", "events.post-start[0]", ".lando/scripts/example.bun.sh"],
    reasons: [
      { id: "tooling-command", summary: "A tooling command runs on the host, or a run can send it there." },
      {
        id: "event-command",
        summary:
          "An event step reaches the host, another app's data, or a file outside the project, directly or through a link.",
      },
      { id: "script", summary: "Lando discovered a project Bun Shell script." },
      { id: "typescript", summary: "A Landofile layer is TypeScript, which runs on the host." },
      { id: "bind-mount", summary: "A mount's source is outside the project." },
      { id: "secret-file", summary: "A secret reads a file outside the project." },
    ],
  },
  "landofile.host-shell": {
    stages: ["resolve", "planning", "global-config"],
    severities: ["error"],
    summary:
      "A `:host` tooling or event command, a host readiness command, or a global `hostEvents` command uses a form Bun Shell cannot run, such as `${NAME}`, `$?`, `>&2`, or `>out 2>&1`. The message gives the column and the Bun Shell form to write instead.",
    examplePaths: ["tooling.deploy.cmd", "events.pre-start[0].cmd", "services.web.readiness.command"],
  },
  "landofile.discovery": {
    stages: ["discovery"],
    severities: ["error"],
    summary: "`lando doctor --app` found no Landofile, or conflicting Landofile forms, for the app.",
    examplePaths: ["(root)"],
  },
  "landofile.literal-shell-parameter": {
    stages: ["fragment"],
    severities: ["warning"],
    summary:
      "A bare `$NAME` copied from Compose, which Lando reads as literal text: an environment, label, tooling, event, or build-argument value that is exactly `$NAME`, or a `$NAME` in a service field that holds a name or path, such as `image`, `volumes`, or `user`.",
    examplePaths: [
      "services.web.environment.DB_HOST",
      "services.web.environment[0]",
      "services.web.image",
      "services.web.volumes[0]",
    ],
  },
  "landofile.recipe-option": {
    stages: ["fragment"],
    severities: ["warning"],
    summary: "An authored option does not match the current bundled recipe's declared choices or type.",
    examplePaths: ["recipe.options.webserver"],
  },
  "landofile.local-override-git": {
    stages: ["fragment"],
    severities: ["warning"],
    summary:
      "Git tracks a local or user override or would add it to the index. If lint finds a credential in the file, it reports `env.committed-secret-literal` instead.",
    examplePaths: ["(root)"],
    reasons: [
      { id: "local-file-not-ignored", summary: "Git does not ignore the untracked override." },
      { id: "local-file-tracked", summary: "Git tracks the override, even if an ignore rule matches it." },
    ],
  },
  "service.router-tls-termination": {
    stages: ["resolve"],
    severities: ["warning"],
    summary:
      "Generated Apache serves HTTPS routes while native TLS is off because `tls.cert: false`, custom certificate material, or a non-root `user:`; TLS terminates at the router and an app force-HTTPS rule redirects in a loop.",
    examplePaths: ["services.appserver.tls.cert", "services.appserver.user"],
  },
  "healthcheck.bare-compose-marker": {
    stages: ["effective"],
    severities: ["warning"],
    summary: "A bare healthcheck argv list starts with `CMD`, `CMD-SHELL`, or `NONE`, which runs literally.",
    examplePaths: ["services.web.healthcheck"],
  },
  "healthcheck.mixed-dialects": {
    stages: ["effective"],
    severities: ["error", "warning"],
    summary:
      "Conflicting Lando and Compose healthcheck fields are an error within one source and a warning across sources; overlaid Lando fields win.",
    examplePaths: ["services.web.healthcheck"],
  },
  "healthcheck.execution-target": {
    stages: ["effective", "resolve"],
    severities: ["error"],
    summary: "A native healthcheck selects a host target or an explicit user, which only readiness supports.",
    examplePaths: ["services.web.healthcheck"],
  },
  "readiness.bare-compose-marker": {
    stages: ["effective"],
    severities: ["warning"],
    summary: "A bare readiness argv list starts with `CMD`, `CMD-SHELL`, or `NONE`, which runs literally.",
    examplePaths: ["services.web.readiness"],
  },
  "readiness.mixed-dialects": {
    stages: ["effective"],
    severities: ["error", "warning"],
    summary:
      "Conflicting Lando and Compose readiness fields are an error within one source and a warning across sources; overlaid Lando fields win.",
    examplePaths: ["services.web.readiness"],
  },
  "readiness.execution-target": {
    stages: ["effective", "resolve"],
    severities: ["error"],
    summary: "Host readiness sets a container user or listener target, or lacks its own command.",
    examplePaths: ["services.web.readiness"],
  },
  "env-file.read": {
    stages: ["resolve"],
    severities: ["error"],
    summary: "A declared env file is missing or cannot be read.",
    examplePaths: ["serviceDefaults.env_file[0]", "services.web.env_file[0]"],
  },
  "env-file.syntax": {
    stages: ["resolve"],
    severities: ["error"],
    summary: "Invalid env-file entries, including a bare name without `=` or unmatched quotes.",
    examplePaths: ["serviceDefaults.env_file[0]", "services.web.env_file[0]"],
  },
  "env-file.literal": {
    stages: ["resolve"],
    severities: ["warning"],
    summary:
      "Double-quoted escapes change a value, or an unquoted or double-quoted value contains `${`, which env files never interpolate.",
    examplePaths: ["serviceDefaults.env_file[0]", "services.web.env_file[0]"],
  },
  "env.committed-secret-literal": {
    stages: ["fragment"],
    severities: ["warning"],
    summary:
      "A credential is written as a literal in a Landofile YAML file that git keeps or would keep: a secret-named environment value, a URL with a password for a host outside the app, or an access token in a well-known vendor format under any name.",
    examplePaths: [
      "services.web.environment.STRIPE_SECRET_KEY",
      "services.web.environment.DATABASE_URL",
      "tooling.deploy.env.GITHUB_TOKEN",
      "events.post-start[0].env.DB_PASSWORD",
    ],
    reasons: [
      {
        id: "committed-file",
        summary:
          "The value is in .lando.yml, .lando.base.yml, .lando.dist.yml, .lando.upstream.yml, or a file they include, and git does not ignore that file.",
      },
      {
        id: "local-file-not-ignored",
        summary: "The value is in .lando.local.yml or .lando.user.yml, and git does not ignore that file.",
      },
      {
        id: "local-file-tracked",
        summary: "The value is in .lando.local.yml or .lando.user.yml, and git tracks that file.",
      },
    ],
  },
  "unsupported-expression": {
    stages: ["load", "global-config"],
    severities: ["error"],
    summary:
      "A `${NAME}` shell parameter, key expression, or other expression form at a site Lando does not expand, in a Landofile or a global `hostEvents` step. Landofile loads report it as the `reason` of `landofile.load`.",
    examplePaths: ["services.web.environment.API_URL", "hostEvents.pre-start[0]"],
  },
  "unsupported-secret-reference": {
    stages: ["load"],
    severities: ["error"],
    summary:
      "A `${secret:...}` reference outside every secret binding site and the command text of a tooling task, tooling var, or event step. Landofile loads report it as the `reason` of `landofile.load`.",
    examplePaths: ["services.web.command"],
  },
} as const satisfies Readonly<Record<string, ConfigLintRuleDescriptor>>;

// Fails typecheck when a catalog rule has no constant or a constant names no rule.
const defineConfigLintRules = <const T extends Record<string, keyof typeof CONFIG_LINT_RULES>>(
  rules: T & Record<Exclude<keyof typeof CONFIG_LINT_RULES, T[keyof T]>, never>,
): T => rules;

/** Every catalog rule id by name, so producers and consumers never hand-type one. */
export const ConfigLintRule = defineConfigLintRules({
  ScriptFrontMatter: "script.front-matter",
  ScriptHostShell: "script.host-shell",
  LandofileValidation: "landofile.validation",
  LandofileComposeRejection: "landofile.compose-rejection",
  LandofileLoad: "landofile.load",
  LandofileExpression: "landofile.expression",
  LandofileService: "landofile.service",
  LandofileHostname: "landofile.hostname",
  LandofileDnsName: "landofile.dns-name",
  LandofileRoute: "landofile.route",
  LandofileSecret: "landofile.secret",
  LandofileNetwork: "landofile.network",
  ServiceProjectUser: "service.projectUser",
  ServiceSettings: "service.settings",
  ServicePhpEol: "service.php-eol",
  ServicePhpunitEnv: "service.phpunit-env",
  ServiceRailsDatabase: "service.rails-database",
  ServiceFrameworkEnv: "service.framework-env",
  ServiceSystemDatabase: "service.system-database",
  LandofileCapability: "landofile.capability",
  LandofileHealthcheck: "landofile.healthcheck",
  LandofileReadiness: "landofile.readiness",
  LandofileEvent: "landofile.event",
  LandofileTooling: "landofile.tooling",
  LandofileHostAccess: "landofile.host-access",
  LandofileHostShell: "landofile.host-shell",
  LandofileDiscovery: "landofile.discovery",
  LandofileLiteralShellParameter: "landofile.literal-shell-parameter",
  LandofileRecipeOption: "landofile.recipe-option",
  LandofileLocalOverrideGit: "landofile.local-override-git",
  ServiceRouterTlsTermination: "service.router-tls-termination",
  HealthcheckBareComposeMarker: "healthcheck.bare-compose-marker",
  HealthcheckMixedDialects: "healthcheck.mixed-dialects",
  HealthcheckExecutionTarget: "healthcheck.execution-target",
  ReadinessBareComposeMarker: "readiness.bare-compose-marker",
  ReadinessMixedDialects: "readiness.mixed-dialects",
  ReadinessExecutionTarget: "readiness.execution-target",
  EnvFileRead: "env-file.read",
  EnvFileSyntax: "env-file.syntax",
  EnvFileLiteral: "env-file.literal",
  EnvCommittedSecretLiteral: "env.committed-secret-literal",
  UnsupportedExpression: "unsupported-expression",
  UnsupportedSecretReference: "unsupported-secret-reference",
});

export const ConfigLintRuleId = Schema.Union(
  Record.keys(CONFIG_LINT_RULES).map((id) =>
    Schema.Literal(id).annotate({ description: CONFIG_LINT_RULES[id].summary }),
  ),
).annotate({
  identifier: "ConfigLintRuleId",
  title: "Config lint rule identifier",
  description: "Registered configuration diagnostic identifier, with the purpose of each rule.",
});
export type ConfigLintRuleId = typeof ConfigLintRuleId.Type;
