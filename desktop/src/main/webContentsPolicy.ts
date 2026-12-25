import { fileURLToPath } from "node:url";

interface Frame {
  url: string;
}

export function isTrustedSender(
  event: { sender: unknown; senderFrame: Frame | null },
  contents: { mainFrame: Frame },
  page: string,
): boolean {
  if (
    event.sender !== contents ||
    !event.senderFrame ||
    event.senderFrame !== contents.mainFrame
  ) {
    return false;
  }
  try {
    return fileURLToPath(event.senderFrame.url) === page;
  } catch {
    return false;
  }
}

export function isExternalUrl(url: string): boolean {
  return (
    URL.canParse(url) &&
    ["http:", "https:", "mailto:"].includes(new URL(url).protocol)
  );
}

export function isAllowedPermission(permission: string): boolean {
  return (
    permission === "clipboard-sanitized-write" ||
    permission === "clipboard-read"
  );
}
