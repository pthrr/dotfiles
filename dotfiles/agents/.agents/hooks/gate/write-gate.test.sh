#!/usr/bin/env bash
# Exercise the stateless policy that gate.mts runs for every client.
set -uo pipefail

S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/write-gate.sh"
# Approval checks need a project outside the explicitly exempt temporary trees.
work=$(realpath "$(mktemp -d /var/tmp/write-gate-test.XXXXXX)")
trap 'rm -rf "$work"' EXIT
cd "$work" || exit 1
mkdir -p src .git
pass=0
fail=0

chk() {
    if [ "$2" = "$3" ]; then
        pass=$((pass + 1))
        printf '  ok    %s\n' "$1"
    else
        fail=$((fail + 1))
        printf '  FAIL  %s (expected %s, got %s)\n' "$1" "$2" "$3"
    fi
}

PLAN='# Example

## Problem

The project needs a function producing the requested result.

## Changes

- `src/` — add the function and exercise its expected behavior
- `new/deep/file.rs` — create the nested module that provides the result

## Verify

Run the checks and inspect the resulting module.
'
printf '%s' "$PLAN" >PLAN.md
proposal=$(jq -cn --arg p "$work/PLAN.md" --arg h "$(sha256sum PLAN.md | cut -d' ' -f1)" \
    '{id:"version-1",path:$p,hash:$h,shown:true,approved:true}')
prompt=ok

payload() {
    jq -cn --arg c "$work" --arg f "$1" --arg t "${2:-Edit}" --arg p "$prompt" --argjson a "$proposal" \
        '{cwd:$c,tool_name:$t,tool_input:{file_path:$f},prompt:$p,proposal:$a}'
}

W() {
    payload "$@" | "$S" pre-write >/dev/null 2>&1
    echo $?
}
T() {
    jq -cn --arg c "$work" --arg m "$1" --argjson w "${2:-[]}" --argjson a "$proposal" --argjson retry "${3:-false}" \
        '{cwd:$c,last_assistant_message:$m,plans_written:$w,proposal:$a,stop_hook_active:$retry}' |
        "$S" stop >/dev/null 2>&1
    echo $?
}

chk "exact ok allows listed writes" 0 "$(W "$work/src/file.rs")"

for prompt in yes y OK Ok 'ok ' ' ok' 'ok do 1 and 2' 'is this ok?' 'not ok' '' $'ok\n'; do
    chk "nonexact consent is denied: [$prompt]" 2 "$(W "$work/src/file.rs")"
done

prompt=ok
chk "unlisted file is denied" 2 "$(W "$work/README.md")"
chk "listed subtree may be created" 0 "$(W "$work/src/new/deep/file.rs")"
chk "listed nested file may be created" 0 "$(W "$work/new/deep/file.rs")"
chk "directory prefixes are not names" 2 "$(W "$work/src-other/file.rs")"
mkdir -p foreign/.git
chk "a nested repository has its own boundary" 2 "$(W "$work/foreign/file.rs")"

saved=$proposal
proposal=null
chk "ok without a proposal grants nothing" 2 "$(W "$work/src/file.rs")"
proposal=$(jq '.approved=false' <<<"$saved")
chk "shown is not approved" 2 "$(W "$work/src/file.rs")"
proposal=$(jq '.shown=false' <<<"$saved")
chk "approval requires prior presentation" 2 "$(W "$work/src/file.rs")"
proposal=$saved
printf '%s' "${PLAN/result/result, cached}" >PLAN.md
chk "changed plan requires a new approval" 2 "$(W "$work/src/file.rs")"
printf '%s' "$PLAN" >PLAN.md

# Approve a plan text, then try a write it lists: 0 when the plan is usable.
V() {
    printf '%s' "$1" >PLAN.md
    proposal=$(jq -cn --arg p "$work/PLAN.md" --arg h "$(sha256sum PLAN.md | cut -d' ' -f1)" \
        '{id:"version-3",path:$p,hash:$h,shown:true,approved:true}')
    W "$work/${2:-src/file.rs}"
}
# The plan with one piece of its text replaced.
swap() { printf '%s' "${PLAN/"$1"/"$2"}"; }

chk "a usable plan allows its listed write" 0 "$(V "$PLAN")"
chk "a plan needs a # title line" 2 "$(V "$(swap '# Example' '')")"
chk "a # line without text is no title" 2 "$(V "$(swap '# Example' '#')")"
chk "blanks after the last word are no word" 2 \
    "$(V "$(swap 'add the function and exercise its expected behavior' 'one two three four   ')")"
