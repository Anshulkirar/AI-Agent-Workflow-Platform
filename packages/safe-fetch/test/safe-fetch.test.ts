import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { BlockedUrlError, fetchPublicUrl, isPublicAddress, type SafeFetchOptions } from "../src/index.js";

let port: number;
let hits: string[] = [];
const server = createServer((request, response) => {
  const url = new URL(request.url!, "http://x");
  hits.push(url.pathname);
  const to = url.searchParams.get("to");
  if (url.pathname === "/redirect") return void response.writeHead(302, { location: to! }).end();
  if (url.pathname === "/loop") return void response.writeHead(302, { location: "/loop" }).end();
  if (url.pathname === "/big") return void response.end("x".repeat(2048));
  if (url.pathname === "/gzip") return void response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("zipped"));
  if (url.pathname === "/slow") return void response.writeHead(200).write("start");
  if (url.pathname === "/silent") return;
  response.end("hello");
});
before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

// The local server stands in for a public site: the name "site.test" resolves to it.
const names: Record<string, string> = { "site.test": "127.0.0.1", "intranet.test": "10.0.0.5", "metadata.test": "169.254.169.254" };
const options: SafeFetchOptions = {
  resolve: async (host) => [{ address: names[host]!, family: 4 }],
  isAllowed: (address) => address === "127.0.0.1" || isPublicAddress(address),
};
const site = (path: string) => `http://site.test:${port}${path}`;

describe("addresses", () => {
  it("rejects everything that is not on the public internet", () => {
    for (const address of [
      "0.0.0.0", "10.1.2.3", "100.100.100.200", "127.0.0.1", "169.254.169.254", "169.254.170.2", "172.16.0.1",
      "172.31.255.255", "192.168.1.1", "168.63.129.16", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1",
      "fc00::1", "fd00:ec2::254", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1",
      "2002:a00:1::", "2001:db8::1", "not-an-address",
    ]) assert.equal(isPublicAddress(address), false, address);
  });
  it("accepts public addresses", () => {
    for (const address of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111"]) {
      assert.equal(isPublicAddress(address), true, address);
    }
  });
});

describe("fetchPublicUrl with production rules", () => {
  it("refuses malicious URLs before any request reaches the server", async () => {
    hits = [];
    for (const url of [
      `http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://LOCALHOST.:${port}/`, `http://2130706433:${port}/`,
      `http://0x7f.1:${port}/`, `http://[::1]:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/", "http://[fd00:ec2::254]/", "http://10.0.0.1/", "file:///etc/passwd",
      "ftp://example.com/", "gopher://example.com/", "data:text/plain,hi", "http://user:pass@example.com/", "not a url",
    ]) await assert.rejects(fetchPublicUrl(url), BlockedUrlError, url);
    assert.deepEqual(hits, []);
  });
  it("refuses a name that resolves to loopback", async () => {
    await assert.rejects(fetchPublicUrl(site("/"), { resolve: options.resolve }), BlockedUrlError);
  });
  it("refuses a name if any of its addresses is private", async () => {
    const resolve = async () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }];
    await assert.rejects(fetchPublicUrl("http://mixed.test/", { resolve }), BlockedUrlError);
  });
});

describe("redirects", () => {
  it("follows a safe redirect", async () => {
    const result = await fetchPublicUrl(site("/redirect?to=/page"), options);
    assert.equal(result.body, "hello");
  });
  it("refuses a redirect to a restricted destination", async () => {
    for (const to of [
      "http://10.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "//192.168.0.1/",
      "http://localhost/", "http://intranet.test/", "http://metadata.test/", "file:///etc/passwd", "ftp://site.test/",
    ]) await assert.rejects(fetchPublicUrl(site(`/redirect?to=${encodeURIComponent(to)}`), options), BlockedUrlError, to);
  });
  it("stops a redirect loop", async () => {
    await assert.rejects(fetchPublicUrl(site("/loop"), options), /Too many redirects/);
  });
});

describe("rebinding and limits", () => {
  it("connects with the very answer it validated, resolving once", async () => {
    let lookups = 0;
    const resolve = async () => [{ address: lookups++ ? "10.0.0.5" : "127.0.0.1", family: 4 }];
    assert.equal((await fetchPublicUrl(site("/"), { ...options, resolve })).body, "hello");
    assert.equal(lookups, 1);
  });
  it("times out waiting for headers or for the body", async () => {
    for (const path of ["/silent", "/slow"]) {
      await assert.rejects(fetchPublicUrl(site(path), { ...options, timeoutMs: 200 }), /did not respond in time/, path);
    }
  });
  it("times out while connecting", async () => {
    const resolve = () => new Promise<never>(() => {});
    await assert.rejects(fetchPublicUrl(site("/"), { ...options, resolve, connectTimeoutMs: 100 }), /timed out/);
  });
  it("caps the size and decodes compressed pages", async () => {
    await assert.rejects(fetchPublicUrl(site("/big"), { ...options, maxBytes: 1024 }), /too large/);
    assert.equal((await fetchPublicUrl(site("/gzip"), options)).body, "zipped");
  });
});
