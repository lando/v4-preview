/** Source-preserving shapes, not a validator for plugin-specific Lando 3 intent. */
import { type LegacyTagged, isLegacyTagged } from "@lando/sdk/landofile";
import { Predicate, Schema, SchemaAST } from "effect";
import { isLando3Builder } from "./catalog.ts";
import type { Lando3Path } from "./contract.ts";

const Bag = Schema.Record(Schema.String, Schema.Unknown);
const Tagged = Schema.declare<LegacyTagged>(isLegacyTagged);
const Text = Schema.Union([Schema.String, Tagged]);
const Strings = Schema.Array(Text);
const TextOrList = Schema.Union([Text, Strings]);
const Toggle = Schema.Union([Schema.Boolean, Schema.String]);
const Port = Schema.Union([Schema.Number, Schema.String]);
const Environment = Schema.Union([Bag, Strings]);
const open = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.StructWithRest(Schema.Struct(fields), [Bag]);
const optional = Schema.optionalKey;
const record = <S extends Schema.Constraint>(value: S) => Schema.Record(Schema.String, value);
const CommandMap = record(TextOrList);
const Command = Schema.Union([Text, Schema.Array(Schema.Union([Text, CommandMap]))]);

export const Lando3Scanner = open({
  okCodes: optional(Schema.Array(Schema.Number)),
  timeout: optional(Schema.Number),
  retry: optional(Schema.Number),
  path: optional(Text),
  delay: optional(Schema.Number),
  maxRedirects: optional(Schema.Number),
});
export const Lando3Healthcheck = open({
  command: optional(TextOrList),
  cmd: optional(TextOrList),
  user: optional(Text),
  retry: optional(Schema.Number),
  delay: optional(Schema.Number),
});
const healthcheck = optional(Schema.Union([Toggle, Tagged, Lando3Healthcheck]));
const scanner = optional(Schema.Union([Schema.Boolean, Lando3Scanner]));
const hooks = {
  build: optional(Command),
  build_as_root: optional(Command),
  build_internal: optional(Command),
  build_as_root_internal: optional(Command),
  run: optional(Command),
  run_as_root: optional(Command),
  run_internal: optional(Command),
  run_as_root_internal: optional(Command),
};
/** Settings the Lando 3 builders configured themselves with, which a Landofile could still change. */
export const BUILDER_INTERNALS: ReadonlySet<string> = new Set([
  "confSrc",
  "defaultFiles",
  "finalFiles",
  "gen2",
  "legacy",
  "nginxServiceType",
  "patchesSupported",
  "phpServer",
  "remoteFiles",
  "renderArch",
  "renderTemplate",
  "scriptsDir",
  "sources",
  "startScript",
  "suffix",
]);
const api3 = {
  api: optional(Schema.Literal(3)),
  ...hooks,
  config: optional(Bag),
  overrides: optional(Bag),
  scanner,
  ssl: optional(Schema.Union([Schema.Boolean, Port])),
  sslExpose: optional(Schema.Boolean),
  sport: optional(Port),
  app_mount: optional(Toggle),
  moreHttpPorts: optional(Schema.Array(Port)),
  meUser: optional(Text),
  home: optional(Schema.Unknown),
  healthcheck,
  entrypoint: optional(TextOrList),
  ports: optional(Schema.Array(Schema.Union([Port, Bag]))),
  scripts: optional(Strings),
  working_dir: optional(Text),
  dataHome: optional(Text),
  refreshCerts: optional(Schema.Boolean),
  info: optional(Bag),
  supported: optional(Strings),
  supportedIgnore: optional(Schema.Boolean),
  pinPairs: optional(Bag),
  scriptsDir: optional(Text),
};

