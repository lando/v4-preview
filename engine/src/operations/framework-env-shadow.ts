import { basename, join } from "node:path";
import {
  type AppPlanBase,
  type ConfigLintViolation,
  type LandoCommandWarning,
  type ServiceName,
  type ServicePlan,
  clonedServiceParent,
} from "@lando/sdk/schema";
import type { FileSystem } from "@lando/sdk/services";
import { type Context, Effect, Predicate, Result } from "effect";

/** Project config files larger than this are not inspected. */
const MAX_PROJECT_CONFIG_BYTES = 1_048_576;

type FrameworkEnvShadowWarning = Extract<LandoCommandWarning, { code: "LANDO_FRAMEWORK_ENV_SHADOWED" }>;

export type FrameworkEnvIssueKind =
  | "django-settings-module"
  | "flask-app"
  | "node-env-development"
  | "php-test-database-url";

export interface FrameworkEnvConfig {
  readonly djangoPytestFile: string | undefined;
  readonly djangoManagePy: { readonly file: string; readonly settingsModule: string } | undefined;
  readonly flaskEnvFile: string | undefined;
  readonly flaskWsgiOnly: string | undefined;
  readonly phpTestEnvFile: string | undefined;
}

export const EMPTY_FRAMEWORK_ENV_CONFIG: FrameworkEnvConfig = {
  djangoPytestFile: undefined,
  djangoManagePy: undefined,
  flaskEnvFile: undefined,
  flaskWsgiOnly: undefined,
  phpTestEnvFile: undefined,
};

interface FrameworkEnvFinding {
  readonly service: ServiceName;
  readonly issue: FrameworkEnvIssueKind;
  readonly name: string;
  readonly file: string | undefined;
  readonly message: string;
  readonly remediation: string;
}

const isAuthoredService = (service: ServicePlan): boolean => clonedServiceParent(service) === undefined;

