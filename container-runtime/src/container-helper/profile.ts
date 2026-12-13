import {
  SERVICE_ENVIRONMENT_LITERAL_BYTES,
  SERVICE_ENVIRONMENT_NAME_BYTES,
  SERVICE_ENVIRONMENT_NAME_START,
  SERVICE_ENVIRONMENT_SNAPSHOT_HEADER,
  SERVICE_ENVIRONMENT_SNAPSHOT_TARGET,
} from "../service-environment-snapshot.ts";

/**
 * Distro login profiles reset PATH. For a shell started by `lando exec`, keep
 * its initial PATH. When sshd or `su -` supplies a fresh environment, fill
 * missing variables from the service snapshot and use its PATH instead. Append
 * the distro's new PATH entries either way, before user dotfiles run. Only
 * import a snapshot the current user owns: a less-privileged owner could
 * otherwise supply an `LD_PRELOAD` that a root login would inherit.
 */
export const containerHelperProfileHook = (
  snapshotPath: string,
): string => `# Lando: keep the service environment in login shells.
if [ -r "/proc/$$/environ" ] && __lando_path=$(
  exec 2>/dev/null
  __lando_initial=$(tr '\\n\\000' '\\001\\n' <"/proc/$$/environ") || exit 1
  __lando_found_path=
  printf '%s\\n' "$__lando_initial" | while IFS= read -r __lando_record; do
    case $__lando_record in
      PATH=*)
        [ -z "$__lando_found_path" ] || continue
        printf '%s' "\${__lando_record#PATH=}"
        __lando_found_path=yes
        ;;
    esac
  done
); then
  __lando_soh=$(printf '\\001')
  __lando_snapshot='${snapshotPath.replaceAll("'", "'\\''")}'
  if [ -f "$__lando_snapshot" ] && [ ! -L "$__lando_snapshot" ] &&
     [ -O "$__lando_snapshot" ] && [ -r "$__lando_snapshot" ] && __lando_names=$(
    exec 2>/dev/null
    __lando_initial=$(tr '\\n\\000' '\\001\\n' <"/proc/$$/environ") || exit 1
    printf ':'
    printf '%s\\n' "$__lando_initial" | while IFS= read -r __lando_record; do
      case $__lando_record in *=*) ;; *) continue ;; esac
      __lando_name=\${__lando_record%%=*}
      case $__lando_name in
        "" | [!${SERVICE_ENVIRONMENT_NAME_START}]* | *[!${SERVICE_ENVIRONMENT_NAME_BYTES}]*) ;;
        *) printf '%s:' "$__lando_name" ;;
      esac
    done
  ); then
    __lando_missing=
    __lando_snapshot_path=
    __lando_has_path=
    if {
      if IFS= read -r __lando_record && [ "$__lando_record" = '${SERVICE_ENVIRONMENT_SNAPSHOT_HEADER}' ]; then
        while IFS= read -r __lando_record; do
          case $__lando_record in *=*) ;; *) continue ;; esac
          __lando_name=\${__lando_record%%=*}
          case $__lando_name in
            "" | [!${SERVICE_ENVIRONMENT_NAME_START}]* | *[!${SERVICE_ENVIRONMENT_NAME_BYTES}]*) continue ;;
          esac
          # A variable the shell started with is never filled, so only PATH needs decoding.
          case $__lando_names in
            *":$__lando_name:"*) [ "$__lando_name" = PATH ] || continue ;;
          esac
          __lando_encoded=\${__lando_record#*=}
          __lando_rest=$__lando_encoded
          while :; do
            case $__lando_rest in
              *[!${SERVICE_ENVIRONMENT_LITERAL_BYTES}]*)
                __lando_prefix=\${__lando_rest%%[!${SERVICE_ENVIRONMENT_LITERAL_BYTES}]*}
                __lando_rest=\${__lando_rest#"$__lando_prefix"}
                case $__lando_rest in
                  \\\\0000*) continue 2 ;;
                  \\\\0[0-3][0-7][0-7]*) __lando_rest=\${__lando_rest#?????} ;;
                  *) continue 2 ;;
                esac ;;
              *) break ;;
            esac
          done
          case $__lando_names in
            *":$__lando_name:"*) ;;
            *) __lando_missing=yes ;;
          esac
          case $__lando_name in
            PATH)
              __lando_snapshot_path=$(printf '%b_' "$__lando_encoded") || continue
              __lando_snapshot_path=\${__lando_snapshot_path%_}
              __lando_has_path=yes ;;
            HOME | USER | LOGNAME | SHELL | MAIL | TERM | PWD | OLDPWD | SHLVL | IFS | ENV | BASH_* | CDPATH | PS1 | PS2 | PS4 | PPID | OPTIND | OPTARG | SHELLOPTS | BASHOPTS | _ | __lando_*) ;;
            # Bash changes shell options immediately when these are assigned.
            POSIXLY_CORRECT | GLOBIGNORE) ;;
            *)
              if eval '[ -z "\${'"$__lando_name"'+x}" ]'; then
                __lando_value=$(printf '%b_' "$__lando_encoded") || continue
                __lando_value=\${__lando_value%_}
                if (export "$__lando_name=$__lando_value"); then
                  export "$__lando_name=$__lando_value"
                fi
              fi ;;
          esac
        done
      fi
    } 2>/dev/null <"$__lando_snapshot"; then :; fi
    if [ -n "$__lando_missing" ] && [ -n "$__lando_has_path" ]; then
      __lando_path=$__lando_snapshot_path
    fi
  fi

  case $__lando_path in
    "" | *"$__lando_soh"* | *'
'*) ;;
    *)
      if (PATH=$__lando_path) 2>/dev/null; then
        __lando_rest=\${PATH-}:
        while [ -n "$__lando_rest" ]; do
          __lando_entry=\${__lando_rest%%:*}
          __lando_rest=\${__lando_rest#*:}
          [ -n "$__lando_entry" ] || continue
          case :$__lando_path: in
            *":$__lando_entry:"*) ;;
            *) __lando_path=$__lando_path:$__lando_entry ;;
          esac
        done
        PATH=$__lando_path
        export PATH
      fi ;;
  esac
fi
unset __lando_soh __lando_names __lando_record __lando_name __lando_path \\
  __lando_snapshot __lando_missing __lando_snapshot_path __lando_has_path __lando_encoded \\
  __lando_prefix __lando_value __lando_rest __lando_entry
`;

export const CONTAINER_HELPER_PROFILE_HOOK = containerHelperProfileHook(SERVICE_ENVIRONMENT_SNAPSHOT_TARGET);