export const Lando3Api3CatalogService = open({
  ...api3,
  type: optional(Schema.String.check(Schema.makeFilter((type) => type !== "lando" && type !== "compose"))),
  via: optional(Text),
  webroot: optional(Text),
  composer_version: optional(Toggle),
  composer: optional(Bag),
  xdebug: optional(
    Schema.Union([
      Toggle,
      Schema.Number,
      open({
        mode: optional(Text),
        start_with_request: optional(Toggle),
        client_port: optional(Port),
        config: optional(Bag),
      }),
    ]),
  ),
  db_client: optional(Text),
  path: optional(Strings),
  volumes: optional(Schema.Array(Schema.Union([Text, Bag]))),
  image: optional(Text),
  dataDir: optional(Text),
  environment: optional(Environment),
  portforward: optional(Schema.Union([Schema.Boolean, Port])),
  creds: optional(open({ user: optional(Text), password: optional(Text), database: optional(Text) })),
  authentication: optional(Text),
  port: optional(Port),
  command: optional(TextOrList),
  user: optional(Text),
  globals: optional(Bag),
  password: optional(Text),
  persist: optional(Schema.Boolean),
  mem: optional(Port),
  plugins: optional(Strings),
  core: optional(Text),
  mailFrom: optional(Strings),
  maxMessages: optional(Schema.Number),
  hogfrom: optional(Strings),
  hosts: optional(Strings),
  backends: optional(Strings),
  backend: optional(Text),
  backend_port: optional(Port),
});
export type Lando3Api3CatalogService = typeof Lando3Api3CatalogService.Type;

export const Lando3Api3RawService = open({
  ...api3,
  type: Schema.Literals(["lando", "compose"]),
  // API 3 ignored this spelling; conversion can recover the intended image.
  image: optional(Text),
  services: optional(Bag),
  user: optional(Text),
  webroot: optional(Text),
  volumes: optional(Bag),
  networks: optional(Bag),
});
export type Lando3Api3RawService = typeof Lando3Api3RawService.Type;

const Mount = open({
  source: optional(Text),
  src: optional(Text),
  target: optional(Text),
  destination: optional(Text),
  dest: optional(Text),
  type: optional(Text),
  owner: optional(Text),
  permissions: optional(Port),
  perms: optional(Port),
  user: optional(Text),
  group: optional(Text),
  content: optional(Text),
  contents: optional(Text),
  include: optional(TextOrList),
  exclude: optional(TextOrList),
  includes: optional(TextOrList),
  excludes: optional(TextOrList),
  read_only: optional(Schema.Boolean),
  readOnly: optional(Schema.Boolean),
  scope: optional(Text),
  instructions: optional(Schema.Union([TextOrList, Schema.Array(Bag)])),
});
const Mounts = Schema.Array(Schema.Union([Text, Mount]));
const ImageContextEntry = open({
  source: optional(Text),
  src: optional(Text),
  target: optional(Text),
  destination: optional(Text),
  dest: optional(Text),
  owner: optional(Port),
  user: optional(Port),
  group: optional(Port),
  permissions: optional(Port),
  perms: optional(Port),
  instructions: optional(Schema.Union([TextOrList, Schema.Array(Bag)])),
});
export const Lando3Image = open({
  imagefile: optional(Text),
  dockerfile: optional(Text),
  tag: optional(Text),
  buildx: optional(Schema.Boolean),
  buildkit: optional(Schema.Boolean),
  ssh: optional(Schema.Union([Toggle, Strings, Bag])),
  args: optional(Schema.Union([Environment, Text])),
  context: optional(
    Schema.Union([Schema.Array(Schema.Union([Text, ImageContextEntry])), Text, ImageContextEntry]),
  ),
  groups: optional(Schema.Array(Bag)),
  steps: optional(
    Schema.Array(
      open({
        instructions: optional(Schema.Union([TextOrList, Schema.Array(Bag)])),
        group: optional(Text),
        weight: optional(Schema.Number),
        user: optional(Text),
      }),
    ),
  ),
});
const api4 = {
  api: Schema.Literal(4),
  type: optional(Schema.Literals(["lando", "l337"])),
  primary: optional(Schema.Boolean),
  image: optional(Schema.Union([Text, Lando3Image])),
  mounts: optional(Mounts),
  mount: optional(Mounts),
  storage: optional(Mounts),
  "persistent-storage": optional(Mounts),
  appMount: optional(Schema.Union([Toggle, Mount])),
  appmount: optional(Schema.Union([Toggle, Mount])),
  "app-mount": optional(Schema.Union([Toggle, Mount])),
  certs: optional(Schema.Union([Toggle, open({ cert: optional(TextOrList), key: optional(TextOrList) })])),
  security: optional(
    open({
      ca: optional(TextOrList),
      cas: optional(TextOrList),
      "certificate-authority": optional(TextOrList),
      "certificate-authorities": optional(TextOrList),
    }),
  ),
  endpoints: optional(Schema.Union([Bag, Schema.Array(Schema.Union([Text, Bag]))])),
  healthcheck,
  hostnames: optional(Strings),
  packages: optional(record(Schema.Boolean)),
  build: optional(open({ image: optional(Command), app: optional(Command), dockerfile: optional(Text) })),
  user: optional(Text),
  command: optional(TextOrList),
  entrypoint: optional(TextOrList),
  working_dir: optional(Text),
  tty: optional(Schema.Boolean),
  stdin_open: optional(Schema.Boolean),
  environment: optional(Environment),
  ports: optional(Schema.Array(Schema.Union([Port, Bag]))),
  volumes: optional(Schema.Union([Strings, Bag])),
  networks: optional(Schema.Union([Strings, Bag])),
  labels: optional(Environment),
  overrides: optional(Bag),
  scanner,
  home: optional(Schema.Unknown),
};
export const Lando3Api4Service = open(api4);
export const isApi4Key = (key: string): boolean => Object.hasOwn(api4, key);
export type Lando3Api4Service = typeof Lando3Api4Service.Type;

