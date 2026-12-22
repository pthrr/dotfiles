/** Exercise the skill-load check through the JSON/stdin interface used by the harnesses. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const skills = fileURLToPath(new URL("./skills.mts", import.meta.url));
const run = "node --experimental-strip-types ~/.agents/skills/read-ci/scripts/gitlab.mts pipelines a/b";
const shell = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const skill = (name: string) => ({ tool_name: "Skill", tool_input: { skill: name } });
const refusal = /load the read-ci skill first/;

function scenario(name: string, check: (h: ReturnType<typeof harness>) => void | Promise<void>) {
    test(name, async () => {
        const h = harness();

        try {
            await check(h);
        } finally {
            rmSync(h.root, { recursive: true, force: true });
        }
    });
}

scenario("a skill script is refused until the skill tool loaded its skill", (h) => {
    assert.match(h.refused(shell(run)), refusal);
    h.hook("PostToolUse", skill("read-ci"));
    h.allowed(shell(run));
});

scenario("reading SKILL.md loads the skill, through the read tool or the shell", (h) => {
    const read = { tool_name: "Read", tool_input: { file_path: join(h.root, ".agents/skills/read-ci/SKILL.md") } };
    h.hook("PostToolUse", read);
    h.allowed(shell(run));

    const session = { session_id: "cat" };
    assert.match(h.refused({ ...shell(run), ...session }), refusal);
    h.hook("PostToolUse", { ...shell("cat ~/.agents/skills/read-ci/SKILL.md"), ...session });
    h.allowed({ ...shell(run), ...session });
});

scenario("a failed skill call and another skill's load do not count", (h) => {
    h.hook("PostToolUse", { ...skill("read-ci"), tool_response: { is_error: true } });
    h.hook("PostToolUse", skill("store-data"));
    assert.match(h.refused(shell(run)), refusal);
});

scenario("each agent loads a skill for itself", (h) => {
    h.hook("PostToolUse", skill("read-ci"));
    assert.match(h.refused({ ...shell(run), agent_id: "worker" }), refusal);
    h.hook("PostToolUse", { ...skill("read-ci"), agent_id: "worker" });
    h.allowed({ ...shell(run), agent_id: "worker" });

    const session = { session_id: "worker-first" };
    h.hook("PostToolUse", { ...skill("read-ci"), ...session, agent_id: "worker" });
    assert.match(h.refused({ ...shell(run), ...session }), refusal);
});

scenario("compaction and a new session forget the loads, resuming does not", (h) => {
    h.hook("PostToolUse", skill("read-ci"));
    h.hook("SessionStart", { source: "resume" });
    h.allowed(shell(run));
    h.hook("SessionStart", { source: "compact" });
    assert.match(h.refused(shell(run)), refusal);
    h.hook("PostToolUse", skill("read-ci"));
    h.hook("SessionStart", { source: "clear" });
    assert.match(h.refused(shell(run)), refusal);
});

scenario("a session start forgets only that agent's loads", (h) => {
    const worker = { agent_id: "worker" };
    h.hook("PostToolUse", skill("read-ci"));
    h.hook("PostToolUse", { ...skill("read-ci"), ...worker });

    h.hook("SessionStart", { source: "compact", ...worker });
    h.allowed(shell(run));
    assert.match(h.refused({ ...shell(run), ...worker }), refusal);

    h.hook("PostToolUse", { ...skill("read-ci"), ...worker });
    h.hook("SessionStart", { source: "clear" });
    assert.match(h.refused(shell(run)), refusal);
    h.allowed({ ...shell(run), ...worker });
});

scenario("every supported direct-node form of an installed skill script is checked", (h) => {
    const script = ".agents/skills/read-ci/scripts/gitlab.mts";
    const commands = [
        `node ~/${script} log a/b 7`,
        `cd /tmp && node --experimental-strip-types ${homedir()}/${script} jobs a/b 1`,
        `node --experimental-strip-types $HOME/${script} pipelines a/b`,
        `/usr/bin/node --experimental-strip-types ~/${script} log a/b 7 | tail -n 5`,
        `echo start; node --experimental-strip-types "$HOME/${script}" log a/b 7`,
    ];

    // A session apiece, so one command's check cannot hide another's.
    for (const [index, command] of commands.entries()) {
        assert.match(h.refused({ ...shell(command), session_id: `command-${index}` }), refusal, command);
    }
});

scenario("commands outside the supported direct-node form pass", (h) => {
    for (const command of [
        "cat ~/.agents/skills/read-ci/scripts/gitlab.mts",
        "node --test dotfiles/agents/.agents/skills/read-ci/scripts/gitlab.test.mts",
        `node --test ${homedir()}/.dotfiles/dotfiles/agents/.agents/skills/read-ci/scripts/gitlab.test.mts`,
        "echo node; cat ~/.agents/skills/read-ci/scripts/gitlab.mts",
        "nodemon ~/.agents/skills/read-ci/scripts/gitlab.mts",
    ]) {
        h.allowed(shell(command));
    }

    h.allowed({ tool_name: "Write", tool_input: { file_path: join(h.root, "x.ts") } });
});

scenario("parallel loads are all recorded", async (h) => {
    const names = Array.from({ length: 8 }, (_, index) => `parallel-${index}`);
    await h.hooksAtOnce("PostToolUse", names.map(skill));

    for (const name of names) {
        h.allowed(shell(`node --experimental-strip-types ~/.agents/skills/${name}/scripts/x.mts`));
    }
});

scenario("node in command position is checked however the script path is spelled", (h) => {
    const script = ".agents/skills/read-ci/scripts/gitlab.mts";
    const commands = [
        `node --experimental-strip-types \\\n    ~/${script} log a/b 7`,
        `node --experimental-strip-types "$HOME"/${script} log a/b 7`,
        `node --experimental-strip-types "\${HOME}"/${script} log a/b 7`,
        `node --experimental-strip-types \${HOME}/${script} log a/b 7`,
        "node --experimental-strip-types ~/.agents//skills/read-ci//scripts/gitlab.mts log a/b 7",
        `CI=1 NAME="a b" node ~/${script} log a/b 7`,
        `(node ~/${script} log a/b 7)`,
        `true && node ~/${script} log a/b 7`,
    ];

    // A session apiece, so one command's check cannot hide another's.
    for (const [index, command] of commands.entries()) {
        assert.match(h.refused({ ...shell(command), session_id: `spelled-${index}` }), refusal, command);
    }
});

scenario("node as an argument of another program is not a node call", (h) => {
    h.allowed(shell("grep -n node ~/.agents/skills/read-ci/scripts/gitlab.mts"));
    h.allowed(shell("rg node ~/.agents/skills/store-data/scripts/"));
    h.allowed(shell("echo run node; ls ~/.agents/skills/read-ci/scripts/"));
});

scenario("head and tail of SKILL.md load the skill", (h) => {
    const reads = ["head -n 40 ~/.agents/skills/read-ci/SKILL.md", "tail ~/.agents/skills/read-ci/SKILL.md"];

    for (const [index, command] of reads.entries()) {
        const session = { session_id: `read-${index}` };
        h.hook("PostToolUse", { ...shell(command), ...session });
        h.allowed({ ...shell(run), ...session });
    }
});

scenario("a SKILL.md in a tree whose name ends in skills loads the skill", (h) => {
    // As the Nix store names a copy of the skills tree.
    for (const tree of ["skills", "0abc-skills", "0abc-hm_skills"]) {
        const session = { session_id: tree };
        const path = join(h.root, "store", tree, "read-ci/SKILL.md");
        h.hook("PostToolUse", { tool_name: "Read", tool_input: { file_path: path }, ...session });
        h.allowed({ ...shell(run), ...session });
    }

    const other = { tool_name: "Read", tool_input: { file_path: join(h.root, "store/0abc-docs/read-ci/SKILL.md") } };
    h.hook("PostToolUse", { ...other, session_id: "docs" });
    assert.match(h.refused({ ...shell(run), session_id: "docs" }), refusal);
});

scenario("a broken event checks nothing and never blocks", (h) => {
    h.hook("PostToolUse", { tool_name: "Bash", tool_input: {} }, /agent-skills: missing shell command/);
    h.allowed({ ...shell(run), session_id: "" }, /agent-skills: missing session_id/);
});

function harness() {
    const root = mkdtempSync("/var/tmp/agent-skills-test-");

    function invoke(event: string, fields: Record<string, unknown>) {
        return spawnSync(process.execPath, ["--experimental-strip-types", skills, "test"], {
            input: JSON.stringify({ session_id: "session", cwd: root, hook_event_name: event, ...fields }),
            cwd: root,
            encoding: "utf8",
            timeout: 15_000,
            env: { ...process.env, XDG_STATE_HOME: join(root, "state") },
        });
    }

    // Exits 0 and prints nothing but the expected error.
    function hook(event: string, fields: Record<string, unknown> = {}, error?: RegExp) {
        const result = invoke(event, fields);
        assert.equal(result.status, 0, `${event}: ${result.error ?? ""}\n${result.stderr}`);

        if (error) {
            assert.match(result.stderr, error);
        } else {
            assert.equal(result.stderr, "", event);
        }

        assert.equal(result.stdout, "", event);
    }

    // Like hook, for each fields in a child of its own. Every child starts and
    // waits on its stdin first, then all get their event at once, so they race
    // as hooks of parallel tool calls do.
    async function hooksAtOnce(event: string, all: Record<string, unknown>[]) {
        const children = all.map((fields) => {
            const child = spawn(process.execPath, ["--experimental-strip-types", skills, "test"], {
                cwd: root,
                env: { ...process.env, XDG_STATE_HOME: join(root, "state") },
            });
            let output = "";
            child.stdout.on("data", (chunk) => {
                output += chunk;
            });
            child.stderr.on("data", (chunk) => {
                output += chunk;
            });
            const done = new Promise<void>((resolve, reject) => {
                child.on("error", reject);
                child.on("close", (status) => {
                    if (status === 0 && !output) {
                        resolve();
                    } else {
                        reject(new Error(`${event}: exit ${status}\n${output}`));
                    }
                });
            });
            return { child, fields, done };
        });
        await new Promise((resolve) => setTimeout(resolve, 2_000));

        for (const { child, fields } of children) {
            child.stdin.end(JSON.stringify({ session_id: "session", cwd: root, hook_event_name: event, ...fields }));
        }

        await Promise.all(children.map(({ done }) => done));
    }

    return {
        root,
        hook,
        hooksAtOnce,
        allowed: (fields: Record<string, unknown>, error?: RegExp) => hook("PreToolUse", fields, error),
        refused(fields: Record<string, unknown>): string {
            const result = invoke("PreToolUse", fields);
            assert.equal(result.status, 2, `${JSON.stringify(fields)}: ${result.error ?? ""}\n${result.stderr}`);
            return result.stderr;
        },
    };
}
