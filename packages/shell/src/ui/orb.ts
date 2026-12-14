import type { OrbState } from "thinking-orbs";

export const ORB_MOODS = [
  "searching",
  "solving",
  "composing",
  "breathing",
  "shaping",
] as const satisfies readonly OrbState[];

export function orbMood(roll: number): OrbState {
  const index = Math.floor(roll * ORB_MOODS.length);

  return ORB_MOODS[Math.min(ORB_MOODS.length - 1, Math.max(0, index))] ?? ORB_MOODS[0];
}

export const MOOD = orbMood(Math.random());
