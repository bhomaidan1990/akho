import { createServer, RequestListener, Server } from "node:http";
import { AddressInfo, connect } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchwithRequestOptions } from "../llm/openai-adapters/fetch/fetch";
import { isPrivateHost, readJson, safeFetch } from "./safeFetch";

const servers: Server[] = [];

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

const publicLookup = async () => [{ address: "93.184.216.34" }];

describe("isPrivateHost", () => {
  it.each([
    "http://localhost:3000",
    "http://app.localhost",
    "http://127.0.0.1",
    "http://2130706433",
    "http://10.1.2.3",
    "http://172.16.0.1",
    "http://192.168.1.1",
    "http://169.254.169.254/latest/meta-data",
    "http://0.0.0.0",
    "http://[::1]",
    "http://[fd00::1]",
    "http://[fe80::1]",
    "http://[::ffff:127.0.0.1]",
  ])("treats %s as private", async (url) => {
    expect(await isPrivateHost(new URL(url))).toBe(true);
  });

  it("uses every resolved address", async () => {
    const url = new URL("https://example.com");
    expect(await isPrivateHost(url, publicLookup)).toBe(false);
    expect(
      await isPrivateHost(url, async () => [
        { address: "93.184.216.34" },
        { address: "10.0.0.1" },
      ]),
    ).toBe(true);
  });
});

describe("safeFetch", () => {
  it("refuses private addresses and other schemes before any request", async () => {
    const fetchFn = vi.fn();
    await expect(safeFetch("http://127.0.0.1", fetchFn)).rejects.toThrow(
      /private or local/,
    );
    await expect(safeFetch("file:///etc/passwd", fetchFn)).rejects.toThrow(
      /Only http and https/,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "refuses a public page that redirects to a private address (allowPrivate %s)",
    async (allowPrivate) => {
      const fetchFn = vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/" },
          }),
      );
      await expect(
        safeFetch("https://example.com", fetchFn, {
          allowPrivate,
          lookup: publicLookup,
        }),
      ).rejects.toThrow(/private or local/);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it("follows relative redirects with the real fetch", async () => {
    const base = await serve((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/end" }).end();
      } else {
        res.writeHead(200, { "content-type": "text/plain" }).end("arrived");
      }
    });
    const response = await safeFetch(
      `${base}/start`,
      fetchwithRequestOptions as any,
      { allowPrivate: true },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(await response.text()).toBe("arrived");
  });

  it("stops a redirect loop", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(302, { location: "/" }).end();
    });
    await expect(
      safeFetch(base, fetchwithRequestOptions as any, { allowPrivate: true }),
    ).rejects.toThrow(/Too many redirects/);
  });

  it("stops an endless body at the byte limit", async () => {
    const base = await serve((_req, res) => {
      const timer = setInterval(() => res.write("x".repeat(10_000)), 1);
      res.on("close", () => clearInterval(timer));
    });
    await expect(
      safeFetch(base, fetchwithRequestOptions as any, {
        allowPrivate: true,
        maxBytes: 50_000,
      }),
    ).rejects.toThrow(/larger than 50000 bytes/);
  });

  it.each([
    ["never answers", () => {}],
    [
      "stalls in the body",
      (_req: unknown, res: any) => {
        res.write("partial");
      },
    ],
  ])("times out when the server %s", async (_name, handler) => {
    const base = await serve(handler as RequestListener);
    await expect(
      safeFetch(base, fetchwithRequestOptions as any, {
        allowPrivate: true,
        timeoutMs: 200,
      }),
    ).rejects.toThrow(/timed out after 200 ms/);
  });
});

describe("readJson", () => {
  it("keeps the HTTP status of a non-JSON error", async () => {
    await expect(
      readJson(
        new Response("<h1>Bad gateway</h1>", {
          status: 502,
          statusText: "Bad Gateway",
        }),
        "Tool",
      ),
    ).rejects.toThrow(/HTTP 502 Bad Gateway: <h1>Bad gateway/);
  });

  it("reports a successful reply that is not JSON", async () => {
    await expect(readJson(new Response("hello"), "Tool")).rejects.toThrow(
      /did not return JSON: hello/,
    );
  });
});

