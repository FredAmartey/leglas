import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { posix } from "node:path";
import type { Duplex } from "node:stream";

import type { Preview } from "../config/config.js";
import { LIVE_PATH, type LiveHub } from "../live.js";
import { SHARE_COOKIE } from "../proxy.js";
import {
  detectTunnels,
  startTunnel,
  type RunningTunnel,
  type TunnelProviderId,
  type TunnelState,
} from "./tunnel.js";

import { isNumber, isString, isJsonRecord, type JsonValue } from "../json.js";

export type ShareScope = "direction" | "compare" | "rail";

export type ShareLayout = {
  /** Rail order, whole rail; viewers only see `titles`, in this order. */
  order: string[];
  renames: Record<string, string>;
  collapsedFamilies: string[];
  /** The right pane when the scope is compare; null otherwise. */
  compare: string | null;
  /** null is Full. */
  viewport: number | null;
};

export type ShareStatus = {
  id: string;
  scope: ShareScope;
  titles: string[];
  layout: ShareLayout;
  reach: ShareReach;
  routes: string[];
  /** What `listed` turned away, so the sharer can see it and decide. */
  refused: string[];
  sharePort: number;
  grants: Array<{
    id: string;
    name: string;
    url: string | null;
    localUrl: string;
    viewers: number;
    createdAt: number;
    expiresAt: number;
  }>;
  tunnel: TunnelState;
  startedAt: number;
};

export type Grant = {
  id: string;
  name: string;
  token: string;
  createdAt: number;
  expiresAt: number;
  /** Monotonic deadline for the same instant; the earlier one wins. */
  expiresAtMono: bigint;
  /** Set when it is over, which is why the viewer can be told which. */
  endedAt: number | null;
  endedBy: "expiry" | "revoke" | null;
  /** Live sockets attached under this grant. */
  viewers: number;
};

/**
 * How far a viewer may reach into the dev server. `open` is everything over GET
 * minus the control routes; `listed` is only the share's own list. The list is
 * decided by path on the server, so a console, a service worker and curl all
 * hit it the same way.
 * @public
 */
export type ShareReach = "open" | "listed";

type ShareManifest = {
  scope: ShareScope;
  titles: string[];
  layout: ShareLayout;
  reach: ShareReach;
  routes: string[];
};

const MAX_REFUSED = 40;

/** Whether the list lets this path through, checked on the settled path. @public */
export function routeAllowed(routes: readonly string[], url: string): boolean {
  const [rawPath = "/"] = url.split("?", 2);
  const path = canonical(rawPath);

  return routes.some((route) => {
    const prefix = route.endsWith("/") && route !== "/";

    return prefix
      ? path.startsWith(route) || `${path}/` === route
      : path === route || path === `${route}/`;
  });
}

export type ShareResult =
  { ok: true; share: ShareStatus } | { ok: false; status: 400 | 404 | 409 | 500; error: string };

type RequestContext = {
  publicOrigin: string;
  grantId: string;
};

type ShareManagerOptions = {
  live: LiveHub;
  previews: () => Promise<Preview[]>;
  previewsForConfig: (previews: readonly Preview[]) => readonly unknown[];
  viewerConfig: {
    project: string;
    devServer: string;
    scanPreviews: boolean;
  };
  request: (req: http.IncomingMessage, res: http.ServerResponse, context: RequestContext) => void;
  upgrade: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  detectTunnels?: typeof detectTunnels;
  startTunnel?: typeof startTunnel;
  now?: () => number;
  nowMono?: () => bigint;
  /** The budget in {@link VIEWER_DEADLINE_MS}, shortened so tests can reach it. @public */
  viewerDeadlineMs?: number;
};

type ActiveShare = ShareManifest & {
  id: string;
  grants: Map<string, Grant>;
  tombstones: Grant[];
  port: number;
  startedAt: number;
  tunnel: TunnelState;
  runningTunnel: RunningTunnel | null;
  tunnelGeneration: number;
  server: http.Server;
  sockets: Set<Duplex>;
  grantSockets: Map<string, Set<Duplex>>;
  grantRequests: Map<string, Set<{ req: http.IncomingMessage; res: http.ServerResponse }>>;
  launch: ReturnType<typeof setImmediate> | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  refused: string[];
  running: number;
  waiting: Map<string, Waiting[]>;
  rota: string[];
};

type Waiting = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  grantId: string;
  spentAt: number;
  start: () => void;
  shed: () => void;
  drop: () => boolean;
};

type ViewerConfig = ShareManagerOptions["viewerConfig"] & {
  project: string;
  devServer: string;
  previews: ReturnType<ShareManagerOptions["previewsForConfig"]>;
  errors: string[];
  warnings: string[];
  viewer: { scope: ShareScope; layout: ShareLayout };
};

type ShareManager = {
  tunnels(): Promise<TunnelProviderId[]>;
  status(): ShareStatus | null;
  /** Whether a file-preview mount belongs to a direction in the share. @public */
  fileSlugAllowed(slug: string, grantId: string): Promise<boolean>;
  allowRoute(input: JsonValue | undefined): ShareResult;
  create(input: JsonValue | undefined): Promise<ShareResult>;
  createGrant(input: JsonValue | undefined): ShareResult;
  revokeGrant(input: JsonValue | undefined): ShareResult;
  extendGrant(input: JsonValue | undefined): ShareResult;
  rotate(): Promise<ShareResult>;
  update(input: JsonValue | undefined): Promise<ShareResult>;
  viewerConfig(grantId: string): Promise<ViewerConfig | null>;
  stop(): Promise<void>;
  /** Stop, and refuse every share from now on: the server is going. @public */
  close(): Promise<void>;
};

