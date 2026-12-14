export type ToastTone = "danger" | "info" | "success";

export type Toast = {
  action?: { label: string; run: () => void } | undefined;
  detail?: string | undefined;
  note?: string | undefined;
  id: number;
  kind: string;
  message: string;
  tone: ToastTone;
  ttl: number | null;
};

export const TOAST_LIMIT = 3;

export const TOAST_TTL = { action: 6000, plain: 2600 } as const;

export function pushToast(
  toasts: readonly Toast[],
  toast: Toast,
  limit: number = TOAST_LIMIT,
): Toast[] {
  const kept = toasts.filter((entry) => entry.kind !== toast.kind);

  return [...kept, toast].slice(-limit);
}

export function dismissToast(toasts: readonly Toast[], id: number): Toast[] {
  return toasts.filter((toast) => toast.id !== id);
}
