import { ChildProcess, spawnSync } from "node:child_process";
import { boundPort, detectNoAgents, readJson, required } from "./test-helpers.js";
import http from "node:http";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";

import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";

import { saveAgentChoice } from "./agents/agents.js";
import { CAPTURES_DIR, REFERENCES_DIR } from "./requests/attachments.js";
import { NO_BROWSER, type Browser, type BrowserPool, type CdpPage } from "./capture/browser.js";
import type { ClaudeTurnRunner } from "./agents/claude-agent-session.js";
import { DEFAULT_INSTALL_COMMAND, type LeglasConfig, type Preview } from "./config/config.js";
import { addLocalPreview } from "./config/local-previews.js";
import { withFileLock } from "./file-lock.js";
import { DEFAULT_LOG_DIR } from "./log.js";
import { LIVE_DEBOUNCE_MS, type LiveChange, type LiveHub } from "./live.js";
import {
  appendRequest,
  collectRequests,
  markFailed,
  readRequests,
  removeRequest,
  REQUESTS_PATH,
} from "./requests/requests.js";
import { isTrustedMutation, startServer, type RunningServer } from "./server.js";
import { SERVER_INFO_PATH } from "./server-info.js";
import { startTunnel as startTunnelProcess, type TunnelDeps } from "./share/tunnel.js";
import type { UpdateService, UpdateStatus } from "./update.js";
import type { RunningWorktree } from "./branches/worktree.js";

import { type JsonRecord } from "./json.js";
import { startLive } from "../../shell/src/net/live.js";
import { REFERENCE_BYTES_CAP } from "../../shell/src/references/references.js";

const running: RunningServer[] = [];

const origins: http.Server[] = [];

const TWO_BY_THREE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAC0lEQVR4nGNgwAkAABsAAco8Sg0AAAAASUVORK5CYII=",
  "base64",
);

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
  await Promise.all(
    origins.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
    ),
  );
  vi.restoreAllMocks();
});

function startOrigin(host = "127.0.0.1"): Promise<number> {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<h1>app:${req.url}</h1>`);
  });

  origins.push(server);

  return new Promise((resolve) => {
    server.listen(0, host, () => resolve(boundPort(server)));
  });
}

type PreviewFields = Pick<Preview, "title" | "url"> & Partial<Preview>;

function configFor(port: number, previews: readonly PreviewFields[] = []): LeglasConfig {
  return {
    devServer: `http://127.0.0.1:${port}`,
    previews: previews.map((preview) => ({ note: undefined, tags: [], ...preview })),
    devCommand: undefined,
    installCommand: DEFAULT_INSTALL_COMMAND,
    logDir: DEFAULT_LOG_DIR,
  };
}

type FakeLiveHub = LiveHub & {
  readonly changes: LiveChange[];
  setListening(value: number): void;
  close: ReturnType<typeof vi.fn>;
};

function fakeLiveHub(initialListening = 0): FakeLiveHub {
  let listening = initialListening;
  const changes: LiveChange[] = [];

  return {
    changes,
    nudge: (change) => changes.push(change),
    upgrade: () => false,
    close: vi.fn(async () => {}),
    get listening() {
      return listening;
    },
    setListening: (value) => {
      listening = value;
    },
  };
}

const EVENTUALLY_MS = 15_000;

const eventually = async (condition: () => Promise<boolean> | boolean): Promise<void> => {
  const deadline = Date.now() + EVENTUALLY_MS;

  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

async function writeUntilHeard(path: string, text: string, heard: () => boolean): Promise<void> {
  const deadline = Date.now() + EVENTUALLY_MS;

  while (!heard()) {
    if (Date.now() > deadline) throw new Error("the watcher never reported the write");
    writeFileSync(path, text);
    const retry = Date.now() + 250;

    while (!heard() && Date.now() < retry) await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function expectConditionalRead(
  url: string,
  change: () => Promise<void> | void,
): Promise<void> {
  const initial = await fetch(url);
  const initialBody = await initial.text();
  const initialEtag = initial.headers.get("etag");

  expect(initial.status).toBe(200);
  expect(initialEtag).toMatch(/^(W\/)?"[^"]*"$/);

  const unchanged = await fetch(url, { headers: { "if-none-match": initialEtag ?? "" } });
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("etag")).toBe(initialEtag);
  expect(await unchanged.text()).toBe("");

  await change();

  const changed = await fetch(url, { headers: { "if-none-match": initialEtag ?? "" } });
  const changedBody = await changed.text();
  const changedEtag = changed.headers.get("etag");
  expect(changed.status).toBe(200);
  expect(changedBody).not.toBe(initialBody);
  expect(changedEtag).not.toBe(initialEtag);

  const changedUnchanged = await fetch(url, {
    headers: { "if-none-match": changedEtag ?? "" },
  });

  expect(changedUnchanged.status).toBe(304);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;

  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });

  return { promise, reject, resolve };
}

async function start(options: Parameters<typeof startServer>[0]): Promise<RunningServer> {
  const server = await startServer({
    codexAppServer: null,
    claudeAgentSession: null,
    detect: detectNoAgents,
    detectTunnels: async () => [],
    pool: quietPool(),
    ...options,
  });

  running.push(server);

  return server;
}

function quietPool(reason = NO_BROWSER): BrowserPool {
  return {
    acquire: async () => null,
    reason: () => reason,
    close: async () => {},
  };
}

function capturePool(loads = true, assets = false): BrowserPool {
  const listeners = new Map<string, Set<(params: any) => void>>();

  const page: CdpPage = {
    on: (method, listener) => {
      const group = listeners.get(method) ?? new Set();
      group.add(listener);
      listeners.set(method, group);

      return () => group.delete(listener);
    },
    send: async <T>(method: string, params: JsonRecord = {}) => {
      if (method === "Page.navigate") {
        if (loads) {
          queueMicrotask(() => {
            if (assets) {
              for (const receive of listeners.get("Network.responseReceived") ?? []) {
                for (const [type, path, status] of [
                  ["Script", "/main.js?v=2", 200],
                  ["Script", "/missing.js", 404],
                  ["Image", "https://example.com/other.jpg", 200],
                  ["Document", "/other", 200],
                  ["Fetch", "/api/feed", 200],
                ] as const)
                  receive({
                    type,
                    response: { status, url: new URL(path, String(params.url)).href },
                  });
              }
            }

            for (const listener of listeners.get("Page.loadEventFired") ?? []) listener({});
          });
        }
      }

      if (method === "Page.getLayoutMetrics") {
        const width = Number(params.width) || 390;

        // SAFETY: The metrics command reads this fixed document extent from the capture fixture.
        return { cssContentSize: { width, height: 600 } } as T;
      }

      if (method === "Page.captureScreenshot") {
        // SAFETY: Screenshot callers consume the base64 `data` field supplied by this fake browser.
        return { data: Buffer.from("fake png").toString("base64") } as T;
      }

      if (method === "Runtime.evaluate") {
        // SAFETY: This fixture never locates an element; its evaluation result is a null remote value.
        return { result: { value: null } } as T;
      }

      // SAFETY: The other commands in this fixture are acknowledged without result data.
      return {} as T;
    },
  };

  const browser: Browser = {
    closed: false,
    close: async () => {},
    withPage: async (work) => work(page),
  };

  return { acquire: async () => browser, reason: () => null, close: async () => {} };
}

function postWatchAs(
  server: RunningServer,
  host: string,
  origin = `http://${host}`,
): Promise<number> {
  const payload = JSON.stringify({ watching: true });

  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port: server.port,
        path: "/leglas/api/watch",
        method: "POST",
        headers: {
          host,
          origin,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      },
    );

    request.once("error", reject);
    request.end(payload);
  });
}

function referenceFiles(cwd: string): string[] {
  const directory = join(cwd, REFERENCES_DIR);

  return existsSync(directory) ? readdirSync(directory).sort() : [];
}

function postRawReference(
  server: RunningServer,
  headers: http.OutgoingHttpHeaders,
  chunks: readonly Buffer[] | null,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const request = http.request(
      {
        hostname: "127.0.0.1",
        port: server.port,
        path: "/leglas/api/references",
        method: "POST",
        headers,
      },
      (response) => {
        const parts: Buffer[] = [];
        response.on("data", (chunk: Buffer) => parts.push(chunk));
        response.once("end", () => {
          settled = true;

          if (!request.writableEnded) request.destroy();
          const text = Buffer.concat(parts).toString("utf8");
          resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) });
        });
      },
    );

    request.once("error", (error) => {
      if (!settled) reject(error);
    });

    if (chunks === null) {
      request.flushHeaders();

      return;
    }

    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

const shareLayout = (compare: string | null = null) => ({
  order: ["Current", "Aurora", "Paper"],
  renames: { Aurora: "Afterglow" },
  collapsedFamilies: [],
  compare,
  viewport: 390,
});

