import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, LookupFunction } from "node:net";

import { FetchFunction } from "../index.js";

const privateAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv6");
}

type Lookup = (hostname: string) => Promise<{ address: string }[]>;

const lookupAll: Lookup = (hostname) => dnsLookup(hostname, { all: true });

function isPrivateAddress(address: string): boolean {
  return privateAddresses.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

function publicOnly(lookup: Lookup): LookupFunction {
  return (hostname, options, callback) => {
    void lookup(hostname).then(
      (found) => {
        const addresses = found.map(({ address }) => ({
          address,
          family: isIP(address),
        }));
        if (
          !addresses.length ||
          addresses.some(({ address }) => isPrivateAddress(address))
        ) {
          const error = new Error(`${hostname} resolved to a private address`);
          callback(error, "", 0);
        } else if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      (error) => callback(error, "", 0),
    );
  };
}

export async function isPrivateHost(
  url: URL,
  lookup: Lookup = lookupAll,
): Promise<boolean> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host).catch(() => [])).map(({ address }) => address);
  if (!addresses.length) return true;
  return addresses.some(isPrivateAddress);
}

export async function readBounded(
  response: any,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new Error(`Response is larger than ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function readJson(response: any, source: string): Promise<any> {
  const text = (await readBounded(response, 10_000_000)).toString("utf8");
  if (!response.ok) {
    throw new Error(
      `${source} failed with HTTP ${response.status} ${response.statusText}: ${text.slice(0, 1000)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${source} did not return JSON: ${text.slice(0, 200)}`);
  }
}

export async function safeFetch(
  input: URL | string,
  fetchFn: FetchFunction,
  {
    allowPrivate = false,
    timeoutMs = 30_000,
    maxBytes = 10_000_000,
    maxRedirects = 5,
    lookup = lookupAll,
  }: {
    allowPrivate?: boolean;
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    lookup?: Lookup;
  } = {},
): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () =>
      reject(new Error(`Request timed out after ${timeoutMs} ms`)),
    ),
  );
  const run = async () => {
    let url = new URL(input);
    let privateAllowed = allowPrivate;
    for (let redirects = 0; ; redirects++) {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`Only http and https URLs can be fetched: ${url.href}`);
      }
      const isPrivate = await isPrivateHost(url, lookup);
      if (isPrivate && !privateAllowed) {
        throw new Error(
          `${url.host} is a private or local address (or did not resolve) and cannot be fetched here`,
        );
      }
      privateAllowed = isPrivate;
      const response = await fetchFn(url.href, {
        redirect: "manual",
        signal,
        ...(!isPrivate && { lookup: publicOnly(lookup) }),
      });
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        const body = await readBounded(response, maxBytes);
        return new Response(body.length ? new Uint8Array(body) : null, {
          status: response.status,
          statusText: response.statusText,
          headers: [...response.headers] as [string, string][],
        });
      }
      response.body?.destroy?.();
      if (redirects >= maxRedirects) {
        throw new Error(`Too many redirects from ${new URL(input).href}`);
      }
      url = new URL(location, url);
    }
  };
  return await Promise.race([run(), timedOut]);
}
