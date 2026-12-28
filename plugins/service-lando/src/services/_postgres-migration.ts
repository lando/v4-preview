import {
  DATA_MIGRATION_NOTE_MARKER,
  DATA_MIGRATION_REASON_MARKER,
  type ServiceDataMigration,
} from "@lando/sdk/schema";

/**
 * Moves a PostgreSQL data directory to a newer major version. A new server can't open an old one's files
 * and the official images hold one version each, so the old image writes a dump and the new image loads it
 * into a fresh data directory. Both run as root with bash, which the official Debian and Alpine images and
 * the images built on them all have.
 *
 * The dump stream is a line that names the format, `key:value` lines (free text in base64), `begin:`, the
 * output of pg_dumpall, and one last statement that psql reaches only after everything before it worked.
 */

const FORMAT = "lando-postgres-dump:1";
const COMPLETE = "lando-postgres-dump-complete";

const COMMON = `set -euo pipefail
unset LC_ALL PGDATABASE PGUSER PGHOST PGPORT PGSERVICE PGPASSWORD PGCLIENTENCODING
# A database or role can carry settings that would stop a dump, a load, or the queries here.
export PGOPTIONS='-c default_transaction_read_only=off -c statement_timeout=0'
data=$LANDO_DATA_DIR
major=$(postgres --version | sed 's/^[^0-9]*\\([0-9]*\\).*/\\1/')
work=$(mktemp -d /tmp/lando-migration.XXXXXX)
fail() { printf '${DATA_MIGRATION_REASON_MARKER} %s\\n' "$(printf '%s ' "$@" | tr -s '[:space:]' ' ' | sed 's/ $//')" >&2; exit 1; }
note() { printf '${DATA_MIGRATION_NOTE_MARKER} %s\\n' "$(printf '%s ' "$@" | tr -s '[:space:]' ' ' | sed 's/ $//')" >&2; }
b64() { base64 | tr -d '\\n'; }
unb64() { printf %s "$1" | base64 -d; }
# Runs a server or client as the account that owns the data directory.
as() {
  if command -v gosu >/dev/null; then gosu "$account" "$@"
  elif command -v su-exec >/dev/null; then su-exec "$account" "$@"
  else setpriv --reuid="$(printf %s "$account" | cut -d: -f1)" --regid="$(printf %s "$account" | cut -d: -f2)" --clear-groups "$@"
  fi
}
# A database name can look like connection options, so it is always passed as a quoted one.
conn() { printf "dbname='%s'" "$(printf %s "$1" | sed "s/[\\\\\\\\']/\\\\\\\\&/g")"; }
sql() { PGOPTIONS="$PGOPTIONS -c search_path=pg_catalog" as psql -XAtq -v ON_ERROR_STOP=1 -h "$work" -U "$boot" -d "$(conn "$1")" -c "$2"; }
last_error() {
  local line
  line=$(sed -n 's/^.*\\(FATAL\\|PANIC\\): *//p' "$1" 2>/dev/null | tail -n 1)
  [ -n "$line" ] || line=$(tail -n 1 "$1" 2>/dev/null)
  printf %s "\${line:-it gave no reason}"
}

printf 'local all all trust\\n' >"$work/hba"
: >"$work/ident"
# Jobs that extensions run on a schedule would change the data during the copy.
private=(-c "data_directory=$data" -c listen_addresses= -c port=5432 -c "unix_socket_directories=$work" -c external_pid_file= -c logging_collector=off
  -c log_destination=stderr -c lc_messages=C -c archive_mode=off
  -c cron.launch_active_jobs=off -c timescaledb.max_background_workers=0)
[ "$major" -lt 10 ] || private+=(-c max_logical_replication_workers=0)
# Statements hold the app's data, so none of them are logged.
server=("\${private[@]}" -c "hba_file=$work/hba" -c "ident_file=$work/ident" -c ssl=off -c autovacuum=off -c log_statement=none
  -c log_min_duration_statement=-1 -c log_min_error_statement=panic -c dynamic_shared_memory_type=mmap)
# The settings the service gives its server as arguments. The ones above win.
given=("$@")
# Prints what is wrong with a setting, if this server doesn't take it.
problem() {
  local out
  ! out=$(as postgres -D "$data" -c "$1" -C data_directory 2>&1) || return 0
  printf '%s\\n' "$out" | sed -n 's/^\\(postgres\\|.*\\(LOG\\|FATAL\\)\\): *//p' | head -n 1
}
start_server() { as pg_ctl -D "$data" -l "$work/log" -w -t 86400 -o "$(printf '%q ' "$@")" start >/dev/null 2>&1; }

# What a database holds, to compare both sides. An extension's own objects differ by its version.
objects_sql="
select md5(coalesce(string_agg(k, chr(10) order by k collate \\"C\\"), '')) from (
  select concat_ws(' ', c.relkind, to_json(n.nspname::text), to_json(c.relname::text)) as k
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    and not exists (select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
  union all select 'large objects ' || count(*) from pg_largeobject_metadata) o"
roles_sql="
select md5(string_agg(k, chr(10) order by k collate \\"C\\")) from (
  select concat_ws(' ', to_json(rolname::text), rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication,
    rolbypassrls, rolconnlimit, rolpassword, to_json(rolvaliduntil at time zone 'UTC')) as k
  from pg_authid where rolname !~ '^pg_'
  union all select distinct concat_ws(' ', 'member', to_json(pg_get_userbyid(roleid)::text), to_json(pg_get_userbyid(member)::text))
  from pg_auth_members where pg_get_userbyid(member) !~ '^pg_') r"
# Settings in files of the data directory. The last one of a name wins.
settings_sql="
select concat_ws(':', 'setting', case when sourcefile ~ '/postgresql[.]auto[.]conf\\$' then 'auto' else 'conf' end,
  name, replace(encode(textsend(setting), 'base64'), chr(10), ''))
from (select distinct on (lower(name)) * from pg_file_settings
  where name is not null and strpos(sourcefile, current_setting('data_directory') || '/') = 1
  order by lower(name), seqno desc) s
where lower(name) not in ('data_directory', 'config_file', 'hba_file', 'ident_file', 'external_pid_file')"
`;

