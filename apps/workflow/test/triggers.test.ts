import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sign } from "../src/modules/triggers/signature.js";
import { headers, setupTestApp, workflow } from "./helpers.js";

const ctx = await setupTestApp();
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

async function createWorkflow(status = "active") {
  const response = await ctx.app.inject({ method: "POST", url: "/workflows", headers: headers(), payload: { ...workflow, status } });
  return `/workflows/${response.json().id}/triggers`;
}
const create = (url: string, payload: object, userId?: string) =>
  ctx.app.inject({ method: "POST", url, headers: headers(userId), payload });

function deliver(path: string, secret: string, body = '{"order":1}', extra: Record<string, string> = {}, at = Date.now()) {
  const timestamp = String(Math.floor(at / 1000));
  return ctx.app.inject({
    method: "POST",
    url: path,
    headers: {
      "content-type": "application/json",
      "x-agentflow-timestamp": timestamp,
      "x-agentflow-signature": sign(secret, timestamp, Buffer.from(body)),
      ...extra,
    },
    payload: body,
  });
}

describe("webhook triggers", () => {
  it("accepts a signed delivery once and never shows the secret again", async () => {
    const url = await createWorkflow();
    const created = (await create(url, { type: "webhook", name: "Orders" })).json();
    expect(created.secret).toMatch(/^whsec_/);
    const listed = await ctx.app.inject({ url, headers: headers() });
    expect(listed.body).not.toContain(created.secret);
    expect((await ctx.db.query("SELECT * FROM workflow_triggers")).rows[0].webhook_secret.toString()).not.toContain("whsec_");

    const at = Date.now();
    const first = await deliver(created.webhookPath, created.secret, '{"order":1}', { "x-agentflow-delivery": "d1" }, at);
    expect(first.statusCode).toBe(202);
    // The same signed request again, and the same delivery id signed afresh.
    const replay = await deliver(created.webhookPath, created.secret, '{"order":1}', {}, at);
    const retry = await deliver(created.webhookPath, created.secret, '{"order":1}', { "x-agentflow-delivery": "d1" }, at + 2000);
    expect([replay.json(), retry.json()]).toEqual([
      { eventId: first.json().eventId, duplicate: true },
      { eventId: first.json().eventId, duplicate: true },
    ]);
    const history = await ctx.app.inject({ url: `${url}/${created.id}/events`, headers: headers() });
    expect(history.json()).toEqual([expect.objectContaining({ source: "webhook", status: "pending" })]);
  });

  it("refuses bad, stale and old signatures, and a disabled webhook", async () => {
    const url = await createWorkflow();
    const created = (await create(url, { type: "webhook", name: "Orders" })).json();
    expect((await deliver(created.webhookPath, "whsec_wrong")).statusCode).toBe(401);
    expect((await deliver(created.webhookPath, created.secret, "{}", {}, Date.now() - 600_000)).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "POST", url: created.webhookPath })).statusCode).toBe(401);
    expect((await deliver(`/hooks/${"x".repeat(32)}`, created.secret)).statusCode).toBe(404);

    const rotated = (await create(`${url}/${created.id}/rotate-secret`, {})).json();
    expect((await deliver(created.webhookPath, created.secret)).statusCode).toBe(401);
    expect((await deliver(created.webhookPath, rotated.secret)).statusCode).toBe(202);
    await ctx.app.inject({ method: "PATCH", url: `${url}/${created.id}`, headers: headers(), payload: { enabled: false } });
    expect((await deliver(created.webhookPath, rotated.secret, '{"order":2}')).statusCode).toBe(409);
  });
});

describe("schedule triggers", () => {
  it("validates, updates, disables and deletes, inside one workspace", async () => {
    const url = await createWorkflow();
    const body = { type: "schedule", name: "Daily", cron: "0 9 * * *", timezone: "Asia/Kolkata" };
    expect((await create(url, { ...body, cron: "* * * * * *" })).statusCode).toBe(400);
    expect((await create(url, { ...body, timezone: "Nowhere/City" })).statusCode).toBe(400);
    const created = (await create(url, body)).json();
    expect(created.nextRunAt).toMatch(/T03:30:00\.000Z$/);

    const patch = (payload: object) =>
      ctx.app.inject({ method: "PATCH", url: `${url}/${created.id}`, headers: headers(), payload });
    expect((await patch({ timezone: "UTC" })).json().nextRunAt).toMatch(/T09:00:00\.000Z$/);
    expect((await patch({ enabled: false })).json().nextRunAt).toBeNull();
    expect((await patch({ enabled: true })).json().nextRunAt).not.toBeNull();

    const stranger = "22222222-2222-4222-8222-222222222222";
    expect((await create(url, body, stranger)).statusCode).toBe(404);
    expect((await ctx.app.inject({ url, headers: headers(stranger) })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "DELETE", url: `${url}/${created.id}`, headers: headers() })).statusCode).toBe(204);
    expect((await ctx.app.inject({ url, headers: headers() })).json()).toEqual([]);
  });
});
