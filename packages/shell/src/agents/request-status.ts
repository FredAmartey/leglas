export type RequestFailure = { code: string; message: string };

export type RequestStatus = {
  id: string;
  title: string;
  notes?: readonly string[];
  status: "queued" | "picked-up" | "running" | "failed" | "cancelled";
  mode?: "variant" | "replace";
  failure?: RequestFailure | null;
};

export type AgentWaiting = {
  attempt: number;
  max: number | null;
  status: number | null;
  reason: string | null;
};

export type AgentStatus = {
  attached: boolean;
  running: boolean;
  name: string | null;
  activity: string | null;
  startedAt: number | null;
  stopping?: boolean;
  waiting?: AgentWaiting | null;
  quietSince?: number | null;
};

export type AgentOption = {
  id: string;
  name: string;
  available: boolean;
  auth: "ok" | "signed-out" | "unknown";
  efforts: readonly AgentEffort[];
};

export function changingRequestTitles(requests: readonly RequestStatus[]): string[] {
  return [
    ...new Set(
      requests.flatMap((request) =>
        request.mode !== "variant" &&
        (request.status === "queued" ||
          request.status === "picked-up" ||
          request.status === "running")
          ? [request.title]
          : [],
      ),
    ),
  ];
}

export function notesAwaitingChange(requests: readonly RequestStatus[]): Set<string> {
  return new Set(
    requests
      .filter(
        (request) =>
          request.status === "queued" ||
          request.status === "picked-up" ||
          request.status === "running",
      )
      .flatMap((request) => request.notes ?? []),
  );
}

export function workingRequestTitles(requests: readonly RequestStatus[]): Set<string> {
  return new Set(
    requests.flatMap((request) =>
      request.status === "picked-up" || request.status === "running" ? [request.title] : [],
    ),
  );
}

export type AgentEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type ComposerAgent =
  { kind: "chosen"; id: string; name: string } | { kind: "choose" } | { kind: "none" };

export function composerAgent(
  choice: string | null,
  available: readonly AgentOption[],
  customRun: string | null = null,
): ComposerAgent {
  if (choice === "custom") {
    const word = customRun?.trim().split(/\s+/)[0] ?? "";
    const name = word === "" ? "Custom" : (word.split("/").pop() ?? "Custom");

    return { kind: "chosen", id: "custom", name };
  }

  const selected = choice === null ? undefined : available.find((option) => option.id === choice);

  if (selected?.available) return { kind: "chosen", id: selected.id, name: selected.name };

  if (!available.some((option) => option.available)) return { kind: "none" };

  return { kind: "choose" };
}

export type RequestCard =
  | {
      kind: "running";
      id: string | null;
      name: string;
      activity: string | null;
      startedAt: number | null;
      title: string | null;
      stopping: boolean;
      waiting: AgentWaiting | null;
      quietSince: number | null;
    }
  | { kind: "queued"; count: number; attended: boolean }
  | { kind: "picked-up" }
  | { kind: "failed"; id: string; title: string; reason: string | null }
  | { kind: "stopped"; id: string; title: string };

export function waitingLabel(waiting: AgentWaiting): string {
  const of =
    waiting.max === null
      ? `retry ${waiting.attempt}`
      : `retry ${waiting.attempt} of ${waiting.max}`;

  const status = waiting.status;
  const reason = waiting.reason ?? "";

  if (status === 429 || reason.includes("rate")) return `provider is rate limiting · ${of}`;

  if (status === 401 || status === 403 || reason.includes("auth"))
    return `provider refused the login · ${of}`;

  if (status === 529 || status === 503 || reason.includes("overload"))
    return `provider is overloaded · ${of}`;

  return `provider returned an error · ${of}`;
}

export function cardHeadline(card: RequestCard): string {
  return card.kind === "running"
    ? card.stopping
      ? `Stopping ${card.name}`
      : `${card.name} is on it`
    : card.kind === "queued"
      ? card.count === 1
        ? "Change queued"
        : `${card.count} changes queued`
      : card.kind === "picked-up"
        ? "Your agent is on it"
        : card.kind === "stopped"
          ? "You stopped that change"
          : "That change failed";
}

export function cardDetail(card: RequestCard, now: number | null = null): string | null {
  return card.kind === "running"
    ? card.stopping
      ? "waiting for it to exit"
      : card.waiting !== null
        ? waitingLabel(card.waiting)
        : card.quietSince !== null && now !== null
          ? `no output for ${formatElapsed(now - card.quietSince)}`
          : (card.activity ?? card.title)
    : card.kind === "queued"
      ? card.attended
        ? "your agent picks it up next"
        : "pick who runs your changes"
      : card.kind === "failed"
        ? (card.reason ?? card.title)
        : card.kind === "stopped"
          ? card.title
          : null;
}

export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));

  if (seconds < 60) return `${seconds}s`;

  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function requestCard(
  requests: readonly RequestStatus[],
  agent: AgentStatus,
  attended: boolean,
): RequestCard | null {
  const running = requests.find((request) => request.status === "running");

  if (agent.running || running !== undefined) {
    return {
      kind: "running",
      id: running?.id ?? null,
      name: agent.name ?? "Your agent",
      activity: agent.activity,
      startedAt: agent.startedAt,
      title: running?.title ?? null,
      stopping: agent.stopping === true,
      waiting: agent.stopping === true ? null : (agent.waiting ?? null),
      quietSince: agent.stopping === true ? null : (agent.quietSince ?? null),
    };
  }

  const queued = requests.filter((request) => request.status === "queued").length;

  if (queued > 0) return { kind: "queued", count: queued, attended };

  if (requests.some((request) => request.status === "picked-up")) return { kind: "picked-up" };

  const ended = requests.findLast(
    (request) => request.status === "failed" || request.status === "cancelled",
  );

  if (ended === undefined) return null;

  if (ended.status === "cancelled") return { kind: "stopped", id: ended.id, title: ended.title };

  return {
    kind: "failed",
    id: ended.id,
    title: ended.title,
    reason: ended.failure?.message ?? null,
  };
}