const DUMP = `${COMMON}account=$(stat -c %u:%g "$data")
owner=\${account%%:*}
# The server refuses to run as an account without a name.
id -un "$owner" >/dev/null 2>&1 || echo "lando:x:$account::/:/bin/sh" >>/etc/passwd
chown -R "$account" "$work"
running='' child=''
stop_server() {
  [ -n "$running" ] || return 0
  as pg_ctl -D "$data" -m fast -w -t 86400 stop >/dev/null 2>&1 || as pg_ctl -D "$data" -m immediate -w stop >/dev/null 2>&1
  running=''
}
cleanup() {
  trap '' TERM INT HUP
  [ -z "$child" ] || kill "$child" 2>/dev/null || true
  stop_server || true
}
trap cleanup EXIT
trap 'exit 143' TERM INT HUP

# PostgreSQL 10 renamed pg_xlog to pg_wal, and 12 replaced recovery.conf.
[ ! -L "$data/pg_wal" ] && [ ! -L "$data/pg_xlog" ] || fail separate-wal
[ ! -e "$data/standby.signal" ] && [ ! -e "$data/recovery.conf" ] || fail standby
# Only the server itself knows the name of its first superuser. This also finishes crash recovery.
first_superuser() {
  as postgres --single -D "$data" "$@" template1 >"$work/boot" 2>"$work/single" \\
    <<<"select 'lando-boot=' || encode(textsend(rolname::text), 'hex') || ';' from pg_authid where oid = 10"
}
# Logical replication slots need this WAL level.
server+=(-c wal_level=logical)
# The settings and libraries can be meant for the new version, so the old server also starts without them.
arguments=()
for line in "\${given[@]}"; do [ -n "$(problem "$line")" ] || arguments+=(-c "$line"); done
running=1
if ! first_superuser "\${arguments[@]}" "\${server[@]}" || ! start_server "\${arguments[@]}" "\${server[@]}"; then
  first_superuser "\${server[@]}" || fail old-server "$(last_error "$work/single")"
  start_server "\${server[@]}" || fail old-server "$(last_error "$work/log")"
fi
unhex() { printf '%b' "$(printf %s "$1" | sed 's/../\\\\x&/g')"; }
boot=$(sed -n 's/^.*"lando-boot=\\([0-9a-f]*\\);".*$/\\1/p' "$work/boot")
[ -n "$boot" ] || fail old-server "$(last_error "$work/single")"
boot=$(unhex "$boot")

names() { sql template1 "select string_agg(distinct quote_ident($1), ', ') from $2"; }
found=$(names spcname "pg_tablespace where spcname not in ('pg_default', 'pg_global')")
[ -z "$found" ] || fail tablespaces "$found"
found=$(names datname "pg_database where not datallowconn and datname <> 'template0' and datconnlimit <> -2")
[ -z "$found" ] || fail closed-database "$found"
found=$(names database pg_prepared_xacts)
[ -z "$found" ] || fail prepared-transactions "$found"

provider="'c'" locale="''" rules="''"
[ "$major" -lt 15 ] || provider=datlocprovider locale=daticulocale
[ "$major" -lt 16 ] || rules=daticurules
[ "$major" -lt 17 ] || locale=datlocale
locales="(select *, $provider::text as provider, coalesce($locale, '') as locale, coalesce($rules, '') as rules from pg_database)"
encoded() { printf "replace(encode(textsend((%s)::text), 'base64'), chr(10), '')" "$1"; }

found=$(names slot_name pg_replication_slots)
[ -z "$found" ] || note slots "$found"
if [ "$major" -ge 10 ]; then
  found=$(names subname pg_subscription)
  [ -z "$found" ] || note subscriptions "$found"
fi

echo '${FORMAT}'
echo "from:$major"
echo "boot:$(printf %s "$boot" | b64)"
[ "$owner" = "$(id -u postgres)" ] || echo "owner:$account"
echo "checksums:$(sql template1 'show data_checksums')"
echo "hba:$(b64 <"$data/pg_hba.conf")"
echo "ident:$(b64 <"$data/pg_ident.conf")"
sql template1 "
  select concat_ws(':', 'template', pg_encoding_to_char(encoding), $(encoded datcollate), $(encoded datctype), provider,
    $(encoded locale), $(encoded rules)) from $locales d where datname = 'template1'"
echo "roles:$(sql template1 "$roles_sql")"
sql template1 "$settings_sql"

sql template1 "select encode(textsend(datname::text), 'hex') from pg_database where datallowconn and datconnlimit <> -2 order by oid" >"$work/databases"
while read -r name <&3; do
  name=$(unhex "$name")
  key=$(printf %s "$name" | b64)
  this="convert_from(decode('$key', 'base64'), getdatabaseencoding())"
  echo "database:$key:$(sql "$name" "$objects_sql")"
  sql "$name" "select concat_ws(':', 'extension', $(encoded extname)) from pg_extension"
  # A database with a locale of its own is tried before the load, which can take long.
  sql template1 "
    select concat_ws(':', 'locale', '$key', $(encoded "
      format('ENCODING %L LC_COLLATE %L LC_CTYPE %L', pg_encoding_to_char(d.encoding), d.datcollate, d.datctype)
      || case d.provider when 'i' then format(' LOCALE_PROVIDER icu ICU_LOCALE %L', d.locale)
        when 'b' then format(' LOCALE_PROVIDER builtin BUILTIN_LOCALE %L', d.locale) else '' end"))
    from $locales d, $locales t where t.datname = 'template1' and d.datname = $this
      and (d.encoding, d.datcollate::text, d.datctype::text, d.provider, d.locale)
        <> (t.encoding, t.datcollate::text, t.datctype::text, t.provider, t.locale)"
  # PostgreSQL 15 stopped letting every role create objects in public, and older dumps say nothing about
  # that or about the schema's owner.
  [ "$major" -ge 15 ] || sql "$name" "
    select 'after:$key:' || $(encoded "format('ALTER SCHEMA public OWNER TO %I', pg_get_userbyid(nspowner))")
    from pg_namespace where nspname = 'public' and nspowner <> 10"
  [ "$major" -ge 15 ] || sql "$name" "
    select 'after:$key:' || $(encoded "'GRANT CREATE ON SCHEMA public TO PUBLIC'")
    from pg_namespace, aclexplode(nspacl) a where nspname = 'public' and a.grantee = 0 and a.privilege_type = 'CREATE'"
  # pg_dumpall leaves out what is set on these two databases themselves, and for all roles.
  case $name in template1 | postgres)
    sql template1 "
      with d as (select oid as id, * from pg_database where datname = $this), g as (select d.datname, a.* from d, aclexplode(datacl) a)
      select 'after:$key:' || $(encoded statement) from (
        select 0 as step, format('ALTER DATABASE %I OWNER TO %I', datname, pg_get_userbyid(datdba)) as statement from d
        union all select 1, format('ALTER DATABASE %I CONNECTION LIMIT %s IS_TEMPLATE %s', datname, datconnlimit, datistemplate::text) from d
        union all select 1, format('COMMENT ON DATABASE %I IS %L', datname, shobj_description(id, 'pg_database')) from d
        union all select 2, format('%s SET %I TO %s',
            case when setdatabase = 0 then 'ALTER ROLE ALL' when setrole = 0 then format('ALTER DATABASE %I', datname)
              else format('ALTER ROLE %I IN DATABASE %I', pg_get_userbyid(setrole), datname) end, split_part(entry, '=', 1),
            case when lower(split_part(entry, '=', 1)) in ('search_path', 'temp_tablespaces', 'local_preload_libraries', 'session_preload_libraries')
              then coalesce((select string_agg(quote_literal(case when m[1] like '\\"%' then replace(substr(m[1], 2, length(m[1]) - 2), '\\"\\"', '\\"') else m[1] end), ', ' order by n)
                from regexp_matches(substr(entry, strpos(entry, '=') + 1), '(\\"(?:[^\\"]|\\"\\")*\\"|[^, \\"]+)', 'g') with ordinality r(m, n)), quote_literal(''))
              else quote_literal(substr(entry, strpos(entry, '=') + 1)) end)
          from d join pg_db_role_setting s on setdatabase = d.id or (datname = 'template1' and setdatabase = 0 and setrole = 0),
            unnest(setconfig) entry
        union all select 3, format('REVOKE ALL ON DATABASE %I FROM PUBLIC', datname) from d where datacl is not null
        union all select 4, format('GRANT %s ON DATABASE %I TO %s%s', privilege_type, datname,
            case grantee when 0 then 'PUBLIC' else quote_ident(pg_get_userbyid(grantee)) end,
            case when is_grantable then ' WITH GRANT OPTION' else '' end) from g) s order by step" ;;
  esac
done 3<"$work/databases"

# Files PostgreSQL didn't create, such as a certificate that a setting names.
cd "$data"
files=() large=()
for entry in * .[!.]*; do
  case $entry in
    base | global | PG_VERSION | postgresql.conf | postgresql.auto.conf | current_logfiles | log | lost+found | .lando*) ;;
    pg_commit_ts | pg_dynshmem | pg_logical | pg_multixact | pg_notify | pg_replslot | pg_serial | pg_snapshots) ;;
    pg_stat | pg_stat_tmp | pg_subtrans | pg_tblspc | pg_twophase | pg_wal | pg_xact | pg_hba.conf | pg_ident.conf) ;;
    pg_xlog | pg_clog | pg_log) ;;
    postmaster.pid | postmaster.opts | .s.PGSQL.* | backup_label* | backup_manifest | tablespace_map* | core | core.[0-9]*) ;;
    *)
      [ -e "$entry" ] || continue
      if [ "$(du -sk "./$entry" | cut -f 1)" -le 256 ]; then files+=("./$entry"); else large+=("$entry"); fi ;;
  esac
done
[ \${#large[@]} -eq 0 ] || note files "\${large[@]}"
if [ \${#files[@]} -gt 0 ]; then
  tar -cf "$work/files" "\${files[@]}"
  echo "files:$(b64 <"$work/files")"
fi
cd /

options=(--quote-all-identifiers)
if pg_dumpall --help | grep -q restrict-key; then
  key=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')
  options+=("--restrict-key=$key")
  echo "restrict:$key"
fi
echo begin:
as pg_dumpall -h "$work" -U "$boot" -l template1 "\${options[@]}" 2>"$work/dump" &
child=$!
wait "$child" || { child=''; fail dump-failed "$(sed -n 's/^pg_dump\\(all\\)*: *error: *//p' "$work/dump" | head -n 1)"; }
child=''
stop_server || fail old-server "$(last_error "$work/log")"
echo "SELECT '${COMPLETE}';"
`;

