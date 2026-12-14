import { readJson, refusal } from "../net/api.js";
import type { GenerationJob } from "./generation.js";

export async function readGenerations(signal?: AbortSignal): Promise<GenerationJob[]> {
  const response = await fetch("/leglas/api/generate", signal === undefined ? {} : { signal });

  if (!response.ok) throw new Error(`the server answered ${response.status}`);

  return (await readJson<{ jobs: GenerationJob[] }>(response)).jobs;
}

async function post(
  path: string,
  body: Record<string, string | number | boolean>,
  fallback: string,
) {
  const response = await fetch(`/leglas/api/generate${path}`, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "POST",
  });

  if (!response.ok) throw await refusal(response, fallback);

  return response;
}

export async function startGeneration({
  basedOn,
  ...body
}: {
  surface: string;
  brief: string;
  count: number;
  basedOn: string | null;
}): Promise<GenerationJob> {
  const request = { ...body, progressive: true };

  const response = await post(
    "",
    basedOn === null ? request : { ...request, basedOn },
    "Leglas could not start building the directions.",
  );

  return (await readJson<{ job: GenerationJob }>(response)).job;
}

export async function stopGeneration(id: string, slot?: string): Promise<void> {
  await post("/stop", slot === undefined ? { id } : { id, slot }, "Leglas could not stop it.");
}

export async function retryDirection(id: string, slot: string): Promise<void> {
  await post("/retry", { id, slot }, "Leglas could not build it again.");
}

export async function replaceDirection(id: string, slot: string): Promise<void> {
  await post("/replace", { id, slot }, "Leglas could not ask for a new idea.");
}
