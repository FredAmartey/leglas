import { isJsonRecord, isString, type JsonValue } from "../json.js";

export async function refusal(response: Response, fallback: string): Promise<Error> {
  const payload: JsonValue = await response.json().catch(() => null);
  const message = isJsonRecord(payload) ? payload.error : null;

  return new Error(isString(message) ? message : fallback);
}

export function readJson<T>(response: Response): Promise<T> {
  // SAFETY: the server answering `/leglas/api` shipped with this shell, and `T`
  return response.json() as Promise<T>;
}

export async function postJson<T>(path: string, body: JsonValue, fallback: string): Promise<T> {
  const response = await fetch(path, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "POST",
  });

  if (!response.ok) throw await refusal(response, fallback);

  return readJson<T>(response);
}
