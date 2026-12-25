import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalContext } from "../../util/GlobalContext";
import { getGlobalContextFilePath } from "../../util/paths";
import {
  getOauthToken,
  oauthTokensNeedRefresh,
  performAuth,
  removeMCPAuth,
} from "./MCPOauth";

// Mock the MCP SDK auth module
vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
  auth: vi.fn(),
  discoverOAuthServerInfo: vi.fn(),
  refreshAuthorization: vi.fn(),
  selectResourceURL: vi.fn().mockResolvedValue(undefined),
}));

// Mock the MCPManagerSingleton to avoid circular imports
vi.mock("./MCPManagerSingleton", () => ({
  MCPManagerSingleton: {
    getInstance: vi.fn(() => ({
      refreshConnection: vi.fn(),
    })),
  },
}));

describe("MCPOauth", () => {
  let globalContextFilePath: string;
  let mockIde: any;
  let mockMcpServerId: string;
  let mockMcpServerUrl: string;

  beforeEach(() => {
    // file is present in the backend/test directory
    globalContextFilePath = getGlobalContextFilePath();
    if (fs.existsSync(globalContextFilePath)) {
      fs.unlinkSync(globalContextFilePath);
    }

    mockIde = {
      openUrl: vi.fn(),
      showToast: vi.fn(),
      getExternalUri: vi.fn((uri) => Promise.resolve(uri)),
    };

    mockMcpServerId = "test-server";
    mockMcpServerUrl = "https://test-server.com";

    vi.clearAllMocks();
  });

  afterEach(() => {
    if (fs.existsSync(globalContextFilePath)) {
      fs.unlinkSync(globalContextFilePath);
    }
  });

  describe("getOauthToken", () => {
    test("should return undefined when no tokens are stored", async () => {
      const result = await getOauthToken("https://test-server.com", mockIde);
      expect(result).toBeUndefined();
    });

    test("should return access token when tokens are stored", async () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://test-server.com": {
          tokens: {
            access_token: "test-access-token",
            token_type: "Bearer",
          },
        },
      });

      const result = await getOauthToken("https://test-server.com", mockIde);
      expect(result).toBe("test-access-token");
    });

    test("should handle different server URLs independently", async () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://server1.com": {
          tokens: {
            access_token: "token1",
            token_type: "Bearer",
          },
        },
        "https://server2.com": {
          tokens: {
            access_token: "token2",
            token_type: "Bearer",
          },
        },
      });

      const result1 = await getOauthToken("https://server1.com", mockIde);
      const result2 = await getOauthToken("https://server2.com", mockIde);
      const result3 = await getOauthToken("https://server3.com", mockIde);

      expect(result1).toBe("token1");
      expect(result2).toBe("token2");
      expect(result3).toBeUndefined();
    });
  });

  describe("performAuth", () => {
    test("should call auth with correct parameters and return auth result", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      const result = await performAuth(
        mockMcpServerId,
        mockMcpServerUrl,
        mockIde,
      );

      expect(mockAuth).toHaveBeenCalledWith(
        expect.any(Object), // MCPConnectionOauthProvider instance
        {
          serverUrl: "https://test-server.com",
        },
      );
      expect(result).toBe("AUTHORIZED");
    });
  });

  describe("removeMCPAuth", () => {
    test("should clear oauth storage for the server", () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://test-server.com": {
          tokens: {
            access_token: "test-access-token",
            token_type: "Bearer",
          },
          clientInformation: {
            client_id: "test-client-id",
            redirect_uris: ["http://localhost:3000"],
          },
          codeVerifier: "test-code-verifier",
        },
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });

      removeMCPAuth(mockMcpServerUrl, mockIde);

      const updatedStorage = globalContext.get("mcpOauthStorage");
      expect(updatedStorage).toEqual({
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });
    });

    test("should handle non-existent server gracefully", () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });

      removeMCPAuth(mockMcpServerUrl, mockIde);

      const updatedStorage = globalContext.get("mcpOauthStorage");
      expect(updatedStorage).toEqual({
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });
    });
  });

  describe("redirect URL handling", () => {
    test("should use getExternalUri when available for VS Code", async () => {
      const vscodeIde = {
        ...mockIde,
        getExternalUri: vi.fn((uri) =>
          Promise.resolve("https://vscode.dev/redirect"),
        ),
      };

      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      await performAuth(mockMcpServerId, mockMcpServerUrl, vscodeIde);

      expect(vscodeIde.getExternalUri).toHaveBeenCalledWith(
        "http://localhost:3000",
      );
    });

    test("should fallback to localhost when getExternalUri is not available", async () => {
      const ideWithoutExternalUri = {
        openUrl: vi.fn(() => Promise.resolve()),
        showToast: vi.fn(() => Promise.resolve()),
      };

      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      await performAuth(
        mockMcpServerId,
        mockMcpServerUrl,
        ideWithoutExternalUri as any,
      );

      // Should still work without getExternalUri
      expect(mockAuth).toHaveBeenCalled();
    });

    test("should handle getExternalUri errors gracefully", async () => {
      const errorIde = {
        ...mockIde,
        getExternalUri: vi.fn(() => Promise.reject(new Error("Network error"))),
      };

      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      // Should not throw, should fallback to localhost
      await performAuth(mockMcpServerId, mockMcpServerUrl, errorIde);

      expect(mockAuth).toHaveBeenCalled();
    });
  });

  describe("concurrent authentication", () => {
    test("should handle multiple concurrent auth flows", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      // Start two auth flows concurrently
      const [result1, result2] = await Promise.all([
        performAuth("server-1-id", "https://server1.com", mockIde),
        performAuth("server-2-id", "https://server2.com", mockIde),
      ]);

      expect(result1).toBe("AUTHORIZED");
      expect(result2).toBe("AUTHORIZED");
      expect(mockAuth).toHaveBeenCalledTimes(2);
    });
  });

  describe("error handling", () => {
    test("should clean up context on auth failure", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);

      // First successful call to set up the context
      mockAuth.mockResolvedValueOnce("AUTHORIZED");
      await performAuth(mockMcpServerId, mockMcpServerUrl, mockIde);

      // Reset mock for the failure test
      mockAuth.mockRejectedValueOnce(new Error("Auth failed"));

      // Second call that should fail and clean up
      await expect(
        performAuth(mockMcpServerId, mockMcpServerUrl, mockIde),
      ).rejects.toThrow("Auth failed");

      // Verify auth was called twice
      expect(mockAuth).toHaveBeenCalledTimes(2);

      // The context cleanup happens internally in performAuth's catch block
      // We can verify it indirectly by checking that a subsequent auth call works
      mockAuth.mockResolvedValueOnce("AUTHORIZED");
      const result = await performAuth(
        mockMcpServerId,
        mockMcpServerUrl,
        mockIde,
      );
      expect(result).toBe("AUTHORIZED");
    });

    test("should handle missing server URL", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      await performAuth("invalid-id", "", mockIde);

      // Should still attempt auth with empty URL
      expect(mockAuth).toHaveBeenCalled();
    });
  });
  describe("OAuth refresh of expired tokens (P0.6)", () => {
    const url = "https://test-server.com";
    const expiredStorage = {
      [url]: {
        tokens: {
          access_token: "old-access-token",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "refresh-token-1",
        },
        tokensObtainedAt: Date.now() - 2 * 3600 * 1000,
        clientInformation: { client_id: "client-1" },
      },
    };

    async function sdkMocks() {
      const sdk = await import("@modelcontextprotocol/sdk/client/auth.js");
      return {
        discover: vi.mocked((sdk as any).discoverOAuthServerInfo),
        refresh: vi.mocked((sdk as any).refreshAuthorization),
      };
    }

    test("oauthTokensNeedRefresh: expiry, skew, legacy, and no-refresh cases", () => {
      const now = 1_000_000_000_000;
      const base = {
        access_token: "a",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "r",
      };
      // Fresh token: no refresh.
      expect(oauthTokensNeedRefresh(base, now, now)).toBe(false);
      // Inside the 60s skew window: refresh.
      expect(oauthTokensNeedRefresh(base, now - 3590 * 1000, now)).toBe(true);
      // Legacy token without a save timestamp: refresh once.
      expect(oauthTokensNeedRefresh(base, undefined, now)).toBe(true);
      // No refresh token / no expiry: used as-is.
      expect(
        oauthTokensNeedRefresh(
          { ...base, refresh_token: undefined },
          undefined,
          now,
        ),
      ).toBe(false);
      expect(
        oauthTokensNeedRefresh(
          { ...base, expires_in: undefined },
          undefined,
          now,
        ),
      ).toBe(false);
      expect(oauthTokensNeedRefresh(undefined, undefined, now)).toBe(false);
    });

    test("refreshes an expired token, persists it, and stamps save time", async () => {
      const { discover, refresh } = await sdkMocks();
      discover.mockResolvedValue({
        authorizationServerUrl: "https://auth.example.com",
        authorizationServerMetadata: undefined,
        resourceMetadata: undefined,
      });
      refresh.mockResolvedValue({
        access_token: "new-access-token",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh-token-2",
      });
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", expiredStorage as any);

      await expect(getOauthToken(url, mockIde)).resolves.toBe(
        "new-access-token",
      );
      expect(refresh).toHaveBeenCalledWith(
        "https://auth.example.com",
        expect.objectContaining({ refreshToken: "refresh-token-1" }),
      );
      const stored = globalContext.get("mcpOauthStorage")?.[url];
      expect(stored?.tokens?.access_token).toBe("new-access-token");
      expect(stored?.tokens?.refresh_token).toBe("refresh-token-2");
      expect(stored?.tokensObtainedAt).toBeGreaterThan(Date.now() - 60_000);
    });

    test("does not refresh a still-valid token", async () => {
      const { discover, refresh } = await sdkMocks();
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        [url]: {
          ...expiredStorage[url],
          tokensObtainedAt: Date.now(),
        },
      } as any);

      await expect(getOauthToken(url, mockIde)).resolves.toBe(
        "old-access-token",
      );
      expect(discover).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });

    test("refreshExpired: false skips refresh (explicit apiKey wins)", async () => {
      const { discover, refresh } = await sdkMocks();
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", expiredStorage as any);

      await expect(
        getOauthToken(url, mockIde, { refreshExpired: false }),
      ).resolves.toBe("old-access-token");
      expect(discover).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });

    test("failed refresh falls back to the stored token without throwing", async () => {
      const { discover, refresh } = await sdkMocks();
      discover.mockResolvedValue({
        authorizationServerUrl: "https://auth.example.com",
        authorizationServerMetadata: undefined,
        resourceMetadata: undefined,
      });
      refresh.mockRejectedValue(new Error("invalid_grant"));
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", expiredStorage as any);

      await expect(getOauthToken(url, mockIde)).resolves.toBe(
        "old-access-token",
      );
    });

    test("never posts a refresh token to a different authorization server", async () => {
      const { discover, refresh } = await sdkMocks();
      discover.mockResolvedValue({
        authorizationServerUrl: "https://other-auth.example.com",
        authorizationServerMetadata: undefined,
        resourceMetadata: undefined,
      });
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        [url]: {
          ...expiredStorage[url],
          tokens: {
            ...expiredStorage[url].tokens,
            issuer: "https://auth.example.com",
          },
        },
      } as any);

      await expect(getOauthToken(url, mockIde)).resolves.toBe(
        "old-access-token",
      );
      expect(refresh).not.toHaveBeenCalled();
    });
  });
});
