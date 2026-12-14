import { isJsonRecord, isString, type JsonValue } from "../json.js";

export type FrameRefusal = {
  header: "x-frame-options" | "content-security-policy";
  value: string;
};

function isRefusal(value: JsonValue | undefined): value is FrameRefusal {
  return (
    isJsonRecord(value) &&
    (value.header === "x-frame-options" || value.header === "content-security-policy") &&
    isString(value.value)
  );
}

export async function frameRefusal(title: string): Promise<FrameRefusal | null> {
  try {
    const response = await fetch(`/leglas/api/previews/framing?title=${encodeURIComponent(title)}`);

    if (!response.ok) return null;
    const payload: JsonValue = await response.json();

    return isJsonRecord(payload) && payload.framable === false && isRefusal(payload.refusal)
      ? { header: payload.refusal.header, value: payload.refusal.value }
      : null;
  } catch {
    return null;
  }
}

export type Quoted = { lead: string; quote: string; tail: string };

export type RefusalWords = { headline: string; reason: Quoted; hint: Quoted };

function hostOf(src: string): string {
  try {
    return new URL(src).host;
  } catch {
    return src;
  }
}

function because(refusal: FrameRefusal): Quoted {
  if (refusal.header === "content-security-policy") {
    return {
      lead: "Its Content-Security-Policy says ",
      quote: refusal.value,
      tail: ", and Leglas is not on that list.",
    };
  }

  const value = refusal.value.trim();
  const quote = `X-Frame-Options: ${value}`;

  switch (value.toLowerCase()) {
    case "deny":
      return {
        lead: "It sends ",
        quote,
        tail: ", which tells every browser not to show it in a frame.",
      };
    case "sameorigin":
      return { lead: "It sends ", quote, tail: ", which lets only its own pages frame it." };
    default:
      return { lead: "It sends ", quote, tail: ", which browsers read as a refusal." };
  }
}

export function refusalWords(refusal: FrameRefusal, src: string, embedder: string): RefusalWords {
  return {
    headline: `${hostOf(src)} won’t open inside another page`,
    reason: because(refusal),
    hint: {
      lead: "If the site is yours, a Content-Security-Policy of ",
      quote: `frame-ancestors ${embedder}`,
      tail: " lets it show here.",
    },
  };
}
