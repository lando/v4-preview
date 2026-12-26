import { completionScriptHeader } from "./adapters";

/**
 * The lines `lando shellenv` adds so Tab works without another setup step. Setup keeps them in the
 * user's profile, so they only register: the script itself is read from the `lando` on PATH at the
 * first Tab. A program that prints anything else there loses its registration, and the shell's own
 * completion takes over. The canonical id is used because `commandAliases` can move `completion`.
 */

/** Parsed by every POSIX shell, so zsh-only syntax stays inside `eval`. */
export const POSIX_COMPLETION_STUB = `case $- in *i*)
  if [ -n "\${BASH_VERSION-}" ]; then
    __lando_complete() {
      _lando_script=$(command lando meta:completion bash 2>/dev/null)
      case $_lando_script in
        '${completionScriptHeader("bash")}'*)
          eval "$_lando_script"
          # Only bash 4 and later start over when a completion function returns 124.
          case $BASH_VERSION in 3.*) unset _lando_script; __lando_complete "$@"; return ;; esac ;;
        *) complete -r lando ;;
      esac
      unset _lando_script
      return 124
    }
    complete -o default -o nospace -F __lando_complete lando 2>/dev/null || :
  elif [ -n "\${ZSH_VERSION-}" ]; then
    _lando() {
      _lando_script=$(command lando meta:completion zsh 2>/dev/null)
      case $_lando_script in
        '${completionScriptHeader("zsh")}'*) eval "$_lando_script"; unset _lando_script; _lando "$@" ;;
        *) unset _lando_script; compdef -d lando; _default ;;
      esac
    }
    _lando_register() {
      command -v compdef >/dev/null 2>&1 || return 0
      compdef _lando lando
      eval 'precmd_functions=(\${precmd_functions:#_lando_register})'
      unset -f _lando_register
    }
    eval 'precmd_functions+=(_lando_register)'
    _lando_register
  fi ;;
esac`;

export const FISH_COMPLETION_STUB = `if status is-interactive
    function __lando_complete
        set -l script (command lando meta:completion fish 2>/dev/null)
        if string match -q '${completionScriptHeader("fish")}*' -- "$script[1]"
            string join \\n -- $script | source
            __lando_complete
        else
            complete -e -c lando
            __fish_complete_path (commandline -ct)
        end
    end
    complete -c lando -f -a '(__lando_complete)'
end`;

export const POWERSHELL_COMPLETION_STUB = `Register-ArgumentCompleter -Native -CommandName lando -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $exitCode = $global:LASTEXITCODE
  $script = try { @(& (Get-Command lando -CommandType Application -ErrorAction Stop | Select-Object -First 1) meta:completion powershell 2>$null) -join "\`n" } catch { '' }
  $global:LASTEXITCODE = $exitCode
  if ($script.StartsWith('${completionScriptHeader("powershell")}')) {
    . ([scriptblock]::Create($script))
    __LandoComplete $wordToComplete $commandAst $cursorPosition
  } else {
    Register-ArgumentCompleter -Native -CommandName lando -ScriptBlock $null
  }
}`;