const literalEnvString = (service: ServicePlan, name: string): string | undefined => {
  if (!Object.hasOwn(service.environment, name)) return undefined;
  const value = service.environment[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const hasAnyEnv = (service: ServicePlan, name: string): boolean =>
  Object.hasOwn(service.environment, name) && service.environment[name] !== undefined;

const serviceChecks = (plan: Pick<AppPlanBase, "services">) => {
  let needsDjango = false;
  let needsFlask = false;
  let needsFlaskWsgi = false;
  let needsNode = false;
  let needsPhpTestEnv = false;

  for (const service of Object.values(plan.services)) {
    if (!isAuthoredService(service)) continue;
    if (service.type.startsWith("python:")) {
      if (literalEnvString(service, "DJANGO_SETTINGS_MODULE") !== undefined) needsDjango = true;
      const flaskApp = literalEnvString(service, "FLASK_APP");
      if (flaskApp !== undefined) {
        needsFlask = true;
        if (flaskApp === "app") needsFlaskWsgi = true;
      }
    } else if (service.type.startsWith("node:")) {
      if (literalEnvString(service, "NODE_ENV") === "development") needsNode = true;
    } else if (service.type.startsWith("php:")) {
      if (hasAnyEnv(service, "DATABASE_URL")) needsPhpTestEnv = true;
    }
  }

  return { needsDjango, needsFlask, needsFlaskWsgi, needsNode, needsPhpTestEnv };
};

/** Fast pre-check so plans without relevant container env vars perform zero filesystem reads. */
export const planMayHaveFrameworkEnvShadow = (plan: Pick<AppPlanBase, "services">): boolean => {
  const checks = serviceChecks(plan);
  return checks.needsDjango || checks.needsFlask || checks.needsNode || checks.needsPhpTestEnv;
};

const stripQuotes = (value: string): string => {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
};

/** Extracts a non-empty value for `keyName` inside INI `[sectionName]`, ignoring comments. */
export const parseIniSectionKey = (
  text: string,
  sectionName: string,
  keyName: string,
): string | undefined => {
  let inSection = false;
  let found: string | undefined;

  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (sectionMatch !== null) {
      inSection = sectionMatch[1]?.trim() === sectionName;
      continue;
    }
    if (!inSection) continue;
    const sepIndex = trimmed.search(/[=:]/u);
    if (sepIndex <= 0) continue;
    const key = trimmed.slice(0, sepIndex).trim();
    if (key !== keyName) continue;
    const rawValue = trimmed.slice(sepIndex + 1).trim();
    const value = stripQuotes(rawValue).trim();
    found = value.length > 0 ? value : undefined;
  }

  return found;
};

/** Extracts `[tool.pytest.ini_options].DJANGO_SETTINGS_MODULE` from `pyproject.toml`. */
export const parsePyprojectDjangoSettings = (text: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) return undefined;
  const tool = parsed.tool;
  if (!Predicate.isObject(tool) || Array.isArray(tool)) return undefined;
  const pytest = tool.pytest;
  if (!Predicate.isObject(pytest) || Array.isArray(pytest)) return undefined;
  const iniOptions = pytest.ini_options;
  if (!Predicate.isObject(iniOptions) || Array.isArray(iniOptions)) return undefined;
  const value = iniOptions.DJANGO_SETTINGS_MODULE;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

/** Extracts the default settings module from `os.environ.setdefault("DJANGO_SETTINGS_MODULE", "...")` in `manage.py`. */
export const parseManagePyDjangoSettings = (text: string): string | undefined => {
  const withoutFullLineComments = text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
  const match =
    /\bos\.environ\.setdefault\(\s*(['"])DJANGO_SETTINGS_MODULE\1\s*,\s*(['"])([^'"\r\n]+)\2\s*\)/u.exec(
      withoutFullLineComments,
    );
  const value = match?.[3]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
};

/** Extracts the last non-empty uncommented assignment for `keyName` from a dotenv file. */
export const parseDotenvKey = (text: string, keyName: string): string | undefined => {
  let found: string | undefined;

  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.replace(/^export\s+/u, "");
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    if (key !== keyName) continue;
    const rawValue = withoutExport.slice(eqIndex + 1).trim();
    if (rawValue.length === 0) {
      found = undefined;
      continue;
    }
    let value: string;
    if (rawValue.startsWith('"')) {
      let end = 1;
      while (end < rawValue.length) {
        if (rawValue[end] === "\\") {
          end += 2;
          continue;
        }
        if (rawValue[end] === '"') break;
        end += 1;
      }
      value = end < rawValue.length ? rawValue.slice(1, end) : rawValue.slice(1);
    } else if (rawValue.startsWith("'")) {
      const end = rawValue.indexOf("'", 1);
      value = end === -1 ? rawValue.slice(1) : rawValue.slice(1, end);
    } else {
      value = rawValue.replace(/\s+#.*$/u, "").trim();
    }
    found = value.trim().length > 0 ? value.trim() : undefined;
  }

  return found;
};

const readSmallFile = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  file: string,
) {
  const stat = yield* fileSystem.stat(file).pipe(Effect.result);
  if (Result.isFailure(stat) || !stat.success.isFile || stat.success.size > MAX_PROJECT_CONFIG_BYTES) {
    return undefined;
  }
  const text = yield* fileSystem.readText(file).pipe(Effect.result);
  return Result.isSuccess(text) ? text.success : undefined;
});

const pathIsFile = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  file: string,
) {
  const stat = yield* fileSystem.stat(file).pipe(Effect.result);
  return Result.isSuccess(stat) && stat.success.isFile;
});

const pathIsDirectory = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem>,
  dir: string,
) {
  const stat = yield* fileSystem.stat(dir).pipe(Effect.result);
  return Result.isSuccess(stat) && stat.success.isDirectory;
});

/**
 * Reads only the project files relevant to framework env variables actually set
 * on authored services in `plan`. Missing, oversized (>1 MiB), or unreadable
 * files are ignored silently.
 */