const OWN_PREFIX = "/leglas";

const ENTRY_PREFIX = `${OWN_PREFIX}/s/`;

export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export const MAX_GRANTS = 16;

export const MAX_TOMBSTONES = 32;

/**
 * How many viewer requests may be inside the dev server at once. A loaded dev
 * server doesn't fail, it queues internally where nothing here can bound or
 * cancel it, and the sharer's reload waits behind it. On Vite with 200 viewer
 * requests at once: unbounded, the sharer's reload took 136ms at 974 req/s; at
 * twelve, 21ms at 1415 req/s.
 *
 * Twelve because a real page load peaked at six concurrent requests (the
 * browser's per-origin cap), so two page loads never wait.
 * @public
 */
export const VIEWER_CONCURRENCY = 12;

/**
 * How many of one link's requests may wait. Above a full HTTP/2 burst, since a
 * tunnel lifts the six-connection cap. Per link, so one link can't fill the
 * queue and shed another.
 * @public
 */
export const VIEWER_QUEUE = 128;

/**
 * How long a viewer request has to start a response from arrival, covering the
 * slot wait and the dev server as one budget.
 * @public
 */
export const VIEWER_DEADLINE_MS = 30_000;

/**
 * Dev-server routes that act on the machine or expose its internals, refused
 * for viewers. Vite and others mount an editor-launch route that opens `?file=`
 * on the sharer's machine, and Leglas proxies whatever the dev server answers
 * (confirmed on Vite 8.2.2). `devServer` is just a URL, so Django, Rails,
 * Laravel and Spring routes are here too.
 *
 * A list of what's known, not a boundary: the share tells the user plainly that
 * a viewer reads what their dev server serves. "read" entries come from the
 * package source at the named version; "reported" ones came from review and
 * aren't confirmed here. Adding an entry is one line.
 *
 * Checked and needing nothing: Astro 7.3.1 (only `/_astro/status`), SvelteKit
 * 2.70.3, Angular 22.1.7 (only `/@ng/` update routes), Storybook 10.6.0
 * (open-in-editor goes over its own websocket, which viewers can't upgrade).
 * Rsbuild 2.2.3, Vue CLI, Remix and React Router are covered by the first
 * entry.
 *
 * Left out on purpose: Metro and Expo's `/open-url` and `/open-stack-frame`
 * (words an app could own; Leglas previews web pages), and the paths an app
 * needs to run, like `/@fs/`, `/@id/`, `/_next/`, `/_nuxt/`, `/_app/` and
 * `/_astro/`. One kind of `/@id/` request is refused: Vite before 6.4.6, 7.3.8,
 * 8.1.7, 8.2.5 and 8.3.7 writes some ids into a template literal unescaped, so
 * an id that could end the literal or open `${` in it doesn't pass. The check reads characters, not
 * module names, because `/@id/node:` ids reach the same code, and it drops `t=`
 * timestamps because Vite removes them from anywhere in the url.
 * @public
 */
export const DEV_CONTROL_ROUTES: readonly string[] = [
  "/__open-in-editor",
  "/__open-stack-frame-in-editor",
  "/__get-internal-source",
  "/__inspect",
  "/__devtools__",
  "/__browser_sync__",
  "/webpack-dev-server",
  "/__web_console",
  "/__better_errors",
  "/_ignition",
  "/_profiler",
  "/_wdt",
  "/__debug__",
  "/debug/pprof",
  "/actuator",
  "/___graphql",
];

/**
 * Namespaces a tool mounts its whole dev surface under. Next 16.3.1 answers
 * `__nextjs_launch-editor`, `__nextjs_original-stack-frame(s)`,
 * `__nextjs_source-map`, `__nextjs_error_feedback` and
 * `__nextjs_attach-nodejs-inspector` (a debugger for the serving process), and
 * versions add more, so the namespace goes. Viewers lose only the overlay's
 * source mapping.
 * @public
 */
export const DEV_CONTROL_PREFIXES: readonly string[] = [
  "/__nextjs_",
  "/__nuxt_devtools__",
  "/__parcel_",
];

/**
 * Query keys that turn an ordinary path into a control channel. Werkzeug's
 * debugger (Flask) hangs off whichever path raised the error and takes commands
 * in the query, so no path rule sees it. Reported, not read here.
 * @public
 */
export const DEV_CONTROL_QUERY_KEYS: readonly string[] = ["__debugger__"];

function canonical(path: string): string {
  let form = path;

  try {
    form = decodeURIComponent(path);
  } catch {}

  return posix.normalize(form.replaceAll("\\", "/").replace(/\/{2,}/g, "/"));
}

function spellings(path: string): string[] {
  const seen = new Set<string>();

  const add = (value: string): void => {
    seen.add(value);
    seen.add(value.toLowerCase());
  };

  add(path);
  const forms = [path];

  try {
    forms.push(decodeURIComponent(path));
  } catch {}

  for (const value of forms) {
    add(value);

    for (const slashed of [value, value.replaceAll("\\", "/")]) {
      const collapsed = slashed.replace(/\/{2,}/g, "/");
      add(collapsed);
      add(posix.normalize(collapsed));
    }
  }

  return [...seen];
}

const VITE_DECODE_PASSES = 4;

