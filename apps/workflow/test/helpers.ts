import { createPool } from "@agentflow/db";
import type { ResolveEntitlements, ResolveMembership } from "@agentflow/tenancy";
import type { TenantContext } from "@agentflow/types";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

export function testDatabaseUrl() {
  const url = process.env.WORKFLOW_TEST_DATABASE_URL;
  if (!url)
    throw new Error(
      "WORKFLOW_TEST_DATABASE_URL is not set — see .env.example.",
    );
  if (!new URL(url).pathname.endsWith("_test"))
    throw new Error(
      "WORKFLOW_TEST_DATABASE_URL must point to a *_test database.",
    );
  return url;
}
/**
 * Stands in for the auth service. Users listed in `memberships` can use exactly those scopes;
 * anyone else owns a personal workspace whose ids equal their user id.
 */
function fakeMembership(memberships: TenantContext[]): ResolveMembership {
  return async (userId, requested) => {
    const own = memberships.filter((item) => item.userId === userId);
    const scopes = own.length
      ? own
      : [{ organizationId: userId, workspaceId: userId, role: "owner" as const }];
    const match = scopes.find(
      (item) =>
        (!requested.organizationId || item.organizationId === requested.organizationId) &&
        (!requested.workspaceId || item.workspaceId === requested.workspaceId),
    );
    if (!match) return null;
    const { organizationId, workspaceId, role } = match;
    return { organizationId, workspaceId, role };
  };
}
const unlimited: ResolveEntitlements = async () => ({
  planCode: "enterprise",
  planName: "Enterprise",
  entitlements: { agents: -1, workflows: -1, team_members: -1, knowledge_gb: -1 },
});
export async function setupTestApp(memberships: TenantContext[] = [], resolveEntitlements = unlimited) {
  const config = loadConfig({
    INTERNAL_API_TOKEN: "test-internal-token-of-at-least-32-characters",
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    WORKFLOW_DATABASE_URL: testDatabaseUrl(),
  });
  const db = createPool(config.WORKFLOW_DATABASE_URL, { max: 4 });
  const app = buildApp({ config, db, resolveMembership: fakeMembership(memberships), resolveEntitlements });
  await app.ready();
  return {
    app,
    db,
    reset: () => db.query("TRUNCATE workflows CASCADE"),
    close: async () => {
      await app.close();
      await db.end();
    },
  };
}
export const headers = (userId = "11111111-1111-4111-8111-111111111111") => ({
  "x-user-id": userId,
});
export const graph = {
  nodes: [
    {
      id: "input",
      position: { x: 0, y: 0 },
      data: { kind: "input", label: "User input", config: {} },
    },
    {
      id: "output",
      position: { x: 300, y: 0 },
      data: { kind: "output", label: "Output", config: {} },
    },
  ],
  edges: [{ id: "edge-1", source: "input", target: "output" }],
};
export const workflow = {
  name: "Support triage",
  description: "Triage requests",
  icon: "bot",
  color: "blue",
  status: "draft",
  trigger: { type: "manual" },
  tags: ["support"],
  graph,
  settings: {
    model: "gpt-4o-mini",
    temperature: 0.2,
    maxTokens: 1000,
    topP: 1,
    streaming: true,
    memory: false,
    responseFormat: "text",
  },
};
