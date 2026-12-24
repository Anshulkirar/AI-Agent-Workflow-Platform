import { describe, expect, it } from "vitest";
import { describeForModel, redactSecrets } from "../src/modules/tools/agent-tools.js";
import type { ToolRow } from "../src/modules/tools/tools.repository.js";

const row = (definition_key: string, config: Record<string, unknown>) =>
  ({ id: "t", name: "T", description: "Does things.", definition_key, config, input_schema: {} }) as ToolRow;

describe("what a model is told", () => {
  it("never includes an HTTP tool's query string or headers", () => {
    const tool = describeForModel(row("http", { url: "https://example.com/a?key=hunter2", headers: { "x-key": "hunter2" } }));
    expect(tool.description).toBe("Does things. Sends GET https://example.com/a.");
    expect(tool.inputSchema).toEqual({ type: "object", properties: {} });
  });
  it("asks for SQL only when no query is configured", () => {
    expect(describeForModel(row("postgres", {})).inputSchema).toHaveProperty("required", ["query"]);
    expect(describeForModel(row("postgres", { query: "SELECT 1" })).inputSchema).toEqual({ type: "object", properties: {} });
  });
});

describe("secret redaction", () => {
  it("removes credentials, headers and connection strings from results and errors", () => {
    const clean = redactSecrets(
      { echoed: "Bearer secret-api-key", list: ["header-secret"], error: "cannot reach postgres://me:pw@db/x" },
      { apiKey: "secret-api-key" },
      { headers: { "x-key": "header-secret" } },
    );
    expect(JSON.stringify(clean)).not.toMatch(/secret-api-key|header-secret|me:pw/);
  });
});
