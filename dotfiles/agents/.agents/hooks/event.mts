/**
 * The hook event both engines read, and what a tool call does to files. The
 * event is the hook JSON most clients send as it is; a client bridge adds the
 * provenance fields and translates whatever else its client does otherwise.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { expandHome, planRemovals, shellEffect } from "./shell-policy.mts";

export type HookInput = {
    session_id: string;
    cwd: string;
    hook_event_name: string;
    turn_id?: string;
    tool_use_id?: string;
    // Set only inside a sub-agent, which shares the lead's session.
    agent_id?: string;
    source?: string;
    prompt?: string;
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    tool_response?: unknown;
    last_assistant_message?: string | null;
    stop_hook_active?: boolean;
    // Provenance supplied by the client bridge, never inferred from an "ok".
    synthetic?: boolean;
    continuation?: boolean;
    human_event_id?: string;
};
// `paths` are the files a file tool or patch writes; a shell command names none,
// except an rm of PLAN.md files and nothing else, which is their removal.
// `reads` are the files a shell command reads through cat, head, tail or sed -n.
// `git` are the directories a shell command may run git in, unresolved.
export type Effect = {
    paths: string[];
    removed: string[];
    reads: string[];
    git: string[];
    shell: boolean;
    readonly: boolean;
};
const writeTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
export const unique = (items: string[]) => [...new Set(items)].sort();

export function canonicalPath(path: string, links = 40): string {
    try {
        return realpathSync(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }

        // A write through a dangling symlink creates its target, so the path
        // is judged there, as realpath -m in write-gate.sh judges it.
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
            if (links === 0) {
                throw new Error(`too many levels of symbolic links: ${path}`);
            }

            const target = readlinkSync(path);
            return canonicalPath(isAbsolute(target) ? target : `${canonicalPath(dirname(path))}/${target}`, links - 1);
        }

        const parent = dirname(path);

        if (parent === path) {
            throw error;
        }

        return resolve(canonicalPath(parent, links), basename(path));
    }
}

// A file tool's path expands ~, as the client's own tools do; a patch path
// does not (`home` false), as clients take the path the patch names.
export function fullPath(value: unknown, cwd: string, home = true): string {
    if (typeof value !== "string" || !value || /[\n\0]/.test(value)) {
        throw new Error("missing or invalid file path");
    }

    const path = home ? expandHome(value) : value;
    return canonicalPath(isAbsolute(path) ? path : `${cwd}/${path}`);
}

// The path of a patch header: one space after the colon, then the path with no
// blank around it and no control character, so a client that trims or splits
// the line differently cannot name another file. Taken literally: a client
// that does not expand ~ writes below cwd, never in $HOME.
function patchPath(text: string, cwd: string): string {
    const path = /^ (\S(?:.*\S)?)$/.exec(text)?.[1];

    if (!path || /\p{Cc}/u.test(path)) {
        throw new Error("cannot identify the files in this patch");
    }

    return fullPath(path, cwd, false);
}

export function toolEffect(input: HookInput): Effect {
    const tool = input.tool_name ?? "";
    const args = input.tool_input ?? {};

    if (typeof args !== "object" || Array.isArray(args)) {
        throw new Error("tool_input must be an object");
    }

    if (tool === "apply_patch") {
        const patch = args.command;

        if (
            typeof patch !== "string" ||
            !patch.trimStart().startsWith("*** Begin Patch\n") ||
            !patch.trimEnd().endsWith("*** End Patch")
        ) {
            throw new Error("cannot identify the files in this patch");
        }

        // Header lines, after any blank or control character a client's parser
        // may trim: JavaScript's, Rust's and Python's trims differ.
        const targets = [
            ...patch.matchAll(/^[\s\p{Cc}]*\*\*\* (?:Add File|Update File|Delete File|Move to):([^\n]*)/gmu),
        ];
        const paths = unique(targets.map((match) => patchPath(match[1], input.cwd)));
        const deletions = [...patch.matchAll(/^[\s\p{Cc}]*\*\*\* Delete File:([^\n]*)/gmu)];
        const moves = [...patch.matchAll(/^[\s\p{Cc}]*\*\*\* Update File:([^\n]*)\n[\s\p{Cc}]*\*\*\* Move to:/gmu)];
        const removed = unique([...deletions, ...moves].map((match) => patchPath(match[1], input.cwd)));

        if (!paths.length) {
            throw new Error("patch has no recognized file targets");
        }

        return { paths, removed, reads: [], git: [], shell: false, readonly: false };
    }

    if (writeTools.has(tool)) {
        return {
            paths: [fullPath(args.file_path ?? args.notebook_path, input.cwd)],
            removed: [],
            reads: [],
            git: [],
            shell: false,
            readonly: false,
        };
    }

    if (tool === "Bash") {
        if (typeof args.command !== "string") {
            throw new Error("missing shell command");
        }

        const directory = fullPath(args.workdir ?? input.cwd, input.cwd);
        // Removing a plan is free, as writing one is.
        const plans = planRemovals(args.command)?.map((path) => fullPath(path, directory, false));

        if (plans) {
            return { paths: plans, removed: plans, reads: [], git: [], shell: false, readonly: false };
        }

        const effect = shellEffect(args.command, directory);
        return { paths: [], removed: [], reads: effect.reads, git: effect.git, shell: true, readonly: effect.readonly };
    }

    if (tool === "Read" && typeof args.file_path === "string") {
        const reads = [fullPath(args.file_path, input.cwd)];
        return { paths: [], removed: [], reads, git: [], shell: false, readonly: true };
    }

    return { paths: [], removed: [], reads: [], git: [], shell: false, readonly: true };
}

export function succeeded(response: unknown): boolean {
    if (typeof response === "string") {
        try {
            response = JSON.parse(response);
        } catch {
            return true;
        }
    }

    if (!response || typeof response !== "object") {
        return true;
    }

    const value = response as Record<string, unknown>;
    return !value.isError && !value.is_error && (value.exit_code == null || value.exit_code === 0);
}

export function context(event: string, text: string): void {
    if (text) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
    }
}
