/**
 * Refuse a direct `node` shell command for a script under
 * ~/.agents/skills/<name>/scripts/ until the agent loaded <name>, through the
 * client's skill tool or by reading its SKILL.md: what the skill says about its
 * script's output and secrets has to be in context before the script runs.
 *
 * Loads are keyed by name; other roots, runners, relative paths, and same-name
 * shadowing stay outside this convenience guard.
 *
 * Each agent loads for itself: a sub-agent starts from a fresh context. Every
 * session start except a resume forgets that agent's loads, since a summary
 * keeps at most a gist; a compaction the client does not report leaves them as
 * they are.
 *
 * Independent of the approval gate and the rules engine: its own state, no lock.
 * Each load is a marker file of its own, <session>/<agent>/<name>, so parallel
 * loads cannot overwrite each other. Its own failures never block a tool call;
 * it reports them and lets the call through, as the rules engine does.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { succeeded, toolEffect } from "../event.mts";
import type { HookInput } from "../event.mts";

// Installed, in a checkout or copied into the Nix store, a skill's instructions
// end in <tree>/<name>/SKILL.md, where the tree is named skills, <hash>-skills
// or <hash>-hm_skills.
const skillFile = /skills\/([a-z0-9-]+)\/SKILL\.md$/;
const escapedHome = homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// `node` in command position (at the start or after ;, &, |, ( or a newline,
// behind any VAR=value assignments, with or without a directory), then in the
// same simple command a word that starts in ~/.agents/skills, however the home
// directory is spelled. Other roots, runners, and relative paths stay outside
// this supported direct-node form. The checkout's copies (a skill's tests)
// lie elsewhere and stay free.
const skillScript = new RegExp(
    `(?:^|[;&|(\\n])[ \\t]*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\\s;&|])*[ \\t]+)*(?:\\S*/)?node(?=\\s)[^;&|\\n]*?[\\s'"=](?:~|\\$HOME|\\$\\{HOME\\}|${escapedHome})"?/+\\.agents/+skills/+([a-z0-9-]+)/+scripts/`,
    "g",
);

function loads(input: HookInput): string[] {
    const args = input.tool_input ?? {};

    if (input.tool_name === "Skill") {
        // Only a name a script path can carry; it also names the marker file.
        return typeof args.skill === "string" && /^[a-z0-9-]+$/.test(args.skill) ? [args.skill] : [];
    }

    return toolEffect(input).reads.flatMap((path) => skillFile.exec(path)?.[1] ?? []);
}

function main(): void {
    const namespace = process.argv[2];

    if (typeof namespace !== "string" || !/^[a-z][a-z0-9-]*$/.test(namespace)) {
        throw new Error("usage: skills.mts <client>");
    }

    const input = JSON.parse(readFileSync(0, "utf8")) as HookInput;
    const event = input.hook_event_name;

    if (typeof input.session_id !== "string" || !input.session_id) {
        throw new Error("missing session_id");
    }

    const root = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "agent-skills", namespace);
    const key = (value: string) => createHash("sha256").update(value).digest("hex");
    const loaded = join(root, key(input.session_id), key(input.agent_id ?? "lead"));

    if (event === "PreToolUse") {
        const command = input.tool_name === "Bash" ? input.tool_input?.command : undefined;

        if (typeof command !== "string") {
            return;
        }

        // A `\`-newline joins two lines into one, as the shell does.
        for (const [, name] of command.replace(/\\\n/g, "").matchAll(skillScript)) {
            if (!existsSync(join(loaded, name))) {
                console.error(
                    `agent-skills: load the ${name} skill first (its skill tool, or read ~/.agents/skills/${name}/SKILL.md), then run this again.`,
                );
                process.exitCode = 2;
                return;
            }
        }

        return;
    }

    if (event === "SessionStart") {
        if (input.source !== "resume") {
            rmSync(loaded, { recursive: true, force: true });
        }
    } else if (event === "PostToolUse" && succeeded(input.tool_response)) {
        // A load counts once it happened: a failed skill call put nothing in context.
        for (const name of loads(input)) {
            mkdirSync(loaded, { recursive: true, mode: 0o700 });
            writeFileSync(join(loaded, name), "", { mode: 0o600 });
        }
    }
}

try {
    main();
} catch (error) {
    console.error(`agent-skills: ${error instanceof Error ? error.message : String(error)}; nothing checked.`);
}
