import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agent, headers, setupTestApp } from "./helpers.js";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_WORKSPACE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUTHOR = "11111111-1111-4111-8111-111111111111";
const COLLEAGUE = "33333333-3333-4333-8333-333333333333";
const VIEWER = "44444444-4444-4444-8444-444444444444";
const MEMBER = "55555555-5555-4555-8555-555555555555";
const ADMIN = "66666666-6666-4666-8666-666666666666";
const OUTSIDER = "22222222-2222-4222-8222-222222222222";

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  ctx = await setupTestApp([
    { userId: AUTHOR, organizationId: ORG, workspaceId: WORKSPACE, role: "developer" },
    { userId: AUTHOR, organizationId: ORG, workspaceId: OTHER_WORKSPACE, role: "developer" },
    { userId: COLLEAGUE, organizationId: ORG, workspaceId: WORKSPACE, role: "developer" },
    { userId: VIEWER, organizationId: ORG, workspaceId: WORKSPACE, role: "viewer" },
    { userId: MEMBER, organizationId: ORG, workspaceId: WORKSPACE, role: "member" },
    { userId: ADMIN, organizationId: ORG, workspaceId: WORKSPACE, role: "admin" },
  ]);
});
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const as = (userId: string, workspaceId = WORKSPACE, organizationId = ORG) => ({
  ...headers(userId),
  "x-organization-id": organizationId,
  "x-workspace-id": workspaceId,
});
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
const call = (method: Method, url: string, requestHeaders: Record<string, string>, payload?: object) =>
  ctx.app.inject({ method, url, headers: requestHeaders, ...(payload && { payload }) });
const create = async () => (await call("POST", "/agents", as(AUTHOR), agent)).json().id as string;

/** Every way of reaching one agent by id. */
const attempts = (id: string): [Method, string, object?][] => [
  ["GET", `/agents/${id}`],
  ["PATCH", `/agents/${id}`, { name: "Hijacked" }],
  ["PUT", `/agents/${id}`, agent],
  ["DELETE", `/agents/${id}`],
  ["GET", `/agents/${id}/versions`],
  ["GET", `/agents/${id}/versions/1`],
  ["POST", `/agents/${id}/versions`, { instructions: "x", tools: [], knowledge: [], settings: agent.settings }],
  ["POST", `/agents/${id}/versions/1/activate`],
];

describe("tenant isolation", () => {
  it("shares agents with the whole workspace", async () => {
    const id = await create();
    expect((await call("GET", `/agents/${id}`, as(COLLEAGUE))).statusCode).toBe(200);
    expect((await call("PATCH", `/agents/${id}`, as(COLLEAGUE), { instructions: "Edited" })).statusCode).toBe(200);
  });

  it("answers 404 to another tenant and leaves the agent untouched", async () => {
    const id = await create();
    for (const [method, url, payload] of attempts(id)) {
      const response = await call(method, url, headers(OUTSIDER), payload);
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await call("GET", "/agents", headers(OUTSIDER))).json()).toEqual([]);
    const after = (await call("GET", `/agents/${id}`, as(AUTHOR))).json();
    expect(after).toMatchObject({ name: agent.name, version: 1 });
  });

  it("separates workspaces of the same organization, even for the author", async () => {
    const id = await create();
    for (const [method, url, payload] of attempts(id)) {
      const response = await call(method, url, as(AUTHOR, OTHER_WORKSPACE), payload);
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await call("GET", "/agents", as(AUTHOR, OTHER_WORKSPACE))).json()).toEqual([]);
  });

  it("refuses a workspace the user does not belong to", async () => {
    expect((await call("GET", "/agents", as(OUTSIDER))).statusCode).toBe(403);
    expect((await call("GET", "/agents", as(COLLEAGUE, OTHER_WORKSPACE))).statusCode).toBe(403);
    expect((await call("GET", "/agents", as(AUTHOR, "not-a-uuid"))).statusCode).toBe(400);
  });

  it("lets viewers read but not write", async () => {
    const id = await create();
    expect((await call("GET", `/agents/${id}`, as(VIEWER))).statusCode).toBe(200);
    expect((await call("POST", "/agents", as(VIEWER), agent)).statusCode).toBe(403);
    expect((await call("DELETE", `/agents/${id}`, as(VIEWER))).statusCode).toBe(403);
  });

  it("lets members read but not build", async () => {
    const id = await create();
    expect((await call("GET", `/agents/${id}`, as(MEMBER))).statusCode).toBe(200);
    expect((await call("POST", "/agents", as(MEMBER), agent)).statusCode).toBe(403);
    expect((await call("PATCH", `/agents/${id}`, as(MEMBER), { name: "Mine now" })).statusCode).toBe(403);
    expect((await call("DELETE", `/agents/${id}`, as(MEMBER))).statusCode).toBe(403);
  });

  it("lets developers delete only their own agents, and admins any", async () => {
    const id = await create();
    expect((await call("DELETE", `/agents/${id}`, as(COLLEAGUE))).statusCode).toBe(403);
    expect((await call("GET", `/agents/${id}`, as(AUTHOR))).statusCode).toBe(200);
    expect((await call("DELETE", `/agents/${id}`, as(AUTHOR))).statusCode).toBe(204);
    expect((await call("DELETE", `/agents/${await create()}`, as(ADMIN))).statusCode).toBe(204);
  });

  it("looks agents up for other services only inside the given workspace", async () => {
    const id = await create();
    const lookup = (workspaceId: string) =>
      call("POST", `/internal/agents/${id}/lookup`, { "x-internal-token": "test-internal-token-of-at-least-32-characters" }, { organizationId: ORG, workspaceId });
    expect((await lookup(WORKSPACE)).json()).toEqual({ id, name: agent.name });
    expect((await lookup(OTHER_WORKSPACE)).statusCode).toBe(404);
  });
});
