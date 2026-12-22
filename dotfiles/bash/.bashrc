# shellcheck shell=bash

# --- PATH and environments ---

# set PATH so it includes the user's private bins if they exist
if [ -d "$HOME/bin" ]; then
    export PATH="$HOME/bin:$PATH"
fi

if [ -d "$HOME/.local/bin" ]; then
    export PATH="$HOME/.local/bin:$PATH"
fi

# include Rust environment
if [ -f "$HOME/.cargo/env" ]; then
    . "$HOME/.cargo/env"
fi

# include LV2 plugins
if [ -d "$HOME/.lv2" ]; then
    export LV2_PATH="$HOME/.lv2${LV2_PATH:+:$LV2_PATH}"
fi

if [ -d "$HOME/.nix-profile/lib/lv2" ]; then
    export LV2_PATH="$HOME/.nix-profile/lib/lv2${LV2_PATH:+:$LV2_PATH}"
fi

# include Nix environment
if [ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]; then
    . "$HOME/.nix-profile/etc/profile.d/nix.sh"
fi

if [ -f "$HOME/.nix-profile/etc/profile.d/hm-session-vars.sh" ]; then
    . "$HOME/.nix-profile/etc/profile.d/hm-session-vars.sh"
fi

# source custom env vars
if [ -f "$HOME/.env" ]; then
    set -a
    source "$HOME/.env"
    set +a
fi

# Nested shells run this file again: drop the entries they repeat.
_dedup_pathvar() {
    [[ -v $1 ]] || return 0
    local val="${!1}"
    val="$(printf '%s' "$val" | awk -v RS=: -v ORS=: '!seen[$0]++')"
    export "$1"="${val%:}"
}

_dedup_pathvar PATH
_dedup_pathvar LV2_PATH
_dedup_pathvar XDG_DATA_DIRS
_dedup_pathvar MANPATH
unset -f _dedup_pathvar

# --- Settings ---

export LANG=de_DE.UTF-8
export LC_COLLATE=C.UTF-8
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state"
export XDG_DESKTOP_DIR="$HOME/Schreibtisch"
export XDG_DOCUMENTS_DIR="$HOME/Dokumente"
export XDG_DOWNLOAD_DIR="$HOME/Downloads"
export XDG_MUSIC_DIR="$HOME/Musik"
export XDG_AUDIO_DIR="$HOME/Audio"
export XDG_PICTURES_DIR="$HOME/Bilder"
export XDG_PUBLICSHARE_DIR="$HOME/Öffentlich"
export XDG_TEMPLATES_DIR="$HOME/Vorlagen"
export XDG_VIDEOS_DIR="$HOME/Video"
export EDITOR='nvim'
export BROWSER='firefox'
export MAILCLIENT='meli'
export CALENDAR='calcurse'
export TERMINAL='foot'
export PDFVIEWER='zathura'
export IMAGEVIEWER='nsxiv'
export MEDIAPLAYER='vlc'
export FILEMANAGER='vifm'
export PRINTER='TR4700_series'
export SANE_DEFAULT_DEVICE='airscan:e0:Canon TR4700 series'
export FZF_DEFAULT_COMMAND='rg --files'
export FZF_DEFAULT_OPTS='-m --height 50% --border'
export LESS='-R'
export NO_AT_BRIDGE=1
export DO_NOT_TRACK=1
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=64000
export NINJA_STATUS="%p [%f:%s/%t] %o/s, %es "
export _JAVA_AWT_WM_NONREPARENTING=1
export CPM_SOURCE_CACHE="$XDG_CACHE_HOME/CPM"
export SYSTEMC_HOME="/opt/systemc"
export SYSTEMC_AMS_HOME="/opt/systemc-ams"
export ICSC_HOME="$HOME/opt/sc_tools"

# --- Standard directories ---

std_dirs=(
    "$HOME/.lv2"
    "$HOME/.clap"
    "$HOME/tmp"
    "$HOME/opt"
    "$HOME/datasets"
    "$HOME/fun"
    "$HOME/analysis"
    "$HOME/business"
    "$HOME/job"
    "$HOME/Audio"
    "$HOME/Dokumente/notes"
    "$HOME/Dokumente/notebooks"
    "$HOME/Dokumente/letters"
)
mkdir -p "${std_dirs[@]}" 2>/dev/null
unset std_dirs

# --- Shell options and history ---

export HISTCONTROL=ignorespace:erasedups
export HISTSIZE=50000
export HISTFILESIZE=100000
shopt -s histappend extglob globstar dotglob checkjobs
set -o vi
set -o noclobber
# no XON/XOFF flow control: Ctrl+S searches history forward instead of freezing the terminal
[[ $- == *i* ]] && stty -ixon 2>/dev/null

# --- Functions ---

command_not_found_handle() {
    local regex_url='(https?|ftp|file)://[-[:alnum:]\+&@#/%?=~_|!:,.;]*[-[:alnum:]\+&@#/%=~_|]'
    local regex_git='(https?://|git@).*\.git'
    if [[ $1 =~ $regex_git ]]; then
        git clone "$1"
    elif [[ $1 =~ $regex_url ]]; then
        wget "$1"
    else
        echo "Command was not found: ${1}"
        return 127
    fi
}

