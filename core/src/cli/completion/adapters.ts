import { COMPLETION_PROTOCOL_VERSION } from "./protocol";
import type { CompletionShell } from "./shells";

/**
 * The completion script of each shell, printed by `lando completion`. A script hands the words before
 * the cursor to `lando __internal:complete` and lists the reply. It never evaluates a typed word or
 * reply text. Its header is how the shellenv stub tells it from another program's output, or from a
 * later protocol; zsh needs its own `#compdef` line before that.
 */
export const completionScriptHeader = (shell: CompletionShell): string =>
  `${shell === "zsh" ? "#compdef lando\n" : ""}# lando completion ${COMPLETION_PROTOCOL_VERSION} ${shell}`;

const CALL = `__internal:complete ${COMPLETION_PROTOCOL_VERSION}`;
const REPLY_HEADER = `lando-completion ${COMPLETION_PROTOCOL_VERSION} `;

/** Raw shell text, where "\\${" is a shell expansion and "${" one of ours. */
const script = (text: TemplateStringsArray, ...values: readonly string[]): string =>
  String.raw(text, ...values).replaceAll("\\${", "${");

const BASH = script`__lando_complete() {
  local line=\${COMP_LINE:0:COMP_POINT} word glue reply value header= drop= i n=-1
  local breaks=\${COMP_WORDBREAKS//[!:=@]/}
  local words=() plain=() found=()
  # Bash splits a word at COMP_WORDBREAKS characters such as ":"; rejoin what the line holds together.
  for ((i = 0; i <= COMP_CWORD; i++)); do
    word=\${COMP_WORDS[i]}
    glue=$line
    line=\${line#"\${line%%[![:space:]]*}"}
    if ((n < 0)) || [[ $glue != "$line" || -z $word ]]; then n=$((n + 1)); words[n]=; fi
    if [[ $line == "$word"* ]]; then line=\${line#"$word"}; else word=$line; line=; fi
    words[n]=\${words[n]}$word
  done
  for word in "\${words[@]}"; do plain+=("\${word//[\\\"\']/}"); done
  # The trailing ":" matters: bash 5 execs a substitution's last command with SHLVL one lower, and
  # Lando's command index can depend on the whole environment.
  reply=$(command lando ${CALL} bash "$n" "\${plain[@]}" 2>/dev/null; :)
  while IFS= read -r line; do
    if [[ -n $header ]]; then
      found+=("\${line%%$'\t'*}")
    elif [[ $line == '${REPLY_HEADER}'* ]]; then
      header=$line
    else
      return 0
    fi
  done <<<"$reply"
  # Bash replaces only the text after the last word break outside quotes.
  local current=\${words[n]} lead
  lead=\${current%%[\\\"\']*}
  if [[ -n $breaks && $lead == *[$breaks]* ]]; then
    lead=\${lead%"\${lead##*[$breaks]}"}
    current=\${current#"$lead"}
    drop=\${lead//\\/}
  fi
  COMPREPLY=()
  for value in "\${found[@]+"\${found[@]}"}"; do
    value=\${value#"$drop"}
    case $current in
      \"*) value=\${value//\\/\\\\}; value=\${value//\"/\\\"}; value=\${value//\$/\\\$}; value=\${value//\`/\\\`} ;;
      \'*) value=\${value//\'/\'\\\'\'} ;;
      *) printf -v value %q "$value" ;;
    esac
    COMPREPLY+=("$value")
  done
  if type compopt >/dev/null 2>&1; then
    [[ $header == *' files' ]] || compopt +o default +o bashdefault 2>/dev/null
    if ((\${#COMPREPLY[@]} == 1)) && [[ \${COMPREPLY[0]} == *[.=:/] ]]; then compopt -o nospace 2>/dev/null; fi
  elif ((\${#COMPREPLY[@]} == 1)); then
    # Bash 3.2 has no compopt, so spaces are added here and "nothing" repeats the word. An open quote
    # is closed after the text, which would put the space inside it.
    [[ \${COMPREPLY[0]} == *[.=:/] || $current == [\"\']* ]] || COMPREPLY[0]+=' '
  elif ((\${#COMPREPLY[@]} == 0)) && [[ $header == *' none' ]]; then
    COMPREPLY=("$current")
  fi
}
if type compopt >/dev/null 2>&1; then
  complete -o default -o bashdefault -F __lando_complete lando
else
  complete -o default -o nospace -F __lando_complete lando
fi`;