export const readFrameworkEnvConfig = Effect.fnUntraced(function* (
  fileSystem: Context.Service.Shape<typeof FileSystem> | undefined,
  appRoot: string,
  plan: Pick<AppPlanBase, "services">,
): Effect.fn.Return<FrameworkEnvConfig> {
  if (fileSystem === undefined) return EMPTY_FRAMEWORK_ENV_CONFIG;
  const checks = serviceChecks(plan);

  let djangoPytestFile: string | undefined;
  let djangoManagePy: { readonly file: string; readonly settingsModule: string } | undefined;
  if (checks.needsDjango) {
    const pytestIni = join(appRoot, "pytest.ini");
    const pytestIniText = yield* readSmallFile(fileSystem, pytestIni);
    if (
      pytestIniText !== undefined &&
      parseIniSectionKey(pytestIniText, "pytest", "DJANGO_SETTINGS_MODULE") !== undefined
    ) {
      djangoPytestFile = pytestIni;
    }

    if (djangoPytestFile === undefined) {
      const pyproject = join(appRoot, "pyproject.toml");
      const pyprojectText = yield* readSmallFile(fileSystem, pyproject);
      if (pyprojectText !== undefined && parsePyprojectDjangoSettings(pyprojectText) !== undefined) {
        djangoPytestFile = pyproject;
      }
    }

    if (djangoPytestFile === undefined) {
      const toxIni = join(appRoot, "tox.ini");
      const toxIniText = yield* readSmallFile(fileSystem, toxIni);
      if (
        toxIniText !== undefined &&
        parseIniSectionKey(toxIniText, "pytest", "DJANGO_SETTINGS_MODULE") !== undefined
      ) {
        djangoPytestFile = toxIni;
      }
    }

    if (djangoPytestFile === undefined) {
      const setupCfg = join(appRoot, "setup.cfg");
      const setupCfgText = yield* readSmallFile(fileSystem, setupCfg);
      if (
        setupCfgText !== undefined &&
        parseIniSectionKey(setupCfgText, "tool:pytest", "DJANGO_SETTINGS_MODULE") !== undefined
      ) {
        djangoPytestFile = setupCfg;
      }
    }

    if (djangoPytestFile === undefined) {
      const managePy = join(appRoot, "manage.py");
      const managePyText = yield* readSmallFile(fileSystem, managePy);
      const settingsModule =
        managePyText === undefined ? undefined : parseManagePyDjangoSettings(managePyText);
      if (settingsModule !== undefined) {
        djangoManagePy = { file: managePy, settingsModule };
      }
    }
  }

  let flaskEnvFile: string | undefined;
  let flaskWsgiOnly: string | undefined;
  if (checks.needsFlask) {
    const flaskEnv = join(appRoot, ".flaskenv");
    const flaskEnvText = yield* readSmallFile(fileSystem, flaskEnv);
    if (flaskEnvText !== undefined && parseDotenvKey(flaskEnvText, "FLASK_APP") !== undefined) {
      flaskEnvFile = flaskEnv;
    } else if (checks.needsFlaskWsgi) {
      const wsgiPy = join(appRoot, "wsgi.py");
      if (
        (yield* pathIsFile(fileSystem, wsgiPy)) &&
        !(yield* pathIsFile(fileSystem, join(appRoot, "app.py"))) &&
        !(yield* pathIsDirectory(fileSystem, join(appRoot, "app")))
      ) {
        flaskWsgiOnly = wsgiPy;
      }
    }
  }

  let phpTestEnvFile: string | undefined;
  if (checks.needsPhpTestEnv) {
    for (const candidate of [".env.test.local", ".env.test"]) {
      const file = join(appRoot, candidate);
      const text = yield* readSmallFile(fileSystem, file);
      if (text !== undefined && parseDotenvKey(text, "DATABASE_URL") !== undefined) {
        phpTestEnvFile = file;
        break;
      }
    }
  }

  return {
    djangoPytestFile,
    djangoManagePy,
    flaskEnvFile,
    flaskWsgiOnly,
    phpTestEnvFile,
  };
});

