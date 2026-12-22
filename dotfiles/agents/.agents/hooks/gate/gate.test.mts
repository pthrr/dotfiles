/** Exercise consent decisions through the JSON/stdin interface used by the harnesses. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { canonicalPath } from "../event.mts";
import { shellEffect } from "../shell-policy.mts";

const gate = fileURLToPath(new URL("./gate.mts", import.meta.url));
const plan = `# Example

## Problem

The example module needs a function that produces the result.

## Changes

- \`src/example.ts\` — declare example() and make it produce the result
- \`src/another.ts\` — a second module the consent scenarios edit alongside it
- \`brand/\` — new directories the path scenarios create anywhere under it

## Verify

Run the gate tests and check that every scenario passes.
`;
const revised = plan.replace("produce the result", "produce the result, memoized");

// The gate names no client: a client passes its own directories in
// AGENT_GATE_EXEMPT, as these tests do with directories no client uses.
const namespace = "gate-test";
const exempt = ".agent-gate-test:.config/agent-gate-test";
// Another client's directories, which this one may not change.
const others = [".other-agent-test", ".config/other-agent-test", ".local/share/other-agent-test"];

// Each event shape a client sends: with turn ids or without.
for (const [shape, turns] of [
    ["without turn ids", false],
    ["with turn ids", true],
] as const) {
    function scenario(name: string, check: (h: ReturnType<typeof harness>) => void) {
        test(`${shape}: ${name}`, () => {
            const h = harness(turns);

            try {
                check(h);
            } finally {
                rmSync(h.root, { recursive: true, force: true });
            }
        });
    }

    scenario("reads stay free and protected writes require consent", (h) => {
        h.shell("git status --short; rg --files");
        h.patch("src/example.ts", 2);
        h.shell("printf content > src/example.ts", 2);
        h.hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: "PLAN.md" } });
    });

    scenario("only the exact human message ok approves a shown plan", (h) => {
        h.present();

        for (const text of [
            "yes",
            "y",
            "OK",
            "Ok",
            "ok ",
            " ok",
            "ok\n",
            "ok do 1 and 2",
            "is this ok?",
            "not ok",
            "",
        ]) {
            h.prompt(text);
            h.patch("src/example.ts", 2);
        }

        h.prompt("ok");
        h.patch();
    });

    scenario("questions pause the batch, allow reads, and request cancellation", (h) => {
        h.ready();
        h.patch();
        const id = h.state().proposal.id;
        const pause = h.prompt("what changed?");
        assert.match(pause.stdout, /cancellation/);
        h.shell("cat src/example.ts");
        h.patch("src/example.ts", 2);
        h.hook("Stop", 0, { last_assistant_message: "Here is the explanation." });
        h.prompt();
        assert.equal(h.state().proposal.id, id);
        h.patch();
    });

    scenario("ordinary turn endings and re-presentation preserve approval", (h) => {
        h.ready();
        h.patch();
        const id = h.state().proposal.id;
        h.hook("Stop", 0, { last_assistant_message: "The first part is done." });
        h.patch("src/another.ts");
        h.present();
        assert.equal(h.state().proposal.id, id);
        h.patch();
        h.shell("rm PLAN.md");
    });

    scenario("an ok cannot approve a plan presented later", (h) => {
        h.prompt();
        h.patch("src/example.ts", 2);
        h.present();
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
    });

    scenario("a revision or restored old content requires presentation and a fresh ok", (h) => {
        h.ready();
        const id = h.state().proposal.id;
        h.revise(revised);
        h.patch("src/example.ts", 2);
        h.revise(plan);
        h.patch("src/example.ts", 2);
        h.present();
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
        assert.notEqual(h.state().proposal.id, id);
    });

    scenario("showing a second proposal does not approve the first", (h) => {
        h.present();
        const other = join(h.root, "other/PLAN.md");
        mkdirSync(join(h.root, "other/src"), { recursive: true });
        const otherPlan = plan.replace("# Example", "# Second proposal");
        h.hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: other } });
        writeFileSync(other, otherPlan);
        h.hook("Stop", 0, { last_assistant_message: otherPlan });
        h.prompt();
        h.patch("src/example.ts", 2);
        h.patch("other/src/example.ts");
    });

    scenario("multiple proposals cannot be selected by one ok", (h) => {
        h.present();
        const other = join(h.root, "other/PLAN.md");
        mkdirSync(join(h.root, "other"));
        const otherPlan = plan.replace("# Example", "# Second proposal");
        h.hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: other } });
        writeFileSync(other, otherPlan);
        h.hook("Stop", 2, { last_assistant_message: `${plan}\n${otherPlan}` });
        h.prompt();
        h.patch("src/example.ts", 2);
    });

    scenario("ambiguous correction retries clear an earlier approval", (h) => {
        h.ready();
        const other = join(h.root, "other/PLAN.md");
        mkdirSync(join(h.root, "other"));
        const otherPlan = plan.replace("# Example", "# Second proposal");
        h.hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: other } });
        writeFileSync(other, otherPlan);
        h.hook("Stop", 0, { last_assistant_message: `${plan}\n${otherPlan}`, stop_hook_active: true });
        assert.equal(h.state().proposal, null);
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch("src/example.ts", 2);
    });

    scenario("deletion closes permanently and recreation needs a new proposal", (h) => {
        h.ready();
        const id = h.state().proposal.id;
        h.patch();
        unlinkSync(join(h.root, "PLAN.md"));
        h.hook("Stop", 0, { last_assistant_message: "Closed." });
        assert.equal(h.state().proposal, null);
        h.plan();
        h.prompt();
        h.patch("src/example.ts", 2);
        h.present();
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
        assert.notEqual(h.state().proposal.id, id);
    });

    scenario("deletion and recreation between events cannot reuse approval", (h) => {
        h.ready();
        unlinkSync(join(h.root, "PLAN.md"));
        h.plan();
        h.patch("src/example.ts", 2);
    });

    scenario("successful patch deletion closes even if a replacement already exists", (h) => {
        h.ready();
        const command = "*** Begin Patch\n*** Delete File: PLAN.md\n*** End Patch";
        h.hook("PreToolUse", 0, { tool_name: "apply_patch", tool_input: { command } });
        h.hook("PostToolUse", 0, {
            tool_name: "apply_patch",
            tool_input: { command },
            tool_response: { exit_code: 0 },
        });
        assert.equal(h.state().proposal, null);
        h.patch("src/example.ts", 2);
    });

    scenario("a failed deletion preserves an unchanged open proposal", (h) => {
        h.ready();
        const command = "*** Begin Patch\n*** Delete File: PLAN.md\n*** End Patch";
        h.hook("PreToolUse", 0, { tool_name: "apply_patch", tool_input: { command } });
        h.hook("PostToolUse", 0, {
            tool_name: "apply_patch",
            tool_input: { command },
            tool_response: { exit_code: 1 },
        });
        h.patch();
    });

    scenario("direct writes check every patch target and the listed file scope", (h) => {
        h.ready();
        h.patch("src/unlisted.ts", 2);
        h.patch("brand/new/file.ts");
        h.hook("PreToolUse", 2, {
            tool_name: "apply_patch",
            tool_input: {
                command:
                    "*** Begin Patch\n*** Update File: PLAN.md\n+x\n*** Update File: src/unlisted.ts\n+y\n*** End Patch",
            },
        });
        assert.deepEqual(h.state().plansWritten, []);
    });

    scenario("exempt trees are free but their neighboring directories are gated", (h) => {
        h.prompt("explain");
        const own = exempt.split(":");
        const free = [
            ...own.map((directory) => `${directory}/probe`),
            ".agents/skills/local/SKILL.md",
            "tmp/probe",
            "tmp/project/probe",
        ].map((path) => join(homedir(), path));

        for (const path of [...free, "/tmp/probe", "/tmp/ordinary/project/probe"]) {
            h.hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: path } });
        }

        // Another client's directories are not this client's to change.
        for (const path of [
            ...others.map((directory) => join(homedir(), directory, "probe")),
            "/tmp-other/probe",
            join(homedir(), "tmp-other/probe"),
            join(homedir(), ".agent-gate-testx/file"),
            join(homedir(), ".config/agent-gate-testX/file"),
        ]) {
            h.hook("PreToolUse", 2, { tool_name: "Write", tool_input: { file_path: path } });
        }

        // A session's private temp directory is not one of the exempt trees.
        const previous = process.env.TMPDIR;
        process.env.TMPDIR = join(h.root, "private-tmp");

        try {
            h.hook("PreToolUse", 2, {
                tool_name: "Write",
                tool_input: { file_path: join(h.root, "private-tmp/probe") },
            });
        } finally {
            if (previous === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = previous;
        }

        h.hook("PreToolUse", 0, {
            tool_name: "apply_patch",
            tool_input: {
                command: "*** Begin Patch\n*** Update File: PLAN.md\n+x\n*** Add File: /tmp/probe\n+y\n*** End Patch",
            },
        });
        assert.deepEqual(h.state().plansWritten, [join(h.root, "PLAN.md")]);
    });

    scenario("symlinks use the actual destination rather than the temporary alias", (h) => {
        const scratch = mkdtempSync("/tmp/agent-hook-alias-");

        try {
            symlinkSync(join(h.root, "src"), join(scratch, "project"), "dir");
            h.hook("PreToolUse", 2, {
                tool_name: "Write",
                tool_input: { file_path: join(scratch, "project/example.ts") },
            });
            symlinkSync(scratch, join(h.root, "src/scratch"), "dir");
            h.patch("src/scratch/probe");
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    scenario("a shell working directory grants no exemption", (h) => {
        h.prompt("explain");

        for (const workdir of ["/tmp", join(homedir(), "tmp"), join(homedir(), exempt.split(":")[0])]) {
            h.hook("PreToolUse", 2, {
                tool_name: "Bash",
                tool_input: { command: `touch ${h.root}/src/example.ts`, workdir },
            });
        }

        h.present();
        h.prompt();
        h.hook("PreToolUse", 0, { tool_name: "Bash", tool_input: { command: "node build.js", workdir: "/tmp" } });
    });

    scenario("synthetic events neither displace nor forge human approval", (h) => {
        h.ready();
        h.hook("UserPromptSubmit", 0, { prompt: "synthetic context", synthetic: true });
        h.patch();
        h.prompt("explain");
        h.hook("UserPromptSubmit", 0, { prompt: "ok", synthetic: true });
        h.patch("src/example.ts", 2);
    });

    scenario("a steered question revokes approval, pauses the batch, and allows reads", (h) => {
        h.ready();
        h.patch();
        const pause = h.hook("UserPromptSubmit", 0, { prompt: "why this way?", continuation: true });
        assert.match(pause.stdout, /cancellation/);
        h.shell("cat src/example.ts");
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
    });

    scenario("a steered ok never grants approval and revokes an approved plan", (h) => {
        h.present();
        h.hook("UserPromptSubmit", 0, { prompt: "ok", continuation: true });
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
        h.hook("UserPromptSubmit", 0, { prompt: "ok", continuation: true });
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
    });

    scenario("draft plans must be shown, but retries never loop", (h) => {
        h.prompt("draft it");
        h.revise(revised);
        h.hook("Stop", 2, { last_assistant_message: "Plan written." });
        h.hook("Stop", 0, { last_assistant_message: revised, stop_hook_active: true });
        h.prompt();
        h.patch();
    });

    scenario("resume pauses, compaction preserves, and clear forgets approval", (h) => {
        h.ready();
        h.hook("SessionStart", 0, { source: "compact" });
        h.patch();
        h.hook("SessionStart", 0, { source: "resume" });
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
        h.hook("SessionStart", 0, { source: "clear" });
        h.prompt();
        h.patch("src/example.ts", 2);
    });

    scenario("a failed session start invalidates old consent but allows recovery", (h) => {
        h.ready();
        const missing = join(h.root, "missing");
        h.hook("SessionStart", 2, { source: "resume", cwd: missing });
        h.patch("src/example.ts", 2);
        h.shell("cat src/example.ts");
        h.hook("PreToolUse", 0, {
            tool_name: "Write",
            tool_input: { file_path: join(h.root, "PLAN.md") },
        });
        h.prompt();
        h.patch();
    });

    scenario("a failed prompt check invalidates old consent but allows recovery", (h) => {
        h.ready();
        const missing = join(h.root, "missing");
        h.hook("UserPromptSubmit", 2, { prompt: "ok", cwd: missing });
        h.patch("src/example.ts", 2);
        h.shell("cat src/example.ts");
        h.hook("PreToolUse", 0, {
            tool_name: "Write",
            tool_input: { file_path: join(h.root, "PLAN.md") },
        });
        h.prompt();
        h.patch();
    });

    scenario("old presentation-history state does not migrate approval", (h) => {
        h.ready();
        const stateDir = join(h.root, "state/agent-hooks", namespace);
        const file = readdirSync(stateDir).find((value) => value.endsWith(".json"));
        assert.ok(file);
        writeFileSync(join(stateDir, file), JSON.stringify({ prompt: "ok", active: true, touched: [], rules: [] }));
        h.patch("src/example.ts", 2);
        h.present();
        h.prompt();
        h.patch();
    });

    scenario("an exempt working directory runs no shell command without the approved plan", (h) => {
        const build = { tool_name: "Bash", tool_input: { command: "node build.js", workdir: "/tmp" } };
        // An exact ok, but no plan was ever shown.
        h.prompt();
        h.hook("PreToolUse", 2, build);
        h.ready();
        h.hook("PreToolUse", 0, build);
        // An edited plan withdraws the approval, whatever the working directory.
        h.revise(revised);
        h.hook("PreToolUse", 2, build);
    });

    scenario("a read-only git command in an exempt tree needs the approved plan", (h) => {
        h.prompt("explain");
        const git = (command: string, workdir = h.root) => ({ tool_name: "Bash", tool_input: { command, workdir } });
        h.hook("PreToolUse", 0, git("git status --short"));
        h.hook("PreToolUse", 0, git("cat src/example.ts", "/tmp"));

        for (const [command, workdir] of [
            ["git status", "/tmp"],
            ["git -C /tmp status", h.root],
            ["git -C ~/tmp/agent-gate-repo log", h.root],
            [`git -C ~/${exempt.split(":")[1]} diff`, h.root],
            ["cd /tmp && git log", h.root],
            ["cd src && git -C .. -C /tmp show", h.root],
            // The cd can fail, and git then runs where the command started.
            ["cd /nonexistent; git status", "/tmp"],
        ]) {
            h.hook("PreToolUse", 2, git(command, workdir));
        }

        h.ready();
        h.hook("PreToolUse", 0, git("git -C /tmp status"));
    });

    scenario("removing PLAN.md is free, as writing it is", (h) => {
        h.ready();
        h.prompt("that is all, end the session");

        for (const command of ["rm PLAN.md", "rm -f PLAN.md", `rm -f ${h.root}/PLAN.md other/PLAN.md`]) {
            h.shell(command);
        }

        for (const command of ["rm src/example.ts PLAN.md", "rm -r PLAN.md", "rm PLAN*", "rm PLAN.md; ls"]) {
            h.shell(command, 2);
        }

        const remove = { tool_name: "Bash", tool_input: { command: "rm -f PLAN.md" } };
        h.hook("PostToolUse", 0, { ...remove, tool_response: { exit_code: 0 } });
        assert.equal(h.state().proposal, null);
    });

    scenario("a write through a dangling symlink is judged at its target", (h) => {
        const scratch = mkdtempSync("/tmp/agent-hook-dangling-");

        try {
            h.prompt("explain");
            symlinkSync(join(h.root, "src/new.ts"), join(scratch, "absolute"));
            symlinkSync("missing/new.ts", join(h.root, "src/relative"));
            symlinkSync(join(h.root, "src/relative"), join(scratch, "chained"));

            for (const link of ["absolute", "chained"]) {
                h.hook("PreToolUse", 2, { tool_name: "Write", tool_input: { file_path: join(scratch, link) } });
            }

            assert.equal(canonicalPath(join(scratch, "chained")), join(canonicalPath(h.root), "src/missing/new.ts"));
            // A link into an exempt tree writes there.
            symlinkSync(join(scratch, "new"), join(h.root, "src/to-scratch"));
            h.hook("PreToolUse", 0, {
                tool_name: "Write",
                tool_input: { file_path: join(h.root, "src/to-scratch") },
            });
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });

    scenario("patch headers are found however a client parses them", (h) => {
        h.prompt("explain");
        const patch = (body: string) => ({
            tool_name: "apply_patch",
            tool_input: { command: `*** Begin Patch\n*** Add File: /tmp/agent-gate-probe\n+y\n${body}*** End Patch` },
        });
        h.hook("PreToolUse", 0, patch(""));

        for (const body of [
            "  *** Add File: src/unlisted.ts\n+x\n",
            "\t*** Update File: src/example.ts\n+x\n",
            `*** Add File:${h.root}/src/unlisted.ts\n+x\n`,
            "*** Add File:  src/unlisted.ts\n+x\n",
            "*** Add File: /tmp/agent-gate-probe \n+x\n",
            `*** Add File: /tmp/agent-gate-probe\r/../..${h.root}/src/unlisted.ts\n+x\n`,
            // Literal: a client that does not expand ~ writes below cwd.
            "*** Add File: ~/tmp/agent-gate-probe\n+x\n",
        ]) {
            h.hook("PreToolUse", 2, patch(body));
        }

        // A file tool's path still expands ~.
        h.hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: "~/tmp/agent-gate-probe" } });
    });

    scenario("every file tool and patch move names its files", (h) => {
        h.ready();
        const tools = [
            ["MultiEdit", "file_path", "src/example.ts"],
            ["NotebookEdit", "notebook_path", "brand/notes.ipynb"],
        ];

        for (const [tool, field, path] of tools) {
            h.hook("PreToolUse", 0, { tool_name: tool, tool_input: { [field]: path } });
            h.hook("PreToolUse", 2, { tool_name: tool, tool_input: { [field]: "src/unlisted.ts" } });
        }

        const move = (from: string, to: string) => ({
            tool_name: "apply_patch",
            tool_input: { command: `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n*** End Patch` },
        });
        h.hook("PreToolUse", 2, move("src/example.ts", "src/unlisted.ts"));
        h.hook("PreToolUse", 0, move("src/example.ts", "brand/moved.ts"));
        // Moving the plan away closes it.
        h.hook("PostToolUse", 0, { ...move("PLAN.md", "brand/PLAN.md"), tool_response: { exit_code: 0 } });
        assert.equal(h.state().proposal, null);
    });

    scenario("an interruption revokes approval", (h) => {
        h.ready();
        h.patch();
        h.hook("Interrupt");
        h.patch("src/example.ts", 2);
        h.prompt();
        h.patch();
    });

    scenario("a failed call clears its in-flight mark and closes nothing", (h) => {
        h.ready();
        const remove = (path: string, id: string) => ({
            tool_name: "apply_patch",
            tool_input: { command: `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch` },
            tool_use_id: id,
        });
        h.hook("PreToolUse", 0, remove("src/example.ts", "call-1"));
        assert.deepEqual(h.state().inFlight, ["call-1"]);
        h.hook("PostToolUseFailure", 0, remove("src/example.ts", "call-1"));
        assert.deepEqual(h.state().inFlight, []);
        h.hook("PostToolUseFailure", 0, remove("PLAN.md", "call-2"));
        assert.notEqual(h.state().proposal, null);
        h.patch();
    });

    scenario("malformed events fail closed", (h) => {
        h.hook("PreToolUse", 2, { tool_name: "apply_patch", tool_input: { command: "unparseable" } });
        h.hook("PreToolUse", 2, { tool_name: "Bash", tool_input: {} });
        h.hook("PreToolUse", 2, { session_id: null });
    });

    if (turns) {
        scenario("stale calls and posts cannot replace the latest human turn", (h) => {
            h.ready();
            h.prompt("ok", { turn_id: "new-turn" });
            h.hook("PostToolUse", 0, {
                tool_name: "Bash",
                tool_input: { command: "node build.js" },
                turn_id: "turn-1",
            });
            h.patch("src/example.ts", 2, { turn_id: "turn-1" });
            h.patch("src/example.ts", 0, { turn_id: "new-turn" });
        });

        scenario("only exact correlated Stop feedback continues consent", (h) => {
            h.ready();
            h.hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: "PLAN.md" } });
            const held = h.hook("Stop", 2, { last_assistant_message: "Plan written." });
            h.prompt(held.stderr.trim(), { turn_id: "turn-2" });
            h.patch("src/example.ts", 0, { turn_id: "turn-2" });
            h.hook("Stop", 2, { last_assistant_message: "Plan written.", turn_id: "turn-2" });
            const feedback = h.state().stopFeedback;
            h.prompt(`${feedback}\nok`, { turn_id: "turn-3" });
            h.patch("src/example.ts", 2, { turn_id: "turn-3" });
        });
    }
}

test("an empty AGENT_GATE_EXEMPT entry exempts nothing, not all of $HOME", () => {
    const h = harness(true, ":.agent-gate-test:");

    try {
        h.prompt("explain");
        h.hook("PreToolUse", 2, { tool_name: "Write", tool_input: { file_path: join(homedir(), "notes/probe") } });
        h.hook("PreToolUse", 0, {
            tool_name: "Write",
            tool_input: { file_path: join(homedir(), ".agent-gate-test/probe") },
        });
    } finally {
        rmSync(h.root, { recursive: true, force: true });
    }
});

test("a human question revokes an approval check already running under the lock", async () => {
    const h = harness(true);
    const barrier = join(h.root, "hash-started");
    const release = join(h.root, "release-hash");
    const toolsDirectory = join(h.root, "bin");
    mkdirSync(toolsDirectory);
    const actualHash = spawnSync("which", ["sha256sum"], { encoding: "utf8" }).stdout.trim();
    assert.ok(actualHash);
    writeFileSync(
        join(toolsDirectory, "sha256sum"),
        `#!/usr/bin/env bash
printf ready > '${barrier}'
while [ ! -e '${release}' ] && [ -d '${h.root}' ]; do sleep 0.01; done
exec '${actualHash}' "$@"
`,
        { mode: 0o700 },
    );
    h.ready();

    function launch(event: string, fields: Record<string, unknown>, slow = false) {
        const process = spawn(globalThis.process.execPath, ["--experimental-strip-types", gate, namespace], {
            cwd: h.root,
            env: {
                ...globalThis.process.env,
                XDG_STATE_HOME: join(h.root, "state"),
                ...(slow ? { PATH: `${toolsDirectory}:${globalThis.process.env.PATH}` } : {}),
            },
        });
        let stderr = "";
        process.stderr.on("data", (data) => {
            stderr += data;
        });
        process.stdout.resume();
        const done = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
            process.on("error", reject);
            process.on("close", (code) => resolve({ code, stderr }));
        });
        process.stdin.end(
            JSON.stringify({
                session_id: "session",
                cwd: h.root,
                hook_event_name: event,
                turn_id: "turn-1",
                ...fields,
            }),
        );
        return { process, done };
    }

    async function until(check: () => boolean) {
        const deadline = Date.now() + 10_000;

        while (!check()) {
            assert.ok(Date.now() < deadline, "timed out waiting for the approval boundary");
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }

    const mutation = launch("PreToolUse", { tool_name: "Bash", tool_input: { command: "node build.js" } }, true);
    let question: ReturnType<typeof launch> | undefined;

    try {
        await until(() => existsSync(barrier));
        question = launch("UserPromptSubmit", { prompt: "explain", turn_id: "question" });
        const directory = join(h.root, "state/agent-hooks", namespace);
        const human = readdirSync(directory).find((file) => file.endsWith(".human"));
        assert.ok(human);
        const journal = join(directory, human);
        await until(() => JSON.parse(readFileSync(journal, "utf8")).prompt === "explain");
        writeFileSync(release, "continue");
        const denied = await mutation.done;
        assert.equal(denied.code, 2, denied.stderr);
        assert.match(denied.stderr, /superseded/);
        assert.equal((await question.done).code, 0);
        h.patch("src/example.ts", 2);
    } finally {
        writeFileSync(release, "continue");
        mutation.process.kill();
        question?.process.kill();
        rmSync(h.root, { recursive: true, force: true });
    }
});

test("Stop and read-only tools survive unavailable hook storage", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-hooks-storage-test-"));
    try {
        const blocker = join(root, "state-blocker");
        writeFileSync(blocker, "not a directory");
        const invoke = (event: string, fields: Record<string, unknown> = {}) =>
            spawnSync(process.execPath, ["--experimental-strip-types", gate, namespace], {
                input: JSON.stringify({ session_id: "session", cwd: root, hook_event_name: event, ...fields }),
                encoding: "utf8",
                timeout: 15_000,
                env: { ...process.env, XDG_STATE_HOME: blocker },
            });

        // A broken stop check must let the turn end rather than trap it.
        const stop = invoke("Stop", { last_assistant_message: "Done." });
        assert.equal(stop.status, 0, stop.stderr);
        assert.match(stop.stderr, /stop check unavailable/);

        const read = invoke("PreToolUse", { tool_name: "Bash", tool_input: { command: "rg --files" } });
        assert.equal(read.status, 0, read.stderr);
        assert.equal(read.stderr, "");

        const write = invoke("PreToolUse", { tool_name: "Bash", tool_input: { command: "touch file" } });
        assert.equal(write.status, 2, write.stderr);

        const freePlan = invoke("PreToolUse", { tool_name: "Write", tool_input: { file_path: join(root, "PLAN.md") } });
        assert.equal(freePlan.status, 0, freePlan.stderr);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

// Another process holds the gate's lock for `hold` seconds, and write-gate.sh
// hangs in sha256sum until the test ends; an approved write must still be
// refused before a client's 30 s hook timeout.
async function deadline(hold: number) {
    const h = harness(true);
    h.ready();
    const key = createHash("sha256").update("session").digest("hex");
    const lock = join(h.root, "state/agent-hooks", namespace, `${key}.lock`);
    const started = join(h.root, "hash-started");
    const release = join(h.root, "release-hash");
    const released = join(h.root, "hash-released");
    const toolsDirectory = join(h.root, "bin");
    mkdirSync(toolsDirectory);
    const actualHash = spawnSync("which", ["sha256sum"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(
        join(toolsDirectory, "sha256sum"),
        `#!/usr/bin/env bash
: >'${started}'
while [ ! -e '${release}' ] && [ -d '${h.root}' ]; do sleep 0.1; done
: >'${released}'
exec '${actualHash}' "$@"
`,
        { mode: 0o700 },
    );
    // One process holds the lock: bash takes it, then becomes the sleep.
    const holder = spawn("bash", ["-c", `exec 9>>'${lock}'; flock -x 9; echo held; exec sleep ${hold}`]);
    const holderExited = new Promise((resolve) => holder.on("close", resolve));

    try {
        await new Promise((resolve, reject) => {
            holder.on("error", reject);
            holder.stdout.once("data", resolve);
        });
        const begun = Date.now();
        const result = spawnSync(process.execPath, ["--experimental-strip-types", gate, namespace], {
            input: JSON.stringify({
                session_id: "session",
                cwd: h.root,
                hook_event_name: "PreToolUse",
                turn_id: "turn-1",
                tool_name: "Write",
                tool_input: { file_path: "src/example.ts" },
            }),
            cwd: h.root,
            encoding: "utf8",
            timeout: 60_000,
            env: {
                ...process.env,
                PATH: `${toolsDirectory}:${process.env.PATH}`,
                XDG_STATE_HOME: join(h.root, "state"),
                AGENT_GATE_EXEMPT: exempt,
            },
        });
        const elapsed = Date.now() - begun;
        assert.equal(result.status, 2, result.stderr);
        assert.match(result.stderr, /ran out of time/);
        assert.ok(elapsed < 30_000, `the gate answered after ${elapsed} ms`);
    } finally {
        writeFileSync(release, "continue");
        holder.kill();
        await holderExited;
        // The stuck sha256sum outlives the check that gave up on it: let it end
        // before its directory goes.
        const until = Date.now() + 5_000;

        while (existsSync(started) && !existsSync(released) && Date.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }

        rmSync(h.root, { recursive: true, force: true });
    }
}

test("a stuck lock makes the gate block before a client's hook timeout", () => deadline(60));

test("the lock wait and a stuck check share one deadline", () => deadline(10));

test("shell allowlist accepts common read-only exploration", () => {
    for (const command of [
        "pwd",
        "ls -la",
        "git diff --stat",
        "git -C /tmp status --short",
        "rg --files --hidden",
        "cat README.md | head -20",
        "sed -n '1,80p' source.ts",
        "sed -n 1p first.ts second.ts",
        "sed -n 1p -- -i",
        "sed -n 1p -- *.ts",
        "cd src && cat example.ts",
        "git status\nrg --files",
        // A backslash is literal inside single quotes, which is where a regex
        // escape lives. Rejecting it outright sent every such grep to consent.
        "grep -nE 'SKILL\\.md|software-design' hooks.ts",
        "grep -n 'step 0\\|Step 0' a.sh",
        "rg '\\bTODO\\b' src",
        "printf '%s\\n' hi",
        "ls -la a; echo hi; ls -la b",
        "cmp a b",
        "md5sum a b",
        "diff -u a b",
        "dirname /a/b",
        "cut -f1 a",
        "tr -d x",
        "sort -n file",
        "sort -rn file",
        "ps -eo pid,etime,args | grep cargo",
        "journalctl -b -1 -p warning --no-pager",
        "journalctl --list-boots | tail -5",
        "journalctl -u NetworkManager --since=today -o short-iso",
        // Only these redirections leave no file behind.
        "cat x >/dev/null",
        "cat x 2>/dev/null",
        "cat x 2>&1",
        "ls >/dev/null 2>&1",
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, true, command);
    }
});

test("compound commands and potential shell side effects require consent", () => {
    for (const command of [
        "ls; touch x",
        "cat README.md\nrm x",
        "cat x > y",
        "cat x 2>/tmp/error",
        "cat $(touch x)",
        "cat `touch x`",
        "cat <(touch x)",
        "ls & touch x",
        "sed -i s/a/b/ x",
        "sed -n '1e touch x' x",
        "rg --pre=script pattern",
        "git diff --output=x",
        "git -c alias.x=whatever x",
        "./cat x",
        "node -e 'console.log(1)'",
        "bash -c 'ls'",
        "find . -delete",
        "awk 'BEGIN {system(\"touch x\")}'",
        // Unquoted, a backslash could escape anything, so the scan refuses rather
        // than guess. Inside double quotes it is handled instead — `\"` and `\\`
        // consume the pair and stay in sync, and every other backslash is literal
        // text, which is where regex escapes live. So `cat "a\b"` reads a file named
        // a\b, is read-only, and is deliberately not listed here.
        "cat a\\b",
        // sort is the one allowlisted reader that can be told to write.
        "sort -o out file",
        "sort -no out file",
        "sort --output=out file",
        "sort --o out file",
        // journalctl writes through long options, and getopt takes their prefixes.
        "journalctl --rotate",
        "journalctl --rot",
        "journalctl --vacuum-size=100M",
        "journalctl --cursor-file=x",
        "journalctl --update-catalog",
        "uniq in out",
        "env FOO=1 ls",
        "printf -v PATH /tmp; cat file",
        "printf -vPATH /tmp; cat file",
        "cat <file",
        "(cat x)",
        "cat x >&3",
        // find writes or runs through these primaries.
        "find . -delete",
        "find . -exec ls ;",
        "find . -execdir ls ;",
        "find . -ok ls ;",
        "find . -okdir ls ;",
        "find . -fls out",
        "find . -fprint out",
        "find . -fprintf out x",
        "find . -fprint0 out",
        "rg --hostname-bin=sh x",
        "git diff --ext-diff",
        "git log --textconv",
        "git show --config-env=a=b",
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, false, command);
    }
});

test("the scan splits words, quotes and comments as the shell does", () => {
    const store = "~/.agents/skills/store-data/scripts/tinystore.mts";

    // Each hides a command, an option or a directory from the scan.
    for (const command of [
        "cat ''#; rm -rf src",
        'cat ""#; rm -rf src',
        "cat x\v#; touch y",
        "cat x\f#; touch y",
        "cat x\r#; touch y",
        "cat x\u00a0#; touch y",
        "cat x >\v/dev/null",
        "git -C {.,-c,'core.fsmonitor=touch src/pwned'} status",
        "find . -maxdepth 0 {-exec,sh,-c,'rm -rf src',';'}",
        "sort {-o,out} f",
        "rg {--pre=bash,-n} x f",
        "journalctl {--rotate,-b}",
        `node --experimental-strip-types ${store} download ns {key,file}`,
        // ~user, ~+ and ~- name directories the scan cannot know; a quoted ~
        // is no home directory.
        "cat ~+/x",
        "cat ~-/x",
        "cat ~root/x",
        "node --experimental-strip-types '~/.agents/skills/read-ci/scripts/ci.mts' pipelines",
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, false, JSON.stringify(command));
    }

    // The same characters quoted, or where the shell gives them no meaning.
    for (const command of [
        // '' is the format, so -v is no option.
        "printf '' -v x",
        "cat x # a comment; rm y",
        "cat\tx",
        "grep -n '\v' x",
        "jq '{a: .b}' f",
        "rg 'a{2}' f",
        "cat ~/x ~",
        `node --experimental-strip-types ${store} download ns key`,
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, true, JSON.stringify(command));
    }

    assert.deepEqual(shellEffect("cat '~/x' ~/y", "/p").reads, ["/p/~/x", join(homedir(), "y")]);
});

test("a glob is no argument of a command whose guard inspects its arguments", () => {
    for (const command of [
        "find ~/proj *",
        "git diff *",
        "git log -- src/?.ts",
        "git show HEAD:[ab]",
        "rg x *",
        "sort *",
        "file *",
        "printf *",
        "journalctl *",
        "command -v *",
        "pdftotext * -",
        "obsidian *",
        "node --experimental-strip-types ~/.agents/skills/read-ci/scripts/ci.mts *",
        "cd /tm* && git status",
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, false, command);
    }

    for (const command of [
        "find . -name '*.rs'",
        "rg -g '*.ts' x",
        "git diff -- '*.ts'",
        "ls *.md",
        "cat src/*.rs",
        "grep -n x *.ts",
        "wc -l *.ts",
        "sed -n 1p -- *.ts",
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, true, command);
    }
});

test("sort and file refuse the options that run a program or write", () => {
    for (const command of [
        "sort --compress-program=sh f",
        "sort --co=sh f",
        "sort --compress sh f",
        "file -C -m x",
        "file -bC -m x",
        "file --compile -m x",
        "file --co -m x",
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, false, command);
    }

    for (const command of ["file x", "file -b --mime-type x", "sort -c f", "sort --check f", "sort -u f"]) {
        assert.equal(shellEffect(command, "/tmp").readonly, true, command);
    }
});

test("shellEffect reports every directory a git command may run in", () => {
    assert.deepEqual(shellEffect("ls", "/p").git, []);
    assert.deepEqual(shellEffect("git status", "/p").git, ["/p"]);
    // git changes into each -C in turn, and physically: .. stays for realpath.
    assert.deepEqual(shellEffect("git -C sub -C /abs -C x log", "/p").git, ["/abs/x"]);
    assert.deepEqual(shellEffect("git -C sub/.. status", "/p").git, ["/p/sub/.."]);
    assert.deepEqual(shellEffect("git -C '' status", "/p").git, ["/p/"]);
    // A cd can fail, and one in a pipeline moves no later command.
    assert.deepEqual(shellEffect("cd a && git status", "/p").git, ["/p", "/p/a"]);
    assert.deepEqual(shellEffect("cd a; cd /q; git -C r status", "/p").git, ["/p/r", "/p/a/r", "/q/r"]);
    assert.equal(shellEffect("cd a; cd b; cd c; cd d; cd e; cd f; git status", "/p").readonly, true);
    assert.equal(shellEffect("cd a; cd b; cd c; cd d; cd e; cd f; cd g; git status", "/p").readonly, false);
});

test("sed rejects trailing write options and operands that can expand into options", () => {
    for (const command of [
        "sed -n 1p -i sample.txt",
        "sed -n 1p sample.txt -i",
        "sed -n 1p -i.bak sample.txt",
        "sed -n 1p --in-place sample.txt",
        "sed -n 1p -e 'w written.txt' sample.txt",
        "sed -n 1p --expression='w written.txt' sample.txt",
        "sed -n 1p -e 'e touch written.txt' sample.txt",
        "sed -n 1p -f script.sed sample.txt",
        "sed -n 1p --file=script.sed sample.txt",
        "sed -n 1p *",
        "sed -n 1p ?i sample.txt",
        "sed -n 1p [-]i sample.txt",
        "sed -n 1p {sample.txt,-i}",
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, false, command);
    }
});

test("the read-ci clients run without consent, every other node invocation needs it", () => {
    const client = "/.agents/skills/read-ci/scripts/gitlab.mts";
    const github = "/.agents/skills/read-ci/scripts/github.mts";
    const dispatcher = "/.agents/skills/read-ci/scripts/ci.mts";

    for (const command of [
        `node --experimental-strip-types ~${client} pipelines tinywdf/tinywdf --limit 5`,
        `node --experimental-strip-types ${homedir()}${client} jobs tinywdf/tinywdf 42`,
        `node --experimental-strip-types ~${client} log tinywdf/tinywdf 7 | tail -n 200`,
        `node --experimental-strip-types ~${client} log tinywdf/tinywdf 7 | grep -n error`,
        `node --experimental-strip-types ~${github} pipelines pthrr/dotfiles --limit 5`,
        `node --experimental-strip-types ${homedir()}${github} jobs pthrr/dotfiles 42`,
        `node --experimental-strip-types ~${dispatcher} pipelines --limit 5`,
        `node --experimental-strip-types ${homedir()}${dispatcher} log 7 | tail -n 200`,
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, true, command);
    }

    for (const command of [
        "node --experimental-strip-types ~/.agents/skills/store-data/scripts/tinystore.mts drop data",
        `node --experimental-strip-types ~/elsewhere${client} pipelines a/b`,
        `node --import ./hook.mjs --experimental-strip-types ~${client} pipelines a/b`,
        `node --experimental-strip-types --import ./hook.mjs ~${client} pipelines a/b`,
        `node ~${client} pipelines a/b`,
        "node -e 'console.log(1)'",
        `node --experimental-strip-types ~${client} log a/b 7 > log.txt`,
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, false, command);
    }
});

test("the skills' read commands run without consent, their writes need it", () => {
    const store = "/.agents/skills/store-data/scripts/tinystore.mts";
    const offload = "/.agents/skills/offload-compute/scripts/offload.mts";
    const dispatcher = "/.agents/skills/read-ci/scripts/ci.mts";

    for (const command of [
        'zotero search "kalman filter" --fulltext --limit 20',
        "zotero item MK49CT9T --json",
        "zotero file MK49CT9T | head -1",
        "zotero bib MK49CT9T A1B2C3D4",
        "pdftotext '/home/user/Zotero/storage/X/paper one.pdf' -",
        'obsidian search query="kalman filter"',
        'obsidian read path="inbox/Note.md"',
        "obsidian tasks todo",
        `node --experimental-strip-types ~${store} namespaces`,
        `node --experimental-strip-types ~${store} get server_audit findings/2026-12-05`,
        `node --experimental-strip-types ${homedir()}${store} list server_audit --tag audit --limit 5`,
        `node --experimental-strip-types ~${store} files server_audit --prefix reports/`,
        `node --experimental-strip-types ~${store} download server_audit reports/2026-12-05.md | head -50`,
        `node --experimental-strip-types ~${offload} wait 0f1e2d3c-1111-4222-8333-444455556666`,
        `node --experimental-strip-types ${homedir()}${offload} wait 0f1e2d3c-1111-4222-8333-444455556666 fuzz`,
        `node --experimental-strip-types ~${dispatcher} wait 42`,
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, true, command);
    }

    for (const command of [
        "pdftotext paper.pdf",
        "pdftotext paper.pdf out.txt",
        "pdftotext -layout paper.pdf -",
        "pdftotext - -",
        "obsidian daily",
        "obsidian daily:read",
        'obsidian create path="inbox/Note.md" content=x',
        "obsidian task ref=Note.md:3 toggle",
        `node --experimental-strip-types ~${store} put server_audit findings --json '{}'`,
        `node --experimental-strip-types ~${store} sql server_audit 'SELECT 1'`,
        `node --experimental-strip-types ~${store} drop server_audit`,
        `node --experimental-strip-types ~${store} download server_audit reports/a.md a.md`,
        `node --experimental-strip-types ~${offload} submit jobs.json`,
        `node --experimental-strip-types ~${offload} follow 0f1e2d3c fuzz`,
        `node --experimental-strip-types ~${offload} fetch 0f1e2d3c fuzz dest`,
        `node --import ./hook.mjs --experimental-strip-types ~${offload} wait 0f1e2d3c`,
    ]) {
        assert.equal(shellEffect(command, "/tmp").readonly, false, command);
    }
});

function harness(turns: boolean, exemptDirectories = exempt) {
    // Protected project checks must run outside the exempt /tmp and ~/tmp trees.
    const root = mkdtempSync("/var/tmp/agent-hooks-test-");
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/example.ts"), "// example\nfunction example() {\n}\n");
    const planFile = join(root, "PLAN.md");
    function writePlan(text = plan) {
        writeFileSync(planFile, text);
    }
    writePlan();
    function hook(event: string, expected = 0, fields: Record<string, unknown> = {}) {
        const input = {
            session_id: "session",
            cwd: root,
            hook_event_name: event,
            ...(turns ? { turn_id: "turn-1" } : {}),
            ...fields,
        };
        // Run in the project root, as the harnesses do.
        const result = spawnSync(process.execPath, ["--experimental-strip-types", gate, namespace], {
            input: JSON.stringify(input),
            cwd: root,
            encoding: "utf8",
            timeout: 15_000,
            env: { ...process.env, XDG_STATE_HOME: join(root, "state"), AGENT_GATE_EXEMPT: exemptDirectories },
        });
        assert.equal(result.status, expected, `${event}: ${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
        if (result.stdout) JSON.parse(result.stdout);
        return result;
    }
    const prompt = (text = "ok", fields: Record<string, unknown> = {}) =>
        hook("UserPromptSubmit", 0, { prompt: text, ...fields });
    // End a turn with the plan on disk pasted in full: the one way it counts as shown.
    const present = () => hook("Stop", 0, { last_assistant_message: readFileSync(planFile, "utf8") });
    return {
        root,
        state: () => {
            const directory = join(root, "state/agent-hooks", namespace);
            const file = readdirSync(directory).find((value) => value.endsWith(".json"));
            assert.ok(file);
            return JSON.parse(readFileSync(join(directory, file), "utf8"));
        },
        // Change the plan on disk behind the hooks' back.
        plan: writePlan,
        // Change it the way an agent does: a write the gate sees, then the file.
        revise: (text: string) => {
            hook("PreToolUse", 0, { tool_name: "Write", tool_input: { file_path: planFile } });
            writePlan(text);
        },
        hook,
        prompt,
        present,
        // A plan shown, then the user's ok: where every change starts.
        ready: () => {
            present();
            prompt();
        },
        patch: (path = "src/example.ts", expected = 0, fields: Record<string, unknown> = {}) =>
            hook("PreToolUse", expected, {
                tool_name: "apply_patch",
                tool_input: { command: `*** Begin Patch\n*** Update File: ${path}\n@@\n-old\n+new\n*** End Patch\n` },
                ...fields,
            }),
        shell: (command: string, expected = 0) =>
            hook("PreToolUse", expected, { tool_name: "Bash", tool_input: { command } }),
    };
}
