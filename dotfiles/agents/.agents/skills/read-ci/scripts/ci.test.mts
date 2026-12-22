import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { Writable } from "node:stream";
import { test } from "node:test";
import { forgeOf, type Io, run } from "./ci.mts";

interface Received {
    method: string;
    url: string;
}

/** A forge stand-in that records each request and answers `body` as JSON. */
async function fakeForge(body: string): Promise<{ url: string; received: Received[]; close: () => void }> {
    const received: Received[] = [];
    const server = createServer((request, response) => {
        received.push({ method: request.method ?? "", url: request.url ?? "" });
        response.writeHead(200, { "content-type": "application/json" }).end(body);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    // fetch keeps its connections alive; closing them lets the test process end at once.
    const close = () => {
        server.close();
        server.closeAllConnections();
    };
    return { url: `http://127.0.0.1:${port}`, received, close };
}

/** Runs one command with a staged origin remote, capturing what it prints. */
async function command(
    remote: string,
    argv: string[],
    env: Io["env"],
): Promise<{ status: number; stdout: string; stderr: string }> {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const sink = (chunks: Buffer[]) =>
        new Writable({
            write(chunk, _encoding, done) {
                chunks.push(Buffer.from(chunk));
                done();
            },
        });
    const io: Io = { stdout: sink(out), stderr: sink(err), env, remote: () => remote };
    const status = await run(argv, io);
    return { status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
}

test("remote forms name their forge and project", () => {
    assert.deepEqual(forgeOf("ssh://github.com/pthrr/dotfiles", {}), { kind: "github", project: "pthrr/dotfiles" });
    assert.deepEqual(forgeOf("ssh://git@github.com/pthrr/nixbits.git", {}), {
        kind: "github",
        project: "pthrr/nixbits",
    });
    assert.deepEqual(forgeOf("git@github.com:pthrr/dotfiles.git", {}), { kind: "github", project: "pthrr/dotfiles" });
    assert.deepEqual(forgeOf("https://github.com/pthrr/dotfiles.git", {}), {
        kind: "github",
        project: "pthrr/dotfiles",
    });
    assert.deepEqual(forgeOf("git@gitlab.home.arpa:group/sub/tinywdf.git", {}), {
        kind: "gitlab",
        project: "group/sub/tinywdf",
    });
    assert.deepEqual(forgeOf("http://gitlab.home.arpa/tinywdf/tinywdf", {}), {
        kind: "gitlab",
        project: "tinywdf/tinywdf",
    });
    assert.equal(forgeOf("git@example.com:owner/repo.git", {}), null);
    assert.equal(forgeOf("", {}), null);
    assert.equal(forgeOf("not a remote", {}), null);
});

test("a remote without a host names no forge, whatever the forge URLs", () => {
    for (const env of [{}, { GITHUB_URL: "not a url" }, { GITLAB_URL: "file:///srv/gitlab" }]) {
        assert.equal(forgeOf("file:///home/u/mirrors/owner/repo.git", env), null, JSON.stringify(env));
        assert.equal(forgeOf("/home/u/mirrors/owner/repo.git", env), null, JSON.stringify(env));
    }
});

test("a custom GITHUB_URL or GITLAB_URL host names its forge", () => {
    const env = { GITHUB_URL: "https://ghe.example.com/api/v3", GITLAB_URL: "https://git.example.org" };
    assert.deepEqual(forgeOf("git@ghe.example.com:org/repo.git", env), { kind: "github", project: "org/repo" });
    assert.deepEqual(forgeOf("https://git.example.org/group/sub/repo.git", env), {
        kind: "gitlab",
        project: "group/sub/repo",
    });
    assert.deepEqual(forgeOf("git@github.com:org/repo.git", env), { kind: "github", project: "org/repo" });
    assert.equal(forgeOf("https://git.example.org/group/repo.git", {}), null);
});

test("a GitHub remote dispatches to GitHub with the remote's project", async () => {
    const github = await fakeForge('{"total_count":0,"workflow_runs":[]}');
    const gitlab = await fakeForge("[]");

    try {
        const env = { GITHUB_URL: github.url, GITLAB_URL: gitlab.url };
        const result = await command("ssh://github.com/pthrr/dotfiles", ["pipelines", "--limit", "1"], env);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(github.received, [{ method: "GET", url: "/repos/pthrr/dotfiles/actions/runs?per_page=1" }]);
        assert.deepEqual(gitlab.received, []);
    } finally {
        github.close();
        gitlab.close();
    }
});

test("a GitLab remote dispatches to GitLab with the remote's project", async () => {
    const github = await fakeForge('{"total_count":0,"workflow_runs":[]}');
    const gitlab = await fakeForge("[]");

    try {
        const env = { GITHUB_URL: github.url, GITLAB_URL: gitlab.url, GITLAB_READ_TOKEN: "secret-token" };
        const result = await command("git@gitlab.home.arpa:group/tinywdf.git", ["jobs", "42"], env);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(gitlab.received, [
            { method: "GET", url: "/api/v4/projects/group%2Ftinywdf/pipelines/42/jobs?per_page=100&page=1" },
        ]);
        assert.deepEqual(github.received, []);
    } finally {
        github.close();
        gitlab.close();
    }
});

test("log and --ref reach the client with the remote's project", async () => {
    const github = await fakeForge('{"total_count":0,"workflow_runs":[]}');

    try {
        const env = { GITHUB_URL: github.url };
        const log = await command("git@github.com:pthrr/dotfiles.git", ["log", "7"], env);
        const pipelines = await command("git@github.com:pthrr/dotfiles.git", ["pipelines", "--ref", "main"], env);
        assert.equal(log.status, 0, log.stderr);
        assert.equal(pipelines.status, 0, pipelines.stderr);
        assert.deepEqual(github.received, [
            { method: "GET", url: "/repos/pthrr/dotfiles/actions/jobs/7/logs" },
            { method: "GET", url: "/repos/pthrr/dotfiles/actions/runs?per_page=20&branch=main" },
        ]);
    } finally {
        github.close();
    }
});

test("a network error exits 1 and names its cause", async () => {
    // A port that was free a moment ago refuses connections.
    const probe = createTcpServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address() as AddressInfo;
    probe.close();
    await once(probe, "close");

    const result = await command("git@github.com:pthrr/dotfiles.git", ["pipelines"], {
        GITHUB_URL: `http://127.0.0.1:${port}`,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fetch failed: connect ECONNREFUSED/);
});

test("wait dispatches with the remote's project and needs an id", async () => {
    const github = await fakeForge('{"total_count":0,"workflow_runs":[]}');
    const gitlab = await fakeForge('{"id":42,"status":"success"}');

    try {
        const env = { GITHUB_URL: github.url, GITLAB_URL: gitlab.url, GITLAB_READ_TOKEN: "secret-token" };
        const result = await command("git@gitlab.home.arpa:group/tinywdf.git", ["wait", "42"], env);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).status, "success");
        assert.deepEqual(gitlab.received, [{ method: "GET", url: "/api/v4/projects/group%2Ftinywdf/pipelines/42" }]);
        assert.deepEqual(github.received, []);

        const missing = await command("git@gitlab.home.arpa:group/tinywdf.git", ["wait"], env);
        assert.equal(missing.status, 2);
        assert.match(missing.stderr, /usage: ci\.mts/);
    } finally {
        github.close();
        gitlab.close();
    }
});

test("missing or unknown remotes exit 1 and send nothing", async () => {
    const github = await fakeForge('{"total_count":0,"workflow_runs":[]}');
    const gitlab = await fakeForge("[]");

    try {
        const env = { GITHUB_URL: github.url, GITLAB_URL: gitlab.url };

        for (const remote of [
            "",
            "git@example.com:owner/repo.git",
            "file:///home/u/mirrors/owner/repo.git",
            "/home/u/mirrors/owner/repo.git",
        ]) {
            const result = await command(remote, ["pipelines"], env);
            assert.equal(result.status, 1, remote);
            assert.match(result.stderr, /no request sent/, remote);
        }

        assert.deepEqual(github.received, []);
        assert.deepEqual(gitlab.received, []);
    } finally {
        github.close();
        gitlab.close();
    }
});

test("a wrong command line exits 2 with ci.mts's usage before any remote is read", async () => {
    for (const argv of [
        ["jobs"],
        ["pipelines", "--limit", "0"],
        ["pipelines", "--limit", "101"],
        ["pipelines", "--limit", "many"],
        ["jobs", "latest"],
        ["log", "7a"],
        ["wait", "1.5"],
        ["jobs", "1", "--limit", "5"],
        ["log", "1", "--ref", "main"],
        ["wait", "1", "--limit", "5"],
    ]) {
        let read = false;
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const sink = (chunks: Buffer[]) =>
            new Writable({
                write(chunk, _encoding, done) {
                    chunks.push(Buffer.from(chunk));
                    done();
                },
            });
        const status = await run(argv, {
            stdout: sink(out),
            stderr: sink(err),
            env: {},
            remote: () => {
                read = true;
                return "ssh://github.com/pthrr/dotfiles";
            },
        });
        const stderr = Buffer.concat(err).toString("utf8");
        assert.equal(status, 2, argv.join(" "));
        assert.match(stderr, /usage: ci\.mts/, argv.join(" "));
        assert.doesNotMatch(stderr, /github\.mts|gitlab\.mts|<project>/, argv.join(" "));
        assert.equal(read, false, argv.join(" "));
    }
});
