import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { Writable } from "node:stream";
import { test } from "node:test";
import { type Io, readable, run } from "./gitlab.mts";

interface Received {
    method: string;
    url: string;
    headers: IncomingMessage["headers"];
}

/** A GitLab stand-in that records each request and answers with `answer`. */
async function fakeGitLab(
    answer: (request: Received, response: ServerResponse) => void = (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" }).end("[]");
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
    env: Io["env"] = { GITLAB_READ_TOKEN: "secret-token" },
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
    const io: Io = { stdout: sink(out), stderr: sink(err), env: { GITLAB_URL: url, ...env }, sleep };
    const status = await run(argv, io);
    return { status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
}

test("pipelines, jobs and log send only GETs with the token and print the chosen fields", async () => {
    const pipeline = {
        id: 42,
        status: "success",
        ref: "main",
        sha: "abc123",
        source: "push",
        created_at: "t0",
        updated_at: "t1",
    };
    const job = {
        id: 7,
        name: "ci",
        stage: "check",
        status: "failed",
        started_at: "t0",
        finished_at: "t1",
        duration: 3595.2,
        queued_duration: 4.8,
        failure_reason: "script_failure",
    };
    // GitLab sends more fields than the client keeps.
    const gitlab = await fakeGitLab((request, response) => {
        if (request.url.endsWith("/trace")) {
            response.writeHead(200, { "content-type": "text/plain" }).end("line one\nline two\n");
        } else {
            const body = request.url.includes("/jobs") ? { ...job, runner: { id: 1 } } : { ...pipeline, web_url: "u" };
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([body]));
        }
    });

    try {
        const pipelines = await command(gitlab.url, ["pipelines", "tinywdf/tinywdf", "--ref", "main", "--limit", "5"]);
        const jobs = await command(gitlab.url, ["jobs", "tinywdf/tinywdf", "42"]);
        const log = await command(gitlab.url, ["log", "tinywdf/tinywdf", "7"]);
        assert.deepEqual(JSON.parse(pipelines.stdout), [pipeline]);
        assert.deepEqual(JSON.parse(jobs.stdout), [job]);
        assert.equal(log.stdout, "line one\nline two\n");

        const urls = gitlab.received.map((request) => request.url);
        assert.deepEqual(urls, [
            "/api/v4/projects/tinywdf%2Ftinywdf/pipelines?per_page=5&ref=main",
            "/api/v4/projects/tinywdf%2Ftinywdf/pipelines/42/jobs?per_page=100&page=1",
            "/api/v4/projects/tinywdf%2Ftinywdf/jobs/7/trace",
        ]);
        assert.ok(gitlab.received.every((request) => request.method === "GET"));
        // A bearer token, which fetch drops on a redirect to another origin, unlike PRIVATE-TOKEN.
        assert.ok(gitlab.received.every((request) => request.headers.authorization === "Bearer secret-token"));
        assert.ok(gitlab.received.every((request) => request.headers["private-token"] === undefined));
    } finally {
        gitlab.close();
    }
});

test("wait polls the pipeline until it finished and exits 0 only when it succeeded", async () => {
    const pipeline = {
        id: 42,
        status: "running",
        ref: "main",
        sha: "abc123",
        source: "push",
        created_at: "t0",
        updated_at: "t1",
    };

    for (const [finished, expected] of [
        ["success", 0],
        ["failed", 1],
        ["manual", 1],
    ] as const) {
        const statuses = ["pending", "running", finished];
        const gitlab = await fakeGitLab((_request, response) => {
            const body = { ...pipeline, status: statuses.shift() ?? finished, web_url: "u" };
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
        });
        const sleeps: number[] = [];
        const sleep = async (milliseconds: number) => sleeps.push(milliseconds);

        try {
            const result = await command(gitlab.url, ["wait", "tinywdf/tinywdf", "42"], undefined, sleep);
            assert.equal(result.status, expected, finished);
            assert.deepEqual(JSON.parse(result.stdout), { ...pipeline, status: finished });
            assert.deepEqual(sleeps, [10_000, 10_000]);
            assert.deepEqual(
                gitlab.received.map((request) => `${request.method} ${request.url}`),
                Array(3).fill("GET /api/v4/projects/tinywdf%2Ftinywdf/pipelines/42"),
            );
        } finally {
            gitlab.close();
        }
    }
});

test("jobs reads every page of a pipeline's jobs", async () => {
    // GitLab's x-next-page names the next page and is empty on the last one.
    for (const [total, pages] of [
        [230, 3],
        [200, 2],
        [0, 1],
    ] as const) {
        const gitlab = await fakeGitLab((request, response) => {
            const page = Number(new URL(request.url, "http://gitlab").searchParams.get("page"));
            const first = (page - 1) * 100;
            const jobs = Array.from({ length: Math.max(Math.min(total - first, 100), 0) }, (_, index) => ({
                id: first + index,
            }));
            const next = first + 100 < total ? String(page + 1) : "";
            response
                .writeHead(200, { "content-type": "application/json", "x-next-page": next })
                .end(JSON.stringify(jobs));
        });

        try {
            const result = await command(gitlab.url, ["jobs", "tinywdf/tinywdf", "42"]);
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(
                JSON.parse(result.stdout).map((job: { id: number }) => job.id),
                Array.from({ length: total }, (_, index) => index),
            );
            assert.deepEqual(
                gitlab.received.map((request) => request.url),
                Array.from(
                    { length: pages },
                    (_, index) => `/api/v4/projects/tinywdf%2Ftinywdf/pipelines/42/jobs?per_page=100&page=${index + 1}`,
                ),
            );
        } finally {
            gitlab.close();
        }
    }
});

test("wait repeats a poll that failed with a network error or a 5xx answer, a few times", async () => {
    const finished = { id: 42, status: "success" };
    // Two failures, then the pipeline: wait rides them out.
    const failures: ((response: ServerResponse) => void)[] = [
        (response) => response.writeHead(502).end("bad gateway"),
        (response) => response.destroy(),
    ];
    const gitlab = await fakeGitLab((_request, response) => {
        const fail = failures.shift();

        if (fail) fail(response);
        else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(finished));
    });
    const sleeps: number[] = [];
    const sleep = async (milliseconds: number) => sleeps.push(milliseconds);

    try {
        const result = await command(gitlab.url, ["wait", "tinywdf/tinywdf", "42"], undefined, sleep);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).status, "success");
        assert.deepEqual(sleeps, [10_000, 10_000]);
        assert.equal(gitlab.received.length, 3);
    } finally {
        gitlab.close();
    }
});

