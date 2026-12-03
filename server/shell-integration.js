// What `dtmux shell-integration zsh|bash` prints: a few lines for the shell's
// rc file that mark where each command starts and ends (OSC 133 C / D, the
// marks iTerm2, VS Code, kitty and others read too), with its exit code and,
// in zsh, its command line (VS Code's OSC 633 E). dtmux reads them to light
// a tab up when a long command ends: green when it succeeded, red when not
// (see pane-alerts.js). Harmless in any other terminal.
const ZSH = String.raw`# dtmux shell integration: tells a dtmux tab when a command starts and ends.
__dtmux_preexec() {
  local c=$\{1//[[:cntrl:]]/ }
  c=$\{c//\\/\\\\}
  printf '\e]633;E;%s\a\e]133;C\a' "$\{$\{c//;/\\x3b}[1,200]}"
}
__dtmux_precmd() { printf '\e]133;D;%d\a' $?; }
autoload -Uz add-zsh-hook
add-zsh-hook preexec __dtmux_preexec
precmd_functions=(__dtmux_precmd $\{precmd_functions:#__dtmux_precmd})  # first, to see $?
`;

const BASH = String.raw`# dtmux shell integration: tells a dtmux tab when a command starts and ends.
# Needs bash 4.4 or later (PS0); macOS's /bin/bash 3.2 marks nothing.
__dtmux_precmd() { local s=$?; printf '\e]133;D;%d\a' "$s"; return $s; }
PS0='\e]133;C\a'"$PS0"
PROMPT_COMMAND="__dtmux_precmd$\{PROMPT_COMMAND:+;$PROMPT_COMMAND}"
`;

// String.raw keeps the backslashes as the shell needs them; "$\{" stands
// for the shell's "${", which a template literal would take for its own.
const shell = (s) => s.replaceAll('$\\{', '${');
export const SHELLS = { zsh: shell(ZSH), bash: shell(BASH) };