const LOAD = `${COMMON}account=postgres
exec 1>&2

read -r line || fail stream-incomplete
[ "$line" = '${FORMAT}' ] || fail stream-incomplete
databases=() extensions=() locales=() after=() settings=() owner='' files='' restrict='' begun=''
while IFS= read -r line; do
  value=\${line#*:}
  case \${line%%:*} in
    from) from=$value ;;
    boot) boot=$(unb64 "$value") ;;
    owner) owner=$value ;;
    checksums) checksums=$value ;;
    hba) hba=$value ;;
    ident) ident=$value ;;
    template) IFS=: read -r encoding collate ctype provider locale rules <<<"$value" ;;
    roles) roles=$value ;;
    setting) settings+=("$line") ;;
    database) databases+=("$value") ;;
    extension) extensions+=("$value") ;;
    locale) locales+=("$value") ;;
    after) after+=("$value") ;;
    files) files=$value ;;
    restrict) restrict=$value ;;
    begin) begun=1; break ;;
  esac
done
[ -n "$begun" ] || fail stream-incomplete

[ "$major" -gt "$from" ] || fail not-newer
collate=$(unb64 "$collate") ctype=$(unb64 "$ctype") locale=$(unb64 "$locale") rules=$(unb64 "$rules")
install -d -m 700 -o postgres -g postgres "$data"
chown -R postgres "$work"

options=(-D "$data" -U "$boot" -A trust -E "$encoding" "--lc-collate=$collate" "--lc-ctype=$ctype" --no-sync)
[ "$checksums" = off ] || options+=(--data-checksums)
case $provider in
  i) options+=(--locale-provider=icu "--icu-locale=$locale") && [ -z "$rules" ] || options+=("--icu-rules=$rules") ;;
  b) options+=(--locale-provider=builtin "--builtin-locale=$locale") ;;
  *) ! initdb --help | grep -q locale-provider || options+=(--locale-provider=libc) ;;
esac
if ! LC_MESSAGES=C as initdb "\${options[@]}" >"$work/initdb" 2>&1; then
  why=$(sed -n 's/^initdb: error: *//p' "$work/initdb" | head -n 1)
  [ -n "$why" ] || why=$(last_error "$work/initdb")
  case $why in *locale* | *collation* | *encoding*) fail locale-missing "$why" ;; *) fail initdb-failed "$why" ;; esac
fi

arguments=() config_file=''
for line in "\${given[@]}"; do
  why=$(problem "$line")
  # A configuration file can include others that only the service has.
  case $why in '') ;; 'could not '*) continue ;; *) fail new-server "$why" ;; esac
  arguments+=(-c "$line")
  case $line in config_file=*) config_file=1 ;; esac
done
# Some extensions only load into a server that preloads their library, with settings of their own.
for entry in "\${settings[@]}"; do
  IFS=: read -r _ file name value <<<"$entry"
  case $name in shared_preload_libraries | *.*) ;; *) continue ;; esac
  [ "$file" = conf ] && [ -n "$config_file" ] || arguments=(-c "$name=$(unb64 "$value")" "\${arguments[@]}")
done
server=("\${arguments[@]}" "\${server[@]}")
# A crash only costs this copy, so nothing is flushed until the end.
start_server "\${server[@]}" -c fsync=off -c full_page_writes=off -c synchronous_commit=off -c wal_level=minimal \\
  -c max_wal_senders=0 -c max_wal_size=512MB -c min_wal_size=80MB || fail new-server "$(last_error "$work/log")"

for entry in "\${extensions[@]}"; do
  entry=$(unb64 "$entry")
  [ -n "$(sql template1 "select 1 from pg_available_extensions where name = '$(printf %s "$entry" | sed "s/'/''/g")'")" ] ||
    missing="\${missing:+$missing, }$entry"
done
[ -z "\${missing:-}" ] || fail extension-missing "$(printf %s "$missing" | tr -s ', ' '\\n' | sort -u | paste -sd ' ' -)"
for entry in "\${locales[@]}"; do
  sql template1 "CREATE DATABASE lando_locale_probe TEMPLATE template0 $(unb64 "\${entry#*:}")" >/dev/null 2>"$work/locale" ||
    fail locale-missing "$(sed -n 's/^.*ERROR: *//p' "$work/locale" | head -n 1)"
  # A dump has no statement that creates the database postgres.
  if [ "$(unb64 "\${entry%%:*}")" = postgres ]; then
    sql template1 'DROP DATABASE postgres'
    sql template1 'ALTER DATABASE lando_locale_probe RENAME TO postgres'
  else sql template1 'DROP DATABASE lando_locale_probe'
  fi
done

# initdb created the first superuser already. pg_dumpall creates roles before it connects anywhere.
input() {
  local create line
  create="CREATE ROLE \\"$(printf %s "$boot" | sed 's/"/""/g')\\";"
  while IFS= read -r line; do
    [ "$line" != "$create" ] || break
    printf '%s\\n' "$line"
    case $line in '\\connect '*) break ;; esac
  done
  cat
}
if [ -n "$restrict" ] && ! pg_dumpall --help | grep -q restrict-key; then
  unrestricted() { sed "/^\\\\\\\\\\(un\\)\\{0,1\\}restrict $restrict\\$/d"; }
else unrestricted() { cat; }
fi
# TimescaleDB takes a dump with its own rules off, and checks and repairs its catalog afterwards.
if ! input | unrestricted |
  PGOPTIONS="$PGOPTIONS -c timescaledb.restoring=on" as psql -XAtq -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -h "$work" -U "$boot" -d "dbname=template1" >"$work/out" 2>"$work/load"; then
  why=$(sed -n 's/^.*\\(ERROR\\|FATAL\\|PANIC\\): *\\([0-9A-Z]\\{5\\}: .*\\)$/\\2/p' "$work/load" | head -n 1)
  # The message of any other class can quote a value from a row.
  case $why in 42* | 0A* | 58* | 55* | 53*) ;; '') why=$(last_error "$work/log") ;; *) why="error \${why%%:*}" ;; esac
  fail load-failed "$why"
fi
[ "$(tail -n 1 "$work/out")" = '${COMPLETE}' ] || fail stream-incomplete

for entry in "\${after[@]}"; do
  sql "$(unb64 "\${entry%%:*}")" "$(unb64 "\${entry#*:}")" >/dev/null 2>"$work/after" ||
    fail load-failed "$(sed -n 's/^.*ERROR: *//p' "$work/after" | head -n 1)"
done
[ "$(sql template1 "$roles_sql")" = "$roles" ] || fail verify-failed roles
postgres_database=''
for entry in "\${databases[@]}"; do
  name=$(unb64 "\${entry%%:*}")
  [ "$name" != postgres ] || postgres_database=1
  repair=$(sql "$name" "select format('select %I.timescaledb_post_restore()', nspname) from pg_extension join pg_namespace n on n.oid = extnamespace where extname = 'timescaledb'")
  [ -z "$repair" ] || sql "$name" "$repair" >/dev/null 2>"$work/after" || fail load-failed "$(sed -n 's/^.*ERROR: *//p' "$work/after" | head -n 1)"
  [ "$(sql "$name" "$objects_sql")" = "\${entry#*:}" ] || fail verify-failed "$name"
done
[ -n "$postgres_database" ] || sql template1 'DROP DATABASE postgres'
# Without statistics, queries stay slow until autovacuum gets to each table.
as vacuumdb -h "$work" -U "$boot" --maintenance-db=template1 --all --analyze-only --quiet >/dev/null 2>&1 || true
sql template1 "$settings_sql" >"$work/settings"
as pg_ctl -D "$data" -m fast -w -t 86400 stop >/dev/null 2>&1 || fail new-server "$(last_error "$work/log")"

unb64 "$hba" >"$data/pg_hba.conf"
unb64 "$ident" >"$data/pg_ident.conf"
if [ -n "$files" ]; then
  unb64 "$files" | tar -xf - -C "$data"
  chown -R postgres "$data"
fi
for entry in "\${settings[@]}"; do
  ! grep -qxF -- "$entry" "$work/settings" || continue
  IFS=: read -r _ file name value <<<"$entry"
  value=$(unb64 "$value")
  if as postgres -D "$data" -c "$name=$value" -C "$name" >/dev/null 2>&1; then
    [ "$file" = auto ] && file=$data/postgresql.auto.conf || file=$data/postgresql.conf
    printf "%s = '%s'\\n" "$name" "$(printf %s "$value" | sed "s/\\\\\\\\/\\\\\\\\\\\\\\\\/g; s/'/''/g")" >>"$file"
  else note setting "$name"
  fi
done
: >"$work/log"
start_server "\${private[@]}" || fail new-server "$(last_error "$work/log")"
as pg_ctl -D "$data" -m fast -w -t 86400 stop >/dev/null 2>&1 || fail new-server "$(last_error "$work/log")"

# After a clean stop, the server needs only the log file with its last checkpoint.
keep=$(LC_ALL=C pg_controldata "$data" | sed -n "s/^Latest checkpoint's REDO WAL file: *//p")
[ ! -f "$data/pg_wal/$keep" ] || find "$data/pg_wal" -maxdepth 1 -type f ! -name "$keep" -exec rm -f {} +
rm -f "$data/postmaster.opts"
[ -z "$owner" ] || chown -R "$owner" "$data"
# Nothing was flushed so far, and Lando moves the old data aside right after this.
sync
`;

