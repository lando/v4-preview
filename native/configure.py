"""Wire command packages at build time. Never load user files or run package scripts."""
import json
import os
import re
import runpy
import subprocess
import sys
from pathlib import Path


os.chdir(Path(__file__).resolve().parent)
version = os.environ.get("LANDO_CORE_VERSION", "4.0.0-dev+native")
bun = Path("../.bun-version").read_text().strip()
if not all(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?", v) for v in (version, bun)):
    raise SystemExit("Invalid version stamp")
Path("cli/stamp.blood").write_text(f'''namespace lando
fn version() -> str {{ "{version}" }}
fn catalog_bun() -> str {{ "{bun}" }}
''')

# Blood 0.0.26 rejects standalone toolchain pins on workspace members.
# Preserve the owner's independent build and inherit the identical root pin.
def stage_member(name, source=None):
    source = Path(source or name)
    dest = Path(".local") / name
    if dest.parent.is_symlink() or dest.is_symlink():
        raise SystemExit("Refusing symlinked member staging directory")
    dest.mkdir(parents=True, exist_ok=True)
    files = {p.name: p.read_text() for p in source.glob("*.blood")}
    if name == "config":
        pin = '    toolchain: "0.0.26"\n'
        manifest = files["package.blood"]
        workspace_lock = Path("package.lock").read_text()
        config_lock = (source / "package.lock").read_text()
        # The workspace also locks the SDK's archive reader.
        blocks = re.findall(r"    LockedDep \{[^}]*\}", config_lock)
        if manifest.count(pin) != 1 or not blocks or not all(workspace_lock.count(block) == 1 for block in blocks):
            raise SystemExit("Review config toolchain and dependency lock")
        files["package.blood"] = manifest.replace(pin, "")
    if name == "templates":
        manifest = files["package.blood"]
        entry = '    entry: "templates.main"\n    caps: [.Env, .Stdio]\n'
        main = 'pub fn main()'
        if manifest.count(entry) != 1 or files["main.blood"].count(main) != 1:
            raise SystemExit("Review template standalone entry and capabilities")
        files["package.blood"] = manifest.replace(entry, '    caps: [.Stdio]\n')
        code = files["main.blood"]
        start = code.index(main)
        end = code.index("\n}\n", start) + 3
        files["main.blood"] = code[:start] + code[end:]
        files["catalog.blood"] = Path("templates/root-catalog.blood.in").read_text()
        files["publish.c"] = (source / "publish.c").read_text()
        files["darwin_preview.h"] = (source / "darwin_preview.h").read_text()
    for p in dest.iterdir():
        if p.is_symlink() or not p.is_file() or p.name not in files:
            raise SystemExit(f"Unexpected {name} staging entry {p}")
    for filename, data in files.items():
        path = dest / filename
        if not path.exists() or path.read_text() != data:
            path.unlink(missing_ok=True)
            path.write_text(data)


stage_member("config")
stage_member("configcli", "config/configcli")
stage_member("templates", "templates/app")
for name, source in [("selection", "provider/selection"), ("identity", "provider/identity"),
                     ("doctorread", "provider/doctorread")]:
    stage_member(name, source)
runpy.run_path("doctor_source.py")["stage_doctor"](Path.cwd())
if Path("fetch/stage.py").is_file():
    runpy.run_path("fetch/stage.py")["stage"](Path.cwd())

catalog = json.loads(Path("catalog.json").read_text())
# Native plugin commands use the same catalog and collision checks as core.
native_plugins = json.loads(Path("sdk/commands.json").read_text()) if Path("cli/installed_registry.blood").is_file() else {}
# Native packages are not npm plugins. Give them their own command IDs;
# never route a catalogued meta command to the native registry.
native_ids = set(native_plugins)
for row in catalog["commands"]:
    for token in native_ids.intersection(row):
        if row[0] != f"meta:{token}":
            raise SystemExit(f"Native plugin command collides with the reference catalog: {token}")
        row.remove(token)
catalog["commands"].extend([token] for token in sorted(native_ids))
aliases = {alias for row in catalog["commands"] for alias in row[1:]}
commands = "\n".join(" ".join(row) for row in catalog["commands"])


def literal(text):
    if '"#' in text:
        raise SystemExit("Unsafe catalog string delimiter")
    return 'r#"' + text + '"#'

if Path("setup/nft.blood").is_file():
    nft = json.loads(Path("../plugins/provider-lando/nft-versions.json").read_text())
    with open("setup/nft-pins.blood", "w") as out:
        print("namespace setup", file=out)
        print("const NFT_VERSION: str = " + literal(nft["toolVersion"]), file=out)
        print("fn nft_packages(platform: str) -> Vec<NftPackage> { match platform {", file=out)
        for platform, packages in nft["packages"].items():
            print(f"    {literal(platform)} => [", file=out)
            for entry in packages:
                print("        NftPackage { " + ", ".join([
                    "url: " + literal(entry["url"]), "sha256: " + literal(entry["sha256"]),
                    "size: " + str(entry["sizeBytes"]), "filename: " + literal(entry["filename"]),
                ]) + " },", file=out)
            print("    ],", file=out)
        print("    _ => [],\n} }", file=out)

with open("cli/catalog.blood", "w") as out:
    print("namespace lando\n", file=out)
    # The platform driver runs Python in isolated mode without local imports.
    # Reduced fixture hosts omit both product handlers and their catalog inputs.
    for handler, module in [("recipes", "recipe_catalog.py"), ("recipes", "recipe_defaults.py"), ("templates", "template_catalog.py")]:
        if Path(f"cli/{handler}.blood").is_file():
            runpy.run_path(str(Path(module).resolve()))["emit"](out)
    if Path("cli/init_skills.blood").is_file():
        pack = Path("../engine/src/operations/agent-skills-pack.ts").read_text(encoding="utf-8")
        body = re.search(r"export const AGENT_SKILLS_SKILL_BODY = `((?:\\`|[^`\\])*)`;", pack)
        if body is None or "${" in body[1]:
            raise SystemExit("Review changed bundled agent skill pack literal")
        print("fn bundled_agent_skill() -> str { " + literal(body[1].replace(r"\`", "`")) + " }\n", file=out)
    print("fn aliases() -> str { " + literal(commands) + " }\n", file=out)
    if Path("cli/mcp.blood").is_file():
        print("fn mcp_specs() -> str { " + literal(Path("mcp-catalog.json").read_text().strip()) + " }\n", file=out)
    print("fn page_data(topic: str) -> str {", file=out)
    pages = {**catalog["pages"], **catalog["builtins"]}
    if native_plugins:
        diagnostics = []
        for token, spec in native_plugins.items():
            usage = ["lando", token]
            for arg in spec.get("args", []):
                usage.append(arg["name"] if arg.get("required") else f'[{arg["name"]}]')
            flags = []
            for flag in spec.get("flags", []):
                term = "--" + flag["name"] + ("=VALUE" if flag["kind"] == "option" else "")
                usage.append(term if flag.get("required") else f"[{term}]")
                flags.append(dict(term=term, summary=flag["description"], aside=""))
            if spec.get("tail") == "command":
                usage.append("[-- ARGS...]")
            sections = [dict(title="FLAGS", intro="", rows=flags)] if flags else []
            pages[token] = dict(usage=" ".join(usage), sections=sections, summary=spec["summary"], destructive="", footer=[])
            diagnostics.append(dict(term=token, summary=spec["summary"], aside=""))
            catalog["commandsMeta"][token] = dict(spec, id=token, spellings=[token], formats=["text", "json"])
        plugin = pages["plugin"]
        pages["plugin"] = {**plugin, "sections": [dict(title="NATIVE PLUGINS", intro="", rows=diagnostics)]}
        for section in pages["--all"]["sections"]:
            rows = [row for row in section["rows"] if not row["term"].startswith(("plugin:", "meta:plugin:"))]
            section["rows"] = sorted(rows + diagnostics, key=lambda row: row["term"])
    for topic, page in pages.items():
        # Help is built solely from reviewed static text. Reject control bytes
        # before encoding can conceal them in the generated raw string.
        data = json.dumps(page, ensure_ascii=False, separators=(",", ":"))
        if re.search(r'\\(?:[bfnrt]|u00[01])', data) or not data.isprintable():
            raise SystemExit("Unsafe control character in help metadata")
        print(f'    if topic == {literal(topic)} {{ return {literal(data)} }}', file=out)
    print('    ""\n}', file=out)
    print("fn command_spec(id: str) -> str {", file=out)
    for command_id, spec in (catalog.get("commandsMeta") or {}).items():
        data = json.dumps(spec, ensure_ascii=False, separators=(",", ":"))
        if re.search(r'\\(?:[bfnrt]|u00[01])', data) or not data.isprintable():
            raise SystemExit("Unsafe control character in command metadata")
        print(f'    if id == {literal(command_id)} {{ return {literal(data)} }}', file=out)
    print('    ""\n}', file=out)
    spellings = [(token, token) for token in native_ids]
    for command_id, spec in (catalog.get("commandsMeta") or {}).items():
        for spelling in spec.get("spellings") or [command_id]:
            if spelling not in native_ids:
                spellings.append((spelling, command_id))
    if Path("cli/fold.blood").is_file():
        spellings.append(("experimental:config:fold", "experimental:config:fold"))
    spellings.sort()
    print("fn spelling_owner(token: str) -> str {", file=out)
    for spelling, command_id in sorted(set(spellings)):
        print(f'    if token == {literal(spelling)} {{ return {literal(command_id)} }}', file=out)
    print('    ""\n}', file=out)
    print('fn help_topics() -> str { ' + literal(" ".join(catalog["pages"])) + ' }', file=out)
    print('fn fixed_aliases() -> str { ' + literal(" ".join(catalog["fixed"])) + ' }', file=out)


# Workspace membership and dependency grants live in the tracked Blood manifests.
# Only reviewed command owners may contribute routes. Libraries cannot opt in.
RESERVED = {
    "meta:version", "help", "meta:completion", "__internal:complete", "experimental:config:fold",
    "app:config", "app:config:validate", "app:config:lint", "app:trust", "meta:recipes:list", "meta:recipes:describe", "meta:templates:describe", "apps:create", "apps:init",
    "app:start", "app:stop", "app:restart", "app:rebuild", "app:destroy", "app:info", "app:exec", "apps:list",
    "app:open", "app:check", "app:share", "app:share:list", "app:share:stop", "meta:mcp",
}


# The product owns direct help for compiled commands. A standalone fixture
# with its own dispatcher can register the same IDs for isolated comparisons.
plugin_ids = {row[0] for row in catalog["commands"]} - catalog["builtins"].keys() - native_ids
occupied = aliases | catalog["builtins"].keys() | catalog["pages"].keys() | RESERVED
occupied.update(native_ids)
RESERVED.update(native_ids)
if Path("cli/help.blood").is_file():
    RESERVED.update(plugin_ids)


def write_handlers():
    # Direct-call glue. Blood cannot store needs-bearing function values.
    rows = [
        ("meta:version", "print_version(inv, host)"),
        ("meta:completion", "completion_script(inv)"),
        ("meta:events:follow", "events_follow(id, inv)"),
        ("meta:plugin:unlink", "unlink_plugin(id, inv)"),
        ("meta:plugin:publish", "publish_plugin(id, inv)"),
        ("meta:shellenv", "shellenv(inv)"),
        ("app:cache:refresh", "refresh_app_cache(inv)"),
        ("app:checkpoint:list", "checkpoint_command(id, inv)"),
        ("app:checkpoint:create", "checkpoint_command(id, inv)"),
        ("app:storage:list", "storage_list(id, inv)"),
        ("app:storage:prune", "storage_prune(id, inv)"),
        ("app:includes:update", "includes_without_pins(id, inv)"),
        ("app:includes:verify", "includes_without_pins(id, inv)"),
        ("github-actions:list", "workflow_list(id, inv)"),
        ("schedule:list", "schedule_list(id, inv)"),
        ("meta:setup", "run_setup(inv)"),
        ("meta:config", "meta_config(id, inv)"),
        ("meta:global:config", "global_config(id, inv)"),
        ("meta:global:config:validate", "global_config(id, inv)"),
        ("meta:global:config:set", "global_config_write(id, inv)"),
        ("meta:global:config:unset", "global_config_write(id, inv)"),
        ("meta:global:config:edit", "global_config_write(id, inv)"),
        ("meta:global:list", "global_list(inv)"),
        ("meta:global:status", "observed_global(id, inv)"),
        ("meta:global:info", "observed_global(id, inv)"),
        ("meta:global:start", "global_start(inv)"),
        ("meta:global:stop", "global_stop(inv)"),
        ("meta:global:restart", "global_restart(inv)"),
        ("meta:global:rebuild", "global_rebuild(inv)"),
        ("meta:global:destroy", "global_destroy(inv)"),
        ("app:config:describe", 'describe_config_command(id, inv, "Landofile")'),
        ("meta:global:config:describe", 'describe_config_command(id, inv, "Global Landofile")'),
        ("meta:recipes:list", "recipes(id, inv)"),
        ("meta:recipes:describe", "recipes(id, inv)"),
        ("meta:templates:describe", "describe_template(inv, host)"),
        ("meta:templates:trust", "template_trust_list(id, inv)"),
        ("apps:scratch:list", "scratch_list(id, inv)"),
        ("app:config", "app_config_read(id, inv)"),
        ("app:config:set", "app_config_mutation(id, inv)"),
        ("app:config:unset", "app_config_mutation(id, inv)"),
        ("app:config:edit", "app_config_mutation(id, inv)"),
        ("app:config:explain", "app_config_explain(id, inv)"),
        ("app:config:migrate", "app_config_migrate(id, inv)"),
        ("app:config:translate", "app_config_translate(id, inv)"),
        ("app:config:validate", "app_config_validate(id, inv)"),
        ("app:config:lint", "lint(inv)"),
        ("app:remote:list", "app_remote(id, inv)"),
        ("app:remote:add", "app_remote(id, inv)"),
        ("app:remote:remove", "app_remote(id, inv)"),
        ("app:remote:test", "app_remote(id, inv)"),
        ("app:remote:setup", "app_remote(id, inv)"),
        ("app:remote:env:list", "app_remote(id, inv)"),
        ("app:pull", "app_remote(id, inv)"),
        ("app:push", "app_remote(id, inv)"),
        ("app:agent:skills:install", "app_skills(id, inv)"),
        ("app:agent:skills:update", "app_skills(id, inv)"),
        ("app:agent:skills:remove", "app_skills(id, inv)"),
        ("app:trust", "app_trust(inv)"),
        ("experimental:config:fold", "fold(inv)"),
        ("meta:doctor", "doctor(id, inv)"),
    ]
    with open("cli/handlers.blood", "w") as out:
        print("namespace lando\n", file=out)
        print("""fn run_registered(id: str, inv: Invocation, host: ui.Host) -> Option<support.Response> needs {
    ProjectReader, InstalledRegistry, PluginBudget, sdk.PluginStore, sdk.PluginWorker,
    EnvironmentNames, HostSignals, CompletionSymbols, ConfigEditFiles, templates.Publication, std.sys.Env, std.sys.Fs, std.sys.Tty, std.sys.Process, std.sys.Clock,
    engineapi.UnixConnector, std.sys.Unix, std.sys.Net, std.sys.Dns, std.sys.Poll, std.sys.Random, std.os.Libc, std.sys.Stdio, acquire.Sources, state.StateHost, fetch.Native, fetch.CertificateCrypto, router.CertificateCrypto, router.RouteProof,
    helper_payload.HelperPayload } {""", file=out)
        for command_id, call in rows:
            print(f'    if id == "{command_id}" {{ return .Some({call}) }}', file=out)
        print("    .None\n}\n", file=out)
        print("""fn run_special(inv: Invocation) -> Option<support.Response> needs { engineapi.UnixConnector, std.sys.Net, std.sys.Poll, EnvironmentNames, CompletionSymbols, DoctorHost, StartStateSymbols, provider.Transport, std.sys.Env, std.sys.Fs, std.sys.Tty,
    ProjectReader, InstalledRegistry, PluginBudget, sdk.PluginStore, sdk.PluginWorker, std.sys.Clock, state.StateHost } {
    if describe_bundled_create(inv) is .Some(response) { return .Some(response) }
    if destroy_preview_args(inv) { return .Some(destroy_preview()) }
    if canonical(inv.command) == "app:start" && project_operation(inv) is .Some(response) { return .Some(response) }
    .None
}""", file=out)


def write_routes(owners):
    routes = {}
    for name in owners:
        if not re.fullmatch("[a-z][a-z0-9_]*", name):
            raise SystemExit(f"Invalid package name {name}")
        manifest = Path(name) / "commands.txt"
        for token in manifest.read_text().splitlines():
            if (not re.fullmatch("[a-z_][a-z0-9:_-]*", token)
                    or token in routes or token in aliases or token in RESERVED):
                raise SystemExit(f"Invalid or duplicate command {token!r} in {manifest}")
            routes[token] = name

    with open("cli/routes.blood", "w") as out:
        print("namespace lando\n", file=out)
        taken = sorted((occupied | routes.keys()) - {""})
        print("fn occupied_commands() -> str { " + literal(" ".join(taken)) + " }", file=out)
        print("fn compiled_commands() -> str { " + literal(" ".join(sorted(plugin_ids))) + " }", file=out)
        print("fn route(id: str, args: Vec<str>) -> Option<support.Response> {", file=out)
        for token, package in routes.items():
            print(f'    if id == "{token}" {{ return .Some({package}.run(args)) }}', file=out)
        print('    .None\n}', file=out)


def embed_helper_payload():
    helper = Path("../core/container-helper/dist")
    if (helper / "linux-x64/lando-container-helper").is_file():
        subprocess.run([sys.executable, "-B", "helper-payload/embed.py", "--dist", str(helper)], check=True)
        return
    stub_c = Path("helper-payload/payload.c")
    if not stub_c.is_file():
        stub_c.write_text(
            "#include <stddef.h>\n"
            "unsigned long long lando_router_helper_payload_len(unsigned int arch) { (void)arch; return 0; }\n"
            "unsigned long long lando_router_helper_payload_copy(unsigned int arch, unsigned char *out, size_t out_len) {"
            " (void)arch; (void)out; (void)out_len; return 0; }\n"
        )


if __name__ == "__main__":
    embed_helper_payload()
    write_handlers()
    write_routes(())