describe("DNS rebinding", () => {
  it("refuses a name that turns private when the request connects", async () => {
    const handler = vi.fn((_req, res) => res.end("secret"));
    const { port } = new URL(await serve(handler));
    const lookup = vi
      .fn()
      .mockResolvedValueOnce([{ address: "93.184.216.34" }])
      .mockResolvedValue([{ address: "127.0.0.1" }]);

    await expect(
      safeFetch(
        `http://rebind.example:${port}/`,
        fetchwithRequestOptions as any,
        { lookup },
      ),
    ).rejects.toThrow(/resolved to a private address/);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("unresolved hosts", () => {
  it.each([
    async () => {
      throw new Error("ENOTFOUND");
    },
    async () => [],
  ])("are refused before any request", async (lookup) => {
    const fetchFn = vi.fn();

    await expect(
      safeFetch("http://rebind.example/", fetchFn, { lookup }),
    ).rejects.toThrow(/did not resolve/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("behind a proxy", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function serveProxy(targetPort: number) {
    const targets: string[] = [];
    const proxy = createServer((req, res) => {
      targets.push(req.url!);
      res.end("resolved by the proxy");
    });
    proxy.on("connect", (req, socket) => {
      targets.push(req.url!);
      const upstream = connect(targetPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        upstream.pipe(socket).pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    servers.push(proxy);
    await new Promise<void>((resolve) =>
      proxy.listen(0, "127.0.0.1", () => resolve()),
    );
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    vi.stubEnv("HTTP_PROXY", url);
    vi.stubEnv("HTTPS_PROXY", url);
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    return targets;
  }

  it.each(["http", "https"])(
    "refuses an %s name that turns private after the first check",
    async (scheme) => {
      const targets = await serveProxy(1);
      const lookup = vi
        .fn()
        .mockResolvedValueOnce([{ address: "93.184.216.34" }])
        .mockResolvedValue([{ address: "127.0.0.1" }]);

      await expect(
        safeFetch(
          `${scheme}://rebind.example/`,
          fetchwithRequestOptions as any,
          { lookup },
        ),
      ).rejects.toThrow(/resolved to a private address/);
      expect(targets).toEqual([]);
    },
  );

  it("sends the checked address to the proxy and keeps the Host header", async () => {
    const base = await serve((req, res) => res.end(req.headers.host));
    const targets = await serveProxy(Number(new URL(base).port));

    const response = await safeFetch(
      "http://public.example/",
      fetchwithRequestOptions as any,
      { lookup: publicLookup },
    );

    expect(await response.text()).toBe("public.example");
    expect(targets).toEqual(["93.184.216.34:80"]);
  });

  it("keeps the TLS server name", async () => {
    const names: string[] = [];
    const target = createTlsServer({
      SNICallback: (name, done) => {
        names.push(name);
        done(new Error("no certificate"));
      },
    });
    target.on("tlsClientError", () => {});
    await new Promise<void>((resolve) =>
      target.listen(0, "127.0.0.1", () => resolve()),
    );
    try {
      const targets = await serveProxy((target.address() as AddressInfo).port);
      await expect(
        safeFetch("https://public.example/", fetchwithRequestOptions as any, {
          lookup: publicLookup,
        }),
      ).rejects.toThrow();
      expect(targets).toEqual(["93.184.216.34:443"]);
      expect(names).toEqual(["public.example"]);
    } finally {
      target.close();
    }
  });

  it("refuses a redirect to a private address", async () => {
    const base = await serve((_req, res) =>
      res.writeHead(302, { location: "http://169.254.169.254/" }).end(),
    );
    const targets = await serveProxy(Number(new URL(base).port));

    await expect(
      safeFetch("http://public.example/", fetchwithRequestOptions as any, {
        lookup: publicLookup,
      }),
    ).rejects.toThrow(/private or local/);
    expect(targets).toHaveLength(1);
  });

  it("leaves requests without an address check to the proxy", async () => {
    const targets = await serveProxy(1);

    const response = await fetchwithRequestOptions("http://model.example/v1");

    expect(await response.text()).toBe("resolved by the proxy");
    expect(targets).toEqual(["http://model.example/v1"]);
  });
});