test("wait gives up after repeated failed polls, and at once on a 4xx answer", async () => {
    for (const [status, requests] of [
        [503, 4],
        [404, 1],
    ] as const) {
        const gitlab = await fakeGitLab((_request, response) => {
            response.writeHead(status, { "content-type": "application/json" }).end('{"message":"no"}');
        });

        try {
            const result = await command(gitlab.url, ["wait", "tinywdf/tinywdf", "42"], undefined, async () => {});
            assert.equal(result.status, 1);
            assert.match(result.stderr, new RegExp(`GitLab answered ${status}: no`));
            assert.equal(gitlab.received.length, requests, String(status));
        } finally {
            gitlab.close();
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

    const result = await command(`http://127.0.0.1:${port}`, ["pipelines", "tinywdf/tinywdf"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fetch failed: connect ECONNREFUSED/);
});

test("a log's section markers become lines and its ANSI escapes go", () => {
    const trace = [
        "section_start:1734430000:get_sources[collapsed=true]\r\u001b[0K\u001b[0K\u001b[36;1mGetting\u001b[0;m\r\n",
        "cloned\n",
        "section_end:1734430005:get_sources\r\u001b[0K\n",
    ].join("");
    const expected = [
        "--- section get_sources start 2024-12-17T10:06:40.000Z\n",
        "Getting\n",
        "cloned\n",
        "--- section get_sources end 2024-12-17T10:06:45.000Z\n",
    ].join("");
    assert.equal(readable(trace), expected);
});

test("an error answer exits 1 with GitLab's message and without the token", async () => {
    const gitlab = await fakeGitLab((_request, response) => {
        response.writeHead(404, { "content-type": "application/json" }).end('{"message":"404 Project Not Found"}');
    });

    try {
        const result = await command(gitlab.url, ["jobs", "nobody/nothing", "1"]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /GitLab answered 404: 404 Project Not Found/);
        assert.doesNotMatch(result.stderr, /secret-token/);
    } finally {
        gitlab.close();
    }
});

test("without a token it exits 1 and sends nothing", async () => {
    const gitlab = await fakeGitLab();

    try {
        for (const env of [{}, { GITLAB_READ_TOKEN: "" }, { GITLAB_READ_TOKEN: " \n" }]) {
            const result = await command(gitlab.url, ["pipelines", "tinywdf/tinywdf"], env);
            assert.equal(result.status, 1);
            assert.match(result.stderr, /GITLAB_READ_TOKEN is not set/);
        }

        assert.equal(gitlab.received.length, 0);
    } finally {
        gitlab.close();
    }
});

test("a wrong command line exits 2 with the usage and sends nothing", async () => {
    const gitlab = await fakeGitLab();

    try {
        for (const argv of [
            [],
            ["unknown"],
            ["pipelines"],
            ["pipelines", "a/b", "--limit", "0"],
            ["pipelines", "a/b", "--limit", "101"],
            ["jobs", "a/b"],
            ["jobs", "a/b", "latest"],
            ["log", "a/b", "7", "--colour"],
            ["wait", "a/b"],
            ["wait", "a/b", "latest"],
        ]) {
            const result = await command(gitlab.url, argv);
            assert.equal(result.status, 2, argv.join(" "));
            assert.match(result.stderr, /usage: gitlab\.mts/, argv.join(" "));
        }

        assert.equal(gitlab.received.length, 0);
    } finally {
        gitlab.close();
    }
});
