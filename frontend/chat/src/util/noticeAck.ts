const KEY = "continue.acknowledgedNoticeIds";
const MAX = 100;

export function acknowledgedNoticeIds(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

export function isNoticeAcknowledged(id: string | undefined): boolean {
  return !!id && acknowledgedNoticeIds().includes(id);
}

export function acknowledgeNotice(id: string | undefined): void {
  if (!id || isNoticeAcknowledged(id)) return;
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify([...acknowledgedNoticeIds(), id].slice(-MAX)),
    );
  } catch {
    // Storage unavailable: the notice still dismisses for this session.
  }
}
