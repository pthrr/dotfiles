import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { Writable } from "node:stream";
import { test } from "node:test";
import { type Io, readable, run } from "./github.mts";

interface Received {
    method: string;
    url: string;
    headers: IncomingMessage["headers"];
}

/** A GitHub stand-in that records each request and answers with `answer`. */
async function fakeGitHub(
    answer: (request: Received, response: ServerResponse) => void = (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
): Promise<{ url: string; received: Received[]; close: () => void }> {
    const received: Received[] = [];
    const server = createServer((request, response) => {
        const entry = { method: request.method ?? "", url: request.url ?? "", headers: request.headers };
        received.push(entry);
        answer(entry, response);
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

/** Runs one command against `url` with `env` (by default a token), capturing what it prints. */
async function command(
    url: string,
    argv: string[],
    env: Io["env"] = { GITHUB_READ_TOKEN: "secret-token" },
    sleep?: Io["sleep"],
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
    const io: Io = { stdout: sink(out), stderr: sink(err), env: { GITHUB_URL: url, ...env }, sleep };
    const status = await run(argv, io);
    return { status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
}

test("pipelines, jobs and log send only GETs and print the chosen fields", async () => {
    const runBody = {
        id: 42,
        status: "completed",
        conclusion: "failure",
        head_branch: "main",
        head_sha: "abc123",
        event: "push",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T01:00:00Z",
    };
    const jobBody = {
        id: 7,
        name: "ci",
        status: "completed",
        conclusion: "failure",
        started_at: "2026-01-01T00:00:00Z",
        completed_at: "2026-01-01T00:10:00Z",
    };
    // GitHub sends more fields than the client keeps.
    const github = await fakeGitHub((request, response) => {
        if (request.url.endsWith("/logs")) {
            response.writeHead(200, { "content-type": "text/plain" }).end("line one\nline two\n");
        } else if (request.url.includes("/jobs")) {
            response
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ total_count: 1, jobs: [{ ...jobBody, html_url: "u" }] }));
        } else {
            response
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ total_count: 1, workflow_runs: [{ ...runBody, html_url: "u" }] }));
        }
    });

    try {
        const pipelines = await command(github.url, ["pipelines", "pthrr/dotfiles", "--ref", "main", "--limit", "5"]);
        const jobs = await command(github.url, ["jobs", "pthrr/dotfiles", "42"]);
        const log = await command(github.url, ["log", "pthrr/dotfiles", "7"]);
        assert.deepEqual(JSON.parse(pipelines.stdout), [
            {
                id: 42,
                status: "completed",
                conclusion: "failure",
                ref: "main",
                sha: "abc123",
                source: "push",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T01:00:00Z",
            },
        ]);
        assert.deepEqual(JSON.parse(jobs.stdout), [
            {
                id: 7,
                name: "ci",
                status: "completed",
                conclusion: "failure",
                started_at: "2026-01-01T00:00:00Z",
                finished_at: "2026-01-01T00:10:00Z",
                duration: 600,
            },
        ]);
        assert.equal(log.stdout, "line one\nline two\n");

        const urls = github.received.map((request) => request.url);
        assert.deepEqual(urls, [
            "/repos/pthrr/dotfiles/actions/runs?per_page=5&branch=main",
            "/repos/pthrr/dotfiles/actions/runs/42/jobs?per_page=100&page=1",
            "/repos/pthrr/dotfiles/actions/jobs/7/logs",
        ]);
        assert.ok(github.received.every((request) => request.method === "GET"));
        assert.ok(github.received.every((request) => request.headers.authorization === "Bearer secret-token"));
    } finally {
        github.close();
    }
});

test("wait polls the run until it finished and exits 0 only when it succeeded", async () => {
    const runBody = {
        id: 42,
        head_branch: "main",
        head_sha: "abc123",
        event: "push",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T01:00:00Z",
    };

    for (const [finished, conclusion, expected] of [
        ["completed", "success", 0],
        ["completed", "failure", 1],
        ["waiting", null, 1],
    ] as const) {
        const states = [
            { status: "queued", conclusion: null },
            { status: "in_progress", conclusion: null },
        ];
        const github = await fakeGitHub((_request, response) => {
            const body = { ...runBody, ...(states.shift() ?? { status: finished, conclusion }), html_url: "u" };
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
        });
        const sleeps: number[] = [];
        const sleep = async (milliseconds: number) => sleeps.push(milliseconds);

        try {
            const result = await command(github.url, ["wait", "pthrr/dotfiles", "42"], undefined, sleep);
            assert.equal(result.status, expected, `${finished} ${conclusion}`);
            assert.deepEqual(JSON.parse(result.stdout), {
                id: 42,
                status: finished,
                conclusion,
                ref: "main",
                sha: "abc123",
                source: "push",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T01:00:00Z",
            });
            assert.deepEqual(sleeps, [60_000, 60_000]);
            assert.deepEqual(
                github.received.map((request) => `${request.method} ${request.url}`),
                Array(3).fill("GET /repos/pthrr/dotfiles/actions/runs/42"),
            );
        } finally {
            github.close();
        }
    }
});

