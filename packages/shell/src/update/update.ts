import type { UpdateStatus } from "../types.js";

export const RESTART_WAIT_MS = 90_000;

export const INSTALL_WAIT_MS = 6 * 60_000;

export const CHANGELOG_URL = "https://leglas.vercel.app/changelog/";

export const UPDATED_KEY = "leglas:updated";

export type Wait =
  | { status: "none" }
  | { status: "waiting"; version: string; since: number; until: number }
  | { status: "wrong"; version: string; got: string }
  | { status: "lost"; version: string };

export type UpdateView = {
  heading: string;
  title: string | null;
  detail: string | null;
  meta: string | null;
  note: string | null;
  link: { label: string; url: string } | null;
  spinner: boolean;
  warning: boolean;
  primary: { label: string; action: "check" | "install"; disabled: boolean } | null;
  skip: boolean;
};

export function hasNews(status: UpdateStatus | null): boolean {
  return (
    status !== null &&
    status.available &&
    status.latest !== null &&
    status.latest.version !== status.skipped
  );
}

export function chipLabel(status: UpdateStatus | null): string {
  if (status === null) return "Leglas";

  return hasNews(status) && status.latest !== null
    ? `${status.latest.version} is out`
    : `Leglas ${status.version}`;
}

export function ago(iso: string, now: number): string {
  const elapsed = now - Date.parse(iso);

  if (!Number.isFinite(elapsed) || elapsed < 60_000) return "just now";
  const minutes = Math.floor(elapsed / 60_000);

  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);

  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);

  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function pinnedCommand(command: string, version: string): string {
  return command.replace("@latest", `@${version}`);
}

export function runnerName(manager: UpdateStatus["install"]["manager"]): string {
  switch (manager) {
    case "pnpm":
      return "pnpm dlx";
    case "bun":
      return "bunx";
    case "yarn":
      return "yarn dlx";
    default:
      return "npx";
  }
}

export function startAgain(status: UpdateStatus | null): string {
  if (status === null) return "npx leglas";

  switch (status.install.kind) {
    case "npx":
      return `${runnerName(status.install.manager)} leglas`;
    case "project":
      return `${status.install.manager === "npm" ? "npx" : `${status.install.manager} exec`} leglas`;
    default:
      return "leglas";
  }
}

function restarting(version: string): Partial<UpdateView> {
  return {
    heading: "Restarting Leglas",
    detail: `This page reloads once ${version} answers.`,
    spinner: true,
  };
}

function updateNote(status: UpdateStatus, version: string): string | null {
  const { install } = status;

  if (install.kind === "source") return "You run Leglas from a checkout, so pull to update.";

  if (status.busy) return "Wait for the running change to finish, then update.";

  if (install.kind === "npx") {
    return `Restarts Leglas with ${version} through ${runnerName(install.manager)}. Your rail stays as it is.`;
  }

  if (install.command === null) return null;
  const where = install.kind === "project" ? " in this project" : "";

  return `Runs ${pinnedCommand(install.command, version)}${where}, then restarts Leglas. Your rail stays as it is.`;
}

export function updateView(
  status: UpdateStatus | null,
  wait: Wait,
  checking: boolean,
  now: number,
): UpdateView {
  const quiet: UpdateView = {
    heading: "Leglas",
    title: null,
    detail: null,
    meta: null,
    note: null,
    link: null,
    spinner: false,
    warning: false,
    primary: null,
    skip: false,
  };

  if (wait.status === "waiting") return { ...quiet, ...restarting(wait.version) };

  if (wait.status === "wrong") {
    return {
      ...quiet,
      heading: "Something else answered",
      detail: `Leglas ${wait.got} is on this port now, not the ${wait.version} that was installed.`,
      note: `Start it again from your terminal: ${startAgain(status)}`,
      warning: true,
    };
  }

  if (wait.status === "lost") {
    return {
      ...quiet,
      heading: "Leglas did not come back",
      detail: `${wait.version} was installed, but nothing answered here.`,
      note: `Look in the terminal: it may have started on another port. Otherwise start it again there with ${startAgain(status)}.`,
      warning: true,
    };
  }

  if (status === null) return { ...quiet, detail: "Reading…", spinner: true };

  const { phase } = status;

  if (phase.status === "installing") {
    return {
      ...quiet,
      heading: `Updating to ${phase.version}`,
      detail: `Installing with ${status.install.manager}…`,
      spinner: true,
    };
  }

  if (phase.status === "waiting") {
    return {
      ...quiet,
      heading: `Updating to ${phase.version}`,
      detail: "Installed. Waiting for the running change to finish, then restarting.",
      spinner: true,
    };
  }

  if (phase.status === "restarting") return { ...quiet, ...restarting(phase.version) };

  if (phase.status === "failed") {
    return {
      ...quiet,
      heading: `Could not update to ${phase.version}`,
      detail: phase.reason,
      note:
        status.install.command === null
          ? null
          : `Or run ${pinnedCommand(status.install.command, phase.version)} yourself.`,
      warning: true,
      primary: { label: "Try again", action: "install", disabled: status.busy },
    };
  }

  const busy = checking || phase.status === "checking";

  if (status.available && status.latest !== null) {
    const { latest } = status;
    const skipped = latest.version === status.skipped;
    const canInstall = status.install.kind !== "source";

    return {
      ...quiet,
      heading: `${latest.version} is out`,
      title: latest.title,
      detail: skipped ? "Skipped. Nothing will nag until the next release." : null,
      meta: `You have ${status.version}`,
      note: updateNote(status, latest.version),
      link: { label: "What's new", url: latest.url },
      primary: canInstall
        ? { label: skipped ? "Update anyway" : "Update", action: "install", disabled: status.busy }
        : null,
      skip: !skipped,
    };
  }

  const when = status.checkedAt === null ? null : ago(status.checkedAt, now);
  const checked = when === null ? null : `Checked ${when}`;

  if (busy) {
    return {
      ...quiet,
      heading: status.version,
      detail: "Asking npm…",
      meta: checked,
      link: { label: "Changelog", url: CHANGELOG_URL },
      spinner: true,
      primary: { label: "Check again", action: "check", disabled: true },
    };
  }

  if (status.checkError !== null) {
    return {
      ...quiet,
      heading: status.version,
      detail: status.checkError,
      meta: when === null ? null : `Last answer ${when}`,
      link: { label: "Changelog", url: CHANGELOG_URL },
      warning: true,
      primary: { label: "Try again", action: "check", disabled: false },
    };
  }

  if (status.latest === null) {
    return {
      ...quiet,
      heading: status.version,
      detail: "Not checked yet.",
      link: { label: "Changelog", url: CHANGELOG_URL },
      primary: { label: "Check for updates", action: "check", disabled: false },
    };
  }

  return {
    ...quiet,
    heading: status.version,
    detail: "This is the latest version.",
    meta: checked,
    link: { label: "Changelog", url: CHANGELOG_URL },
    primary: { label: "Check again", action: "check", disabled: false },
  };
}
