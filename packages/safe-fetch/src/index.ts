// SSRF protection for fetching URLs that users supply.
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

const blocked4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier NAT, includes Alibaba metadata 100.100.100.200
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, includes cloud metadata 169.254.169.254 and 169.254.170.2
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 3], // multicast, reserved, broadcast
  ["168.63.129.16", 32], // Azure platform endpoint, inside public space
] as const) blocked4.addSubnet(network, prefix, "ipv4");

// IPv6 is allow-listed: only global unicast. That already excludes ::1, ::, fc00::/7 (with the AWS
// metadata address fd00:ec2::254), fe80::/10, multicast, IPv4-mapped and NAT64 forms.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23], // protocol assignments, includes Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, can embed a private IPv4 address
  ["3fff::", 20], // documentation
] as const) blocked6.addSubnet(network, prefix, "ipv6");

/** True only for an IP address on the public internet. Anything unrecognised is not public. */
export function isPublicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !blocked4.check(address, "ipv4");
  if (family === 6) return global6.check(address, "ipv6") && !blocked6.check(address, "ipv6");
  return false;
}

export class BlockedUrlError extends Error {
  constructor(message = "The URL points to a private or restricted address.") {
    super(message);
    this.name = "BlockedUrlError";
  }
}

export type Address = { address: string; family: number };

export type SafeFetchOptions = {
  /** Time allowed to establish each connection. */
  connectTimeoutMs?: number;
  /** Time allowed for the whole fetch: every redirect and the body. */
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** For tests only. Production callers use the defaults. */
  resolve?: (hostname: string) => Promise<Address[]>;
  isAllowed?: (address: string) => boolean;
};

type Settings = Required<SafeFetchOptions>;

const resolveAll = (hostname: string) => lookup(hostname, { all: true, verbatim: true });

/** GETs a public http(s) URL. Every redirect is checked like the first request. */
export async function fetchPublicUrl(input: string, options: SafeFetchOptions = {}) {
  const settings: Settings = {
    connectTimeoutMs: 5_000,
    timeoutMs: 20_000,
    maxBytes: 5 * 1024 * 1024,
    maxRedirects: 5,
    resolve: resolveAll,
    isAllowed: isPublicAddress,
    ...options,
  };
  const deadline = AbortSignal.timeout(settings.timeoutMs);
  let url = parse(input);

  for (let redirects = 0; ; redirects++) {
    const response = await get(url, settings, deadline);
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      response.destroy();
      const location = response.headers.location;
      if (!location) throw new Error("The redirect has no destination.");
      if (redirects >= settings.maxRedirects) throw new Error("Too many redirects.");
      url = parse(location, url);
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`Unable to fetch URL (${status})`);
    }
    return { url: url.href, status, body: await read(response, settings, deadline) };
  }
}

function parse(input: string, base?: URL) {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new BlockedUrlError("The URL is not valid.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError("Only http and https URLs can be fetched.");
  if (url.username || url.password) throw new BlockedUrlError("URLs with a username or password are not allowed.");
  return url;
}

function get(url: URL, settings: Settings, deadline: AbortSignal) {
  // The parser has already normalised forms such as http://2130706433 into dotted addresses.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (/(^|\.)(localhost|local|internal)$/i.test(host)) throw new BlockedUrlError();
  // Node skips DNS lookup for IP literals, so they are checked here.
  if (isIP(host) && !settings.isAllowed(host)) throw new BlockedUrlError();

  // Validation happens inside the connection's own lookup: the socket can only use an address that
  // was just checked, so a DNS answer cannot change in between (rebinding).
  const checkedLookup: LookupFunction = (hostname, options, callback) => {
    settings.resolve(hostname).then(
      (addresses) => {
        if (!addresses.length || !addresses.every(({ address }) => settings.isAllowed(address))) {
          callback(new BlockedUrlError(), "", 4);
        } else if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0]!.address, addresses[0]!.family);
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, "", 4),
    );
  };

  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<IncomingMessage>((done, fail) => {
    const request = send(url, {
      agent: false, // never reuse a socket opened for another request
      lookup: checkedLookup,
      signal: deadline,
      headers: { accept: "text/html,text/plain,*/*", "accept-encoding": "identity", "user-agent": "AgentFlow-Knowledge/1.0" },
    });
    const timer = setTimeout(() => request.destroy(new Error("Connecting to the URL timed out.")), settings.connectTimeoutMs);
    request.on("socket", (socket) => socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => clearTimeout(timer)));
    request.on("response", (response) => {
      clearTimeout(timer);
      done(response);
    });
    request.on("error", (error) => {
      clearTimeout(timer);
      fail(deadline.aborted ? new Error("The URL did not respond in time.") : error);
    });
    request.end();
  });
}

async function read(response: IncomingMessage, settings: Settings, deadline: AbortSignal) {
  const tooLarge = () => new Error("The page is too large to import.");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > settings.maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (error) {
    response.destroy();
    throw deadline.aborted ? new Error("The URL did not respond in time.") : error;
  }
  let body = Buffer.concat(chunks);
  // Some servers compress even when asked not to.
  const encoding = response.headers["content-encoding"];
  const limit = { maxOutputLength: settings.maxBytes };
  if (encoding === "gzip") body = gunzipSync(body, limit);
  else if (encoding === "br") body = brotliDecompressSync(body, limit);
  else if (encoding === "deflate") body = inflateSync(body, limit);
  return body.toString("utf8");
}
