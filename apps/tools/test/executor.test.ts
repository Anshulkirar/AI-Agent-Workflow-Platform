import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool } from "../src/modules/tools/tool-executor.js";

let serverUrl = "";
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/ok") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ authorization: request.headers.authorization ?? null }));
      return;
    }
    response.writeHead(503);
    response.end("unavailable");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not start.");
  serverUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve()),
  );
});

describe("tool executor", () => {
  it("executes HTTP tools and applies API-key authorization", async () => {
    const result = await executeTool(
      { definitionKey: "http", config: { url: `${serverUrl}/ok`, method: "GET", retries: 1 } },
      { apiKey: "test-key" },
      undefined,
    );
    expect(result).toEqual({
      status: 200,
      body: { authorization: "Bearer test-key" },
    });
  });

  it("returns a concise error for HTTP provider failures", async () => {
    await expect(
      executeTool(
        { definitionKey: "http", config: { url: `${serverUrl}/failure`, method: "GET", retries: 1 } },
        null,
        undefined,
      ),
    ).rejects.toThrow("status 503");
  });

  it("rejects private and reserved HTTP destinations", async () => {
    await expect(
      executeTool(
        { definitionKey: "http", config: { url: "https://10.0.0.1/internal", method: "GET", retries: 1 } },
        null,
        undefined,
      ),
    ).rejects.toThrow(/private or reserved|only allow public HTTPS/i);
  });
});
