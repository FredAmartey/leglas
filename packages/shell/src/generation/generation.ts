export type SlotState = "building" | "checking" | "ready" | "failed" | "stopped";

export type PreviewPart = {
  parent: number;
  tag: string;
  text?: string;
  css?: string;
  className?: string;
  id?: string;
  image?: string;
};

export type GenerationSlot = {
  writing?: PreviewPart[];
  draft?: boolean;
  key: string;
  title: string;
  idea: string;
  file: string;
  state: SlotState;
  startedAt: number | null;
  endedAt: number | null;
  failure: { code: string; message: string } | null;
  fixed: boolean;
  activity: string | null;
};

export type GenerationJob = {
  id: string;
  surface: string;
  brief: string;
  count: number;
  state: "planning" | "building" | "done" | "failed" | "stopped";
  startedAt: number;
  plannedAt: number | null;
  endedAt: number | null;
  error: string | null;
  slots: GenerationSlot[];
  basedOn: string | null;
  agent: GenerationAgent;
};

export type GenerationAgent = "claude" | "codex";

export function agentName(agent: GenerationAgent): string {
  return agent === "codex" ? "Codex" : "Claude";
}

export type SlotView = { job: GenerationJob; slot: GenerationSlot };

export const MAX_DIRECTIONS = 6;

export function surfaceOf(url: string): string | null {
  let search: URLSearchParams;

  try {
    search = new URL(url, "http://leglas.invalid").searchParams;
  } catch {
    return null;
  }

  for (const name of search.keys()) {
    if (name.startsWith("v-") && name.length > 2) return name.slice(2);
  }

  return null;
}

export function slotsByTitle(jobs: readonly GenerationJob[]): Map<string, SlotView> {
  const views = new Map<string, SlotView>();

  for (const job of jobs) {
    for (const slot of job.slots) views.set(slot.title, { job, slot });
  }

  return views;
}

export function isSlotOf(url: string, view: SlotView): boolean {
  try {
    return (
      new URL(url, "http://leglas.invalid").searchParams.get(`v-${view.job.surface}`) ===
      view.slot.key
    );
  } catch {
    return false;
  }
}

const RESTART_GAP_MS = 2000;

export function runStartedAt(job: GenerationJob): number {
  let latest = job.startedAt;

  for (const slot of job.slots) {
    if (slot.startedAt === null) continue;

    if (job.plannedAt === null || slot.startedAt - job.plannedAt > RESTART_GAP_MS) {
      latest = Math.max(latest, slot.startedAt);
    }
  }

  return latest;
}

export function lastEnded(jobs: readonly GenerationJob[]): GenerationJob | null {
  let last: GenerationJob | null = null;

  for (const job of jobs) {
    if (job.endedAt !== null && (last === null || job.endedAt > (last.endedAt ?? 0))) last = job;
  }

  return last;
}

export function endingOf(job: GenerationJob): string {
  return `${job.id}@${job.endedAt ?? ""}`;
}

export function surfacesOf(urls: readonly string[]): string[] {
  const found = new Set<string>();

  for (const url of urls) {
    const surface = surfaceOf(url);

    if (surface !== null) found.add(surface);
  }

  return [...found];
}

export function isRunning(job: GenerationJob): boolean {
  return job.state === "planning" || job.state === "building";
}

function directions(count: number, job: GenerationJob): string {
  return job.basedOn === null
    ? `${count} ${job.surface} ${count === 1 ? "direction" : "directions"}`
    : `${count} ${count === 1 ? "variation" : "variations"} of ${job.basedOn}`;
}

function names(slots: readonly GenerationSlot[]): string {
  const titles = slots.map((slot) => slot.title);

  if (titles.length <= 1) return titles.join("");

  return `${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}`;
}

export type GenerationCard = {
  tone: "working" | "done" | "failed" | "stopped";
  text: string;
};

export function cardFor(job: GenerationJob): GenerationCard {
  const ready = job.slots.filter((slot) => slot.state === "ready");
  const failed = job.slots.filter((slot) => slot.state === "failed");
  const stopped = job.slots.filter((slot) => slot.state === "stopped");

  if (job.state === "planning") {
    return { tone: "working", text: `Planning ${directions(job.count, job)}…` };
  }

  if (job.state === "building") {
    return { tone: "working", text: `Building ${directions(job.slots.length, job)}` };
  }

  if (job.state === "failed") {
    return { tone: "failed", text: job.error ?? "Leglas could not plan the directions." };
  }

  if (job.slots.length === 0 || stopped.length === job.slots.length) {
    return {
      tone: "stopped",
      text:
        job.basedOn === null
          ? `Stopped the ${job.surface} directions`
          : `Stopped the variations of ${job.basedOn}`,
    };
  }

  if (ready.length === job.slots.length) {
    const seconds =
      job.endedAt === null || runStartedAt(job) !== job.startedAt
        ? null
        : Math.max(1, Math.round((job.endedAt - job.startedAt) / 1000));

    return {
      tone: "done",
      text: `${directions(ready.length, job)} ready${seconds === null ? "" : ` in ${seconds} s`}`,
    };
  }

  const parts =
    ready.length > 0
      ? [`${ready.length} of ${job.slots.length} ready`]
      : job.slots.length > 1
        ? [`None of the ${job.slots.length} were built`]
        : [];

  if (failed.length > 0) parts.push(`${names(failed)} failed`);

  if (stopped.length > 0) parts.push(`${names(stopped)} stopped`);

  return { tone: failed.length > 0 ? "failed" : "stopped", text: parts.join(". ") };
}

export function buildLabel(count: number, agent: string): string {
  return `Build ${count} with ${agent}`;
}
