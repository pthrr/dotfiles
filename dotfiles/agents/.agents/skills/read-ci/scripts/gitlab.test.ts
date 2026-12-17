import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { test } from "node:test";
import { type Io, readable, run } from "./gitlab.ts";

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
    const io: Io = { stdout: sink(out), stderr: sink(err), env: { GITLAB_URL: url, ...env } };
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
            "/api/v4/projects/tinywdf%2Ftinywdf/pipelines/42/jobs?per_page=100",
            "/api/v4/projects/tinywdf%2Ftinywdf/jobs/7/trace",
        ]);
        assert.ok(gitlab.received.every((request) => request.method === "GET"));
        assert.ok(gitlab.received.every((request) => request.headers["private-token"] === "secret-token"));
    } finally {
        gitlab.close();
    }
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
        ]) {
            const result = await command(gitlab.url, argv);
            assert.equal(result.status, 2, argv.join(" "));
            assert.match(result.stderr, /usage: gitlab\.ts/, argv.join(" "));
        }

        assert.equal(gitlab.received.length, 0);
    } finally {
        gitlab.close();
    }
});
