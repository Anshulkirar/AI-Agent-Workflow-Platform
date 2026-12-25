import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EvalRun, RunsClient } from "../src/modules/evaluations/runs-client.js";
import { agent, headers, setupTestApp } from "./helpers.js";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUTHOR = "11111111-1111-4111-8111-111111111111";
const VIEWER = "44444444-4444-4444-8444-444444444444";
const MEMBER = "55555555-5555-4555-8555-555555555555";

/** Stands in for the execution service: a run finishes at once, with whatever `answer` says. */
const started = new Map<string, { id: string; version: number; input: string; disableTools: boolean }>();
let answer: (run: { version: number; input: string }) => Partial<EvalRun> = () => ({});
const runs: RunsClient = {
  async start(_tenant, key, run) {
    const found = started.get(key) ?? { id: crypto.randomUUID(), ...run };
    started.set(key, found);
    return { id: found.id };
  },
  async get(_tenant, id) {
    const run = [...started.values()].find((item) => item.id === id)!;
    return { status: "completed", output: "", durationMs: 100, promptTokens: 10, completionTokens: 5, ...answer(run) };
  },
};

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  ctx = await setupTestApp(
    [
      { userId: AUTHOR, organizationId: ORG, workspaceId: WORKSPACE, role: "developer" },
      { userId: AUTHOR, organizationId: ORG, workspaceId: OTHER, role: "developer" },
      { userId: VIEWER, organizationId: ORG, workspaceId: WORKSPACE, role: "viewer" },
      { userId: MEMBER, organizationId: ORG, workspaceId: WORKSPACE, role: "member" },
    ],
    undefined,
    runs,
  );
});
beforeEach(async () => {
  await ctx.reset();
  started.clear();
  answer = () => ({});
});
afterAll(() => ctx.close());

const call = (method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, payload?: object, user = AUTHOR, workspace = WORKSPACE) =>
  ctx.app.inject({
    method,
    url,
    headers: { ...headers(user), "x-organization-id": ORG, "x-workspace-id": workspace },
    ...(payload && { payload }),
  });
const createAgent = async () => (await call("POST", "/agents", agent)).json().id as string;
const versions = async (id: string) => (await call("GET", `/agents/${id}/versions`)).json() as { version: number; instructions: string; changelog: string; current_version: number }[];
const dataset = {
  name: "Greetings",
  cases: [
    { name: "says hello", input: "hi", check: "contains", expected: "Hello" },
    { name: "no apology", input: "bye", check: "not_contains", expected: "sorry" },
  ],
};