const ZSH = script`_lando() {
  local -a reply open closed
  local line value
  reply=("\${(@f)$(command lando ${CALL} zsh $((CURRENT - 1)) "\${(@Q)words[1,CURRENT-1]}" "\${(Q)PREFIX}" 2>/dev/null)}")
  [[ $reply[1] == '${REPLY_HEADER}'* ]] || return 1
  for line in "\${(@)reply[2,-1]}"; do
    value=\${line%%$'\t'*}
    # _describe splits an entry at its first unescaped ":".
    if [[ $line == *$'\t'* ]]; then line=:\${line#*$'\t'}; else line=; fi
    line=\${\${value//\\/\\\\}//:/\\:}$line
    if [[ $value == *[.=:/] ]]; then open+=("$line"); else closed+=("$line"); fi
  done
  local ret=1
  (( $#closed )) && _describe -V lando closed && ret=0
  (( $#open )) && _describe -V lando open -S '' && ret=0
  (( ret )) && [[ $reply[1] == *' files' ]] && _files && ret=0
  return ret
}
if [[ \${funcstack[1]-} == _lando ]]; then
  # Autoloaded from fpath: this first call has to complete too.
  _lando "$@"
elif (( \${+functions[compdef]} )); then
  compdef _lando lando
fi`;

const FISH = script`function __lando_complete
    set -l before (commandline -opc)
    set -l typed (commandline -ct)
    set -l current (string unescape -- "$typed")
    or set current (string replace -ar '[\'"\\\\]' '' -- "$typed")
    set -l reply (command lando ${CALL} fish (count $before) $before "$current" 2>/dev/null)
    string match -q '${REPLY_HEADER}*' -- "$reply[1]"
    or return
    if set -q reply[2]
        string join \n -- $reply[2..]
    else if string match -q '* files' -- "$reply[1]"
        __fish_complete_path "$typed"
    end
end
complete -e -c lando
complete -c lando -f -a '(__lando_complete)'`;

const POWERSHELL = script`function global:__LandoComplete {
  param($wordToComplete, $commandAst, $cursorPosition)
  # Windows PowerShell drops empty arguments and mangles embedded quotes, so send neither: an earlier
  # word keeps its place as "_", and the current word is left out when it is empty.
  $words = @(foreach ($element in $commandAst.CommandElements) {
    if ($element.Extent.EndOffset -ge $cursorPosition) { break }
    $text = if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $element.Value } else { $element.Extent.Text }
    $text = $text -replace '["\r\n]', '' -replace '\\+$', ''
    if ($text -eq '') { '_' } else { $text }
  })
  $index = $words.Count
  $current = $wordToComplete -replace '["'']', '' -replace '\\+$', ''
  if ($current -ne '') { $words += $current }
  $exitCode = $global:LASTEXITCODE
  try {
    $lando = Get-Command lando -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $reply = @(& $lando ${CALL} powershell $index @words 2>$null)
  } catch { return } finally { $global:LASTEXITCODE = $exitCode }
  if ($reply.Count -eq 0 -or -not $reply[0].StartsWith('${REPLY_HEADER}')) { return }
  foreach ($line in ($reply | Select-Object -Skip 1)) {
    $value, $description = $line -split "${"`"}t", 2
    if (-not $description) { $description = $value }
    # PowerShell ends a single-quoted string at a curly single quote too.
    $text = if ($value -match '^[\w:.=/\\-]+$') { $value } else { "'" + ($value -replace '[''\u2018-\u201b]', '$0$0') + "'" }
    [System.Management.Automation.CompletionResult]::new($text, $value, 'ParameterValue', $description)
  }
}
Register-ArgumentCompleter -Native -CommandName lando -ScriptBlock \${function:global:__LandoComplete}`;

const SCRIPTS: Readonly<Record<CompletionShell, string>> = {
  bash: BASH,
  zsh: ZSH,
  fish: FISH,
  powershell: POWERSHELL,
};

export const renderCompletionScript = (shell: CompletionShell): string =>
  `${completionScriptHeader(shell)}\n${SCRIPTS[shell]}`;
