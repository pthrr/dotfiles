# shellcheck shell=bash
# The walk from a path to the plan that governs it, sourced by write-gate.sh and
# by the status line's plan badge. Every path passed in is resolved with
# realpath -m, as the containers below are.

home=$(realpath -m -- "${HOME:-/nonexistent}")
tmp=$(realpath -m -- "${TMPDIR:-/tmp}")

# The directory of the nearest non-empty PLAN.md at or above a directory.
#
# Walking up is what makes a plan work in a subdirectory: a write to src/lib.rs
# belongs to the project whose root holds PLAN.md, not to wherever the session
# happens to be rooted. The walk stops at a repo boundary so a stray PLAN.md in
# a parent repo can never cover an unrelated checkout below it.
#
# A stale PLAN.md in /tmp covered every sandbox under the temp tree the same way:
# no repo boundary sits between /tmp and the sandboxes beneath it, so the walk
# kept climbing and read one. $HOME, the temp tree and / are containers and
# harness scratch, never projects — the walk stops when it reaches one, before
# reading the plan of its own: the container must not govern the projects and
# scratch below it, and scratch above the temp boundary is none of the walk's
# business. Repo-root and project plans live below those containers and are
# still read on the way.
find_plan() {
    local d=$1
    while [ -n "$d" ] && [ "$d" != "/" ] && [ "$d" != "." ]; do
        # /tmp is pinned alongside $tmp: a session may run with a private temp
        # (nix shells), but /tmp itself is scratch whatever the session mounts
        # its temp at, so the walk must stop there regardless.
        [ "$d" = "$home" ] && return 1
        [ "$d" = "$tmp" ] && return 1
        [ "$d" = "/tmp" ] && return 1
        if [ -s "$d/PLAN.md" ]; then
            printf '%s\n' "$d"
            return 0
        fi
        [ -e "$d/.git" ] && return 1
        d=$(dirname "$d")
    done
    return 1
}

# The same path in the main checkout, for a path inside a linked worktree.
#
# A worktree's root holds a .git file, so find_plan stops there and the plan of
# the main checkout never covers it. Parallel workers each edit, on their own
# branch, files that plan approved: the same change, judged at the same path in
# the main checkout. A submodule or a separate git dir also has a .git file, but
# its common dir is not <main>/.git, and a bare repo has no checkout; both stay
# boundaries. Same container stops as find_plan.
main_checkout_path() {
    local d common
    d=$(dirname "$1")

    while [ -n "$d" ] && [ "$d" != "/" ] && [ "$d" != "." ]; do
        [ "$d" = "$home" ] && return 1
        [ "$d" = "$tmp" ] && return 1
        [ "$d" = "/tmp" ] && return 1

        if [ -e "$d/.git" ]; then
            [ -f "$d/.git" ] || return 1
            common=$(git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
            [ "${common##*/}" = .git ] || return 1
            [ "$(git --git-dir="$common" rev-parse --is-bare-repository 2>/dev/null)" = false ] || return 1
            printf '%s\n' "$(realpath -m -- "${common%/.git}")${1#"$d"}"
            return 0
        fi

        d=$(dirname "$d")
    done

    return 1
}