function postShare(server: RunningServer, body: JsonRecord, suffix = ""): Promise<Response> {
  return fetch(`${server.url}/leglas/api/share${suffix}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function enterShare(localUrl: string): Promise<string> {
  const response = await fetch(localUrl, { redirect: "manual" });
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("/leglas/");

  return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
}

function openViewerSocket(port: number, cookie: string, extraHeaders = ""): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let answer = "";

    const deadline = setTimeout(() => {
      socket.destroy();
      reject(new Error("share websocket did not upgrade"));
    }, 2000);

    socket.once("error", reject);
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");

      if (!answer.includes("\r\n\r\n")) return;
      clearTimeout(deadline);

      if (!answer.startsWith("HTTP/1.1 101")) {
        socket.destroy();
        reject(new Error(`share websocket answered ${answer.split("\r\n", 1)[0] ?? "nothing"}`));

        return;
      }

      resolve(socket);
    });
    socket.once("connect", () => {
      socket.write(
        `GET /leglas/api/live HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          `Cookie: ${cookie}\r\n${extraHeaders}Connection: Upgrade\r\nUpgrade: websocket\r\n` +
          `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      );
    });
  });
}

class ShareTunnelChild extends ChildProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: Array<NodeJS.Signals | number> = [];

  kill = (signal?: NodeJS.Signals | number): boolean => {
    this.signals.push(signal ?? "SIGTERM");
    queueMicrotask(() => this.emit("exit", null, signal ?? null));

    return true;
  };
}

type Refresh = { finish: (() => void) | null };

describe("startServer", () => {
  test.each([
    "studio.local",
    "192.168.40.12",
    "10.20.30.40",
    "172.16.0.1",
    "172.31.255.254",
    "[::1]",
  ])("allows the machine's own browser under the LAN host %s", async (hostname) => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });
    const host = `${hostname}:${server.port}`;

    expect(await postWatchAs(server, host)).toBe(200);
  });

  test("refuses a public hostname even when Origin matches it", async () => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });
    const host = `preview.example.com:${server.port}`;

    expect(await postWatchAs(server, host)).toBe(403);
  });

  test("still refuses a mismatched Origin on an allowed LAN hostname", async () => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });

    expect(
      await postWatchAs(
        server,
        `studio.local:${server.port}`,
        `http://192.168.40.12:${server.port}`,
      ),
    ).toBe(403);
  });

  test("an intent that is not text is refused, not left hanging", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-intent-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Aurora", url: "/" }]),
      port: 0,
      cwd,
    });

    const posted = await fetch(`${server.url}/leglas/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Aurora", intent: 42 }),
      signal: AbortSignal.timeout(2_000),
    });

    expect(posted.status).toBe(400);
    expect(await readRequests(cwd)).toEqual([]);
  });

  test("says whether an absolute-URL direction will let the interface frame it", async () => {
    const refusing = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html", "x-frame-options": "DENY" });
      res.end("<h1>no frames</h1>");
    });

    origins.push(refusing);
    await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", () => resolve()));

    const server = await start({
      config: configFor(await startOrigin(), [
        { title: "Docs", url: `http://127.0.0.1:${boundPort(refusing)}/` },
        { title: "Aurora", url: "/" },
      ]),
      port: 0,
    });

    const framing = async (title: string) =>
      fetch(`${server.url}/leglas/api/previews/framing?title=${encodeURIComponent(title)}`);

    expect(await (await framing("Docs")).json()).toEqual({
      framable: false,
      refusal: { header: "x-frame-options", value: "DENY" },
    });
    expect(await (await framing("Aurora")).json()).toEqual({ framable: true });
    expect((await framing("Nobody")).status).toBe(404);

    const elsewhere = await fetch(`${server.url}/leglas/api/previews/framing?title=Docs`, {
      headers: { "sec-fetch-site": "cross-site" },
    });

    expect(elsewhere.status).toBe(403);
  });

  test("POST then GET exposes queued request state without collecting it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-api-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Aurora", url: "/" }]),
      port: 0,
      cwd,
    });

    const posted = await fetch(`${server.url}/leglas/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Aurora", intent: "warmer" }),
    });

    expect(posted.status).toBe(200);

    const first: {
      requests: { id: string; status: string; intent: string; mode: string }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

    expect(first.requests).toMatchObject([
      { id: expect.any(String), status: "queued", intent: "warmer", mode: "variant" },
    ]);

    const second: typeof first = await readJson(await fetch(`${server.url}/leglas/api/requests`));

    expect(second).toEqual(first);
  });

  test("keeps a long request intact across UTF-8 boundaries", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-api-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Aurora", url: "/" }]),
      port: 0,
      cwd,
    });

    const intent = "é東京🌊".repeat(20_000);

    const posted = await fetch(`${server.url}/leglas/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Aurora", intent }),
    });

    expect(posted.status).toBe(200);
    const [queued] = await readRequests(cwd);

    expect(queued?.intent).toBe(intent);
  });

  test("uploads a PNG reference with its measured dimensions", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-upload-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await fetch(`${server.url}/leglas/api/references`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: TWO_BY_THREE_PNG,
    });

    const body: {
      ok: boolean;
      reference: {
        id: string;
        file: string;
        name: string;
        width: number;
        height: number;
        bytes: number;
      };
    } = await readJson(response);

    expect(response.status).toBe(200);
    expect(body).toEqual({
      ok: true,
      reference: {
        id: expect.stringMatching(/^[A-Za-z0-9_-]{1,32}$/),
        file: expect.stringMatching(/^\.leglas\/references\/[A-Za-z0-9_-]+\.png$/),
        name: "image",
        width: 2,
        height: 3,
        bytes: 68,
      },
    });
    expect(readFileSync(join(cwd, body.reference.file))).toEqual(TWO_BY_THREE_PNG);
  });

  test("refuses a non-image reference without writing it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-type-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await fetch(`${server.url}/leglas/api/references`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: "not an image",
    });

    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Only PNG, JPEG, WebP and GIF images can be attached.",
    });
    expect(referenceFiles(cwd)).toEqual([]);
  });

  test("refuses a declared reference over 10MB before reading it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-length-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await postRawReference(server, { "content-length": "10000001" }, null);

    expect(response).toEqual({
      status: 413,
      body: { ok: false, error: "That image is over 10MB." },
    });
    expect(referenceFiles(cwd)).toEqual([]);
  });

  test("stops a streamed reference as soon as it passes 10MB", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-stream-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await postRawReference(server, {}, [
      Buffer.alloc(5_000_000),
      Buffer.alloc(5_000_001),
    ]);

    expect(response).toEqual({
      status: 413,
      body: { ok: false, error: "That image is over 10MB." },
    });
    expect(referenceFiles(cwd)).toEqual([]);
  });

  test("takes a reference of exactly the interface's cap, and refuses one byte more", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-cap-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const upload = (bytes: number) =>
      postRawReference(server, { "content-length": String(bytes) }, [
        Buffer.concat([TWO_BY_THREE_PNG, Buffer.alloc(bytes - TWO_BY_THREE_PNG.length)]),
      ]);

    expect((await upload(REFERENCE_BYTES_CAP)).status).toBe(200);
    expect((await upload(REFERENCE_BYTES_CAP + 1)).status).toBe(413);
  });

  test("moves an uploaded reference into the request, and says why no render came with it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-request-"));

    const server = await start({
      config: configFor(await startOrigin(), [
        { title: "Poster", url: "/" },
        { title: "Ledger", url: "/ledger" },
      ]),
      port: 0,
      cwd,
    });

    const uploaded = await fetch(`${server.url}/leglas/api/references`, {
      method: "POST",
      body: TWO_BY_THREE_PNG,
    });

    const uploadedBody: {
      reference: { id: string; file: string };
    } = await readJson(uploaded);

    const response = await fetch(`${server.url}/leglas/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Poster",
        intent: "use the attached proportions",
        width: 390,
        compare: "Ledger",
        references: [uploadedBody.reference.id],
      }),
    });

    const body: { attachments: unknown[]; prompt: string } = await readJson(response);
    const [queued] = await readRequests(cwd);

    expect(response.status).toBe(200);
    expect(queued?.attachments).toMatchObject([
      {
        kind: "reference",
        file: `.leglas/captures/${required(queued).id}/reference-1.png`,
        width: 2,
        height: 3,
      },
    ]);
    expect(queued?.attachments).toEqual(body.attachments);
    expect(readFileSync(join(cwd, CAPTURES_DIR, queued?.id ?? "", "reference-1.png"))).toEqual(
      TWO_BY_THREE_PNG,
    );
    expect(existsSync(join(cwd, uploadedBody.reference.file))).toBe(false);
    expect(body.prompt).toContain("Reference images the user attached");
    expect(body.prompt).toContain(NO_BROWSER);
    expect(queued?.captureNote).toBe(NO_BROWSER);
  });

  test("sanitises the uploaded reference display name", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-name-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });
    const longName = `../caf\u00e9\\${"x".repeat(90)}.png`;

    const response = await fetch(`${server.url}/leglas/api/references`, {
      method: "POST",
      headers: { "x-leglas-filename": longName },
      body: TWO_BY_THREE_PNG,
    });

    const body: { reference: { name: string } } = await readJson(response);

    expect(response.status).toBe(200);
    expect(body.reference.name).toBe(`..caf${"x".repeat(75)}`);
    expect(body.reference.name).toHaveLength(80);

    const bare = await fetch(`${server.url}/leglas/api/references`, {
      method: "POST",
      headers: { "x-leglas-filename": "\u00e9/\\" },
      body: TWO_BY_THREE_PNG,
    });

    const bareBody: { reference: { name: string } } = await readJson(bare);

    expect(bareBody.reference.name).toBe("image");
  });

  test("refuses an empty reference upload", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-reference-empty-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await fetch(`${server.url}/leglas/api/references`, {
      method: "POST",
      body: Buffer.alloc(0),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "The upload was empty." });
    expect(referenceFiles(cwd)).toEqual([]);
  });

  test("rejects malformed reference ids before moving or queueing anything", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-reference-id-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      port: 0,
      cwd,
    });

    const response = await fetch(`${server.url}/leglas/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Poster", intent: "warmer", references: ["../secret"] }),
    });

    expect(response.status).toBe(400);
    expect(await readRequests(cwd)).toEqual([]);
  });

  test("captures a direction through the shared browser pool", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-capture-api-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster Print!", url: "/" }]),
      pool: capturePool(),
      port: 0,
      cwd,
    });

    const response = await fetch(`${server.url}/leglas/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Poster Print!", width: 390 }),
    });

    const body: {
      file: string;
      width: number;
      height: number;
      viewport: number;
      errors: string[];
      hydration: null;
    } = await readJson(response);

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      file: ".leglas/captures/show/poster-print-390.png",
      width: 390,
      height: 600,
      viewport: 390,
      errors: [],
      hydration: null,
    });
    expect(readFileSync(join(cwd, body.file), "utf8")).toBe("fake png");
  });

  test("captures one note crop and names it in the show file", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-capture-note-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      pool: capturePool(),
      port: 0,
      cwd,
    });

    const noteResponse = await fetch(`${server.url}/leglas/api/annotations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Poster",
        note: "crop here",
        anchor: {
          selector: "#missing",
          text: "Body",
          tag: "p",
          classes: [],
          rect: { x: 10, y: 20, width: 40, height: 30 },
          viewport: 390,
        },
      }),
    });

    const note: { annotation: { id: string } } = await readJson(noteResponse);

    const response = await fetch(`${server.url}/leglas/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Poster", width: 390, note: note.annotation.id }),
    });

    const body: { file: string; width: number; height: number } = await readJson(response);

    expect(response.status).toBe(200);
    expect(body.file).toBe(`.leglas/captures/show/poster-390-${note.annotation.id}.png`);

    const frame: { width: number; height: number } = await readJson(
      await fetch(`${server.url}/leglas/api/capture`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Poster", width: 390 }),
      }),
    );

    expect(body.width).toBeGreaterThan(0);
    expect(body.height).toBeGreaterThan(0);
    expect({ width: body.width, height: body.height }).not.toEqual({
      width: frame.width,
      height: frame.height,
    });
  });

  test("capture gives a bounded timeout when the page never loads", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-capture-timeout-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      pool: capturePool(false),
      port: 0,
      cwd,
      captureDeadlineMs: 5,
    });

    const response = await fetch(`${server.url}/leglas/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Poster" }),
    });

    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({
      ok: false,
      error: "The page did not load in time.",
    });
  });

  test("a page that rendered but never fired load is still captured", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-capture-stalled-"));
    const nativeSetTimeout = globalThis.setTimeout;
    // SAFETY: The disconnect test preserves the native callback timer contract while shortening the capture deadline.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: any[]) => void,
      milliseconds?: number,
      ...args: any[]
    ) =>
      nativeSetTimeout(
        callback,
        milliseconds === 9_000 ? 5 : milliseconds,
        ...args,
      )) as typeof setTimeout);

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      pool: capturePool(false),
      port: 0,
      cwd,
    });

    const response = await fetch(`${server.url}/leglas/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Poster" }),
    });

    expect(response.status).toBe(200);
    const body: { file: string } = await readJson(response);
    expect(existsSync(join(cwd, body.file))).toBe(true);
  });

  test("an upload lets go of references pasted an hour ago and never sent", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-references-prune-"));
    mkdirSync(join(cwd, REFERENCES_DIR), { recursive: true });
    const stale = join(cwd, REFERENCES_DIR, "stale.png");
    writeFileSync(stale, TWO_BY_THREE_PNG);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, twoHoursAgo, twoHoursAgo);
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await fetch(`${server.url}/leglas/api/references`, {
      method: "POST",
      body: TWO_BY_THREE_PNG,
    });

    expect(response.status).toBe(200);
    await eventually(() => !existsSync(stale));
    expect(readdirSync(join(cwd, REFERENCES_DIR))).toHaveLength(1);
  });

  test("capture reports unknown directions and unavailable browsers", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-capture-errors-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      port: 0,
      cwd,
    });

    const send = (title: string) =>
      fetch(`${server.url}/leglas/api/capture`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });

    expect((await send("Missing")).status).toBe(404);
    const unavailable = await send("Poster");
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ ok: false, error: NO_BROWSER });
  });

  test("keeps a note, hands it back, and forgets it on request", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-note-api-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      cwd,
      port: 0,
    });

    const anchor = {
      classes: ["pouch"],
      rect: { height: 220, width: 340, x: 512, y: 180 },
      selector: "main > div:nth-of-type(2)",
      tag: "div",
      text: "Made in Ghana",
      viewport: 1440,
    };

    const kept = await fetch(`${server.url}/leglas/api/annotations`, {
      body: JSON.stringify({ anchor, note: "looks fake", title: "Poster" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(kept.status).toBe(200);
    const { annotation }: { annotation: { id: string } } = await readJson(kept);

    const listed: {
      annotations: { note: string }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/annotations`));

    expect(listed.annotations).toMatchObject([{ note: "looks fake", title: "Poster" }]);

    const forgotten = await fetch(`${server.url}/leglas/api/annotations/delete`, {
      body: JSON.stringify({ ids: [annotation.id] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(await forgotten.json()).toMatchObject({ deleted: 1, ok: true });

    const after: { annotations: unknown[] } = await readJson(
      await fetch(`${server.url}/leglas/api/annotations`),
    );

    expect(after.annotations).toEqual([]);
  });

  test("rewords a note that is already there", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-note-reword-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      cwd,
      port: 0,
    });

    const kept = await fetch(`${server.url}/leglas/api/annotations`, {
      body: JSON.stringify({
        anchor: {
          classes: ["pouch"],
          rect: { height: 220, width: 340, x: 512, y: 180 },
          selector: "main > div:nth-of-type(2)",
          tag: "div",
          text: "Made in Ghana",
          viewport: 1440,
        },
        note: "looks fake",
        title: "Poster",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    const { annotation }: { annotation: { id: string } } = await readJson(kept);

    const revised = await fetch(`${server.url}/leglas/api/annotations/update`, {
      body: JSON.stringify({ id: annotation.id, note: "looks printed" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(revised.status).toBe(200);

    const {
      annotation: reworded,
    }: {
      annotation: { id: string; note: string };
    } = await readJson(revised);

    expect(reworded.note).toBe("looks printed");
    expect(reworded.id).not.toBe(annotation.id);

    const listed: {
      annotations: { note: string }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/annotations`));

    expect(listed.annotations).toMatchObject([{ note: "looks printed", title: "Poster" }]);

    const gone = await fetch(`${server.url}/leglas/api/annotations/update`, {
      body: JSON.stringify({ id: "never-existed", note: "looks printed" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(gone.status).toBe(404);

    const wordless = await fetch(`${server.url}/leglas/api/annotations/update`, {
      body: JSON.stringify({ id: reworded.id }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(wordless.status).toBe(400);

    const survived: {
      annotations: { note: string }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/annotations`));

    expect(survived.annotations).toMatchObject([{ note: "looks printed" }]);
  });

  test("refuses a note with nothing to point at", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-note-anchor-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      cwd,
      port: 0,
    });

    const posted = await fetch(`${server.url}/leglas/api/annotations`, {
      body: JSON.stringify({ note: "looks fake", title: "Poster" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(posted.status).toBe(400);
  });

  test("a change with notes and no words is still a request, and only once", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-note-request-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      cwd,
      port: 0,
    });

    const kept = await fetch(`${server.url}/leglas/api/annotations`, {
      body: JSON.stringify({
        anchor: {
          classes: [],
          rect: { height: 20, width: 40, x: 1, y: 2 },
          selector: "h1",
          tag: "h1",
          text: "Tropical",
          viewport: 1440,
        },
        note: "too tight",
        title: "Poster",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    const { annotation }: { annotation: { id: string } } = await readJson(kept);

    const send = () =>
      fetch(`${server.url}/leglas/api/request`, {
        body: JSON.stringify({ title: "Poster", intent: "" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });

    const posted = await send();

    expect(posted.status).toBe(200);
    const { prompt }: { prompt: string } = await readJson(posted);
    expect(prompt).toContain("1. too tight");
    expect(prompt).toContain("path h1");
    expect(prompt).toContain("reading “Tropical”");

    const queue: {
      requests: { notes: string[] }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

    expect(queue.requests).toMatchObject([{ notes: [annotation.id] }]);
    expect((await send()).status).toBe(409);
  });

  test("nothing typed and nothing pinned is not a request", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-note-empty-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      cwd,
      port: 0,
    });

    const posted = await fetch(`${server.url}/leglas/api/request`, {
      body: JSON.stringify({ title: "Poster", intent: "  " }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(posted.status).toBe(400);
  });

  test("a lost reply can be retried even after the agent finished the request", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-retry-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      port: 0,
      cwd,
    });

    const send = (intent = "warmer") =>
      fetch(`${server.url}/leglas/api/request`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "one-composer-request" },
        body: JSON.stringify({ title: "Poster", intent }),
      });

    const replies = await Promise.all([send(), send()]);
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    const queue = await readRequests(cwd);
    expect(queue).toHaveLength(1);
    await removeRequest(cwd, required(queue[0]).id);
    expect(await (await send()).json()).toMatchObject({ ok: true, replayed: true });
    expect((await send("a different edit")).status).toBe(409);
    expect(await readRequests(cwd)).toEqual([]);
  });

  test("refuses a second copy of a change that is still waiting", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-duplicate-"));

    const server = await start({
      config: configFor(await startOrigin(), [
        { title: "Poster", url: "/" },
        { title: "Hero", url: "/hero" },
      ]),
      port: 0,
      cwd,
    });

    const send = (title: string, intent: string) =>
      fetch(`${server.url}/leglas/api/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, intent }),
      });

    expect((await send("Poster", "make it warmer")).status).toBe(200);

    const repeat = await send("Poster", "  make it warmer  ");
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toEqual({
      ok: false,
      duplicate: true,
      error: "That exact change to Poster is already waiting.",
    });

    expect((await send("Poster", "make it colder")).status).toBe(200);
    expect((await send("Hero", "make it warmer")).status).toBe(200);

    const body: {
      requests: { title: string; intent: string }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

    expect(body.requests.map((request) => `${request.title}: ${request.intent}`)).toEqual([
      "Poster: make it warmer",
      "Poster: make it colder",
      "Hero: make it warmer",
    ]);
  });

  test("refuses a mode it does not recognise rather than guessing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-badmode-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      port: 0,
      cwd,
    });

    const refused = await fetch(`${server.url}/leglas/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Poster", intent: "warmer", mode: "overwrite" }),
    });

    expect(refused.status).toBe(400);

    const body: {
      requests: unknown[];
    } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

    expect(body.requests).toEqual([]);
  });

  test("a change forks unless the caller asks to replace, and the two are different requests", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-mode-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/?v-hero=poster" }]),
      port: 0,
      cwd,
    });

    const send = (mode?: string) =>
      fetch(`${server.url}/leglas/api/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Poster", intent: "warmer", mode }),
      });

    const implied = await send();
    expect(implied.status).toBe(200);
    const forked: { prompt: string; mode: string } = await readJson(implied);
    expect(forked.mode).toBe("variant");
    expect(forked.prompt).toContain("add a new design direction based on");
    expect((await send("variant")).status).toBe(409);

    const asked = await send("replace");
    expect(asked.status).toBe(200);
    const replaced: { prompt: string; mode: string } = await readJson(asked);
    expect(replaced.mode).toBe("replace");
    expect(replaced.prompt).toContain('change only the "Poster" design direction');

    expect((await send("replace")).status).toBe(409);
  });

  test("a verdict inherited from an earlier process is still actionable", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-inherited-"));
    mkdirSync(join(cwd, ".leglas"), { recursive: true });
    writeFileSync(
      join(cwd, ".leglas/requests.json"),
      JSON.stringify({
        requests: [
          {
            id: "old-1",
            status: "failed",
            title: "Poster",
            url: "/",
            intent: "warmer",
            target: null,
            prompt: "make it warmer",
            failure: {
              code: "provider-overloaded",
              message: "Claude's provider was overloaded and gave up.",
            },
          },
        ],
      }),
    );

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      port: 0,
      cwd,
    });

    const body: {
      requests: { id: string; status: string; failure: { code: string } | null }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

    expect(body.requests[0]).toMatchObject({
      status: "failed",
      failure: { code: "provider-overloaded" },
    });

    const dismissed = await fetch(`${server.url}/leglas/api/requests/dismiss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "old-1" }),
    });

    expect(await dismissed.json()).toEqual({ ok: true });
    const after: typeof body = await readJson(await fetch(`${server.url}/leglas/api/requests`));
    expect(after.requests).toEqual([]);
  });

  test("reports an idle agent before anything has run", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-read-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const body: {
      requests: unknown[];
      agent: { attached: boolean };
    } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

    expect(body.requests).toEqual([]);
    expect(body.agent).toEqual({
      attached: false,
      running: false,
      name: null,
      activity: null,
      startedAt: null,
      stopping: false,
      waiting: null,
      quietSince: null,
    });
  });

  test("reports available agents and round-trips the saved choice", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-api-"));
    let probes = 0;

    const server = await start({
      config: configFor(await startOrigin()),
      port: 0,
      cwd,
      detect: async () => {
        probes += 1;

        return [
          {
            id: "claude",
            name: "Claude",
            available: true,
            auth: "ok",
            efforts: ["low", "medium", "high", "xhigh", "max"],
          },
          {
            id: "codex",
            name: "Codex",
            available: true,
            auth: "signed-out",
            efforts: ["low", "medium", "high", "xhigh", "max"],
          },
          { id: "cursor", name: "Cursor", available: false, auth: "unknown", efforts: [] },
        ];
      },
    });

    const initial: {
      agents: { id: string; name: string; available: boolean; auth: string }[];
      choice: string | null;
      customRun: string | null;
      effort: string | null;
    } = await readJson(await fetch(`${server.url}/leglas/api/agents`));

    expect(initial.agents).toEqual([
      {
        id: "claude",
        name: "Claude",
        available: true,
        auth: "ok",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "codex",
        name: "Codex",
        available: true,
        auth: "signed-out",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      { id: "cursor", name: "Cursor", available: false, auth: "unknown", efforts: [] },
    ]);
    expect(initial.choice).toBeNull();
    expect(initial.customRun).toBeNull();
    expect(initial.effort).toBeNull();

    const customRun = "my-agent -p {prompt}";

    const saved = await fetch(`${server.url}/leglas/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "custom", run: customRun }),
    });

    expect(saved.status).toBe(200);

    const custom: typeof initial = await readJson(await fetch(`${server.url}/leglas/api/agents`));

    expect(custom).toMatchObject({ choice: "custom", customRun });

    await fetch(`${server.url}/leglas/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "codex", effort: "high" }),
    });
    const known: typeof initial = await readJson(await fetch(`${server.url}/leglas/api/agents`));
    expect(known).toMatchObject({ choice: "codex", customRun, effort: "high" });
    expect(probes).toBe(1);

    await fetch(`${server.url}/leglas/api/agents?refresh=1`);
    expect(probes).toBe(2);
  });

  test("warms Claude as soon as it is selected", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-warm-"));
    const warm = vi.fn(async () => {});

    const claudeAgentSession: ClaudeTurnRunner = {
      warm,
      run: async () => {
        throw new Error("not used");
      },
      release: async () => {},
      close: async () => {},
    };

    const server = await start({
      config: configFor(await startOrigin()),
      port: 0,
      cwd,
      claudeAgentSession,
    });

    const response = await fetch(`${server.url}/leglas/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "claude", effort: "high" }),
    });

    expect(response.status).toBe(200);
    expect(warm).toHaveBeenCalledOnce();
  });

  test("the composer can ask for the saved agent to be warmed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-warm-intent-"));
    await saveAgentChoice(cwd, { agent: "claude" });
    const warm = vi.fn(async () => {});

    const claudeAgentSession: ClaudeTurnRunner = {
      warm,
      run: async () => {
        throw new Error("not used");
      },
      release: async () => {},
      close: async () => {},
    };

    const server = await start({
      config: configFor(await startOrigin()),
      port: 0,
      cwd,
      claudeAgentSession,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(warm).not.toHaveBeenCalled();

    const response = await fetch(`${server.url}/leglas/api/agents/warm`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(warm).toHaveBeenCalledOnce();

    writeFileSync(join(cwd, ".leglas/watch.json"), "{}\n");
    const unchosen = await fetch(`${server.url}/leglas/api/agents/warm`, { method: "POST" });
    expect(unchosen.status).toBe(200);
    expect(warm).toHaveBeenCalledOnce();
  });

  test("serves stale agent state while routine authentication refreshes in the background", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-stale-"));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    const initial = [
      {
        id: "claude" as const,
        name: "Claude",
        available: true,
        auth: "ok" as const,
        efforts: ["low" as const],
      },
      {
        id: "codex" as const,
        name: "Codex",
        available: true,
        auth: "unknown" as const,
        efforts: ["high" as const],
      },
      {
        id: "cursor" as const,
        name: "Cursor",
        available: false,
        auth: "unknown" as const,
        efforts: [],
      },
    ];

    const refreshed = initial.map((agent) =>
      agent.id === "codex" ? { ...agent, auth: "ok" as const } : agent,
    );

    let probes = 0;

    const refresh: Refresh = { finish: null };

    const server = await start({
      config: configFor(await startOrigin()),
      port: 0,
      cwd,
      detect: () => {
        probes += 1;

        if (probes === 1) return Promise.resolve(initial);

        return new Promise((resolve) => {
          refresh.finish = () => resolve(refreshed);
        });
      },
    });

    const first: {
      agents: typeof initial;
    } = await readJson(await fetch(`${server.url}/leglas/api/agents`));

    expect(first.agents).toEqual(initial);

    now.mockReturnValue(31_001);

    const stale: {
      agents: typeof initial;
    } = await readJson(await fetch(`${server.url}/leglas/api/agents`));

    expect(stale.agents).toEqual(initial);
    expect(probes).toBe(2);

    expect(refresh.finish).not.toBeNull();
    refresh.finish?.();
    await new Promise((resolve) => setImmediate(resolve));

    const fresh: {
      agents: typeof initial;
    } = await readJson(await fetch(`${server.url}/leglas/api/agents`));

    expect(fresh.agents).toEqual(refreshed);
    expect(probes).toBe(2);
  });

  test.each([
    { agent: "unknown" },
    { agent: "custom" },
    { agent: "custom", run: "node --file={prompt}" },
    { agent: "custom", run: "node {prompt}", effort: "high" },
    { agent: "codex", run: 42 },
    { agent: "codex", effort: "extreme" },
    { agent: "cursor", effort: "high" },
  ])("refuses an invalid agent choice: %j", async (choice) => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });

    const response = await fetch(`${server.url}/leglas/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(choice),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.any(String) });
  });

  test("refuses cross-origin agent configuration before it reaches disk", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-origin-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await fetch(`${server.url}/leglas/api/agent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://example.invalid",
      },
      body: JSON.stringify({ agent: "custom", run: "sh -c 'exit 0' {prompt}" }),
    });

    expect(response.status).toBe(403);
    expect(existsSync(join(cwd, ".leglas/watch.json"))).toBe(false);
  });

  test("refuses a safelisted content type for agent configuration", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-content-type-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await fetch(`${server.url}/leglas/api/agent`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ agent: "custom", run: "sh -c 'exit 0' {prompt}" }),
    });

    expect(response.status).toBe(400);
    expect(existsSync(join(cwd, ".leglas/watch.json"))).toBe(false);
  });

  test("reports a running request and cancels it through the polled API", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cwd = mkdtempSync(join(tmpdir(), "leglas-runner-api-"));
    await saveAgentChoice(cwd, {
      agent: "custom",
      run: 'node -e "setInterval(() => {}, 1000)" {prompt}',
    });
    await appendRequest(cwd, {
      title: "Aurora",
      url: "/",
      intent: "warmer",
      target: null,
      prompt: "make it warmer",
    });
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    type RequestsBody = {
      requests: { id: string; status: string; failure: { code: string; message: string } | null }[];
      agent: { attached: boolean; running: boolean; name: string | null; activity: string | null };
    };

    let body: RequestsBody | null = null;
    const deadline = Date.now() + EVENTUALLY_MS;

    while (body?.agent.running !== true) {
      if (Date.now() > deadline) throw new Error("embedded runner did not start");
      body = await readJson<RequestsBody>(await fetch(`${server.url}/leglas/api/requests`));

      if (!body.agent.running) await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(body.requests[0]?.status).toBe("running");
    expect(body.agent).toEqual({
      attached: false,
      running: true,
      name: "Custom",
      activity: null,
      startedAt: expect.any(Number),
      stopping: false,
      waiting: null,
      quietSince: null,
    });

    const mismatched = await fetch(`${server.url}/leglas/api/requests/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "not-this-one" }),
    });

    expect(await mismatched.json()).toEqual({ ok: true, cancelled: false });

    const cancelled = await fetch(`${server.url}/leglas/api/requests/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: body.requests[0]?.id }),
    });

    expect(await cancelled.json()).toEqual({ ok: true, cancelled: true });

    while (body.agent.running) {
      if (Date.now() > deadline) throw new Error("embedded runner did not cancel");
      body = await readJson<RequestsBody>(await fetch(`${server.url}/leglas/api/requests`));

      if (body.agent.running) await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(body.requests[0]?.status).toBe("cancelled");
    expect(body.requests[0]?.failure).toEqual({
      code: "cancelled",
      message: "You stopped this run.",
    });

    const idle = await fetch(`${server.url}/leglas/api/requests/cancel`, { method: "POST" });
    expect(await idle.json()).toEqual({ ok: true, cancelled: false });
  });

  const missingId = '{"requests":[{"title":"Hero"}]}';

  test.each(['{"requests":[', '{"requests":null}', missingId, null])(
    "startup keeps captures until the queue is repaired (%s)",
    async (damage) => {
      const cwd = mkdtempSync(join(tmpdir(), "leglas-queue-repair-"));
      const queue = join(cwd, REQUESTS_PATH);
      const frame = join(cwd, CAPTURES_DIR, "hero", "frame.png");
      const stale = join(cwd, REFERENCES_DIR, "stale.png");
      mkdirSync(join(cwd, CAPTURES_DIR, "hero"), { recursive: true });
      mkdirSync(join(cwd, REFERENCES_DIR), { recursive: true });
      writeFileSync(frame, TWO_BY_THREE_PNG);
      writeFileSync(stale, TWO_BY_THREE_PNG);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(stale, twoHoursAgo, twoHoursAgo);

      if (damage === null) symlinkSync("missing.json", queue);
      else writeFileSync(queue, damage);

      const options = { config: configFor(await startOrigin()), port: 0, cwd };
      const server = await start(options);
      expect(readFileSync(frame)).toEqual(TWO_BY_THREE_PNG);
      expect(existsSync(stale)).toBe(false);
      await server.close();

      if (damage === null) {
        const next = { title: "Other", url: "/", intent: "x", target: null, prompt: "x" };
        await expect(appendRequest(cwd, next)).rejects.toMatchObject({ code: "ENOENT" });
      }

      if (damage === missingId) await collectRequests(cwd);

      if (damage === missingId || damage === null) {
        const restarted = await start(options);
        expect(readFileSync(frame)).toEqual(TWO_BY_THREE_PNG);
        await restarted.close();
      }

      unlinkSync(queue);
      writeFileSync(queue, '{"requests":[{"id":"hero"}]}');
      const orphan = join(cwd, CAPTURES_DIR, "orphan");
      mkdirSync(orphan);
      await start(options);
      expect(readFileSync(frame)).toEqual(TWO_BY_THREE_PNG);
      expect(existsSync(orphan)).toBe(false);
    },
  );

  test("a retry is a fresh queued copy that keeps the failed request's captures", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-retry-captures-"));
    await appendRequest(
      cwd,
      {
        title: "Aurora",
        url: "/?v-hero=aurora",
        intent: "warmer",
        target: ".leglas/variants/hero/aurora.tsx",
        prompt: "make it warmer\n  .leglas/captures/old-id/frame.png  the whole page",
        attachments: [
          {
            kind: "frame",
            file: ".leglas/captures/old-id/frame.png",
            width: 800,
            height: 600,
          },
        ],
      },
      "old-id",
    );
    mkdirSync(join(cwd, CAPTURES_DIR, "old-id"), { recursive: true });
    writeFileSync(join(cwd, CAPTURES_DIR, "old-id/frame.png"), "frame");
    await markFailed(cwd, "old-id", { code: "agent-error", message: "failed" });
    await appendRequest(
      cwd,
      { title: "Ledger", url: "/ledger", intent: "colder", target: null, prompt: "make it colder" },
      "bare-id",
    );
    await markFailed(cwd, "bare-id", { code: "agent-error", message: "failed" });
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const retry = (id: string) =>
      fetch(`${server.url}/leglas/api/requests/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });

    const queue = join(cwd, REQUESTS_PATH);
    const original = readFileSync(queue);
    const rename = fs.rename;

    const diskFull = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === queue && readFileSync(from, "utf8").includes("Aurora")) {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }

      return rename(from, to);
    });

    try {
      syncBuiltinESMExports();
      expect((await retry("old-id")).status).toBe(500);
    } finally {
      diskFull.mockRestore();
      syncBuiltinESMExports();
    }

    expect(readFileSync(queue)).toEqual(original);
    expect(readdirSync(join(cwd, CAPTURES_DIR))).toEqual(["old-id"]);
    expect(readFileSync(join(cwd, CAPTURES_DIR, "old-id/frame.png"), "utf8")).toBe("frame");

    const attempts = await Promise.all([retry("old-id"), retry("old-id")]);
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([200, 404]);
    const response = required(attempts.find((attempt) => attempt.ok));

    expect(await response.json()).toEqual({ ok: true });
    const requests = await readRequests(cwd);
    expect(requests.map((entry) => entry.title)).toEqual(["Ledger", "Aurora"]);
    const retried = required(requests[1]);
    expect(retried.failure).toBeUndefined();
    expect(retried.id).not.toBe("old-id");
    expect(retried).toMatchObject({
      status: "queued",
      title: "Aurora",
      url: "/?v-hero=aurora",
      intent: "warmer",
      target: ".leglas/variants/hero/aurora.tsx",
    });
    expect(retried.attachments?.[0]?.file).toBe(`.leglas/captures/${retried.id}/frame.png`);
    expect(readFileSync(join(cwd, retried.attachments?.[0]?.file ?? ""), "utf8")).toBe("frame");
    expect(readdirSync(join(cwd, CAPTURES_DIR))).toEqual([retried.id]);
    expect(retried.prompt).toContain(`.leglas/captures/${retried.id}/frame.png`);
    expect(retried.prompt).not.toContain("old-id");

    expect((await retry("bare-id")).status).toBe(200);
    const bare = (await readRequests(cwd)).find((entry) => entry.title === "Ledger");
    expect(bare?.id).not.toBe("bare-id");
    expect(bare).toMatchObject({ status: "queued", prompt: "make it colder" });
    expect(bare?.attachments).toBeUndefined();
  });

  test("refuses to retry a request that has not failed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-retry-pending-"));
    await appendRequest(cwd, {
      title: "Aurora",
      url: "/",
      intent: "warmer",
      target: null,
      prompt: "make it warmer",
    });
    const [queued] = await readRequests(cwd);
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const retry = (id: string | undefined) =>
      fetch(`${server.url}/leglas/api/requests/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });

    const response = await retry(queued?.id);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.any(String) });

    const missing = await retry("missing");

    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ ok: false, error: expect.any(String) });
  });

  test("refuses to dismiss a request that has not failed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-dismiss-pending-"));
    await appendRequest(cwd, {
      title: "Aurora",
      url: "/",
      intent: "warmer",
      target: null,
      prompt: "make it warmer",
    });
    const [queued] = await readRequests(cwd);
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const response = await fetch(`${server.url}/leglas/api/requests/dismiss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: queued?.id }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.any(String) });
    expect(await readRequests(cwd)).toHaveLength(1);
  });

  test("an agent counts as attached while its heartbeat is fresh, and not once it stops", async () => {
    const origin = await startOrigin();
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const server = await start({ config: configFor(origin), port: 0 });

      const attached = async () => {
        const body: {
          agent: { attached: boolean };
        } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

        return body.agent.attached;
      };

      const beat = (watching: boolean) =>
        fetch(`${server.url}/leglas/api/watch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ watching }),
        });

      expect((await beat(true)).status).toBe(200);
      expect(await attached()).toBe(true);

      vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
      expect(await attached()).toBe(true);

      vi.setSystemTime(new Date("2026-01-01T00:00:07Z"));
      expect(await attached()).toBe(false);

      await beat(true);
      expect(await attached()).toBe(true);
      await beat(false);
      expect(await attached()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("refuses a heartbeat from another project", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-beat-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    const beat = async (from: string) => {
      const response = await fetch(`${server.url}/leglas/api/watch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ watching: true, cwd: from }),
      });

      const requests = await fetch(`${server.url}/leglas/api/requests`);

      return [response.status, JSON.parse(await requests.text()).agent.attached];
    };

    expect(await beat(tmpdir())).toEqual([409, false]);
    expect(await beat(realpathSync(cwd))).toEqual([200, true]);
  });

  const beats = async (before: (cwd: string) => Promise<void> = async () => {}) => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-beat-"));
    await before(cwd);
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    return {
      cwd,
      async beat(body: { [key: string]: string | boolean }) {
        const response = await fetch(`${server.url}/leglas/api/watch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd, ...body }),
        });

        const answer: { busy?: boolean } = JSON.parse(await response.text());

        return { status: response.status, busy: answer.busy };
      },
    };
  };

  test("knows its project in any letter case the disk accepts", async ({ skip }) => {
    const { cwd, beat } = await beats();
    const shouted = join(dirname(cwd), basename(cwd).toUpperCase());
    skip(!existsSync(shouted), "this disk tells letter case apart");
    expect((await beat({ watching: true, cwd: shouted })).status).toBe(200);
  });

  test("a watcher waits until every host connected over MCP has left", async () => {
    const { beat } = await beats();
    await beat({ watching: true, host: "a" });
    await beat({ watching: true, host: "b" });
    await beat({ watching: false, host: "b" });
    expect(await beat({ watching: true, watcher: "w" })).toMatchObject({ busy: true });
    await beat({ watching: false, host: "a" });
    expect(await beat({ watching: true, watcher: "w" })).toMatchObject({ busy: false });
  });

  test("an older client leaving does not end the wait for work Leglas found claimed", async () => {
    const { beat } = await beats(async (cwd) => {
      await appendRequest(cwd, {
        title: "Sign in",
        url: "/",
        intent: "make it calmer",
        target: null,
        prompt: "make it calmer",
      });
      await collectRequests(cwd);
    });

    await beat({ watching: true });
    await beat({ watching: false });
    expect(await beat({ watching: true, watcher: "w" })).toMatchObject({ busy: true });
  });

  test("a watcher whose agent is running goes before one that reported first", async () => {
    const { beat } = await beats();
    await beat({ watching: true, watcher: "idle" });
    await beat({ watching: true, watcher: "working", working: true });
    expect(await beat({ watching: true, watcher: "idle" })).toMatchObject({ busy: true });
    await beat({ watching: false, watcher: "working" });
    expect(await beat({ watching: true, watcher: "idle" })).toMatchObject({ busy: false });
  });

  test("refuses a heartbeat that says nothing about watching", async () => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });

    const res = await fetch(`${server.url}/leglas/api/watch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
  });

  test("reports the port and url it actually bound", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-server-record-"));
    const closePool = vi.fn(async () => {});

    const server = await start({
      config: configFor(await startOrigin()),
      port: 0,
      cwd,
      pool: { ...quietPool(), close: closePool },
    });

    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://localhost:${server.port}`);
    expect(JSON.parse(readFileSync(join(cwd, SERVER_INFO_PATH), "utf8"))).toMatchObject({
      port: server.port,
      url: server.url,
      pid: process.pid,
      startedAt: expect.any(String),
    });
    await server.close();
    expect(closePool).toHaveBeenCalledOnce();
    expect(existsSync(join(cwd, SERVER_INFO_PATH))).toBe(false);
  });

  test("takes the next free port when the requested one is busy", async () => {
    const blocker = net.createServer();
    await new Promise<void>((done) => blocker.listen(0, "127.0.0.1", () => done()));
    const taken = boundPort(blocker);

    const server = await start({ config: configFor(await startOrigin()), port: taken });

    expect(server.port).not.toBe(taken);
    await new Promise<void>((done) => blocker.close(() => done()));
  });

  test("serves the resolved previews and settings so the rail can render them", async () => {
    const config = configFor(await startOrigin(), [
      { title: "Wave", url: "/?v-hero=wave", note: "Client artwork", tags: ["Hero"] },
    ]);

    config.scanPreviews = false;

    const server = await start({
      config,
      port: 0,
      project: "/work/app",
      configWarnings: ["Port 3000 may belong to another project."],
    });

    const res = await fetch(`${server.url}/leglas/api/config`);

    const body: {
      previews: unknown[];
      errors: string[];
      warnings: string[];
      project: string;
      scanPreviews: boolean;
    } = await readJson(res);

    expect(res.status).toBe(200);
    expect(body.previews).toMatchObject([
      { title: "Wave", url: "/?v-hero=wave", note: "Client artwork", tags: ["Hero"] },
    ]);
    expect(body.project).toBe("/work/app");
    expect(body.scanPreviews).toBe(false);
    expect(body.warnings).toEqual(["Port 3000 may belong to another project."]);
    expect(body.errors).toEqual([]);
  });

  test("returns conditional config responses and changes the etag with the body", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-etag-config-"));
    mkdirSync(join(cwd, ".leglas"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });

    await expectConditionalRead(`${server.url}/leglas/api/config`, () => {
      writeFileSync(
        join(cwd, ".leglas/previews.json"),
        JSON.stringify({ previews: [{ title: "Fresh", url: "/fresh" }] }),
      );
    });
  });

  test.each(["requests", "annotations", "health"])(
    "answers /api/%s conditionally",
    async (route) => {
      const cwd = mkdtempSync(join(tmpdir(), "leglas-etag-"));
      const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });
      const url = `${server.url}/leglas/api/${route}`;

      const first = await fetch(url);
      const etag = first.headers.get("etag");

      expect(first.status).toBe(200);
      expect(etag).toMatch(/^(W\/)?"[^"]*"$/);
      expect((await fetch(url, { headers: { "if-none-match": etag ?? "" } })).status).toBe(304);
    },
  );

  test("starts a branch once in the background and withholds its url until it is ready", async () => {
    const checkout = deferred<RunningWorktree>();
    const live = fakeLiveHub();
    let starts = 0;

    const config = configFor(await startOrigin(), [
      { title: "Wave", url: "/direction", branch: "feature/wave" },
    ]);

    config.devCommand = "pnpm dev --port {port}";
    config.installCommand = "pnpm install";

    const server = await start({
      config,
      live,
      port: 0,
      startWorktree: async () => {
        starts += 1;

        return checkout.promise;
      },
    });

    live.changes.splice(0);

    const idle: {
      previews: Array<JsonRecord>;
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(idle.previews[0]).toMatchObject({ title: "Wave", state: { status: "idle" } });
    expect(Object.hasOwn(idle.previews[0] ?? {}, "url")).toBe(false);

    const responses = await Promise.all(
      [1, 2].map(() =>
        fetch(`${server.url}/leglas/api/previews/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Wave" }),
        }),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(starts).toBe(1);
    expect(await responses[0]?.json()).toMatchObject({
      ok: true,
      state: { status: "starting", phase: "checking out" },
    });

    const whileStarting: {
      previews: Array<JsonRecord>;
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(Object.hasOwn(whileStarting.previews[0] ?? {}, "url")).toBe(false);
    const nudgedBeforeReady = live.changes.length;

    checkout.resolve({
      branch: "feature/wave",
      path: "/tmp/wave",
      port: 4312,
      url: "http://127.0.0.1:4312",
      stop: async () => {},
    });
    await eventually(async () => {
      const body: {
        previews: Array<{ state?: { status?: string } }>;
      } = await readJson(await fetch(`${server.url}/leglas/api/config`));

      return body.previews[0]?.state?.status === "ready";
    });

    const ready: {
      previews: Array<JsonRecord>;
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(ready.previews[0]).toMatchObject({
      title: "Wave",
      state: { status: "ready" },
    });
    const branchUrl = new URL(String(ready.previews[0]?.url));
    expect(branchUrl.pathname).toBe("/direction");
    expect(branchUrl.port).not.toBe("4312");
    expect(live.changes.length).toBeGreaterThan(nudgedBeforeReady);
    expect(new Set(live.changes)).toEqual(new Set(["config"]));
  });

  test("validates branch start titles and the command needed to boot them", async () => {
    const config = configFor(await startOrigin(), [
      { title: "Current", url: "/" },
      { title: "Wave", url: "/direction", branch: "feature/wave" },
    ]);

    config.installCommand = "pnpm install";
    config.devCommand = undefined;
    const server = await start({ config, port: 0 });

    const post = (title: string) =>
      fetch(`${server.url}/leglas/api/previews/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });

    const unknown = await post("Missing");
    expect(unknown.status).toBe(404);

    const ordinary = await post("Current");
    expect(ordinary.status).toBe(400);
    expect(await ordinary.json()).toMatchObject({ error: expect.stringContaining("branch") });

    const noCommand = await post("Wave");
    expect(noCommand.status).toBe(400);
    expect(await noCommand.json()).toMatchObject({
      error: expect.stringMatching(/Wave.*devCommand/),
    });
  });

  test("closing the server stops a branch worktree that reached ready", async () => {
    let stops = 0;

    const config = configFor(await startOrigin(), [
      { title: "Wave", url: "/", branch: "feature/wave" },
    ]);

    config.devCommand = "pnpm dev --port {port}";
    config.installCommand = "pnpm install";

    const server = await start({
      config,
      port: 0,
      startWorktree: async () => ({
        branch: "feature/wave",
        path: "/tmp/wave",
        port: 4312,
        url: "http://127.0.0.1:4312",
        stop: async () => {
          stops += 1;
        },
      }),
    });

    await fetch(`${server.url}/leglas/api/previews/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Wave" }),
    });
    await eventually(async () => {
      const body: {
        previews: Array<{ state?: { status?: string } }>;
      } = await readJson(await fetch(`${server.url}/leglas/api/config`));

      return body.previews[0]?.state?.status === "ready";
    });

    await server.close();
    expect(stops).toBe(1);
  });

  test("a late file draft can be cleared before it can be shown on the rail", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-live-"));
    mkdirSync(join(cwd, ".leglas"));
    const config = configFor(await startOrigin(), [{ title: "Current", url: "/" }]);
    const server = await start({ config, port: 0, cwd });

    const before: {
      previews: { title: string }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(before.previews.map((preview) => preview.title)).toEqual(["Current"]);

    writeFileSync(
      join(cwd, ".leglas/previews.json"),
      JSON.stringify({
        previews: [
          { title: "Aurora", url: "/?v-hero=aurora" },
          { title: "Paper", file: ".leglas/pages/paper.html" },
        ],
      }),
      { flag: "w" },
    );

    const after: {
      previews: { title: string; local?: boolean }[];
      localDraftTitles: string[];
      localDraftRevision: string;
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(after.previews.map((preview) => preview.title)).toEqual(["Current", "Aurora"]);
    expect(after.localDraftTitles).toEqual(["Aurora", "Paper"]);

    const clear = (revision: string | number) =>
      fetch(`${server.url}/leglas/api/previews/delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ titles: after.localDraftTitles, revision }),
      });

    expect((await clear(42)).status).toBe(400);
    const replacement = { title: "Aurora", url: "/replacement" };
    writeFileSync(
      join(cwd, ".leglas/previews.json"),
      JSON.stringify({
        previews: [replacement, { title: "Paper", file: ".leglas/pages/paper.html" }],
      }),
    );
    expect((await clear(after.localDraftRevision)).status).toBe(409);

    const updated: { localDraftRevision: string } = await readJson(
      await fetch(`${server.url}/leglas/api/config`),
    );

    await addLocalPreview(cwd, { title: "New", url: "/new" }, []);
    const cleared = await clear(updated.localDraftRevision);

    expect(await cleared.json()).toEqual({ ok: true, deleted: 2 });
    expect(await (await fetch(`${server.url}/leglas/api/config`)).json()).toMatchObject({
      previews: [{ title: "Current" }, { title: "New" }],
      localDraftTitles: ["New"],
    });
  });

  test("keeps booted local previews in config when the local registry cannot be read", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-invalid-local-config-"));
    mkdirSync(join(cwd, ".leglas"));
    const registry = join(cwd, ".leglas/previews.json");
    writeFileSync(
      registry,
      JSON.stringify({ previews: [{ title: "Aurora", url: "/?v-hero=aurora" }] }),
    );

    const config = configFor(await startOrigin(), [
      { title: "Current", url: "/" },
      { title: "Aurora", url: "/?v-hero=aurora", local: true },
    ]);

    const server = await start({ config, port: 0, cwd });
    unlinkSync(registry);
    mkdirSync(registry);

    const body: {
      previews: { title: string }[];
      errors: string[];
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(body.previews.map((preview) => preview.title)).toEqual(["Current", "Aurora"]);
    expect(body.errors).toEqual([]);

    const refused = await fetch(`${server.url}/leglas/api/previews/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ titles: ["Aurora"] }),
    });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false });
  });

  test("accepts requests for booted local previews when the local registry becomes invalid", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-invalid-local-request-"));
    mkdirSync(join(cwd, ".leglas"));
    writeFileSync(
      join(cwd, ".leglas/previews.json"),
      JSON.stringify({ previews: [{ title: "Aurora", url: "/?v-hero=aurora" }] }),
    );

    const config = configFor(await startOrigin(), [
      { title: "Aurora", url: "/?v-hero=aurora", local: true },
    ]);

    const server = await start({ config, port: 0, cwd });
    writeFileSync(join(cwd, ".leglas/previews.json"), "not json");

    const response = await fetch(`${server.url}/leglas/api/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Aurora", intent: "warmer" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
    expect(await readRequests(cwd)).toMatchObject([{ title: "Aurora", intent: "warmer" }]);
  });

  test("permanently deletes local previews through the interface API, noted in the set that built them", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-delete-preview-"));
    mkdirSync(join(cwd, ".leglas/generations/gen-1"), { recursive: true });
    writeFileSync(
      join(cwd, ".leglas/previews.json"),
      JSON.stringify({ previews: [{ title: "Aurora", url: "/?v-hero=aurora" }] }),
    );
    writeFileSync(
      join(cwd, ".leglas/generations/gen-1/set.json"),
      JSON.stringify({ directions: [{ key: "hero-aurora", attempts: [{ title: "Aurora" }] }] }),
    );

    const config = configFor(await startOrigin(), [
      { title: "Current", url: "/" },
      { title: "Aurora", url: "/?v-hero=aurora", local: true },
    ]);

    const server = await start({ config, port: 0, cwd });

    const deleted = await fetch(`${server.url}/leglas/api/previews/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ titles: ["Aurora"] }),
    });

    const payload: { deleted: number; ok: boolean } = await readJson(deleted);

    expect(deleted.status).toBe(200);
    expect(payload).toEqual({ deleted: 1, ok: true });

    const after: {
      previews: { title: string }[];
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(after.previews.map((preview) => preview.title)).toEqual(["Current"]);
    expect(
      readFileSync(join(cwd, ".leglas/generations/gen-1/events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toMatchObject([{ kind: "remove", direction: "hero-aurora" }]);

    const replacement = { title: "Aurora", url: "/new-aurora" };
    expect(await addLocalPreview(cwd, replacement, [])).toEqual({ ok: true });
    expect(await (await fetch(`${server.url}/leglas/api/config`)).json()).toMatchObject({
      previews: [{ title: "Current" }, replacement],
      localDraftTitles: ["Aurora"],
    });
  });

  test("refuses to rewrite shared config previews through permanent delete", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-delete-shared-preview-"));
    const config = configFor(await startOrigin(), [{ title: "Current", url: "/" }]);
    const server = await start({ config, port: 0, cwd });

    const deleted = await fetch(`${server.url}/leglas/api/previews/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ titles: ["Current"] }),
    });

    expect(deleted.status).toBe(400);
    expect(await deleted.json()).toMatchObject({ ok: false });
  });

  test("serves config errors instead of dying, so the shell can show them", async () => {
    const server = await start({
      config: null,
      configErrors: ["leglas.config.ts: previews[0] needs a title."],
      port: 0,
    });

    const res = await fetch(`${server.url}/leglas/api/config`);
    const body: { previews: unknown[]; errors: string[] } = await readJson(res);

    expect(res.status).toBe(200);
    expect(body.errors[0]).toContain("needs a title");
    expect(body.previews).toEqual([]);
  });

  test("reports when the boot config changes, alongside existing config errors", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-config-changed-"));
    const configPath = join(cwd, "leglas.config.json");
    writeFileSync(configPath, JSON.stringify({}));

    const server = await start({
      config: configFor(await startOrigin()),
      configErrors: ["existing config error"],
      port: 0,
      cwd,
    });

    const read = async () => {
      const body: { errors: string[] } = await readJson(
        await fetch(`${server.url}/leglas/api/config`),
      );

      return body.errors;
    };

    expect(await read()).toEqual(["existing config error"]);

    writeFileSync(configPath, JSON.stringify({ changed: true }));
    utimesSync(configPath, new Date(2020, 0, 1), new Date(2020, 0, 2));

    expect(await read()).toEqual([
      "existing config error",
      "leglas.config.json changed after Leglas started. Restart leglas to pick it up.",
    ]);
  });

  test("reports when a config appears after boot", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-config-appeared-"));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });
    writeFileSync(join(cwd, "leglas.config.json"), JSON.stringify({}));

    const body: {
      errors: string[];
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(body.errors).toContain(
      "leglas.config.json appeared after Leglas started. Restart leglas to pick it up.",
    );
  });

  test("reports when the boot config is removed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-config-removed-"));
    const configPath = join(cwd, "leglas.config.json");
    writeFileSync(configPath, JSON.stringify({}));
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd });
    unlinkSync(configPath);

    const body: {
      errors: string[];
    } = await readJson(await fetch(`${server.url}/leglas/api/config`));

    expect(body.errors).toContain(
      "leglas.config.json was removed after Leglas started. Restart leglas to run without it.",
    );
  });

  test.each([
    ["127.0.0.1", "127.0.0.1"],
    ["::1", "[::1]"],
  ])("reports the dev server as reachable when it is up on %s", async (host, inUrl) => {
    const port = await startOrigin(host);

    const server = await start({
      config: { ...configFor(port), devServer: `http://${inUrl}:${port}` },
      port: 0,
    });

    const body: {
      reachable: boolean;
    } = await readJson(await fetch(`${server.url}/leglas/api/health`));

    expect(body.reachable).toBe(true);
  });

  test("reports the dev server as unreachable when it is down", async () => {
    const server = await start({ config: configFor(1), port: 0 });

    const body: {
      reachable: boolean;
    } = await readJson(await fetch(`${server.url}/leglas/api/health`));

    expect(body.reachable).toBe(false);
  });

  test.each([
    ["requests.json", '{"requests":[]}\n'],
    ["annotations.json", '{"annotations":[]}\n'],
  ])("a write to %s nudges the requests channel", async (file, text) => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-live-requests-"));
    mkdirSync(join(cwd, ".leglas"));
    const live = fakeLiveHub();
    await start({ config: configFor(await startOrigin()), port: 0, cwd, live });

    await writeUntilHeard(join(cwd, ".leglas", file), text, () => live.changes.length > 0);
    expect(new Set(live.changes)).toEqual(new Set(["requests"]));
  });

  test("nudges config when the late-created previews registry changes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-live-previews-"));
    const live = fakeLiveHub();
    await start({ config: configFor(await startOrigin()), port: 0, cwd, live });

    await writeUntilHeard(join(cwd, ".leglas/previews.json"), '{"previews":[]}\n', () =>
      live.changes.includes("config"),
    );
    expect(new Set(live.changes)).toEqual(new Set(["config"]));
  });

  test("nudges config when the resolved config file changes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-live-config-"));
    const configPath = join(cwd, "leglas.config.json");
    writeFileSync(configPath, "{}\n");
    const live = fakeLiveHub();
    await start({ config: configFor(await startOrigin()), port: 0, cwd, live });

    await writeUntilHeard(configPath, '{"previews":[]}\n', () => live.changes.includes("config"));
    expect(new Set(live.changes)).toEqual(new Set(["config"]));
  });

  test("passes runner state changes to the requests channel", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-live-runner-"));
    await saveAgentChoice(cwd, {
      agent: "custom",
      run: `node -e "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1000)); setInterval(() => {}, 1000)" {prompt}`,
    });
    await appendRequest(cwd, {
      title: "Aurora",
      url: "/",
      intent: "warmer",
      target: null,
      prompt: "make it warmer",
    });
    const live = fakeLiveHub();
    const server = await start({ config: configFor(await startOrigin()), port: 0, cwd, live });

    await eventually(async () => {
      const body: {
        agent: { running: boolean };
      } = await readJson(await fetch(`${server.url}/leglas/api/requests`));

      return body.agent.running;
    });

    let settled = -1;

    while (settled !== live.changes.length) {
      settled = live.changes.length;
      await new Promise((resolve) => setTimeout(resolve, 2 * LIVE_DEBOUNCE_MS));
    }

    const before = live.changes.length;

    const stop = await fetch(`${server.url}/leglas/api/requests/cancel`, { method: "POST" });

    expect(await stop.json()).toMatchObject({ cancelled: true });
    expect(live.changes.slice(before)).toContain("requests");
  });

  test("nudges health once when reachability flips, not on steady probes", async () => {
    const target = http.createServer();
    let probes = 0;
    target.on("connection", () => {
      probes += 1;
    });
    await new Promise<void>((done) => target.listen(0, "127.0.0.1", () => done()));
    origins.push(target);
    const targetPort = boundPort(target);
    const live = fakeLiveHub(1);
    await start({ config: configFor(targetPort), port: 0, live, healthProbeMs: 10 });

    await eventually(() => probes >= 2);
    expect(live.changes).toEqual([]);

    target.closeAllConnections();
    await new Promise<void>((done) => target.close(() => done()));
    origins.splice(origins.indexOf(target), 1);
    await eventually(() => live.changes.filter((change) => change === "health").length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(live.changes).toEqual(["health"]);
  });

  test("does not probe health with no live listeners", async () => {
    let connections = 0;
    const target = http.createServer();
    target.on("connection", () => {
      connections += 1;
    });
    await new Promise<void>((done) => target.listen(0, "127.0.0.1", () => done()));
    origins.push(target);
    const live = fakeLiveHub(0);

    const server = await start({
      config: configFor(boundPort(target)),
      port: 0,
      live,
      healthProbeMs: 10,
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(connections).toBe(0);
    expect(live.changes).toEqual([]);

    live.setListening(1);
    await eventually(() => connections > 0);

    await server.close();
    expect(live.close).toHaveBeenCalledOnce();
  });

  test("proxies any route the tool does not own", async () => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });

    const res = await fetch(`${server.url}/pricing`);

    expect(await res.text()).toBe("<h1>app:/pricing</h1>");
    expect(await (await fetch(`${server.url}/`)).text()).toBe("<h1>app:/</h1>");
  });

  test("serves the shell when a built shell directory is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "leglas-shell-"));
    writeFileSync(join(dir, "index.html"), "<title>shell</title>");
    const server = await start({ config: configFor(await startOrigin()), port: 0, shellDir: dir });

    const res = await fetch(`${server.url}/leglas`);

    expect(await res.text()).toContain("shell");
  });

  test("returns a 404 for an unknown shell path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "leglas-shell-404-"));
    writeFileSync(join(dir, "index.html"), "<title>shell</title>");
    const server = await start({ config: configFor(await startOrigin()), port: 0, shellDir: dir });

    const res = await fetch(`${server.url}/leglas/nope.js`);

    expect(res.status).toBe(404);
    expect(await res.text()).toContain("no such path");
  });

  test.each([false, true])(
    "returns a JSON 404 for an unknown API path (shell: %s)",
    async (withShell) => {
      const shellDir = withShell ? mkdtempSync(join(tmpdir(), "leglas-api-404-shell-")) : null;

      if (shellDir !== null) writeFileSync(join(shellDir, "index.html"), "<title>shell</title>");
      const server = await start({ config: configFor(await startOrigin()), port: 0, shellDir });

      const res = await fetch(`${server.url}/leglas/api/state`);

      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "No such Leglas API path." });
    },
  );

  describe("keeping interface files in the browser", () => {
    const script = "assets/index-BQxXCEvs.js";

    const builtShell = async (): Promise<string> => {
      const dir = mkdtempSync(join(tmpdir(), "leglas-shell-cache-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      mkdirSync(join(dir, "assets"));

      const files = [
        "index.html",
        "favicon.svg",
        "outside-BQxXCEvs.js",
        "assets/plain.js",
        "assets/app-settings.js",
        "assets/Satoshi-Medium-ByP-Zb-9.woff2",
        script,
      ];

      for (const name of files) {
        const file = join(dir, name);
        writeFileSync(file, `built ${name}`);
        utimesSync(file, new Date("2020-01-01"), new Date("2020-01-01"));
      }

      const writtenAt = statSync(join(dir, script)).ctimeMs;
      await eventually(() => Date.now() > writtenAt);

      return dir;
    };

    test("does not assume names in a custom shell contain content hashes", async () => {
      const shellDir = await builtShell();
      const server = await start({ config: configFor(await startOrigin()), port: 0, shellDir });

      for (const name of ["assets/app-settings.js", script]) {
        const response = await fetch(`${server.url}/leglas/${name}`);
        expect(await response.text()).toBe(`built ${name}`);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    });

    const startBundled = async () => {
      const shellDir = await builtShell();

      const server = await start({
        config: configFor(await startOrigin()),
        port: 0,
        shellDir,
        bundledShell: true,
        fileMounts: new Map([["paper", shellDir]]),
      });

      return { shellDir, server };
    };

    test("a file preview cannot release a running writer's lock", async () => {
      const { shellDir, server } = await startBundled();
      const file = join(shellDir, ".leglas", "requests.json");

      await withFileLock(file, 500, async () => {
        const alias = join(shellDir, "empty.txt");
        linkSync(file + ".guard", alias);

        for (const path of [".leglas/requests.json.guard", "empty.txt"]) {
          const response = await fetch(`${server.url}/leglas/files/paper/${path}`);

          expect(await response.text()).toBe("");
          expect(response.status).toBe(200);
        }

        unlinkSync(alias);

        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--experimental-strip-types",
            "-e",
            `import { withFileLock } from ${JSON.stringify(new URL("./file-lock.ts", import.meta.url).href)};
          try {
            await withFileLock(process.argv[1], 100, async () => console.log("entered"));
          } catch (error) {
            console.log(error.code);
          }`,
            file,
          ],
          { timeout: 8000, encoding: "utf8" },
        );

        expect(child.status).toBe(0);
        expect(child.stdout.trim()).toBe("ELOCKED");
      });
    });

    test("keeps only the files whose names change with their contents", async () => {
      const { server } = await startBundled();

      const caching = async (path: string) =>
        (await fetch(`${server.url}/leglas${path}`)).headers.get("cache-control");

      for (const name of [script, "assets/Satoshi-Medium-ByP-Zb-9.woff2"]) {
        const kept = await fetch(`${server.url}/leglas/${name}`);
        expect(kept.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
        expect(kept.headers.get("content-length")).toBe(String(`built ${name}`.length));
        expect(await kept.text()).toBe(`built ${name}`);
      }

      for (const path of [
        "",
        "/",
        "/index.html",
        "/assets/../index.html",
        "/favicon.svg",
        "/outside-BQxXCEvs.js",
        "/assets/plain.js",
        "/assets/app-settings.js",
        "/assets/index-GoneGone.js",
        `/files/paper/${script}`,
        "/files/paper/index.html",
      ]) {
        expect([path, await caching(path)]).toEqual([path, "no-store"]);
      }
    });

    test("serves the original bytes if an update replaces the file at header time", async () => {
      const { shellDir, server } = await startBundled();
      const file = join(shellDir, script);
      const replacement = `other ${script}`;
      writeFileSync(`${file}.new`, replacement);
      const writeHead = http.ServerResponse.prototype.writeHead;
      vi.spyOn(http.ServerResponse.prototype, "writeHead").mockImplementationOnce(function (
        this: http.ServerResponse,
        ...args: Parameters<typeof writeHead>
      ) {
        renameSync(`${file}.new`, file);

        return writeHead.call(this, ...args);
      });

      const url = `${server.url}/leglas/${script}`;
      const original = await fetch(url);
      expect(original.headers.get("cache-control")).toContain("immutable");
      expect(await original.text()).toBe(`built ${script}`);
      const updated = await fetch(url);
      expect(await updated.text()).toBe(replacement);
      expect(updated.headers.get("cache-control")).toBe("no-store");
    });

    test("never keeps a file an update wrote while the server was running", async () => {
      const { shellDir, server } = await startBundled();
      const file = join(shellDir, script);
      writeFileSync(file, "half of the new scr");
      utimesSync(file, new Date("2020-01-01"), new Date("2020-01-01"));

      const partial = await fetch(`${server.url}/leglas/${script}`);

      expect(partial.headers.get("cache-control")).toBe("no-store");
      expect(await partial.text()).toBe("half of the new scr");
    });
  });

  test("explains itself at /leglas when no shell has been built yet", async () => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });

    const res = await fetch(`${server.url}/leglas`);

    const page = await res.text();

    expect(res.status).toBe(200);
    expect(page).toMatch(/not been\s+built/);
    expect(page).not.toContain("<h1>app:");
  });

  test.each([true, false])(
    "listed asset discovery follows only the selected page's rendered resources (browser %s)",
    async (available) => {
      const server = await start({
        config: configFor(await startOrigin(), [
          { title: "Current", url: "/" },
          { title: "Other", url: "/other" },
        ]),
        port: 0,
        pool: available ? capturePool(true, true) : quietPool(),
      });

      const response = await postShare(server, {
        scope: "direction",
        titles: ["Current"],
        layout: shareLayout(),
        reach: "listed",
        discoverAssets: true,
        tunnel: "none",
      });

      if (!available) {
        expect(response.status).toBe(409);
        expect(await response.text()).toContain("share from the panel");

        return;
      }

      expect(response.status).toBe(200);
      const body: { share: { routes: string[] } } = await readJson(response);
      expect(body.share.routes.toSorted()).toEqual(["/", "/main.js"]);
    },
  );

  test("serves a read-only share and keeps its lifecycle on the primary listener", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-"));
    const shellDir = mkdtempSync(join(tmpdir(), "leglas-"));
    const fileDir = mkdtempSync(join(tmpdir(), "leglas-"));
    const draftDir = mkdtempSync(join(tmpdir(), "leglas-"));
    writeFileSync(join(shellDir, "index.html"), "<title>shared shell</title>");
    writeFileSync(join(fileDir, "index.html"), "<h1>paper direction</h1>");
    writeFileSync(join(fileDir, ".env"), "SECRET=1");
    writeFileSync(join(draftDir, "index.html"), "<h1>draft, not shared</h1>");
    mkdirSync(join(cwd, "design-log"));
    writeFileSync(join(cwd, "design-log", "winter.md"), "Winner");
    const live = fakeLiveHub();

    const server = await start({
      config: configFor(await startOrigin(), [
        { title: "Current", url: "/" },
        { title: "Aurora", url: "/aurora" },
        { title: "Paper", url: "/leglas/files/paper/index.html", file: "paper/index.html" },
        { title: "Draft", url: "/leglas/files/draft/index.html", file: "draft/index.html" },
      ]),
      cwd,
      fileMounts: new Map([
        ["paper", fileDir],
        ["draft", draftDir],
      ]),
      live,
      port: 0,
      shellDir,
    });

    live.changes.splice(0);

    const createdResponse = await postShare(server, {
      scope: "rail",
      titles: ["Current", "Paper"],
      layout: shareLayout(),
      tunnel: "none",
    });

    const created: {
      ok: true;
      share: {
        grants: { id: string; localUrl: string; viewers: number; expiresAt: number }[];
        sharePort: number;
        reach: string;
        tunnel: { status: string };
      };
    } = await readJson(createdResponse);

    expect(createdResponse.status).toBe(200);
    expect(created.share.sharePort).not.toBe(server.port);
    expect(required(created.share.grants[0]).localUrl).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:${created.share.sharePort}/leglas/s/[A-Za-z0-9_-]{32}$`),
    );
    expect(created.share.reach).toBe("open");
    expect(created.share.tunnel).toEqual({ status: "none" });

    const cookie = await enterShare(required(created.share.grants[0]).localUrl);
    const remote = `http://127.0.0.1:${created.share.sharePort}`;

    expect(await readJson(await fetch(server.url + "/leglas/api/decisions"))).toEqual({
      entries: [{ name: "winter", markdown: "Winner" }],
    });
    expect((await fetch(remote + "/leglas/api/decisions", { headers: { cookie } })).status).toBe(
      403,
    );

    const peek = await fetch(required(created.share.grants[0]).localUrl, {
      method: "HEAD",
      redirect: "manual",
    });

    expect(peek.status).toBe(302);

    const viewerConfig: {
      project: string;
      devServer: string;
      previews: Array<{ title: string; url: string }>;
      errors: string[];
      warnings: string[];
      viewer: { scope: string; layout: ReturnType<typeof shareLayout> };
    } = await readJson(await fetch(`${remote}/leglas/api/config`, { headers: { cookie } }));

    expect(viewerConfig.project).toMatch(/^share:[0-9a-f-]{36}$/);
    expect(viewerConfig.devServer).toBe("");
    expect(JSON.stringify(viewerConfig)).not.toContain(cwd);
    expect(viewerConfig.previews.map((preview) => preview.title)).toEqual(["Current", "Paper"]);
    expect(viewerConfig.previews[1]?.url).toBe("/leglas/files/paper/index.html");
    expect(viewerConfig.errors).toEqual([]);
    expect(viewerConfig.warnings).toEqual([]);
    expect(viewerConfig.viewer).toEqual({ scope: "rail", layout: shareLayout() });

    expect((await fetch(`${remote}/leglas/api/config`)).status).toBe(403);

    const mutation = await fetch(`${remote}/leglas/api/watch`, {
      method: "POST",
      headers: { cookie },
    });

    expect(mutation.status).toBe(403);
    expect(await mutation.json()).toEqual({
      ok: false,
      error: "Viewers can look, not change what runs.",
    });

    for (const path of ["requests", "agents", "annotations", "update"]) {
      const response = await fetch(`${remote}/leglas/api/${path}`, { headers: { cookie } });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Not available to viewers." });
    }

    const health = await fetch(`${remote}/leglas/api/health`, { headers: { cookie } });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ reachable: true });
    expect(await (await fetch(`${remote}/leglas/`, { headers: { cookie } })).text()).toContain(
      "shared shell",
    );
    expect(await (await fetch(`${remote}/pricing`, { headers: { cookie } })).text()).toBe(
      "<h1>app:/pricing</h1>",
    );
    expect((await fetch(`${remote}/pricing`)).status).toBe(403);
    expect(
      await (
        await fetch(`${remote}/leglas/files/paper/index.html`, { headers: { cookie } })
      ).text(),
    ).toContain("paper direction");
    expect(
      (await fetch(`${remote}/leglas/files/draft/index.html`, { headers: { cookie } })).status,
    ).toBe(403);
    expect((await fetch(`${remote}/leglas/files/paper/.env`, { headers: { cookie } })).status).toBe(
      403,
    );

    for (const control of [
      "/__open-in-editor?file=src/main.tsx:1:1",
      "/__nextjs_launch-editor?file=src/main.tsx",
      "/__nextjs_attach-nodejs-inspector",
      "/__inspect/",
      "/__inspect/module?id=x",
      "/webpack-dev-server",
    ]) {
      const refused = await fetch(`${remote}${control}`, { headers: { cookie } });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ ok: false, error: "Not available to viewers." });
    }

    expect(
      (
        await fetch(`${remote}/sw.js`, {
          headers: { cookie, "sec-fetch-dest": "serviceworker" },
        })
      ).status,
    ).toBe(403);
    expect((await fetch(`${server.url}/__open-in-editor`)).status).toBe(200);

    await expect(
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(created.share.sharePort, "127.0.0.1", () => {
          socket.write(
            `GET /_next/webpack-hmr HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${cookie}\r\n` +
              `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n` +
              `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
          );
        });

        socket.once("data", (chunk: Buffer) => resolve(chunk.toString("latin1")));
        socket.once("close", () => resolve("closed"));
        socket.once("error", (error) => reject(error));
      }),
    ).resolves.toBe("closed");

    const second = await postShare(server, {
      scope: "direction",
      titles: ["Current"],
      layout: shareLayout(),
    });

    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      ok: false,
      error: "Stop the current share first.",
    });

    const updatedResponse = await postShare(
      server,
      { scope: "direction", titles: ["Current"], layout: shareLayout() },
      "/update",
    );

    const updated: typeof created = await readJson(updatedResponse);
    expect(updatedResponse.status).toBe(200);
    expect(required(updated.share.grants[0]).localUrl).toBe(
      required(created.share.grants[0]).localUrl,
    );
    expect(live.changes.at(-1)).toBe("config");

    const stopped = await postShare(server, {}, "/stop");
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ ok: true });
    await expect(fetch(`${remote}/leglas/`)).rejects.toThrow();
    expect(await (await fetch(`${server.url}/leglas/api/share`)).json()).toEqual({
      share: null,
      tunnels: [],
    });
    expect(live.changes.filter((change) => change === "share")).toEqual([
      "share",
      "share",
      "share",
    ]);
  });

  test("counts only authenticated live sockets on the share listener", async () => {
    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Current", url: "/" }]),
      port: 0,
    });

    const response = await postShare(server, {
      scope: "direction",
      titles: ["Current"],
      layout: shareLayout(),
      tunnel: "none",
    });

    const created: {
      share: { grants: { localUrl: string }[]; sharePort: number };
    } = await readJson(response);

    const cookie = await enterShare(required(created.share.grants[0]).localUrl);

    await new Promise<void>((resolve) => {
      const refused = net.connect(created.share.sharePort, "127.0.0.1");
      let settled = false;

      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };

      refused.once("error", done);
      refused.once("close", done);
      refused.once("connect", () => {
        refused.write(
          `GET /leglas/api/live HTTP/1.1\r\nHost: 127.0.0.1:${created.share.sharePort}\r\n` +
            `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
        );
      });
    });

    const beforeViewer: { share: { grants: { viewers: number }[] } } = await readJson(
      await fetch(`${server.url}/leglas/api/share`),
    );

    expect(beforeViewer.share.grants[0]?.viewers).toBe(0);

    const viewer = await openViewerSocket(created.share.sharePort, cookie);
    await eventually(async () => {
      const body: {
        share: { grants: { viewers: number }[] };
      } = await readJson(await fetch(`${server.url}/leglas/api/share`));

      return body.share.grants[0]?.viewers === 1;
    });
    viewer.destroy();
    await eventually(async () => {
      const body: {
        share: { grants: { viewers: number }[] };
      } = await readJson(await fetch(`${server.url}/leglas/api/share`));

      return body.share.grants[0]?.viewers === 0;
    });
  });

  test("a viewer arriving settles a tunnel the probe has not seen answer", async () => {
    const child = new ShareTunnelChild();
    const spawn = vi.fn<NonNullable<TunnelDeps["spawn"]>>(() => child);

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Current", url: "/" }]),
      port: 0,
      detectTunnels: async () => ["cloudflared"],
      startTunnel: (options) => startTunnelProcess(options, { spawn, probe: async () => false }),
    });

    const created: { share: { grants: { localUrl: string }[]; sharePort: number } } =
      await readJson(
        await postShare(server, {
          scope: "direction",
          titles: ["Current"],
          layout: shareLayout(),
          tunnel: "cloudflared",
        }),
      );

    const status = async () => {
      const body: {
        share: {
          grants: { url: string | null }[];
          tunnel: { status: string; url?: string };
        };
      } = await readJson(await fetch(`${server.url}/leglas/api/share`));

      return body.share;
    };

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    child.stderr.write("| https://example-share.trycloudflare.com |\n");
    await eventually(async () => (await status()).tunnel.url !== undefined);
    expect((await status()).tunnel.status).toBe("starting");

    const cookie = await enterShare(required(created.share.grants[0]).localUrl);
    const local = await openViewerSocket(created.share.sharePort, cookie);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await status()).tunnel.status).toBe("starting");
    local.destroy();

    const viewer = await openViewerSocket(
      created.share.sharePort,
      cookie,
      "X-Forwarded-For: 203.0.113.7\r\nCf-Connecting-Ip: 203.0.113.7\r\n",
    );

    await eventually(async () => (await status()).tunnel.status === "ready");
    expect((await status()).grants[0]?.url).toMatch(
      /^https:\/\/example-share\.trycloudflare\.com\/leglas\/s\/[A-Za-z0-9_-]{32}$/,
    );
    viewer.destroy();
  });

  test("closing the primary server stops its tunnel and share listener first", async () => {
    const child = new ShareTunnelChild();
    const spawn = vi.fn<NonNullable<TunnelDeps["spawn"]>>(() => child);

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Current", url: "/" }]),
      port: 0,
      detectTunnels: async () => ["cloudflared"],
      startTunnel: (options) => startTunnelProcess(options, { spawn, probe: async () => false }),
    });

    const response = await postShare(server, {
      scope: "direction",
      titles: ["Current"],
      layout: shareLayout(),
      tunnel: "cloudflared",
    });

    const created: { share: { sharePort: number } } = await readJson(response);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

    await server.close();

    expect(child.signals).toContain("SIGTERM");
    await expect(fetch(`http://127.0.0.1:${created.share.sharePort}/leglas/`)).rejects.toThrow();
  });

  test("closes cleanly while a live-reload socket is still open", async () => {
    const server = await start({ config: configFor(await startOrigin()), port: 0 });

    await new Promise<void>((resolve) => {
      const socket = net.connect(server.port, "127.0.0.1", () => {
        socket.write(
          `GET /_next/webpack-hmr HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\n` +
            `Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
        );
        resolve();
      });

      socket.on("error", () => {});
    });

    await expect(server.close()).resolves.toBeUndefined();
    running.length = 0;
  });
});

function updateService() {
  const status: UpdateStatus = {
    version: "1.0.0",
    install: { kind: "npx", manager: "npm", command: "npx leglas@latest" },
    latest: {
      version: "1.1.0",
      title: "A release",
      url: "https://leglas.vercel.app/changelog/#v1.1.0",
    },
    checkedAt: "2026-09-07T10:00:00.000Z",
    checkError: null,
    skipped: null,
    available: true,
    phase: { status: "idle" },
    busy: false,
  };

  return {
    status: vi.fn(() => status),
    check: vi.fn(async () => status),
    skip: vi.fn(async (_version: string) => ({ ...status, skipped: "1.1.0" })),
    update: vi.fn(async () => ({
      ...status,
      phase: { status: "installing" as const, version: "1.1.0" },
    })),
    notice: () => null,
    onRestart: vi.fn(),
    onBusy: vi.fn<(busy: () => boolean) => void>(),
    setPort: vi.fn(),
    onChange: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(async () => {}),
  } satisfies UpdateService;
}

describe("update routes", () => {
  async function bootUpdates(updates?: ReturnType<typeof updateService>, live?: LiveHub) {
    const options: Parameters<typeof start>[0] = {
      config: configFor(1),
      cwd: mkdtempSync(join(tmpdir(), "leglas-update-routes-")),
      port: 0,
      detect: async () => [],
    };

    if (updates !== undefined) options.updates = updates;

    if (live !== undefined) options.live = live;

    return start(options);
  }

  test("an announced update reaches the interface's update listener", async () => {
    const updates = updateService();
    const server = await bootUpdates(updates);
    const live = startLive({ url: `ws://127.0.0.1:${server.port}/leglas/api/live` });
    let heard = 0;
    live.on("update", () => (heard += 1));

    try {
      await vi.waitFor(() => expect(live.connected).toBe(true), { timeout: 15_000 });
      updates.onChange.mock.calls[0]![0]();
      await vi.waitFor(() => expect(heard).toBe(1), { timeout: 15_000 });
    } finally {
      live.stop();
    }
  });

  test("close waits for the installer before releasing the server's resources", async () => {
    const updates = updateService();
    const live = fakeLiveHub();
    let stopped!: () => void;
    updates.close.mockReturnValue(
      new Promise((resolve) => {
        stopped = resolve;
      }),
    );
    const server = await bootUpdates(updates, live);
    const closing = server.close();
    expect(server.close()).toBe(closing);
    expect(updates.close).toHaveBeenCalledOnce();
    expect(live.close).not.toHaveBeenCalled();
    stopped();
    await closing;
    expect(live.close).toHaveBeenCalledOnce();
    expect(updates.close).toHaveBeenCalledOnce();
  });

  test.each([undefined, "text/plain", "application/x-www-form-urlencoded"])(
    "skip rejects content-type %s before reading its valid JSON",
    async (type) => {
      const updates = updateService();
      const server = await bootUpdates(updates);

      const response = await fetch(`${server.url}/leglas/api/update/skip`, {
        method: "POST",
        headers: type === undefined ? {} : { "content-type": type },
        body: JSON.stringify({ version: "1.1.0" }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "Body must be JSON." });
      expect(updates.skip).not.toHaveBeenCalled();
    },
  );

  test("GET returns an uncached status and wires the actual port and runner", async () => {
    const updates = updateService();
    const server = await bootUpdates(updates);
    const response = await fetch(`${server.url}/leglas/api/update`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(updates.status());
    expect(updates.setPort).toHaveBeenCalledExactlyOnceWith(server.port);
    expect(updates.onBusy).toHaveBeenCalledOnce();
    expect(updates.onBusy.mock.calls[0]![0]()).toBe(false);
  });

  test("check forces a refresh and ignores its body", async () => {
    const updates = updateService();
    const server = await bootUpdates(updates);

    const response = await fetch(`${server.url}/leglas/api/update/check`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "ignored",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(updates.status());
    expect(updates.check).toHaveBeenCalledExactlyOnceWith({ force: true });
  });

  test("skip accepts the version and returns the changed status", async () => {
    const updates = updateService();
    const server = await bootUpdates(updates);

    const response = await fetch(`${server.url}/leglas/api/update/skip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "1.1.0" }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ...updates.status(), skipped: "1.1.0" });
    expect(updates.skip).toHaveBeenCalledExactlyOnceWith("1.1.0");
  });

  test("install answers as soon as installing starts", async () => {
    const updates = updateService();
    const server = await bootUpdates(updates);
    const response = await fetch(`${server.url}/leglas/api/update/install`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ...updates.status(),
      phase: { status: "installing", version: "1.1.0" },
    });
    expect(updates.update).toHaveBeenCalledOnce();
  });

  test.each([
    ["", "GET"],
    ["/check", "POST"],
    ["/skip", "POST"],
    ["/install", "POST"],
  ])("%s returns 404 when updates were not provided", async (path, method) => {
    const server = await bootUpdates();
    const response = await fetch(`${server.url}/leglas/api/update${path}`, { method });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "Updates are not available here." });
  });

  test.each([{}, { version: "" }, { version: " " }, { version: 1 }])(
    "skip needs a nonempty version: %j",
    async (body) => {
      const updates = updateService();
      const server = await bootUpdates(updates);

      const response = await fetch(`${server.url}/leglas/api/update/skip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "Body needs a version." });
      expect(updates.skip).not.toHaveBeenCalled();
    },
  );

  test("a refused skip maps to 400 and a refused install maps to 409", async () => {
    const updates = updateService();
    updates.skip.mockRejectedValue(new Error("That is not the newest version."));
    updates.update.mockRejectedValue(new Error("A change is running. Wait for it to finish."));
    const server = await bootUpdates(updates);

    const skip = await fetch(`${server.url}/leglas/api/update/skip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "1.0.1" }),
    });

    expect(skip.status).toBe(400);
    expect(await skip.json()).toEqual({ ok: false, error: "That is not the newest version." });
    const install = await fetch(`${server.url}/leglas/api/update/install`, { method: "POST" });
    expect(install.status).toBe(409);
    expect(await install.json()).toEqual({
      ok: false,
      error: "A change is running. Wait for it to finish.",
    });
  });

  test.each(["check", "skip", "install"])(
    "%s stays behind the cross-origin guard",
    async (action) => {
      const updates = updateService();
      const server = await bootUpdates(updates);

      const response = await fetch(`${server.url}/leglas/api/update/${action}`, {
        method: "POST",
        headers: { origin: "https://other.example" },
        body: JSON.stringify({ version: "1.1.0" }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        ok: false,
        error: "Cross-origin API mutations are refused.",
      });
      expect(updates.check).not.toHaveBeenCalled();
      expect(updates.skip).not.toHaveBeenCalled();
      expect(updates.update).not.toHaveBeenCalled();
    },
  );
});

describe("mutation trust", () => {
  test.each(["PUT", "PATCH", "DELETE", "OPTIONS"])(
    "a cross-origin %s to the API is refused before any route sees it",
    async (method) => {
      const server = await start({ config: configFor(await startOrigin()), port: 0 });
      const api = `${server.url}/leglas/api/requests`;

      const foreign = await fetch(api, { method, headers: { origin: "https://other.example" } });

      expect(foreign.status).toBe(403);
      expect(await foreign.json()).toEqual({
        ok: false,
        error: "Cross-origin API mutations are refused.",
      });
      expect((await fetch(api, { method, headers: { origin: server.url } })).status).toBe(404);
      expect((await fetch(api, { method })).status).toBe(404);
      expect((await fetch(api, { headers: { origin: "https://other.example" } })).status).toBe(200);
    },
  );

  const request = (headers: Record<string, string>, peer: string | undefined) => {
    const socket = new net.Socket();
    Object.defineProperty(socket, "remoteAddress", { value: peer });
    const message = new http.IncomingMessage(socket);
    message.headers = headers;

    return message;
  };

  test("an origin-less request is trusted only from the machine itself", () => {
    for (const peer of ["127.0.0.1", "127.0.0.53", "::1", "::ffff:127.0.0.1"]) {
      expect(isTrustedMutation(request({ host: "localhost:4100" }, peer)), peer).toBe(true);
    }

    expect(isTrustedMutation(request({ host: "localhost:4100" }, undefined))).toBe(false);
    expect(isTrustedMutation(request({ host: "192.168.1.20:4100" }, "192.168.1.44"))).toBe(false);
    expect(isTrustedMutation(request({ host: "desk.local:4100" }, "192.168.1.44"))).toBe(false);
  });

  test("a forged Origin does not make a network peer a browser", () => {
    expect(
      isTrustedMutation(
        request({ host: "192.168.1.20:4100", origin: "http://192.168.1.20:4100" }, "192.168.1.44"),
      ),
    ).toBe(false);
    expect(
      isTrustedMutation(
        request({ host: "studio.local:4100", origin: "http://studio.local:4100" }, "192.168.1.44"),
      ),
    ).toBe(false);
  });
});

describe("what a capture may resolve", () => {
  test("a direction added from a file after boot is not captured, matching the rail", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-capture-fresh-file-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      port: 0,
      cwd,
      pool: capturePool(),
    });

    mkdirSync(join(cwd, ".leglas"), { recursive: true });
    writeFileSync(join(cwd, "fresh.html"), "<h1>fresh</h1>");
    writeFileSync(
      join(cwd, ".leglas", "previews.json"),
      JSON.stringify({
        previews: [
          { title: "Fresh", file: "fresh.html" },
          { title: "Live", url: "/live" },
        ],
      }),
    );

    const fresh = await fetch(`${server.url}/leglas/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Fresh" }),
    });

    expect(fresh.status).toBe(404);

    const live = await fetch(`${server.url}/leglas/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Live" }),
    });

    expect(live.status).toBe(200);
  });

  test("the same words against a different comparison or picture are not a duplicate", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-request-duplicate-context-"));

    const server = await start({
      config: configFor(await startOrigin(), [
        { title: "Poster", url: "/" },
        { title: "Ledger", url: "/ledger" },
        { title: "Hero", url: "/hero" },
      ]),
      port: 0,
      cwd,
    });

    const send = (body: JsonRecord) =>
      fetch(`${server.url}/leglas/api/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    expect(
      (await send({ title: "Poster", intent: "like the other one", compare: "Ledger" })).status,
    ).toBe(200);
    expect(
      (await send({ title: "Poster", intent: "like the other one", compare: "Ledger" })).status,
    ).toBe(409);
    expect(
      (await send({ title: "Poster", intent: "like the other one", compare: "Hero" })).status,
    ).toBe(200);
    expect((await send({ title: "Poster", intent: "like the other one" })).status).toBe(200);
    mkdirSync(join(cwd, REFERENCES_DIR), { recursive: true });

    const paste = (id: string) =>
      writeFileSync(join(cwd, REFERENCES_DIR, `${id}.png`), TWO_BY_THREE_PNG);

    paste("r1");
    expect((await send({ title: "Poster", intent: "like this", references: ["r1"] })).status).toBe(
      200,
    );
    paste("r1");
    expect((await send({ title: "Poster", intent: "like this", references: ["r1"] })).status).toBe(
      409,
    );
    paste("r2");
    expect((await send({ title: "Poster", intent: "like this", references: ["r2"] })).status).toBe(
      200,
    );
    const gone = await send({ title: "Poster", intent: "like that", references: ["r9"] });
    expect(gone.status).toBe(410);
    const body: { error: string } = await readJson(gone);
    expect(body.error).toContain("Attach it again");
    const queued = await readRequests(cwd);
    expect(queued.map((entry) => [entry.compare ?? null, entry.references ?? null])).toEqual([
      ["Ledger", null],
      ["Hero", null],
      [null, null],
      [null, ["r1"]],
      [null, ["r2"]],
    ]);
  });
});

describe("a body that is not an object", () => {
  const NOT_A_JSON_OBJECT = {
    "/api/references": "takes raw image bytes",
    "/api/agents/warm": "takes nothing at all",
    "/api/share/stop": "takes nothing at all",
    "/api/session": "takes nothing at all",
    "/api/update/check": "takes nothing at all",
    "/api/update/install": "takes nothing at all",
  };

  const routes = (): string[] => {
    let source = readFileSync(join(import.meta.dirname, "server.ts"), "utf8").replace(/\s+/g, " ");
    const single = /path === `\$\{LEGLAS_PREFIX\}(?<route>\/[^`]*)` && req\.method === "POST"/g;

    const grouped =
      /req\.method === "POST" && \[(?<names>[^\]]*)\]\.some\( \(action\) => path === `\$\{LEGLAS_PREFIX\}(?<base>\/[^`$]*)\$\{action\}`/g;

    const found = [...source.matchAll(single)].map((match) => match.groups?.["route"] ?? "");

    for (const match of source.matchAll(grouped)) {
      for (const name of (match.groups?.["names"] ?? "").matchAll(/"([^"]+)"/g)) {
        found.push(`${match.groups?.["base"] ?? ""}${name[1] ?? ""}`);
      }
    }

    const jsonRoutes = found.filter((route) => !(route in NOT_A_JSON_OBJECT));
    const readers = source.match(/return (?:void )?\w+\(req, res, (?:async )?\(/g) ?? [];

    expect(
      Object.keys(NOT_A_JSON_OBJECT).filter((route) => !found.includes(route)),
      "a stale exemption",
    ).toEqual([]);
    expect(jsonRoutes, "a body reader the scan cannot see").toHaveLength(readers.length);

    source = source.replace(single, "").replace(grouped, "");
    expect(source.match(/req\.method === "POST"/g), "a POST route the scan cannot read").toBeNull();

    return jsonRoutes;
  };

  test("is refused by every route that takes one, and none of them fall over", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-json-body-"));

    const server = await start({
      config: configFor(await startOrigin(), [{ title: "Poster", url: "/" }]),
      cwd,
      port: 0,
      updates: updateService(),
    });

    for (const route of routes()) {
      for (const nonsense of ["{", "null", '"a string"', "[]", "7", "true"]) {
        const answer = await fetch(`${server.url}/leglas${route}`, {
          body: nonsense,
          headers: { "content-type": "application/json" },
          method: "POST",
        });

        expect(answer.status, `${route} answering ${nonsense}`).toBe(400);
        expect(await answer.json(), `${route} answering ${nonsense}`).toEqual({
          ok: false,
          error: "Body must be JSON.",
        });
      }
    }

    expect((await fetch(`${server.url}/leglas/api/requests`)).status).toBe(200);
  });
});
