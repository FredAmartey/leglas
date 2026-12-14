/**
 * Whether a page lets the interface frame it. A site that forbids framing gets
 * the browser's own "refused to connect" page, a normal load event and nothing
 * the cross-origin shell can read. The server asks the page and applies the
 * HTML standard's rules to the two headers browsers act on, so the pane can say
 * what happened.
 *
 * Reads an anonymous request: a site that frames differently when signed in is
 * judged as it treats a stranger.
 * @public
 */

export type FrameRefusal = {
  header: "x-frame-options" | "content-security-policy";
  /** The header's own words, as the site sent them. */
  value: string;
};

/** Framable, refused with the header that refused it, or unknown when the page did not answer. @public */
export type Framing =
  { framable: true } | { framable: false; refusal: FrameRefusal } | { framable: null };

/** Long enough for a slow site to answer, short enough that a pane never waits on it for long. @public */
export const FRAMING_TIMEOUT_MS = 4000;

type HeaderReader = { get(name: string): string | null };

const FRAME_ANCESTORS = "frame-ancestors";

const QUOTE_CAP = 160;

function quote(value: string): string {
  return value.length <= QUOTE_CAP ? value : `${value.slice(0, QUOTE_CAP - 1)}…`;
}

function defaultPort(protocol: string): string {
  return protocol === "https:" || protocol === "wss:" ? "443" : "80";
}

function portOf(url: URL): string {
  return url.port === "" ? defaultPort(url.protocol) : url.port;
}

function schemeAdmits(scheme: string, url: URL): boolean {
  return url.protocol === scheme || (scheme === "http:" && url.protocol === "https:");
}

const HOST_SOURCE =
  /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|\*\.[^:/]+|\[[0-9a-f:.]+\]|[^:/*[\]]+)(?::(\*|\d+))?(\/.*)?$/i;

function sourceAdmits(source: string, embedder: URL, target: URL): boolean {
  const lower = source.toLowerCase();

  if (lower === "'self'") return embedder.origin === target.origin;

  if (lower === "*") return embedder.protocol === "http:" || embedder.protocol === "https:";

  if (/^[a-z][a-z0-9+.-]*:$/.test(lower)) return schemeAdmits(lower, embedder);

  if (lower.startsWith("'")) return false;

  const match = HOST_SOURCE.exec(lower);

  if (match === null) return false;
  const [, scheme, host = "", port, path] = match;

  const schemeOk =
    scheme === undefined
      ? schemeAdmits(target.protocol, embedder)
      : schemeAdmits(`${scheme}:`, embedder);

  const hostname = embedder.hostname.toLowerCase();

  const hostOk =
    host === "*"
      ? true
      : host.startsWith("*.")
        ? hostname.endsWith(host.slice(1))
        : hostname === host;

  const portOk =
    port === "*"
      ? true
      : port === undefined
        ? portOf(embedder) === defaultPort(embedder.protocol)
        : portOf(embedder) === port;

  const pathOk =
    path === undefined || path === "/"
      ? true
      : path.endsWith("/")
        ? embedder.pathname.startsWith(path)
        : embedder.pathname === path;

  return schemeOk && hostOk && portOk && pathOk;
}

function listAdmits(list: string, embedder: URL, target: URL): boolean {
  const sources = list.split(/\s+/).filter((source) => source !== "");

  return sources.some((source) => sourceAdmits(source, embedder, target));
}

function ancestorLists(csp: string | null): string[] {
  if (csp === null) return [];
  const lists: string[] = [];

  for (const policy of csp.split(",")) {
    for (const directive of policy.split(";")) {
      const trimmed = directive.trim();
      const name = trimmed.split(/\s+/, 1)[0]?.toLowerCase();

      if (name === FRAME_ANCESTORS) lists.push(trimmed.slice(FRAME_ANCESTORS.length).trim());
    }
  }

  return lists;
}

/**
 * What a browser would decide about framing a page with these headers inside
 * `embedder`. Per the HTML standard: an enforced frame-ancestors directive
 * decides alone and X-Frame-Options is ignored; otherwise DENY refuses,
 * SAMEORIGIN refuses other origins, conflicting values refuse, and anything
 * else (ALLOW-FROM included) is ignored.
 * @public
 */
export function framingFor(headers: HeaderReader, target: string, embedder: string): Framing {
  const targetUrl = new URL(target);
  const embedderUrl = new URL(embedder);
  const lists = ancestorLists(headers.get("content-security-policy"));

  if (lists.length > 0) {
    const refusing = lists.find((list) => !listAdmits(list, embedderUrl, targetUrl));

    return refusing === undefined
      ? { framable: true }
      : {
          framable: false,
          refusal: {
            header: "content-security-policy",
            value: quote(`${FRAME_ANCESTORS} ${refusing}`.trim()),
          },
        };
  }

  const raw = headers.get("x-frame-options");

  if (raw === null) return { framable: true };

  const values = new Set(
    raw.split(",").flatMap((value) => {
      const normal = value.trim().toLowerCase();

      return normal === "" ? [] : [normal];
    }),
  );

  const refused = {
    framable: false,
    refusal: { header: "x-frame-options", value: quote(raw.trim()) },
  } as const;

  if (values.size > 1) {
    return values.has("deny") || values.has("sameorigin") || values.has("allowall")
      ? refused
      : { framable: true };
  }

  if (values.has("deny")) return refused;

  if (values.has("sameorigin")) {
    return embedderUrl.origin === targetUrl.origin ? { framable: true } : refused;
  }

  return { framable: true };
}

/**
 * Asks the page and reads the answer as the browser will. Follows redirects,
 * since the frame does. No answer in time is unknown, never refused.
 * @public
 */
export async function checkFraming(
  target: string,
  embedder: string,
  fetcher: typeof fetch = fetch,
): Promise<Framing> {
  try {
    const response = await fetcher(target, {
      headers: { accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(FRAMING_TIMEOUT_MS),
    });

    void response.body?.cancel().catch(() => {});

    return framingFor(response.headers, response.url === "" ? target : response.url, embedder);
  } catch {
    return { framable: null };
  }
}
