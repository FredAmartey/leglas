import type { Preview } from "../types.js";

export function needsDevServer(preview: Preview): boolean {
  return preview.file === undefined && preview.branch === undefined && preview.url.startsWith("/");
}

export type HealthState = {
  reachable: boolean;
  wasDown: boolean;
};

export const INITIAL_HEALTH: HealthState = { reachable: true, wasDown: false };

export function nextHealthState(current: HealthState, reachable: boolean): HealthState {
  if (!reachable) {
    return !current.reachable && current.wasDown ? current : { reachable: false, wasDown: true };
  }

  return current.reachable ? current : { reachable: true, wasDown: current.wasDown };
}