function viteSpellings(url: string): string[] {
  const forms: string[] = [];
  let form = url;

  for (let pass = 0; pass < VITE_DECODE_PASSES; pass += 1) {
    form = form.replace(/\bt=\d{13}&?/g, "");
    forms.push(form);

    form = form.replace(/%[0-7][0-9a-f]/gi, (escape) =>
      String.fromCharCode(Number.parseInt(escape.slice(1), 16)),
    );
    forms.push(form);
  }

  return forms;
}

// External: https://github.com/vitejs/vite/security/advisories/GHSA-p4f5-76q4-ffq7
function carriesModuleCode(url: string): boolean {
  return viteSpellings(url).some((form) => {
    const at = form.indexOf("/@id/");

    if (at === -1) return false;
    const id = form.slice(at);

    return id.includes("`") || id.includes("${");
  });
}

/** Takes the whole url, not the path, because some of these hide in the query. @public */
export function isDevControlRequest(url: string): boolean {
  if (carriesModuleCode(url)) return true;
  const [rawPath = "/", query] = url.split("?", 2);

  for (const path of spellings(rawPath)) {
    if (DEV_CONTROL_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;

    if (DEV_CONTROL_ROUTES.some((route) => path === route || path.startsWith(`${route}/`))) {
      return true;
    }
  }

  if (query === undefined) return false;
  const keys = new URLSearchParams(query);

  return DEV_CONTROL_QUERY_KEYS.some((key) => keys.has(key) || keys.has(key.toUpperCase()));
}

/**
 * Whether a path reaches for something hidden. A leading dot usually means
 * credentials (`.env`, `.git`, `.ssh`, `.aws`), so it's refused whatever the
 * reach and never offered for Allow.
 *
 * Stops at `node_modules`: dev servers serve dependencies from dot directories
 * (eight of the demo app's twenty-two files are under `node_modules/.vite/deps`
 * or `.pnpm`). Climbing back out of `node_modules` is caught by the normalised
 * spelling.
 * @public
 */
export function isHiddenPath(path: string): boolean {
  return spellings(path).some((form) => {
    const segments = form.split("/");
    const modules = segments.indexOf("node_modules");

    return segments.some((segment, at) => {
      if (!segment.startsWith(".") || segment === "." || segment === "..") return false;
      const last = at === segments.length - 1;

      return last || !(modules >= 0 && at > modules);
    });
  });
}

const FILES_PREFIX_PATH = "/leglas/files/";

const DETECT_TTL_MS = 10_000;

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => isString(entry));
}

function stringRecord(value: unknown): value is Record<string, string> {
  return isJsonRecord(value) && Object.values(value).every((entry) => isString(entry));
}

function layoutFrom(value: JsonValue | undefined): ShareLayout | null {
  if (!isJsonRecord(value)) return null;

  if (
    !stringArray(value.order) ||
    !stringRecord(value.renames) ||
    !stringArray(value.collapsedFamilies) ||
    (value.compare !== null && !isString(value.compare)) ||
    (value.viewport !== null && (!isNumber(value.viewport) || !Number.isFinite(value.viewport)))
  ) {
    return null;
  }

  return {
    order: [...value.order],
    renames: { ...value.renames },
    collapsedFamilies: [...value.collapsedFamilies],
    compare: value.compare,
    viewport: value.viewport,
  };
}

function manifestFrom(
  value: JsonValue | undefined,
  previews: readonly Preview[],
): { ok: true; manifest: ShareManifest } | { ok: false; error: string } {
  if (!isJsonRecord(value)) {
    return { ok: false, error: "Share details must be a JSON object." };
  }

  const scope = value.scope;
  const layout = layoutFrom(value.layout);

  if (
    (scope !== "direction" && scope !== "compare" && scope !== "rail") ||
    !stringArray(value.titles) ||
    layout === null
  ) {
    return { ok: false, error: "Share details need a scope, directions and a complete layout." };
  }

  const titles = [...value.titles];

  if (titles.length === 0) {
    return { ok: false, error: "Choose at least one direction to share." };
  }

  const byTitle = new Map(previews.map((preview) => [preview.title, preview]));
  const unknown = [...new Set(titles.filter((title) => !byTitle.has(title)))];

  if (unknown.length > 0) {
    return {
      ok: false,
      error: `Directions are not available to share: ${unknown.join(", ")}.`,
    };
  }

  const branches = [...new Set(titles.filter((title) => byTitle.get(title)?.branch !== undefined))];

  if (branches.length > 0) {
    return {
      ok: false,
      error: `Branch directions can't be shared yet: ${branches.join(", ")}.`,
    };
  }

  if (scope === "direction" && titles.length > 1) {
    return { ok: false, error: "A direction share can contain only one direction." };
  }

  if (
    scope === "compare" &&
    (titles.length !== 2 ||
      new Set(titles).size !== 2 ||
      layout.compare === null ||
      !titles.includes(layout.compare))
  ) {
    return {
      ok: false,
      error: "A comparison share needs exactly two directions and one of them on the right.",
    };
  }

  if (scope !== "compare" && layout.compare !== null) {
    return { ok: false, error: "Only a comparison share can name a right pane." };
  }

  const reach = value.reach === "listed" ? "listed" : "open";

  if (value.reach !== undefined && value.reach !== "open" && value.reach !== "listed") {
    return { ok: false, error: "Reach is either open or listed." };
  }

  if (value.routes !== undefined && !stringArray(value.routes)) {
    return { ok: false, error: "The route list must be an array of paths." };
  }

  const routes = [...new Set((value.routes ?? []).map((route) => route.split("?", 1)[0] ?? ""))]
    .filter((route) => route !== "")
    .slice(0, 400);

  if (routes.some((route) => !route.startsWith("/"))) {
    return { ok: false, error: "Every route must be a path beginning with a slash." };
  }

  const own = titles.flatMap((title) => {
    const url = byTitle.get(title)?.url;

    return url === undefined ? [] : [url.split("?", 1)[0] ?? ""];
  });

  return {
    ok: true,
    manifest: { scope, titles, layout, reach, routes: [...new Set([...routes, ...own])] },
  };
}

