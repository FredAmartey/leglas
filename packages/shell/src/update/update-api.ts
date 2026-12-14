import { postJson, readJson, refusal } from "../net/api.js";
import type { UpdateStatus } from "../types.js";

export async function readUpdate(signal?: AbortSignal): Promise<UpdateStatus> {
  const response = await fetch("/leglas/api/update", signal === undefined ? {} : { signal });

  if (!response.ok) throw await refusal(response, `the server answered ${response.status}`);

  return readJson<UpdateStatus>(response);
}

export function checkForUpdate(): Promise<UpdateStatus> {
  return postJson("/leglas/api/update/check", {}, "Leglas could not check for updates.");
}

export function skipUpdate(version: string): Promise<UpdateStatus> {
  return postJson("/leglas/api/update/skip", { version }, "Leglas could not skip that version.");
}

export function installUpdate(): Promise<UpdateStatus> {
  return postJson("/leglas/api/update/install", {}, "Leglas could not start the update.");
}
