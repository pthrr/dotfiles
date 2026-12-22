#!/usr/bin/env bash
# Stateless policy for the shared approval protocol. gate.mts owns one proposal
# per session, its unique version, presentation and approval. This script checks
# plan format, direct file scope, exact consent, and full presentation at Stop.
#
# gate.mts never passes a write under the exempt trees or to a PLAN.md, which it
# frees and records itself. Read-only shell calls are filtered by
# shell-policy.mts. Every other shell call requires the approved proposal and
# exact human "ok", regardless of its working directory.
#
# Ordinary turn endings preserve the batch. Deleting PLAN.md closes it; gate.mts
# observes deletion and identity changes before accepting another write.
# Exit 2 blocks the operation; stderr explains the rejection.

set -uo pipefail

mode=${1:-}
input=$(cat)

field() { printf '%s' "$input" | jq -r "$1"; }

cwd=$(field '.cwd // empty')
[ -n "$cwd" ] || cwd=$PWD

# Every path the gate compares is absolute and resolved, symlinks included, the
# way ../event.mts canonicalizes: a plan path recorded at one hook then matches the
# same plan at the next, and a write through a link is judged where it lands.
absolute() {
    case $1 in
        /*) realpath -m -- "$1" ;;
        *) realpath -m -- "$cwd/$1" ;;
    esac
}

# find_plan and main_checkout_path: the walk from a path to the plan that governs it.
# shellcheck source=plan-walk.sh
source "$(dirname "${BASH_SOURCE[0]}")/plan-walk.sh"

# The plan format. Each section has to say something, and each Changes bullet has
# to name a file and say what happens to it, so a token plan fails here rather
# than reaching the user as something to approve:
#
#   # <title>
#   ## Problem
#   <what is wrong or wanted, and why>
#   ## Changes
#   - `path/to/file` — <what changes, current -> future, why>
#   - `path/to/dir/` — <the same, for everything under the directory>
#   ## Verify
#   <commands or checks that prove it works>
#
# Paths are relative to the directory holding PLAN.md, or absolute. Lines inside
# a fenced block are body text, never headings: a `# comment` in a shell snippet
# must not end the section it sits in.
min_words=5
plan_awk='
    function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
    function check(b,   head, rest, words) {
        if (!match(b, /^[-*][ \t]+`[^`]+`/)) {
            print "a ## Changes bullet does not start with a `path`: " substr(b, 1, 60)
            return
        }
        head = substr(b, RSTART, RLENGTH)
        rest = substr(b, RSTART + RLENGTH)
        sub(/^[ \t]*(—|–|-|:)?[ \t]*/, "", rest)
        # Trimmed first: a blank at either end would split off an empty word.
        if (split(trim(rest), words, /[ \t]+/) < min)
            print "the ## Changes bullet " trim(substr(head, 2)) " says too little: name what changes, from what to what, and why"
    }
    function flush() { if (bullet != "" && want == "problems") check(bullet); bullet = "" }
    /^[ \t]*(```|~~~)/ { fence = !fence; flush(); if (section != "") body[section]++; next }
    fence { if (section != "") body[section]++; next }
    /^##[ \t]/ { flush(); section = tolower(trim(substr($0, 3))); seen[section] = 1; next }
    /^#([ \t]|$)/ { flush(); section = ""; if ($0 ~ /^#[ \t]+[^ \t]/) title = 1; next }
    section == "changes" && /^[-*][ \t]/ {
        flush()
        bullet = $0
        bullets++
        body[section]++
        if (want == "paths" && match($0, /^[-*][ \t]+`[^`]+`/)) {
            path = substr($0, RSTART, RLENGTH)
            sub(/^[-*][ \t]+`/, "", path)
            sub(/`$/, "", path)
            print path
        }
        next
    }
    section == "changes" && bullet != "" && /^[ \t]+[^ \t]/ { bullet = bullet " " trim($0); next }
    /[^ \t]/ { flush(); if (section != "") body[section]++ }
    END {
        if (want != "problems") exit
        flush()
        if (!title) print "no # <title> line"
        split("Problem Changes Verify", required, " ")
        for (i = 1; i <= 3; i++) {
            s = tolower(required[i])
            if (!(s in seen)) print "no ## " required[i] " section"
            else if (!(s in body)) print "the ## " required[i] " section is empty"
        }
        if (("changes" in seen) && !bullets) print "## Changes lists no files"
    }
