// Persist only tab/document metadata needed to resume the same user-initiated grant.
export const PENDING_ORIGIN_GRANT_KEY = "pendingBrowserOriginGrant";
export const PENDING_ORIGIN_GRANT_TTL_MS = 60_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isHttpOrigin(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.origin === value
    );
  } catch {
    return false;
  }
}

export function canonicalOrigin(origin) {
  const url = new URL(origin);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${url.hostname}:${port}`;
}

export function createPendingOriginGrant({
  tabId,
  origin,
  documentTimeOrigin,
  createdAt = Date.now(),
  requestId = crypto.randomUUID(),
}) {
  if (
    !Number.isSafeInteger(tabId) ||
    tabId < 0 ||
    !isHttpOrigin(origin) ||
    !Number.isSafeInteger(documentTimeOrigin) ||
    documentTimeOrigin <= 0 ||
    !Number.isSafeInteger(createdAt) ||
    createdAt <= 0 ||
    !UUID_RE.test(requestId)
  ) {
    throw new Error("Pending browser origin grant is invalid");
  }
  return {
    version: 1,
    requestId,
    tabId,
    origin,
    documentTimeOrigin,
    createdAt,
    expiresAt: createdAt + PENDING_ORIGIN_GRANT_TTL_MS,
  };
}

export function isPendingOriginGrant(value, now = Date.now()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.some(
      (key) =>
        ![
          "version",
          "requestId",
          "tabId",
          "origin",
          "documentTimeOrigin",
          "createdAt",
          "expiresAt",
          "requestSentAt",
        ].includes(key),
    )
  ) {
    return false;
  }
  return (
    value.version === 1 &&
    typeof value.requestId === "string" &&
    UUID_RE.test(value.requestId) &&
    Number.isSafeInteger(value.tabId) &&
    value.tabId >= 0 &&
    isHttpOrigin(value.origin) &&
    Number.isSafeInteger(value.documentTimeOrigin) &&
    value.documentTimeOrigin > 0 &&
    Number.isSafeInteger(value.createdAt) &&
    value.createdAt > 0 &&
    Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt === value.createdAt + PENDING_ORIGIN_GRANT_TTL_MS &&
    now >= value.createdAt &&
    now < value.expiresAt &&
    (value.requestSentAt === undefined ||
      (Number.isSafeInteger(value.requestSentAt) &&
        value.requestSentAt >= value.createdAt &&
        value.requestSentAt < value.expiresAt))
  );
}

export function matchesPendingOriginGrant(pending, document, now = Date.now()) {
  return (
    isPendingOriginGrant(pending, now) &&
    document?.tabId === pending.tabId &&
    document?.origin === pending.origin &&
    document?.documentTimeOrigin === pending.documentTimeOrigin
  );
}

export function isOriginGrantResultForPending(pending, result) {
  return (
    pending &&
    result &&
    result.origin === canonicalOrigin(pending.origin) &&
    result.requestId === pending.requestId &&
    result.createdAt === pending.createdAt &&
    typeof result.approved === "boolean"
  );
}