function matchOne(candidate: string, grants: Iterable<Grant>): Grant | null {
  const received = Buffer.from(candidate, "utf8");
  let found: Grant | null = null;

  for (const grant of grants) {
    const expected = Buffer.from(grant.token, "utf8");

    if (expected.length !== received.length) continue;

    if (timingSafeEqual(expected, received)) found = grant;
  }

  return found;
}

function grantFor(share: ActiveShare, candidate: string): Grant | null {
  return matchOne(candidate, share.grants.values());
}

function endedGrantFor(share: ActiveShare, candidate: string): Grant | null {
  return matchOne(candidate, share.tombstones);
}

function expired(grant: Grant, now: number, nowMono: bigint): boolean {
  return now >= grant.expiresAt || nowMono >= grant.expiresAtMono;
}

function cookieToken(req: http.IncomingMessage): string | null {
  const raw = req.headers.cookie;
  const cookies = (Array.isArray(raw) ? raw.join(";") : (raw ?? "")).split(";");

  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");

    if (separator === -1) continue;

    if (cookie.slice(0, separator).trim() !== SHARE_COOKIE) continue;

    return cookie.slice(separator + 1).trim();
  }

  return null;
}

function forwardedProto(req: http.IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-proto"];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;

  return first?.split(",", 1)[0]?.trim() || "http";
}

function publicOrigin(req: http.IncomingMessage): string {
  return `${forwardedProto(req)}://${req.headers.host ?? "127.0.0.1"}`;
}

function throughTunnel(req: http.IncomingMessage): boolean {
  return (
    req.headers["x-forwarded-for"] !== undefined ||
    req.headers["cf-connecting-ip"] !== undefined ||
    req.headers["x-forwarded-proto"] !== undefined
  );
}

function cloneLayout(layout: ShareLayout): ShareLayout {
  return {
    ...layout,
    order: [...layout.order],
    renames: { ...layout.renames },
    collapsedFamilies: [...layout.collapsedFamilies],
  };
}

function sendJson<T>(res: http.ServerResponse, status: number, body: T): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

type Refusal = "inactive" | "expiry" | "revoke";

const REFUSALS: Record<Refusal, { status: 403 | 410; sentence: string; title: string }> = {
  inactive: {
    status: 403,
    sentence: "This link isn't active.",
    title: "This Leglas link isn't active",
  },
  expiry: {
    status: 410,
    sentence: "This link expired. The person sharing it can send a new one.",
    title: "This Leglas link expired",
  },
  revoke: {
    status: 410,
    sentence: "This link was turned off.",
    title: "This Leglas link was turned off",
  },
};