chk "a plan needs every section" 2 "$(V "${PLAN%%## Verify*}")"
chk "a section needs a body" 2 "$(V "${PLAN%%Run the checks*}")"
chk "a bullet must start with a backticked path" 2 "$(V "$(swap '`src/`' 'src/')")"
chk "./ names no file" 2 "$(V "$(swap '`src/`' '`./`')")"
chk "../ lies outside the plan's tree" 2 "$(V "$(swap '`src/`' '`../`')")"
chk "a relative entry outside the tree is denied" 2 \
    "$(V "$(swap '`new/deep/file.rs`' '`../elsewhere/file.rs`')")"
chk "an absolute entry inside the tree is listed" 0 "$(V "$(swap '`src/`' "\`$work/src/\`")")"
chk "an absolute entry outside the tree is denied" 2 "$(V "$(swap '`new/deep/file.rs`' '`/etc/hosts`')")"
fenced=$(swap '- `new/deep' $'```sh\n# a comment in a snippet\n```\n- `new/deep')
chk "a fenced # comment does not end ## Changes" 0 "$(V "$fenced" new/deep/file.rs)"
printf '%s' "$PLAN" >PLAN.md

# Coreutils prefixes a backslash to the hash of a file whose name holds one.
slash=$work/back\\slash
mkdir -p "$slash"
printf '%s' "$PLAN" >"$slash/PLAN.md"
proposal=$(jq --arg p "$slash/PLAN.md" '.path=$p' <<<"$saved")
chk "a plan whose path holds a backslash can be approved" 0 "$(W "$slash/src/file.rs")"
proposal=$saved

# A linked worktree is judged at the same path in its main checkout.
repo=$work/repo
unit=$repo/.worktrees/unit
git init -q "$repo"
git -C "$repo" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false \
    -c core.hooksPath=/dev/null commit -q --allow-empty -m init
git -C "$repo" worktree add -q "$unit"
printf '%s' "$PLAN" >"$repo/PLAN.md"
proposal=$(jq -cn --arg p "$repo/PLAN.md" --arg h "$(sha256sum "$repo/PLAN.md" | cut -d' ' -f1)" \
    '{id:"version-2",path:$p,hash:$h,shown:true,approved:true}')
chk "a listed path in a linked worktree is allowed" 0 "$(W "$unit/src/file.rs")"
chk "an unlisted path in a linked worktree is denied" 2 "$(W "$unit/README.md")"
printf '%s' "$PLAN" >"$unit/PLAN.md"
chk "a worktree's own plan still governs it" 2 "$(W "$unit/src/file.rs")"
rm "$unit/PLAN.md"
git init -q --separate-git-dir "$work/separate.git" "$repo/separate"
chk "a .git file outside a worktree remains a boundary" 2 "$(W "$repo/separate/src/file.rs")"
proposal=$saved

prompt='please explain'

# gate.mts frees and records a PLAN.md itself; here it is a file like any other.
for path in "$work/PLAN.md" "$work/new/PLAN.md"; do
    chk "a PLAN.md is not free here: $path" 2 "$(W "$path")"
done

for directory in /tmp "$HOME/tmp" "$HOME/.agent-client"; do
    chk "shell cwd grants no exemption: $directory" 2 "$(W "$directory/.shell-command" Bash)"
done

prompt=ok
chk "approved shell call does not need a plan in its cwd" 0 "$(W /tmp/.shell-command Bash)"
written=$(jq -cn --arg p "$work/PLAN.md" '[$p]')
chk "an ordinary completion preserves an open batch" 0 "$(T 'Done for this turn.')"
chk "a written plan must be shown" 2 "$(T 'Plan written.' "$written")"
chk "a full presentation ends the turn" 0 "$(T "$PLAN" "$written")"
chk "a correction is not held repeatedly" 0 "$(T 'Plan written.' "$written" true)"
printf '%s' "${PLAN/add the function and exercise its expected behavior/fix it}" >PLAN.md
chk "an invalid plan is rejected even when presented" 2 "$(T "$(cat PLAN.md)" "$written")"
printf '%s' "$PLAN" >PLAN.md
rm -f PLAN.md
chk "a deleted plan owes no presentation" 0 "$(T 'Closed.' "$written")"
chk "a deleted plan grants no authority" 2 "$(W "$work/src/file.rs")"

printf '%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