/** The record branch retains future APIs and malformed fields without claiming a typed family. */
export const Lando3Service = Schema.Union([
  Lando3Api3CatalogService,
  Lando3Api3RawService,
  Lando3Api4Service,
  Bag,
  Tagged,
  Schema.Boolean,
  Schema.Null,
  Schema.String,
  Schema.Number,
  Schema.Array(Schema.Unknown),
]);
export type Lando3Service = typeof Lando3Service.Type;

export const Lando3ToolingEntry = open({
  service: optional(TextOrList),
  cmd: optional(Command),
  description: optional(Text),
  dir: optional(Text),
  env: optional(Environment),
  user: optional(Text),
  level: optional(Text),
  options: optional(record(Bag)),
  usage: optional(Text),
  examples: optional(Strings),
  interactive: optional(Schema.Union([Schema.Boolean, Bag])),
  disabled: optional(Schema.Boolean),
  stdio: optional(Schema.Unknown),
  positionals: optional(record(Bag)),
});
export type Lando3ToolingEntry = typeof Lando3ToolingEntry.Type;
export const Lando3Tooling = record(
  Schema.Union([Lando3ToolingEntry, Text, Schema.Boolean, Schema.Null, Bag]),
);
export const Lando3Events = record(Schema.Array(Schema.Union([Text, CommandMap])));
export const Lando3ProxyRoute = open({
  hostname: optional(Text),
  port: optional(Port),
  pathname: optional(Text),
  middlewares: optional(
    Schema.Array(open({ name: optional(Text), key: optional(Text), value: optional(Schema.Unknown) })),
  ),
});
export const Lando3Proxy = record(Schema.Array(Schema.Union([Text, Lando3ProxyRoute])));

export const Lando3LandofileShape = open({
  name: optional(Text),
  recipe: optional(Text),
  config: optional(Bag),
  services: optional(record(Lando3Service)),
  tooling: optional(Lando3Tooling),
  events: optional(Lando3Events),
  proxy: optional(Lando3Proxy),
  compose: optional(TextOrList),
  excludes: optional(Strings),
  env_file: optional(TextOrList),
  keys: optional(Schema.Union([Schema.Boolean, Strings])),
  plugins: optional(record(Text)),
  pluginDirs: optional(Strings),
  volumes: optional(Bag),
  networks: optional(Bag),
  landoFile: optional(Text),
  preLandoFiles: optional(Strings),
  postLandoFiles: optional(Strings),
});
export type Lando3LandofileShape = typeof Lando3LandofileShape.Type;
/** Narrow with Lando3LandofileShape for typed fields; malformed documents remain intact records. */
export const Lando3Landofile = Schema.Union([Lando3LandofileShape, Bag]);
export type Lando3Landofile = typeof Lando3Landofile.Type;
export interface Lando3DecodeResult {
  readonly landofile: Lando3Landofile;
  /** Keys no shape here names. */
  readonly unknownKeys: ReadonlyArray<Lando3Path>;
  /** The unknown keys Lando 3 certainly ignored. A service's lowerer reports the others. */
  readonly ignoredKeys: ReadonlyArray<Lando3Path>;
  readonly tags: ReadonlyArray<{ readonly path: Lando3Path; readonly tag: string }>;
}