function refuse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cause: Refusal = "inactive",
): void {
  const refusal = REFUSALS[cause];
  const accept = req.headers.accept;
  const html = (Array.isArray(accept) ? accept.join(",") : (accept ?? "")).includes("text/html");

  if (!html) {
    return sendJson(res, refusal.status, { ok: false, error: refusal.sentence });
  }

  res.writeHead(refusal.status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(`<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${refusal.title}</title>
<body style="margin:0;background:#1C1C20;color:#f5f4f1;font:16px/1.5 ui-sans-serif,system-ui;display:grid;min-height:100vh;place-items:center">
<main style="max-width:34rem;padding:2rem"><h1 style="font-size:1.25rem">${refusal.title}</h1>
<p>${refusal.sentence}</p></main>
</body>`);
}

function bind(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener("listening", onListening);
      reject(error);
    };

    const onListening = (): void => {
      server.removeListener("error", onError);
      const address = server.address();
      resolve(address !== null && !isString(address) ? address.port : 0);
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

function closeListener(share: ActiveShare): Promise<void> {
  return new Promise((resolve) => {
    if (share.expiryTimer !== null) {
      clearTimeout(share.expiryTimer);
      share.expiryTimer = null;
    }

    for (const socket of share.sockets) socket.destroy();
    share.sockets.clear();
    share.server.closeAllConnections();
    share.server.close(() => resolve());
  });
}

/**
 * Owns the one active share. Arriving on the second listener is what makes a
 * request a viewer, even with a local peer.
 * @public
 */
export function createShareManager(options: ShareManagerOptions): ShareManager {
  const detect = options.detectTunnels ?? detectTunnels;
  const runTunnel = options.startTunnel ?? startTunnel;
  const now = options.now ?? Date.now;
  const nowMono = options.nowMono ?? process.hrtime.bigint;
  const deadlineMs = options.viewerDeadlineMs ?? VIEWER_DEADLINE_MS;
  let detected: Promise<TunnelProviderId[]> | null = null;
  let active: ActiveShare | null = null;
  let creating = false;
  let stops = 0;
  let closed = false;
  let stopPromise: Promise<void> | null = null;
  let rotatePromise: Promise<ShareResult> | null = null;
  let detectedAt = 0;

  const tunnels = (): Promise<TunnelProviderId[]> => {
    if (detected === null || Date.now() - detectedAt > DETECT_TTL_MS) {
      detectedAt = Date.now();
      detected = detect().catch(() => []);
    }

    return detected;
  };

  const snapshot = (share: ActiveShare): ShareStatus => {
    const tunnelUrl = "url" in share.tunnel ? share.tunnel.url : undefined;
    const origin = tunnelUrl === undefined ? null : tunnelUrl.replace(/\/$/, "");

    return {
      id: share.id,
      scope: share.scope,
      titles: [...share.titles],
      layout: cloneLayout(share.layout),
      sharePort: share.port,
      grants: Array.from(share.grants.values())
        .toSorted((a, b) => a.createdAt - b.createdAt)
        .map((grant) => {
          const entryPath = `${ENTRY_PREFIX}${grant.token}`;

          return {
            id: grant.id,
            name: grant.name,
            url: origin === null ? null : `${origin}${entryPath}`,
            localUrl: `http://127.0.0.1:${share.port}${entryPath}`,
            viewers: grant.viewers,
            createdAt: grant.createdAt,
            expiresAt: grant.expiresAt,
          };
        }),
      reach: share.reach,
      routes: [...share.routes],
      refused: [...share.refused],
      tunnel: { ...share.tunnel },
      startedAt: share.startedAt,
    };
  };

  const status = (): ShareStatus | null => (active === null ? null : snapshot(active));

  const endGrant = (share: ActiveShare, grant: Grant, why: "expiry" | "revoke"): void => {
    if (!share.grants.delete(grant.id)) return;
    grant.endedAt = now();
    grant.endedBy = why;
    grant.viewers = 0;
    share.tombstones.push(grant);

    while (share.tombstones.length > MAX_TOMBSTONES) share.tombstones.shift();

    for (const socket of share.grantSockets.get(grant.id) ?? []) socket.destroy();
    share.grantSockets.delete(grant.id);

    for (const held of share.grantRequests.get(grant.id) ?? []) {
      held.res.destroy();
      held.req.destroy();
    }

    share.grantRequests.delete(grant.id);

    for (const held of Array.from(share.waiting.get(grant.id) ?? [])) {
      if (held.drop()) refuse(held.req, held.res, why);
    }

    share.waiting.delete(grant.id);
    const turn = share.rota.indexOf(grant.id);

    if (turn >= 0) share.rota.splice(turn, 1);
  };

  const sweepExpiry = (): void => {
    const share = active;

    if (share === null) return;

    if (share.expiryTimer !== null) {
      clearTimeout(share.expiryTimer);
      share.expiryTimer = null;
    }

    const at = now();
    const mono = nowMono();
    let ended = false;

    for (const grant of Array.from(share.grants.values())) {
      if (!expired(grant, at, mono)) continue;
      endGrant(share, grant, "expiry");
      ended = true;
    }

    const next = Array.from(share.grants.values()).reduce<number | null>(
      (soonest, grant) => (soonest === null ? grant.expiresAt : Math.min(soonest, grant.expiresAt)),
      null,
    );

    if (next !== null) {
      share.expiryTimer = setTimeout(sweepExpiry, Math.max(1, next - at));
      share.expiryTimer.unref?.();
    }

    if (ended) options.live.nudge("share");
  };

  const mintGrant = (share: ActiveShare, name: string): Grant => {
    let token = randomBytes(24).toString("base64url");
    // SAFETY: Grant identifiers must stay unique across live and revoked grants.
    const taken = new Set([...share.grants.values(), ...share.tombstones].map((g) => g.token));

    while (taken.has(token)) token = randomBytes(24).toString("base64url");
    const at = now();

    const grant: Grant = {
      id: randomUUID(),
      name,
      token,
      createdAt: at,
      expiresAt: at + DEFAULT_TTL_MS,
      expiresAtMono: nowMono() + BigInt(DEFAULT_TTL_MS) * 1_000_000n,
      endedAt: null,
      endedBy: null,
      viewers: 0,
    };

    share.grants.set(grant.id, grant);

    return grant;
  };

  const resolve = (
    share: ActiveShare,
    candidate: string,
  ): { grant: Grant } | { refusal: Refusal } => {
    const grant = grantFor(share, candidate);

    if (grant !== null) {
      if (!expired(grant, now(), nowMono())) return { grant };
      endGrant(share, grant, "expiry");
      options.live.nudge("share");

      return { refusal: "expiry" };
    }

    const ended = endedGrantFor(share, candidate);

    if (ended !== null) return { refusal: ended.endedBy === "revoke" ? "revoke" : "expiry" };

    return { refusal: "inactive" };
  };

  const pump = (share: ActiveShare): void => {
    while (share.running < VIEWER_CONCURRENCY && share.rota.length > 0) {
      const grantId = share.rota[0];

      if (grantId === undefined) return;
      const next = share.waiting.get(grantId)?.[0];

      if (next === undefined) {
        share.rota.shift();
        share.waiting.delete(grantId);
        continue;
      }

      next.drop();
      const turn = share.rota.indexOf(grantId);

      if (turn >= 0) {
        share.rota.splice(turn, 1);
        share.rota.push(grantId);
      }

      if (Date.now() >= next.spentAt) {
        next.shed();
        continue;
      }

      // SAFETY: A link may have been revoked while the request was waiting.
      if (!share.grants.has(grantId)) {
        refuse(next.req, next.res, "revoke");
        continue;
      }

      next.start();
    }
  };

  const admit = (
    share: ActiveShare,
    grant: Grant,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    run: () => void,
  ): void => {
    const queue = share.waiting.get(grant.id) ?? [];

    if (queue.length >= VIEWER_QUEUE) {
      return sendJson(res, 503, { ok: false, error: "Too much at once. Try again." });
    }

    let queued = true;
    let running = false;
    let over = false;
    const spentAt = Date.now() + deadlineMs;

    const shed = (): void => {
      if (over) return;
      over = true;
      sendJson(res, 503, { ok: false, error: "The dev server is busy. Try again." });
    };

    const deadline = setTimeout(() => {
      if (over) return;
      const waited = held.drop();

      if (running) {
        over = true;
        res.destroy();
        release();

        return;
      }

      if (waited) shed();
    }, deadlineMs);

    deadline.unref?.();

    const release = (): void => {
      if (!running) return;
      running = false;
      over = true;
      clearTimeout(deadline);
      share.running = Math.max(0, share.running - 1);
      pump(share);
    };

    const start = (): void => {
      running = true;
      share.running += 1;
      const writeHead = res.writeHead.bind(res);
      // SAFETY: Both Node overloads forward their unchanged arguments and return the bound method result.
      res.writeHead = ((...args: Parameters<typeof writeHead>) => {
        release();

        return writeHead(...args);
      }) as typeof res.writeHead;
      res.once("finish", release);
      res.once("close", release);
      run();
    };

    const held: Waiting = {
      req,
      res,
      grantId: grant.id,
      spentAt,
      start,
      shed,
      drop: () => {
        if (!queued) return false;
        queued = false;
        const rest = share.waiting.get(grant.id);
        const at = rest?.indexOf(held) ?? -1;

        if (rest !== undefined && at >= 0) rest.splice(at, 1);

        if (rest !== undefined && rest.length === 0) {
          share.waiting.delete(grant.id);
          const turn = share.rota.indexOf(grant.id);

          if (turn >= 0) share.rota.splice(turn, 1);
        }

        return true;
      },
    };

    queue.push(held);
    share.waiting.set(grant.id, queue);

    if (!share.rota.includes(grant.id)) share.rota.push(grant.id);
    pump(share);

    if (!queued) return;

    res.once("close", () => {
      held.drop();

      if (running) return;
      over = true;
      clearTimeout(deadline);
    });
  };

  const request = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const share = active;

    if (share === null) return refuse(req, res);
    const path = (req.url ?? "/").split("?")[0] ?? "/";

    if (path.startsWith(ENTRY_PREFIX)) {
      const candidate = path.slice(ENTRY_PREFIX.length);

      if ((req.method !== "GET" && req.method !== "HEAD") || candidate.includes("/")) {
        return refuse(req, res);
      }

      const found = resolve(share, candidate);

      if ("refusal" in found) return refuse(req, res, found.refusal);
      const secure = forwardedProto(req) === "https" ? "; Secure" : "";
      res.writeHead(302, {
        location: "/leglas/",
        "set-cookie": `${SHARE_COOKIE}=${found.grant.token}; Path=/; HttpOnly; SameSite=Lax${secure}`,
        "cache-control": "no-store",
      });
      res.end();

      return;
    }

    const cookie = cookieToken(req);

    if (cookie === null) return refuse(req, res);
    const found = resolve(share, cookie);

    if ("refusal" in found) return refuse(req, res, found.refusal);
    const grant = found.grant;

    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendJson(res, 403, {
        ok: false,
        error: "Viewers can look, not change what runs.",
      });
    }

    if (isDevControlRequest(req.url ?? "/")) {
      return sendJson(res, 403, { ok: false, error: "Not available to viewers." });
    }

    if (isHiddenPath(path)) {
      return sendJson(res, 403, { ok: false, error: "Not available to viewers." });
    }

    if (req.headers["sec-fetch-dest"] === "serviceworker") {
      return sendJson(res, 403, { ok: false, error: "Not available to viewers." });
    }

    const url = req.url ?? "/";

    const interfaceOwn = spellings(path).every(
      (form) => form === OWN_PREFIX || form.startsWith(`${OWN_PREFIX}/`),
    );

    if (share.reach === "listed" && !interfaceOwn && !routeAllowed(share.routes, url)) {
      const asked = canonical(url.split("?", 1)[0] ?? "/");

      if (!share.refused.includes(asked)) {
        share.refused.push(asked);

        while (share.refused.length > MAX_REFUSED) share.refused.shift();
        options.live.nudge("share");
      }

      return sendJson(res, 403, { ok: false, error: "Not shared." });
    }

    const run = (): void => {
      const held = { req, res };
      const inFlight = share.grantRequests.get(grant.id) ?? new Set();
      inFlight.add(held);
      share.grantRequests.set(grant.id, inFlight);
      let released = false;

      const release = (): void => {
        if (released) return;
        released = true;
        share.grantRequests.get(grant.id)?.delete(held);
      };

      res.once("finish", release);
      res.once("close", release);
      options.request(req, res, { publicOrigin: publicOrigin(req), grantId: grant.id });
    };

    if (interfaceOwn) return run();
    admit(share, grant, req, res, run);
  };

  const upgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    const share = active;
    const cookie = cookieToken(req);

    if (share === null || cookie === null) {
      socket.destroy();

      return;
    }

    const found = resolve(share, cookie);

    if ("refusal" in found) {
      socket.destroy();

      return;
    }

    const grant = found.grant;
    const path = (req.url ?? "/").split("?")[0] ?? "/";

    if (path !== LIVE_PATH) {
      socket.destroy();

      return;
    }

    if (throughTunnel(req)) share.runningTunnel?.settle();

    if (!options.upgrade(req, socket, head)) return;
    const held = share.grantSockets.get(grant.id) ?? new Set<Duplex>();
    held.add(socket);
    share.grantSockets.set(grant.id, held);
    grant.viewers += 1;
    options.live.nudge("share");
    let gone = false;

    const letGo = (): void => {
      if (gone) return;
      gone = true;
      share.grantSockets.get(grant.id)?.delete(socket);
      grant.viewers = Math.max(0, grant.viewers - 1);
      options.live.nudge("share");
    };

    socket.once("close", letGo);
    socket.once("end", letGo);
    socket.once("error", letGo);
  };

  const create = async (input: JsonValue | undefined): Promise<ShareResult> => {
    if (closed) return { ok: false, status: 409, error: "Leglas is shutting down." };

    if (active !== null || creating) {
      return { ok: false, status: 409, error: "Stop the current share first." };
    }

    creating = true;
    const stopsAtStart = stops;

    try {
      const previews = await options.previews();
      const parsed = manifestFrom(input, previews);

      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      const providers = await tunnels();
      const requested = isJsonRecord(input) ? input.tunnel : undefined;

      if (
        requested !== undefined &&
        requested !== "none" &&
        requested !== "cloudflared" &&
        requested !== "ngrok"
      ) {
        return { ok: false, status: 400, error: "That tunnel provider is not supported." };
      }

      if (requested !== undefined && requested !== "none" && !providers.includes(requested)) {
        return {
          ok: false,
          status: 400,
          error: `${requested} is not available on this machine.`,
        };
      }

      const provider = requested ?? providers[0] ?? "none";

      if (closed) return { ok: false, status: 409, error: "Leglas is shutting down." };

      const server = http.createServer(request);
      const sockets = new Set<Duplex>();
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      server.on("upgrade", upgrade);
      let port: number;

      try {
        port = await bind(server);
      } catch (error) {
        return {
          ok: false,
          status: 500,
          error: `Leglas could not open a listener for the share (${
            error instanceof Error ? error.message : String(error)
          }).`,
        };
      }

      if (closed) {
        // SAFETY: A share cannot outlive the server that started it.
        await new Promise<void>((resolve) => server.close(() => resolve()));

        return { ok: false, status: 409, error: "Leglas is shutting down." };
      }

      if (stops !== stopsAtStart) {
        // SAFETY: A stop during startup must close the newly bound listener.
        await new Promise<void>((resolve) => server.close(() => resolve()));

        return { ok: false, status: 409, error: "Sharing was stopped while it was starting." };
      }

      const share: ActiveShare = {
        ...parsed.manifest,
        id: randomUUID(),
        grants: new Map(),
        tombstones: [],
        port,
        startedAt: now(),
        tunnel: provider === "none" ? { status: "none" } : { status: "starting", provider },
        runningTunnel: null,
        tunnelGeneration: 0,
        server,
        sockets,
        grantSockets: new Map(),
        grantRequests: new Map(),
        launch: null,
        expiryTimer: null,
        refused: [],
        running: 0,
        waiting: new Map(),
        rota: [],
      };

      active = share;
      mintGrant(share, "");
      sweepExpiry();
      options.live.nudge("share");

      if (provider !== "none") {
        share.launch = setImmediate(() => {
          share.launch = null;

          if (active !== share) return;
          share.runningTunnel = runTunnel({
            provider,
            port,
            entryPath: `${ENTRY_PREFIX}${Array.from(share.grants.values())[0]?.token ?? ""}`,
            onState: (next) => {
              if (active !== share || JSON.stringify(share.tunnel) === JSON.stringify(next)) return;
              share.tunnel = next;
              options.live.nudge("share");
            },
          });
        });
        share.launch.unref?.();
      }

      return { ok: true, share: snapshot(share) };
    } finally {
      creating = false;
    }
  };

  const createGrant = (input: JsonValue | undefined): ShareResult => {
    const share = active;

    if (share === null) return { ok: false, status: 404, error: "Nothing is being shared." };
    const name = isJsonRecord(input) && isString(input.name) ? input.name.trim() : "";

    if (name.length > 60) {
      return { ok: false, status: 400, error: "That name is too long for a link." };
    }

    sweepExpiry();

    if (share.grants.size >= MAX_GRANTS) {
      return {
        ok: false,
        status: 409,
        error: `A share can hold ${MAX_GRANTS} links. Revoke one to make another.`,
      };
    }

    mintGrant(share, name);
    sweepExpiry();
    options.live.nudge("share");

    return { ok: true, share: snapshot(share) };
  };

  const revokeGrant = (input: JsonValue | undefined): ShareResult => {
    const share = active;

    if (share === null) return { ok: false, status: 404, error: "Nothing is being shared." };
    const id = isJsonRecord(input) && isString(input.id) ? input.id : "";
    const grant = share.grants.get(id);

    if (grant === undefined) return { ok: false, status: 404, error: "No such link." };
    endGrant(share, grant, "revoke");
    sweepExpiry();
    options.live.nudge("share");

    return { ok: true, share: snapshot(share) };
  };

  const extendGrant = (input: JsonValue | undefined): ShareResult => {
    const share = active;

    if (share === null) return { ok: false, status: 404, error: "Nothing is being shared." };
    const id = isJsonRecord(input) && isString(input.id) ? input.id : "";
    sweepExpiry();
    const grant = share.grants.get(id);

    if (grant === undefined) {
      return { ok: false, status: 404, error: "That link has ended. Make a new one." };
    }

    const at = now();
    grant.expiresAt = at + DEFAULT_TTL_MS;
    grant.expiresAtMono = nowMono() + BigInt(DEFAULT_TTL_MS) * 1_000_000n;
    sweepExpiry();
    options.live.nudge("share");

    return { ok: true, share: snapshot(share) };
  };

  const cancelLaunch = (share: ActiveShare): void => {
    if (share.launch === null) return;
    clearImmediate(share.launch);
    share.launch = null;
  };

  const replaceLinks = async (): Promise<ShareResult> => {
    const share = active;

    if (share === null || stopPromise !== null) {
      return { ok: false, status: 404, error: "Nothing is being shared." };
    }

    cancelLaunch(share);

    for (const grant of Array.from(share.grants.values())) endGrant(share, grant, "revoke");
    const provider = "provider" in share.tunnel ? share.tunnel.provider : null;
    await share.runningTunnel?.stop().catch(() => {});

    if (active !== share || stopPromise !== null) {
      return { ok: false, status: 404, error: "Nothing is being shared." };
    }

    share.runningTunnel = null;
    mintGrant(share, "");
    sweepExpiry();

    if (provider !== null) {
      share.tunnelGeneration += 1;
      const generation = share.tunnelGeneration;
      share.tunnel = { status: "starting", provider };
      share.runningTunnel = runTunnel({
        provider,
        port: share.port,
        entryPath: `${ENTRY_PREFIX}${Array.from(share.grants.values())[0]?.token ?? ""}`,
        onState: (next) => {
          if (active !== share || share.tunnelGeneration !== generation) return;

          if (JSON.stringify(share.tunnel) === JSON.stringify(next)) return;
          share.tunnel = next;
          options.live.nudge("share");
        },
      });
    }

    options.live.nudge("share");

    return { ok: true, share: snapshot(share) };
  };

  const rotate = (): Promise<ShareResult> => {
    rotatePromise ??= replaceLinks().finally(() => {
      rotatePromise = null;
    });

    return rotatePromise;
  };

  const allowRoute = (input: JsonValue | undefined): ShareResult => {
    const share = active;

    if (share === null) return { ok: false, status: 404, error: "Nothing is being shared." };
    const given = isJsonRecord(input) && isString(input.path) ? input.path.trim() : "";

    if (!given.startsWith("/")) {
      return { ok: false, status: 400, error: "A route is a path beginning with a slash." };
    }

    const subtree = isJsonRecord(input) && input.subtree === true;

    if (subtree && given.replace(/\/+$/, "") === "") {
      return { ok: false, status: 400, error: "The root is a page, not a folder." };
    }

    const asked = subtree
      ? `${given.replace(/\/+$/, "")}/`
      : given === "/"
        ? given
        : given.replace(/\/+$/, "");

    if (share.routes.length >= 400) {
      return { ok: false, status: 409, error: "That share is holding as many routes as it can." };
    }

    if (!share.routes.includes(asked)) share.routes.push(asked);
    share.refused = share.refused.filter((path) => !routeAllowed([asked], path));
    options.live.nudge("share");

    return { ok: true, share: snapshot(share) };
  };

  const update = async (
    input: JsonValue | undefined,
  ): Promise<ShareResult | { ok: false; status: 404; error: string }> => {
    const share = active;

    if (share === null) {
      return { ok: false, status: 404, error: "Nothing is being shared." };
    }

    const parsed = manifestFrom(input, await options.previews());

    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };

    if (active !== share) {
      return { ok: false, status: 404, error: "Nothing is being shared." };
    }

    share.scope = parsed.manifest.scope;
    share.titles = parsed.manifest.titles;
    share.layout = parsed.manifest.layout;
    options.live.nudge("share");
    options.live.nudge("config");

    return { ok: true, share: snapshot(share) };
  };

  const viewerConfig = async (grantId: string): Promise<ViewerConfig | null> => {
    const share = active;

    if (share === null || !share.grants.has(grantId)) return null;
    const titles = new Set(share.titles);
    const previews = (await options.previews()).filter((preview) => titles.has(preview.title));

    if (active !== share) return null;

    return {
      ...options.viewerConfig,
      project: `share:${share.id}`,
      devServer: "",
      previews: options.previewsForConfig(previews),
      errors: [],
      warnings: [],
      viewer: { scope: share.scope, layout: cloneLayout(share.layout) },
    };
  };

  const fileSlugAllowed = async (slug: string, grantId: string): Promise<boolean> => {
    const share = active;

    if (share === null || !share.grants.has(grantId)) return false;
    const titles = new Set(share.titles);
    const previews = await options.previews();

    return previews.some((preview) => {
      if (!titles.has(preview.title) || preview.file === undefined) return false;

      const rest = preview.url.startsWith(FILES_PREFIX_PATH)
        ? preview.url.slice(FILES_PREFIX_PATH.length)
        : "";

      const slash = rest.indexOf("/");

      return (slash === -1 ? rest : rest.slice(0, slash)) === slug;
    });
  };

  const stop = (): Promise<void> => {
    stops += 1;

    if (stopPromise !== null) return stopPromise;
    const share = active;

    if (share === null) return Promise.resolve();

    cancelLaunch(share);

    stopPromise = (async () => {
      await share.runningTunnel?.stop().catch(() => {});
      await closeListener(share);

      if (active === share) active = null;
      options.live.nudge("share");
    })().finally(() => {
      stopPromise = null;
    });

    return stopPromise;
  };

  const close = async (): Promise<void> => {
    closed = true;
    await stop();
  };

  return {
    tunnels,
    status,
    fileSlugAllowed,
    allowRoute,
    create,
    createGrant,
    revokeGrant,
    extendGrant,
    rotate,
    update,
    viewerConfig,
    stop,
    close,
  };
}