export GDBSETUP=".gdbsetup"

setupgdb() {
    if [[ -e "$GDBSETUP" && ! -f "$GDBSETUP" ]]; then
        printf '%s already exists and is not a file\n' "$GDBSETUP" >&2
        return 1
    fi
    printf 'dashboard -output %s\n' "$(tty)" >|"$GDBSETUP"
}

gdb() {
    if [[ -f "$GDBSETUP" ]]; then
        command gdb -x "$GDBSETUP" "$@"
    else
        command gdb "$@"
    fi
}

zellij() {
    local session=main

    if [[ -v ZELLIJ || $# -gt 0 ]]; then
        command zellij "$@"
        return
    fi

    if command zellij list-sessions --no-formatting --short 2>/dev/null | grep -qx "$session"; then
        command zellij attach "$session"
    else
        command zellij
    fi
}

claude() {
    if [[ $# -gt 0 ]]; then
        command claude "$@"
        return
    fi

    local dir slug args=()

    # Claude keeps chats per start directory, so --continue only finds chats of this one.
    for dir in "$PWD" "$(pwd -P)"; do
        slug=$(printf '%s' "$dir" | tr -c 'A-Za-z0-9' '-')

        if compgen -G "$HOME/.claude/projects/${slug}/*.jsonl" >/dev/null; then
            args=(--continue)
            break
        fi
    done

    # Started outside the loop: Ctrl+Z on a command inside a loop makes bash
    # carry on after it, which would start a second instance.
    command claude "${args[@]}"
}

codex() {
    if [[ $# -gt 0 ]]; then
        command codex "$@"
        return
    fi

    command codex resume --last
}

opencode() {
    if [[ $# -gt 0 ]]; then
        command opencode "$@"
        return
    fi

    local id
    id=$(command opencode session list --format json -n 100 2>/dev/null |
        jq -re --arg a "$PWD" --arg b "$(pwd -P)" \
            '[.[] | select(.directory == $a or .directory == $b)][0].id' 2>/dev/null) || id=
    if [[ -n $id ]]; then
        command opencode -s "$id"
    else
        command opencode
    fi
}

vibe() {
    if [[ $# -gt 0 ]]; then
        command vibe "$@"
        return
    fi

    # Vibe's --continue is folder-scoped on its own and starts a fresh session
    # when this folder has none yet (verified against 3.2.2), so a bare
    # invocation always continues, like codex's resume --last.
    command vibe --continue
}

muse() {
    # Auto mode: --approval-mode never silences Muse Code's own prompts, so
    # the hook gate stays the one approval layer, as with Vibe's seed. The
    # sandbox stays on; --yolo would switch it off as well.
    if [[ $# -gt 0 ]]; then
        command muse --approval-mode never "$@"
        return
    fi

    # resume --last is workspace-scoped and fails at once with "no retained
    # sessions found for this workspace" when this workspace has none yet, so
    # fall back to a fresh, empty session in that case. A resumed session that
    # ends non-zero later (Ctrl+C, a crash) returns to the shell instead.
    local started=$SECONDS status
    command muse --approval-mode never resume --last && return
    status=$?

    if ((SECONDS - started >= 2)); then
        return "$status"
    fi

    command muse --approval-mode never
}

# --- Prompt ---

export PROMPT_DIRTRIM=2

__prompt_command() {
    local last_exit=$?
    local title_dir=${PWD/#"$HOME"/\~}

    # window and tab title: the last two components of the path
    if [[ $title_dir == */*/* ]]; then
        title_dir=${title_dir#"${title_dir%/*/*}/"}
    fi

    printf '\033]0;%s\007' "$title_dir"

    # Only on a directory change, so a tab renamed by hand keeps its name until the next cd.
    if [[ -n "$ZELLIJ" && $PWD != "${__zellij_tab_dir-}" ]]; then
        __zellij_tab_dir=$PWD
        command zellij action rename-tab "$title_dir" 2>/dev/null
    fi

    if ((last_exit == 0)); then
        LAST_STATUS="✓"
    else
        LAST_STATUS="✗"
    fi

    if [[ -n "$IN_NIX_SHELL" ]]; then
        NIX_SHELL=" (nix-shell)"
    else
        NIX_SHELL=""
    fi

    JJ_BRANCH=$(__jj_ps1)

    if [[ -n "$JJ_BRANCH" ]]; then
        GIT_BRANCH=""
    else
        GIT_BRANCH=$(__git_ps1)
    fi
}

PROMPT_COMMAND=__prompt_command
PS1='\[\e[33m\]\w\[\e[0m\] \u'

if [ -n "$SSH_CLIENT" ] || [ -n "$SSH_TTY" ]; then
    PS1+=' @ \h'
fi

PS1+='${GIT_BRANCH}${JJ_BRANCH}${NIX_SHELL} $LAST_STATUS '
export PS4='$0.$LINENO: '
source "$HOME/git-prompt.sh"
source "$HOME/jj-prompt.sh"

# --- Integrations ---

# both hook into PROMPT_COMMAND, so they come after it is set
source "$HOME/z.sh"

if command -v direnv &>/dev/null; then
    eval "$(direnv hook bash)"
fi

# --- Aliases and shortcuts ---

# After the functions above, so their bodies do not pick up these aliases.
alias vi='nvim'
alias vim='nvim'
alias fm='vifm . .'
alias top='top -o %MEM'

alias ls='ls -h --classify --color=auto --group-directories-first'
alias lls='ls -la'

lsd() {
    lst -d "${@:-.}" | less -R
}

lsf() {
    lst "${@:-.}" | less -R
}

alias diff='diff --strip-trailing-cr --ignore-trailing-space'
alias grep='LC_ALL=C grep -Hn --color=auto --binary-files=without-match --exclude-dir={.git,.jj,.venv,__pycache__,*cache,build,target}'
alias free='free -h'
alias df='df -h --total'
alias du='du -h'
alias dd='dd status=progress'
alias chown='chown --preserve-root -v'
alias chmod='chmod --preserve-root -v'
alias chgrp='chgrp --preserve-root -v'
alias rsync='rsync -av --progress'
alias wget='wget -nc'
alias ln='ln -iv'
alias cp='cp -iv'
alias mv='mv -iv'
alias rm='rm -Iv'
alias rmdir='rmdir -v --ignore-fail-on-non-empty'
alias mkdir='mkdir -pv'

alias bazel='bazelisk'
alias npm='pnpm'
alias npx='pnpx'
alias tsc='pnpm exec tsc'
alias tsx='pnpm exec tsx'
alias gg='git'
alias tt='go-task'
alias nd='nix develop'
alias zj='zellij'

alias j='jobs'
alias c='clear'
alias h='history'
alias ..='cd ../'
alias ...='cd ../../'
alias ....='cd ../../../'
alias .....='cd ../../../../'

alias yt='yt-dlp --recode-video mp4'
alias com='picocom -b 115200 --echo --omap=crcrlf'
alias procs='pstree -Ap'
alias ports='netstat -pln'
alias kokoro='docker run --rm -it --name kokoro -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest'
alias weather='curl wttr.in/munich'
alias wifi='nmcli dev wifi show-password'
alias wificonnect='nmcli --ask dev wifi connect'

jupnote() {
    killall -q "jupyter-lab"
    local dir
    dir="${1:-$XDG_DOCUMENTS_DIR/notebooks}"
    jupyter-lab --no-browser --notebook-dir="$dir" &
    sleep 2
    $BROWSER http://localhost:8888/
}

alias pwgen='keepassxc-cli generate --lower --upper --numeric --special --length 32 | wl-copy'

kppw() {
    keepassxc-cli clip "$(kpdb)" "$@"
}

kpusr() {
    keepassxc-cli search "$(kpdb)" "$@" | wl-copy
}

alias mkupdates='sudo dnf update -y && sudo flatpak update -y'
alias mkhome='nix develop "$HOME/.dotfiles" -c task --dir "$HOME/.dotfiles" home'
alias mkbackup='sudo "$HOME/.dotfiles/system/sync_ssd.bash"'
alias mkrestart='killall kded6 2>/dev/null; systemctl --user restart sway-session.target'

mksomespace() {
    # Roots whose links live under /tmp (home-manager builds inside nix develop)
    # would keep generations that the next line deletes from the profile.
    find /nix/var/nix/gcroots/auto -type l -lname '/tmp/*' -delete
    nix-collect-garbage -d
    sudo dnf clean all
    flatpak uninstall --unused -y
    sudo journalctl --vacuum-size=100M
    pip cache purge
    uv cache prune
    cargo cache --autoclean
    pre-commit gc
    pnpm store prune
    for r in "$HOME/fun" "$HOME/business" "$HOME/job"; do
        [ -d "$r" ] || continue
        if find "$r" -type f -name sweep.timestamp -print -quit 2>/dev/null | command grep -q .; then
            cargo-sweep sweep --file --recursive "$r"
        else
            cargo-sweep sweep --stamp --recursive "$r"
        fi
    done
    for u in 0 5 10 20 35 50; do
        sudo btrfs balance start -dusage=$u / || break
    done
}

alias srv='ssh nwv-srv'
alias srvreb='ssh nwv-srv "cd ~/server && git pull && sudo task deploy"'
alias plasma='dbus-run-session startplasma-wayland'

alias print='lp -o print-color-mode=monochrome'
alias print2='lp -o print-color-mode=monochrome -o sides=two-sided-long-edge'
alias printers='lpstat -p -d'
alias printman='xdg http://localhost:631'
alias scanners='scanimage -L'

scan() {
    local out
    out="scan-$(date +%Y%m%d-%H%M%S).png"
    scanimage --mode Color --resolution 300 --format=png --output-file "$out" && echo "$out"
}

alias cal='calcurse'
alias mail='meli'