const UnknownService = Schema.Struct({ api: optional(Schema.Unknown), type: optional(Schema.Unknown) });
const serviceAst = (value: Readonly<Record<string, unknown>>): SchemaAST.AST => {
  switch (value.api ?? 3) {
    case 3:
      return value.type === "lando" || value.type === "compose"
        ? Lando3Api3RawService.ast
        : Lando3Api3CatalogService.ast;
    case 4:
      return value.type === undefined || value.type === "lando" || value.type === "l337"
        ? Lando3Api4Service.ast
        : UnknownService.ast;
    default:
      return UnknownService.ast;
  }
};

/** Whether Lando 3 may have used a service key these shapes do not name. */
const mayRead = ({ api = 3, type }: Readonly<Record<string, unknown>>, key: string): boolean => {
  // Lando 3 handed an `l337` service to Compose whole.
  if (api === 4) return type === "l337";
  // Without a type, it can change a Compose service from an earlier file.
  if (api === 3 && type === undefined && key === "services") return true;
  // Only a plugin knows what its own type reads.
  return api === 3 && (BUILDER_INTERNALS.has(key) || (typeof type === "string" && !isLando3Builder(type)));
};

/** Choose a structural branch even when a modeled field has an unexpected value. */
const structuralAst = (ast: SchemaAST.AST | undefined, value: unknown): SchemaAST.AST | undefined => {
  if (ast === undefined) return undefined;
  if (ast.encoding !== undefined) return structuralAst(SchemaAST.toEncoded(ast), value);
  switch (ast._tag) {
    case "Suspend":
      return structuralAst(ast.thunk(), value);
    case "Union":
      return ast.types
        .map((member) => structuralAst(member, value))
        .find(
          (member) =>
            (Predicate.isObject(value) && !isLegacyTagged(value) && member?._tag === "Objects") ||
            (Array.isArray(value) && member?._tag === "Arrays"),
        );
    default:
      return ast;
  }
};

/**
 * Object.entries preserves parser insertion order except integer-like keys, whose
 * ECMAScript numeric order is stable. Unknown subtrees contribute only their root
 * path, but are still walked for tags. Markers themselves are always opaque.
 */
export const decodeLando3Landofile = (value: unknown): Lando3DecodeResult => {
  const unknownKeys: Lando3Path[] = [];
  const ignoredKeys: Lando3Path[] = [];
  const tags: Array<{ readonly path: Lando3Path; readonly tag: string }> = [];
  const ancestors = new Set<object>();
  const visit = (node: unknown, path: Lando3Path, shape: SchemaAST.AST | undefined): void => {
    if (isLegacyTagged(node)) {
      tags.push({ path, tag: node.tag });
      return;
    }
    if (typeof node !== "object" || node === null || ancestors.has(node)) return;
    ancestors.add(node);
    const ast = structuralAst(shape, node);
    if (Array.isArray(node)) {
      node.forEach((item: unknown, index) => {
        visit(
          item,
          [...path, index],
          ast?._tag === "Arrays" ? (ast.elements[index] ?? ast.rest[0]) : undefined,
        );
      });
    } else if (Predicate.isObject(node) && !isLegacyTagged(node)) {
      const isService = path.length === 2 && path[0] === "services" && shape !== undefined;
      const selected = isService ? serviceAst(node) : ast;
      for (const [key, child] of Object.entries(node)) {
        const childPath = [...path, key];
        const fields = selected?._tag === "Objects" ? selected : undefined;
        const field = fields?.propertySignatures.find((property) => property.name === key);
        const bag = fields?.propertySignatures.length === 0 ? fields.indexSignatures[0]?.type : undefined;
        const ignored = path.length === 0 && key.startsWith("x-");
        const isKnown = field !== undefined || bag !== undefined || ignored;
        if (fields !== undefined && !isKnown) {
          unknownKeys.push(childPath);
          if (!(isService && mayRead(node, key))) ignoredKeys.push(childPath);
        }
        visit(child, childPath, ignored ? undefined : (field?.type ?? bag));
      }
    }
    ancestors.delete(node);
  };
  visit(value, [], Lando3LandofileShape.ast);
  // Checking the schema without projecting a new object retains marker and alias identity.
  const landofile = Schema.is(Lando3Landofile)(value) ? value : {};
  return { landofile, unknownKeys, ignoredKeys, tags };
};
