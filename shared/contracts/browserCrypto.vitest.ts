import { describe, expect, it } from "vitest";

import {
  BROWSER_CAPABILITIES,
  BROWSER_CAPABILITY_VERSION,
  browserCapabilitySetHash,
  decryptBrowserFrame,
  deriveSharedSecret,
  encodeCanonicalTranscript,
  deriveTrafficKeys,
  encryptBrowserFrame,
  generateEphemeralKeyPair,
  generateSigningIdentity,
  importSigningPublicKey,
  publicKeyFingerprint,
  sha256,
  shortAuthenticationString,
  signTranscript,
  verifyTranscript,
} from "./browserCrypto";

describe("browser pairing/session crypto", () => {
  it("signs canonical transcripts and rejects altered transcripts", async () => {
    const identity = await generateSigningIdentity();
    const publicKey = await importSigningPublicKey(identity.publicKeySpki);
    const transcript = {
      protocolVersion: 1,
      role: "extension",
      installationId: "installation-1",
      pairingId: "pairing-1",
      nonce: "nonce-1",
    };
    const signature = await signTranscript(identity.privateKey, transcript);

    expect(await verifyTranscript(publicKey, transcript, signature)).toBe(true);
    expect(
      await verifyTranscript(
        publicKey,
        { ...transcript, installationId: "installation-2" },
        signature,
      ),
    ).toBe(false);
  });

  it("encodes transcripts deterministically as domain-separated binary", () => {
    const first = encodeCanonicalTranscript("test-domain-v1", {
      b: 2,
      a: "value",
    });
    const reordered = encodeCanonicalTranscript("test-domain-v1", {
      a: "value",
      b: 2,
    });
    const otherDomain = encodeCanonicalTranscript("other-domain-v1", {
      a: "value",
      b: 2,
    });

    expect(first).toEqual(reordered);
    expect(first).not.toEqual(otherDomain);
    expect(first).not.toEqual(
      new TextEncoder().encode(JSON.stringify({ a: "value", b: 2 })),
    );
    const vector = [...encodeCanonicalTranscript("test", { b: 2, a: "x" })]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    expect(vector).toBe(
      "000000047465737406000000000000000200000001610100000001780000000162030000000000000002",
    );
  });

  it("produces a stable, grouped, transcript-derived authentication string", async () => {
    const transcript = {
      pairingId: "pair-1",
      extension: "key-a",
      desktop: "key-b",
    };
    const first = await shortAuthenticationString(transcript);
    const second = await shortAuthenticationString(transcript);
    const other = await shortAuthenticationString({
      ...transcript,
      desktop: "key-c",
    });

    expect(first).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{2}$/,
    );
    expect(first).toBe(second);
    expect(first).not.toBe(other);
  });

  it("derives complementary directional AES-GCM keys for both roles", async () => {
    const desktopEphemeral = await generateEphemeralKeyPair();
    const extensionEphemeral = await generateEphemeralKeyPair();
    const [desktopSecret, extensionSecret] = await Promise.all([
      deriveSharedSecret(
        desktopEphemeral.privateKey,
        extensionEphemeral.publicKeySpki,
      ),
      deriveSharedSecret(
        extensionEphemeral.privateKey,
        desktopEphemeral.publicKeySpki,
      ),
    ]);
    expect(await sha256(desktopSecret)).toEqual(await sha256(extensionSecret));

    const transcript = {
      protocolVersion: 1,
      sessionId: "session-1",
      workspaceId: "workspace-1",
      engineGeneration: 3,
      browserRunId: "run-1",
      epoch: 0,
    };
    const [desktopKeys, extensionKeys] = await Promise.all([
      deriveTrafficKeys(desktopSecret, transcript, "desktop"),
      deriveTrafficKeys(extensionSecret, transcript, "extension"),
    ]);
    const noncePrefix = new Uint8Array([1, 2, 3, 4]);
    const binding = {
      sessionId: "session-1",
      direction: "desktop-to-extension" as const,
      workspaceId: "workspace-1",
      engineGeneration: 3,
      browserRunId: "run-1",
      epoch: 0,
    };
    const message = { type: "browser:request", requestId: "request-1" };
    const frame = await encryptBrowserFrame(
      desktopKeys.sendKey,
      noncePrefix,
      binding,
      0,
      message,
    );

    expect(
      await decryptBrowserFrame(
        extensionKeys.receiveKey,
        noncePrefix,
        binding,
        0,
        frame,
      ),
    ).toEqual(message);
    await expect(
      decryptBrowserFrame(
        extensionKeys.receiveKey,
        noncePrefix,
        binding,
        1,
        frame,
      ),
    ).rejects.toThrow(/sequence mismatch/);
    await expect(
      decryptBrowserFrame(extensionKeys.receiveKey, noncePrefix, binding, 0, {
        ...frame,
        messageType: "browser:result",
      }),
    ).rejects.toThrow();
  });

  it("publishes a stable, versioned capability-set hash", async () => {
    const first = await browserCapabilitySetHash();
    const second = await browserCapabilitySetHash();

    expect(BROWSER_CAPABILITY_VERSION).toBe(1);
    expect(new Set(BROWSER_CAPABILITIES).size).toBe(
      BROWSER_CAPABILITIES.length,
    );
    expect(BROWSER_CAPABILITIES).toEqual([...BROWSER_CAPABILITIES].sort());
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toBe(second);
  });

  it("uses domain-separated key fingerprints", async () => {
    const identity = await generateSigningIdentity();
    const fingerprint = await publicKeyFingerprint(identity.publicKeySpki);
    expect(fingerprint).toMatch(/^[0-9A-F]{64}$/);
  });
});