const selectFrameworkEnvFindings = (
  plan: Pick<AppPlanBase, "services">,
  config: FrameworkEnvConfig,
): ReadonlyArray<FrameworkEnvFinding> => {
  const findings: FrameworkEnvFinding[] = [];

  for (const service of Object.values(plan.services)) {
    if (!isAuthoredService(service)) continue;

    if (service.type.startsWith("python:")) {
      const djangoSettings = literalEnvString(service, "DJANGO_SETTINGS_MODULE");
      if (djangoSettings !== undefined) {
        if (config.djangoPytestFile !== undefined) {
          const file = basename(config.djangoPytestFile);
          findings.push({
            service: service.name,
            issue: "django-settings-module",
            name: "DJANGO_SETTINGS_MODULE",
            file: config.djangoPytestFile,
            message: `${file} sets DJANGO_SETTINGS_MODULE for pytest-django, but services.${service.name} exports DJANGO_SETTINGS_MODULE=${djangoSettings} in the container environment, which overrides ${file}.`,
            remediation: `Remove DJANGO_SETTINGS_MODULE from services.${service.name}.environment so manage.py and ${file} select the settings module.`,
          });
        } else if (
          config.djangoManagePy !== undefined &&
          config.djangoManagePy.settingsModule !== djangoSettings
        ) {
          findings.push({
            service: service.name,
            issue: "django-settings-module",
            name: "DJANGO_SETTINGS_MODULE",
            file: config.djangoManagePy.file,
            message: `manage.py defaults DJANGO_SETTINGS_MODULE to ${config.djangoManagePy.settingsModule}, but services.${service.name} exports DJANGO_SETTINGS_MODULE=${djangoSettings} in the container environment, which overrides manage.py.`,
            remediation: `Remove DJANGO_SETTINGS_MODULE from services.${service.name}.environment (or set it to ${config.djangoManagePy.settingsModule}) so Django loads your project settings.`,
          });
        }
      }

      const flaskApp = literalEnvString(service, "FLASK_APP");
      if (flaskApp !== undefined) {
        if (config.flaskEnvFile !== undefined) {
          findings.push({
            service: service.name,
            issue: "flask-app",
            name: "FLASK_APP",
            file: config.flaskEnvFile,
            message: `.flaskenv sets FLASK_APP, but services.${service.name} exports FLASK_APP=${flaskApp} in the container environment, which shadows .flaskenv.`,
            remediation: `Remove FLASK_APP from services.${service.name}.environment so Flask reads .flaskenv.`,
          });
        } else if (flaskApp === "app" && config.flaskWsgiOnly !== undefined) {
          findings.push({
            service: service.name,
            issue: "flask-app",
            name: "FLASK_APP",
            file: config.flaskWsgiOnly,
            message: `The app defines wsgi.py without app.py or an app/ package, but services.${service.name} exports FLASK_APP=app, which prevents Flask from auto-discovering wsgi.py.`,
            remediation: `Remove FLASK_APP from services.${service.name}.environment (or set it to wsgi) so Flask discovers wsgi.py.`,
          });
        }
      }
    }

    if (service.type.startsWith("node:") && literalEnvString(service, "NODE_ENV") === "development") {
      findings.push({
        service: service.name,
        issue: "node-env-development",
        name: "NODE_ENV",
        file: undefined,
        message: `services.${service.name} exports NODE_ENV=development in the container environment, which prevents Jest, Vitest, and other Node test runners from defaulting NODE_ENV to test.`,
        remediation: `Remove NODE_ENV from services.${service.name}.environment; Express, Vite, Next.js, and other Node tools default to development when NODE_ENV is unset.`,
      });
    }

    if (
      service.type.startsWith("php:") &&
      hasAnyEnv(service, "DATABASE_URL") &&
      config.phpTestEnvFile !== undefined
    ) {
      const file = basename(config.phpTestEnvFile);
      findings.push({
        service: service.name,
        issue: "php-test-database-url",
        name: "DATABASE_URL",
        file: config.phpTestEnvFile,
        message: `${file} sets DATABASE_URL for tests, but services.${service.name} exports DATABASE_URL in the container environment, which Symfony Dotenv does not override.`,
        remediation: `Remove DATABASE_URL from services.${service.name}.environment, or configure the test database URL in config/packages/doctrine.yaml under when@test: doctrine: dbal: url:.`,
      });
    }
  }

  return findings;
};

export const selectFrameworkEnvWarnings = (
  plan: Pick<AppPlanBase, "services">,
  config: FrameworkEnvConfig,
): ReadonlyArray<FrameworkEnvShadowWarning> =>
  selectFrameworkEnvFindings(plan, config).map((finding) => ({
    code: "LANDO_FRAMEWORK_ENV_SHADOWED",
    message: finding.message,
    remediation: finding.remediation,
    context: {
      service: finding.service,
      issue: finding.issue,
      name: finding.name,
      ...(finding.file === undefined ? {} : { file: finding.file }),
    },
  }));

export const selectFrameworkEnvLintViolations = (
  plan: Pick<AppPlanBase, "services">,
  config: FrameworkEnvConfig,
): ReadonlyArray<ConfigLintViolation> =>
  selectFrameworkEnvFindings(plan, config).map((finding) => ({
    rule: "service.framework-env",
    reason: finding.issue,
    severity: "warning",
    path: ["services", finding.service, "environment", finding.name],
    message: finding.message,
    suggestion: finding.remediation,
    scopes: ["effective"],
  }));