'
# The paths its Changes bullets name, one per line, as written.
listed_paths() { awk -v want=paths -v min="$min_words" "$plan_awk" "$1"; }

# One line per thing wrong with a plan; nothing when it is well-formed.
#
# Entries are checked against the plan's own directory too. `./` lists the whole
# tree, which names nothing; an entry outside the tree can never be covered,
# because a write there finds its own plan, or none, on the way up.
plan_problems() {
    local plan=$1 dir entry resolved
    dir=$(dirname "$plan")
    awk -v want=problems -v min="$min_words" "$plan_awk" "$plan"
    while IFS= read -r entry; do
        [ -n "$entry" ] || continue

        case $entry in /*) resolved=$(absolute "$entry") ;; *) resolved=$(absolute "$dir/$entry") ;; esac
        if [ "$resolved" = "$dir" ]; then
            echo "the ## Changes entry \`$entry\` is the whole tree; name the files or subdirectories that change"
        elif [[ $resolved != "$dir"/* ]]; then
            echo "the ## Changes entry \`$entry\` is outside $dir, so this plan can never cover it"
        fi
    done < <(listed_paths "$plan")
}

# No `--`: bazelisk ships a sha256sum that shadows coreutils on PATH, accepts
# exactly one file and prints only the hash. Paths here are always absolute, so
# none can be read as an option, and cut takes the hash from either output.
# Coreutils escapes a file name holding a backslash and then prefixes the line,
# the hash, with one: that \ is no part of the hash.
hash_of() {
    local hash
    hash=$(sha256sum "$1" | cut -d' ' -f1)
    printf '%s\n' "${hash#\\}"
}

# Whitespace collapsed, so a plan pasted into a reply still matches after the
# reply rewraps or re-indents it. Anything else must be verbatim.
normalized() { tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//'; }

case "$mode" in
    pre-write)
        tool=$(field '.tool_name // empty')
        file=$(field '.tool_input.file_path // empty')

        if [ "$tool" != "Bash" ]; then
            if [ -z "$file" ]; then
                echo "write-gate: no file path to check; write denied." >&2
                exit 2
            fi

            target=$(absolute "$file")
            target_dir=$(dirname "$target")
        fi

        # Compare JSON strings directly: shell command substitution would strip a
        # trailing newline and accidentally turn "ok\n" into approval.
        if [ "$(field '.prompt == "ok"')" != true ]; then
            echo 'write-gate: this change is not authorized; the latest human message must be exactly "ok".' >&2
            exit 2
        fi

        plan=$(field '.proposal.path // empty')

        if [ -z "$plan" ] || [ "$(field '.proposal.shown == true and .proposal.approved == true')" != true ]; then
            echo "write-gate: no approved proposal; show one PLAN.md in full and wait for a new exact ok." >&2
            exit 2
        fi

        if [ ! -s "$plan" ] || [ "$(hash_of "$plan")" != "$(field '.proposal.hash // empty')" ]; then
            echo "write-gate: the approved PLAN.md was deleted or changed; present the current version and wait for a new ok." >&2
            exit 2
        fi

        problems=$(plan_problems "$plan")

        if [ -n "$problems" ]; then
            echo "write-gate: $plan is not a usable plan:" >&2
            printf '%s\n' "$problems" | sed 's/^/  - /' >&2
            exit 2
        fi

        # Shell effects are not inferred from cwd. A shell call uses the session's
        # approved proposal even when it runs in /tmp or a different directory.
        if [ "$tool" = "Bash" ]; then
            jq -cn --arg p "$plan" '{governed_by: $p}'
            exit 0
        fi

        # A worktree without a plan of its own falls back to its main checkout.
        if ! plan_dir=$(find_plan "$target_dir"); then
            if ! target=$(main_checkout_path "$target") || ! plan_dir=$(find_plan "$(dirname "$target")"); then
                echo "write-gate: no PLAN.md at or above $target_dir." >&2
                exit 2
            fi
        fi

        if [ "$plan_dir/PLAN.md" != "$plan" ]; then
            echo "write-gate: $target belongs to a different proposal; present that plan and wait for its ok." >&2
            exit 2
        fi

        listed=false

        while IFS= read -r entry; do
            [ -n "$entry" ] || continue

            case $entry in /*) path=$entry ;; *) path=$plan_dir/$entry ;; esac

            resolved=$(absolute "$path")

            case $entry in
                */) case $target in "$resolved"/*) listed=true ;; esac ;;
                *) [ "$resolved" = "$target" ] && listed=true ;;
            esac
        done < <(listed_paths "$plan")

        if [ "$listed" != true ]; then
            echo "write-gate: $target is not listed under ## Changes in $plan." >&2
            echo "Revise the plan, show it in full, and wait for a new ok." >&2
            exit 2
        fi

        jq -cn --arg p "$plan" '{governed_by: $p}'
        ;;

    stop)
        message=$(field '.last_assistant_message // empty')
        has_message=$(field '.last_assistant_message | type == "string"')
        shown_text=$(normalized <<<"$message")

        shows() {
            local text
            [ "$has_message" = true ] || return 1
            text=$(normalized <"$1")
            [ -n "$text" ] && [[ $shown_text == *"$text"* ]]
        }

        mapfile -t written < <(field '.plans_written[]? // empty')
        current=$(field '.proposal.path // empty')
        cwd_plan=""

        if directory=$(find_plan "$(absolute "$cwd")"); then
            cwd_plan=$directory/PLAN.md
        fi

        presented=()
        problems=()

        while IFS= read -r plan; do
            [ -n "$plan" ] && [ -s "$plan" ] || continue

            if shows "$plan" && [ -z "$(plan_problems "$plan")" ]; then
                presented+=("$plan")
            fi
        done < <(printf '%s\n' "${written[@]}" "$current" "$cwd_plan" | sort -u)

        if [ ${#presented[@]} -gt 1 ]; then
            echo '{"ambiguous":true}'
            [ "$(field '.stop_hook_active // false')" = true ] && exit 0
            echo "write-gate: show exactly one proposal; a single ok cannot select between multiple plans." >&2
            exit 2
        fi

        for plan in "${presented[@]}"; do
            jq -cn --arg p "$plan" --arg h "$(hash_of "$plan")" '{presented: $p, hash: $h}'
        done

        # A retry still records a presentation, but cannot create an endless hold.
        [ "$(field '.stop_hook_active // false')" = true ] && exit 0

        for plan in "${written[@]}"; do
            [ -e "$plan" ] || continue

            while IFS= read -r problem; do
                [ -n "$problem" ] && problems+=("$plan: $problem")
            done < <(plan_problems "$plan")

            if [ "$has_message" = true ] && ! shows "$plan"; then
                problems+=("$plan was written this turn, but the final message does not show it in full")
            fi
        done

        [ ${#problems[@]} -eq 0 ] && exit 0
        echo "write-gate: present the proposal before ending this turn:" >&2
        printf '  - %s\n' "${problems[@]}" >&2
        echo "Show the current PLAN.md in full and wait for an exact ok." >&2
        exit 2
        ;;

    *)
        echo "write-gate: unknown mode '${mode}' (pre-write or stop)" >&2
        exit 1
        ;;
esac