const ON_OLD = "Select the old version again";
const EXPORT = `${ON_OLD} and export each database with \`lando db:export\`. Then import it into a service with an empty volume.`;

const reasons: ServiceDataMigration["reasons"] = {
  "old-server": {
    message: "the old server did not start: {detail}.",
    remediation: `${ON_OLD}, run \`lando start\`, and fix what \`lando logs\` reports. Then change the version again.`,
  },
  "separate-wal": {
    message: "its write-ahead log is outside the data directory.",
    remediation: EXPORT,
  },
  standby: {
    message: "it is a standby of another server.",
    remediation: `${ON_OLD}, promote the standby with \`SELECT pg_promote()\`, then change the version again.`,
  },
  tablespaces: {
    message: "it has tablespaces outside the data directory: {detail}.",
    remediation: `${ON_OLD}, move their contents to \`pg_default\`, and drop the tablespaces. Then change the version again.`,
  },
  "closed-database": {
    message: "these databases do not allow connections: {detail}.",
    remediation: `${ON_OLD}. Drop each of them, or run \`ALTER DATABASE <name> ALLOW_CONNECTIONS true\`. Then change the version again.`,
  },
  "prepared-transactions": {
    message: "these databases have unfinished prepared transactions: {detail}.",
    remediation: `${ON_OLD}, list the transactions with \`SELECT database, gid FROM pg_prepared_xacts\`, and finish each with \`COMMIT PREPARED\` or \`ROLLBACK PREPARED\`. Then change the version again.`,
  },
  "dump-failed": {
    message: "the old server could not export its data: {detail}.",
    remediation: `${ON_OLD} and fix the reported problem. Then change the version again.`,
  },
  "stream-incomplete": {
    message: "the export ended before all of the data was read.",
    remediation: "Retry. If it happens again, run `lando doctor` to check the container runtime.",
  },
  "not-newer": {
    message: "the selected image has the same or an older version.",
    remediation: "Select an image with a newer PostgreSQL version.",
  },
  "extension-missing": {
    message: "the selected image does not have these extensions: {detail}.",
    remediation:
      "Select an image that has them. If you no longer need them, select the old version again and remove each with `DROP EXTENSION`. Then change the version again.",
  },
  "locale-missing": {
    message: "the selected image does not support a locale of the data: {detail}.",
    remediation: `Build an image that adds the locale. Or ${EXPORT.charAt(0).toLowerCase()}${EXPORT.slice(1)}`,
  },
  "initdb-failed": {
    message: "the new server could not create a data directory: {detail}.",
    remediation: `Check that the selected image works with an empty volume, then retry. ${ON_OLD} to keep using the data as it is.`,
  },
  "new-server": {
    message: "the new server did not start with the settings of the old one: {detail}.",
    remediation: `Remove the setting or library that it names, or select an image that supports it. ${ON_OLD} to keep using the data as it is.`,
  },
  "load-failed": {
    message: "the new server did not accept the data: {detail}.",
    remediation: `${ON_OLD} and change or drop what the new version does not support. Then change the version again.`,
  },
  "verify-failed": {
    message: "the new server's data does not match the old server's: {detail}.",
    remediation: `${ON_OLD} to keep using the data, and report this at https://github.com/lando/v4-preview/issues.`,
  },
};

/** `settings` are the `name=value` pairs the service gives its server as arguments, which neither command sees. */
export const postgresMigration = (settings: ReadonlyArray<string>): ServiceDataMigration => {
  const file = settings
    .findLast((setting) => setting.startsWith("config_file="))
    ?.slice("config_file=".length);
  const command = (script: string): ServiceDataMigration["dump"] => ({
    command: ["bash", "-c", script, "lando-postgres-migration", ...settings],
    ...(file === undefined ? {} : { mounts: [file] }),
  });
  return {
    dump: command(DUMP),
    load: command(LOAD),
    image: "docker.io/library/postgres",
    reasons,
    notes: {
      setting:
        "The new version does not support the setting {detail}, so Lando removed it from the data directory.",
      files: "Lando left these files out because they are too large to move: {detail}.",
      slots:
        "Replication slots cannot move to a new version. Create these again if you still need them: {detail}.",
      subscriptions:
        "These subscriptions moved but are off: {detail}. To turn one on, run `ALTER SUBSCRIPTION <name> ENABLE`, then `ALTER SUBSCRIPTION <name> REFRESH PUBLICATION WITH (copy_data = false)`.",
    },
  };
};
