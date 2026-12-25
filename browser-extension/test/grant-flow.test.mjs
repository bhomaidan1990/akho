import assert from "node:assert/strict";
import test from "node:test";

import {
  createPendingOriginGrant,
  isOriginGrantResultForPending,
  isPendingOriginGrant,
  matchesPendingOriginGrant,
  PENDING_ORIGIN_GRANT_TTL_MS,
} from "../src/grantFlow.js";

const REQUEST_ID = "7e0c3f49-16b2-44c9-85c1-a6d64d76f170";

test("pending origin grants bind an exact tab, origin, and document lifetime", () => {
  const pending = createPendingOriginGrant({
    tabId: 7,
    origin: "https://example.test:8443",
    documentTimeOrigin: 1235,
    createdAt: 10_000,
    requestId: REQUEST_ID,
  });

  assert.equal(pending.expiresAt, 10_000 + PENDING_ORIGIN_GRANT_TTL_MS);
  assert.equal(isPendingOriginGrant(pending, 10_001), true);
  assert.equal(
    matchesPendingOriginGrant(
      pending,
      {
        tabId: 7,
        origin: "https://example.test:8443",
        documentTimeOrigin: 1235,
      },
      10_001,
    ),
    true,
  );
  assert.equal(
    matchesPendingOriginGrant(
      pending,
      {
        tabId: 7,
        origin: "https://example.test:8443",
        documentTimeOrigin: 5678.9,
      },
      10_001,
    ),
    false,
  );
});

test("pending origin grants expire and reject changed tabs or origins", () => {
  const pending = createPendingOriginGrant({
    tabId: 1,
    origin: "http://127.0.0.1:8123",
    documentTimeOrigin: 100,
    createdAt: 20_000,
    requestId: REQUEST_ID,
  });

  assert.equal(isPendingOriginGrant(pending, pending.expiresAt), false);
  assert.equal(
    matchesPendingOriginGrant(
      pending,
      { tabId: 2, origin: pending.origin, documentTimeOrigin: 100 },
      20_001,
    ),
    false,
  );
  assert.equal(
    matchesPendingOriginGrant(
      pending,
      { tabId: 1, origin: "http://127.0.0.1:8124", documentTimeOrigin: 100 },
      20_001,
    ),
    false,
  );
});

test("pending origin grants reject non-origin URLs and malformed records", () => {
  assert.throws(
    () =>
      createPendingOriginGrant({
        tabId: 1,
        origin: "https://example.test/path?secret=1",
        documentTimeOrigin: 100,
        createdAt: 20_000,
        requestId: REQUEST_ID,
      }),
    /invalid/,
  );
  const pending = createPendingOriginGrant({
    tabId: 1,
    origin: "https://example.test",
    documentTimeOrigin: 100,
    createdAt: 20_000,
    requestId: REQUEST_ID,
  });
  assert.equal(
    isPendingOriginGrant({ ...pending, pageText: "must not persist" }, 20_001),
    false,
  );
});

test("Desktop grant responses are correlated to the pending origin request", () => {
  const pending = createPendingOriginGrant({
    tabId: 1,
    origin: "https://example.test",
    documentTimeOrigin: 100,
    createdAt: 20_000,
    requestId: REQUEST_ID,
  });

  assert.equal(
    isOriginGrantResultForPending(pending, {
      origin: "https://example.test:443",
      requestId: pending.requestId,
      createdAt: pending.createdAt,
      approved: true,
    }),
    true,
  );
  assert.equal(
    isOriginGrantResultForPending(pending, {
      origin: "https://example.test:443",
      requestId: pending.requestId,
      createdAt: pending.createdAt + 1,
      approved: true,
    }),
    false,
  );
});

test("pending origin grants reject fractional document time origins", () => {
  assert.throws(
    () =>
      createPendingOriginGrant({
        tabId: 1,
        origin: "https://example.test",
        documentTimeOrigin: 1234.5,
        createdAt: 20_000,
        requestId: REQUEST_ID,
      }),
    /invalid/,
  );
});
