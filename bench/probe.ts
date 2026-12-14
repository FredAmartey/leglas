import { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { ClientRequest, IncomingMessage } from "node:http";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";

export type ProbeKind = "spawn" | "exit" | "request" | "upstream";

export type ProbeEvent = {
  t: number;
  kind: ProbeKind;
  what: string;
  pid?: number;
};

const target = process.env.LEGLAS_BENCH_EVENTS;

function write(kind: ProbeKind, what: string, pid?: number): void {
  if (target === undefined || target === "") return;
  const event: ProbeEvent = { t: Math.round(performance.now() * 10) / 10, kind, what };

  if (pid !== undefined) event.pid = pid;

  try {
    appendFileSync(target, `${JSON.stringify(event)}\n`);
  } catch {}
}

function hasChild(message: unknown): message is { process: ChildProcess } {
  return (
    typeof message === "object" &&
    message !== null &&
    "process" in message &&
    message.process instanceof ChildProcess
  );
}

function hasIncoming(message: unknown): message is { request: IncomingMessage } {
  return (
    typeof message === "object" &&
    message !== null &&
    "request" in message &&
    message.request instanceof IncomingMessage
  );
}

function hasClientRequest(message: unknown): message is { request: ClientRequest } {
  return (
    typeof message === "object" &&
    message !== null &&
    "request" in message &&
    message.request instanceof ClientRequest
  );
}

function hasFetch(
  message: unknown,
): message is { request: { method: string; origin: string; path: string } } {
  if (typeof message !== "object" || message === null || !("request" in message)) return false;
  const request = message.request;

  return (
    typeof request === "object" &&
    request !== null &&
    "method" in request &&
    typeof request.method === "string" &&
    "origin" in request &&
    typeof request.origin === "string" &&
    "path" in request &&
    typeof request.path === "string"
  );
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

subscribe("child_process", (message) => {
  try {
    if (!hasChild(message)) return;
    const child = message.process;
    let started = false;

    child.once("spawn", () => {
      started = true;
      write("spawn", basename(child.spawnfile), child.pid);
    });
    child.once("exit", () => {
      if (started) write("exit", basename(child.spawnfile), child.pid);
    });
  } catch {}
});

subscribe("http.server.request.start", (message) => {
  try {
    if (!hasIncoming(message)) return;
    write("request", `${message.request.method ?? "GET"} ${message.request.url ?? "/"}`);
  } catch {}
});

subscribe("http.client.request.start", (message) => {
  try {
    if (!hasClientRequest(message)) return;
    const { request } = message;
    const host = request.getHeader("host");
    const authority = isText(host) ? host : request.host;
    write("upstream", `${request.method} ${request.protocol}//${authority}${request.path}`);
  } catch {}
});

subscribe("undici:request:create", (message) => {
  try {
    if (!hasFetch(message)) return;
    const { request } = message;
    write("upstream", `${request.method} ${request.origin}${request.path}`);
  } catch {}
});