describe("version history and rollback", () => {
  it("records what each version changed, and rolls back by adding a version", async () => {
    const id = await createAgent();
    await call("PATCH", `/agents/${id}`, { instructions: "New instructions" });
    const rolled = await call("POST", `/agents/${id}/versions/1/rollback`, { expectedCurrentVersion: 2, reason: "worse answers" });
    expect(rolled.statusCode).toBe(201);
    expect(rolled.json()).toMatchObject({ version: 3, instructions: agent.instructions });
    const history = await versions(id);
    expect(history.map((item) => item.version)).toEqual([3, 2, 1]);
    expect(history[0]!.changelog).toBe("Rolled back to version 1: worse answers");
    expect(history[1]!.changelog).toBe("Updated instructions");
    expect(history[1]!.instructions).toBe("New instructions");
  });

  it("refuses a rollback from a stale view, to the current version, or to one that is missing", async () => {
    const id = await createAgent();
    await call("PATCH", `/agents/${id}`, { instructions: "Two" });
    const rollback = async (version: number, expected: number) =>
      (await call("POST", `/agents/${id}/versions/${version}/rollback`, { expectedCurrentVersion: expected })).statusCode;
    expect(await rollback(1, 1)).toBe(409);
    expect(await rollback(2, 2)).toBe(409);
    expect(await rollback(9, 2)).toBe(404);
    expect((await versions(id)).length).toBe(2);
  });

  it("can still save after an older version was activated", async () => {
    const id = await createAgent();
    await call("PATCH", `/agents/${id}`, { instructions: "Two" });
    await call("POST", `/agents/${id}/versions/1/activate`);
    const saved = await call("PATCH", `/agents/${id}`, { instructions: "Three" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().version).toBe(3);
  });
});

describe("evaluations", () => {
  async function setup() {
    const id = await createAgent();
    await call("PATCH", `/agents/${id}`, { instructions: "Always apologise." });
    const saved = (await call("POST", `/agents/${id}/datasets`, dataset)).json();
    const evaluate = async (version: number, extra: object = {}, user = AUTHOR) => {
      const response = await call("POST", `/agents/${id}/evaluations`, { datasetId: saved.id, version, ...extra }, user);
      return response;
    };
    const read = async (evaluationId: string) => (await call("GET", `/agents/${id}/evaluations/${evaluationId}`)).json();
    return { id, datasetId: saved.id as string, evaluate, read };
  }

  it("runs each case against the chosen version without tools, and scores the answers", async () => {
    const { evaluate, read } = await setup();
    answer = ({ version }) => ({ output: version === 1 ? "hello there" : "Sorry, hi" });
    const first = (await evaluate(1)).json();
    expect([...started.values()].map((run) => [run.version, run.input, run.disableTools])).toEqual([[1, "hi", true], [1, "bye", true]]);
    expect(await read(first.id)).toMatchObject({ total: 2, pending: 0, passed: 2, failed: 0, passRate: 100, avgDurationMs: 100, promptTokens: 20 });
    const second = (await evaluate(2)).json();
    expect(await read(second.id)).toMatchObject({ version: 2, passed: 0, failed: 2, passRate: 0 });
    // Reading again starts nothing new.
    await read(second.id);
    expect(started.size).toBe(4);
  });

  it("counts a failed run as an error, and keeps results when the dataset is deleted", async () => {
    const { id, datasetId, evaluate, read } = await setup();
    answer = () => ({ status: "failed", error: { message: "model unavailable" } });
    const evaluation = (await evaluate(1)).json();
    expect(await read(evaluation.id)).toMatchObject({ errors: 2, passRate: 0 });
    expect((await call("DELETE", `/agents/${id}/datasets/${datasetId}`)).statusCode).toBe(204);
    const kept = await read(evaluation.id);
    expect(kept.datasetName).toBe("Greetings");
    expect(kept.results[0].error).toBe("model unavailable");
  });

  it("rejects a check without an expected value, and an unknown version", async () => {
    const { id, evaluate } = await setup();
    const bad = await call("POST", `/agents/${id}/datasets`, { name: "x", cases: [{ name: "a", input: "b", check: "equals" }] });
    expect(bad.statusCode).toBe(400);
    expect((await evaluate(9)).statusCode).toBe(404);
  });

  it("applies workspace permissions", async () => {
    const { id, datasetId, evaluate } = await setup();
    expect((await call("GET", `/agents/${id}/datasets`, undefined, VIEWER)).statusCode).toBe(200);
    expect((await call("POST", `/agents/${id}/datasets`, dataset, VIEWER)).statusCode).toBe(403);
    expect((await evaluate(1, {}, VIEWER)).statusCode).toBe(403);
    expect((await evaluate(1, {}, MEMBER)).statusCode).toBe(201);
    expect((await evaluate(1, { allowTools: true }, MEMBER)).statusCode).toBe(403);
    expect((await call("POST", `/agents/${id}/versions/1/rollback`, { expectedCurrentVersion: 2 }, MEMBER)).statusCode).toBe(403);
    expect((await call("GET", `/agents/${id}/datasets`, undefined, AUTHOR, OTHER)).statusCode).toBe(404);
    expect((await call("DELETE", `/agents/${id}/datasets/${datasetId}`, undefined, AUTHOR, OTHER)).statusCode).toBe(404);
  });

  it("audits changes, and the audit cannot be rewritten", async () => {
    const { id, evaluate } = await setup();
    await evaluate(1);
    await call("POST", `/agents/${id}/versions/1/rollback`, { expectedCurrentVersion: 2 });
    const events = (await call("GET", `/agents/${id}/audit`)).json() as { action: string; actorId: string }[];
    expect(events.map((event) => event.action)).toEqual(["version.rolled_back", "evaluation.started", "dataset.created", "version.created"]);
    expect(events[0]!.actorId).toBe(AUTHOR);
    await expect(ctx.db.query("DELETE FROM agent_audit_events WHERE agent_id = $1", [id])).rejects.toThrow(/append-only/);
  });

  it("gives the worker the pinned version's configuration", async () => {
    const { id } = await setup();
    const definition = (version?: number) =>
      ctx.app.inject({ method: "POST", url: `/internal/agents/${id}/definition`, headers: { "x-internal-token": "test-internal-token-of-at-least-32-characters" }, payload: { organizationId: ORG, workspaceId: WORKSPACE, ...(version && { version }) } });
    expect((await definition()).json().version).toBe(2);
    expect((await definition(1)).json()).toMatchObject({ version: 1, instructions: agent.instructions });
    expect((await definition(7)).statusCode).toBe(404);
  });
});