test("jobs reads every page of a run's jobs", async () => {
    for (const [total, pages] of [
        [250, 3],
        [200, 2],
        [0, 1],
    ] as const) {
        const github = await fakeGitHub((request, response) => {
            const page = Number(new URL(request.url, "http://github").searchParams.get("page"));
            const first = (page - 1) * 100;
            const jobs = Array.from({ length: Math.max(Math.min(total - first, 100), 0) }, (_, index) => ({
                id: first + index,
            }));
            response
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ total_count: total, jobs }));
        });

        try {
            const result = await command(github.url, ["jobs", "pthrr/dotfiles", "42"]);
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(
                JSON.parse(result.stdout).map((job: { id: number }) => job.id),
                Array.from({ length: total }, (_, index) => index),
            );
            assert.deepEqual(
                github.received.map((request) => request.url),
                Array.from(
                    { length: pages },
                    (_, index) => `/repos/pthrr/dotfiles/actions/runs/42/jobs?per_page=100&page=${index + 1}`,
                ),
            );
        } finally {
            github.close();
        }
    }
});

test("wait repeats a poll that failed with a network error or a 5xx answer, a few times", async () => {
    const finished = { id: 42, status: "completed", conclusion: "success" };
    // Two failures, then the run: wait rides them out.
    const failures: ((response: ServerResponse) => void)[] = [
        (response) => response.writeHead(502).end("bad gateway"),
        (response) => response.destroy(),
    ];
    const github = await fakeGitHub((_request, response) => {
        const fail = failures.shift();

        if (fail) fail(response);
        else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(finished));
    });
    const sleeps: number[] = [];
    const sleep = async (milliseconds: number) => sleeps.push(milliseconds);

    try {
        const result = await command(github.url, ["wait", "pthrr/dotfiles", "42"], undefined, sleep);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).conclusion, "success");
        assert.deepEqual(sleeps, [60_000, 60_000]);
        assert.equal(github.received.length, 3);
    } finally {
        github.close();
    }
});

test("wait gives up after repeated failed polls, and at once on a 4xx answer", async () => {
    for (const [status, requests] of [
        [503, 4],
        [404, 1],
    ] as const) {
        const github = await fakeGitHub((_request, response) => {
            response.writeHead(status, { "content-type": "application/json" }).end('{"message":"no"}');
        });

        try {
            const result = await command(github.url, ["wait", "pthrr/dotfiles", "42"], undefined, async () => {});
            assert.equal(result.status, 1);
            assert.match(result.stderr, new RegExp(`GitHub answered ${status}: no`));
            assert.equal(github.received.length, requests, String(status));
        } finally {
            github.close();
        }
    }
});

test("a network error exits 1 and names its cause", async () => {
    // A port that was free a moment ago refuses connections.
    const probe = createTcpServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address() as AddressInfo;
    probe.close();
    await once(probe, "close");

    const result = await command(`http://127.0.0.1:${port}`, ["pipelines", "pthrr/dotfiles"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fetch failed: connect ECONNREFUSED/);
});

test("a log's ANSI escapes go", () => {
    assert.equal(readable("\u001b[36;1mGetting\u001b[0;m\r\ndone\n"), "Getting\ndone\n");
});

test("without a token it sends no credential and still reads", async () => {
    const github = await fakeGitHub();

    try {
        for (const env of [{}, { GITHUB_READ_TOKEN: "" }, { GITHUB_READ_TOKEN: " \n" }]) {
            const result = await command(github.url, ["pipelines", "pthrr/dotfiles"], env);
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), []);
        }

        assert.equal(github.received.length, 3);
        assert.ok(github.received.every((request) => request.headers.authorization === undefined));
    } finally {
        github.close();
    }
});

test("an error answer exits 1 with GitHub's message and without the token", async () => {
    const github = await fakeGitHub((_request, response) => {
        response.writeHead(404, { "content-type": "application/json" }).end('{"message":"Not Found"}');
    });

    try {
        const result = await command(github.url, ["jobs", "nobody/nothing", "1"]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /GitHub answered 404: Not Found/);
        assert.doesNotMatch(result.stderr, /secret-token/);
    } finally {
        github.close();
    }
});

test("a wrong command line exits 2 with the usage and sends nothing", async () => {
    const github = await fakeGitHub();

    try {
        for (const argv of [
            [],
            ["unknown"],
            ["pipelines"],
            ["pipelines", "no-separator"],
            ["pipelines", "a/b", "--limit", "0"],
            ["pipelines", "a/b", "--limit", "101"],
            ["jobs", "a/b"],
            ["jobs", "a/b", "latest"],
            ["log", "a/b", "7", "--colour"],
            ["wait", "a/b"],
            ["wait", "a/b", "latest"],
        ]) {
            const result = await command(github.url, argv);
            assert.equal(result.status, 2, argv.join(" "));
            assert.match(result.stderr, /usage: github\.mts/, argv.join(" "));
        }

        assert.equal(github.received.length, 0);
    } finally {
        github.close();
    }
});
