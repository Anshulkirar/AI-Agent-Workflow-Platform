def sub(path, old, new, count=1):
    s = open(path, encoding="utf-8", newline="").read()
    crlf = "\r\n" in s
    s = s.replace("\r\n", "\n")
    assert s.count(old) == count, (path, old, s.count(old))
    s = s.replace(old, new)
    open(path, "w", encoding="utf-8", newline="").write(s.replace("\n", "\r\n") if crlf else s)

w = "apps/worker/src/index.ts"
sub(w, 'import { readFile } from "node:fs/promises";\n', '''import { readFile } from "node:fs/promises";
import { fetchAgentDefinition, runAgent } from "./agent-run.js";
import { createLlmClient } from "./llm/client.js";
import { LlmError } from "./llm/types.js";
''')
sub(w, '      APP_URL: z.string().default("http://localhost:3000"),\n', '''      APP_URL: z.string().default("http://localhost:3000"),
      // An empty value in .env means "not set".
      LLM_MODE: z.preprocess((value) => value || undefined, z.enum(["live", "mock"]).default("live")),
      ANTHROPIC_API_KEY: z.string().trim().optional(),
      OPENAI_API_KEY: z.string().trim().optional(),
''')
sub(w, 'const resolveMembership', '''const llm = createLlmClient({
  mode: env.LLM_MODE,
  anthropicApiKey: env.ANTHROPIC_API_KEY,
  openaiApiKey: env.OPENAI_API_KEY,
});
const resolveMembership''')
sub(w, 'concurrency: env.WORKER_CONCURRENT_JOBS }', 'concurrency: env.WORKER_CONCURRENT_JOBS, llmMode: env.LLM_MODE }')
sub(w, '      : await simulateExecution(row.timeout_ms);', '''      : await runAgent(
          { db, llm, addLog },
          id,
          await fetchAgentDefinition(env.AGENT_SERVICE_URL, row.source_id, tenant),
          row.input,
          row.timeout_ms,
        );''')
s = open(w, encoding="utf-8").read()
a = s.index("async function simulateExecution"); b = s.index("async function addLog")
block = s[a:b]
sub(w, block, "")
sub(w, '''    const retry =
      current.rows[0] && current.rows[0].attempt < current.rows[0].max_attempts;''', '''    // Running again cannot fix a bad key or a rejected request.
    const permanent = error instanceof LlmError && !error.retryable;
    const code = error instanceof LlmError ? error.code : null;
    const retry =
      !permanent && current.rows[0] && current.rows[0].attempt < current.rows[0].max_attempts;''')
sub(w, '''SET status = 'queued', error_message = $2, updated_at''', '''SET status = 'queued', error_message = $2, error_code = $3, updated_at''')
sub(w, '''SET status = 'failed', error_message = $2, completed_at''', '''SET status = 'failed', error_message = $2, error_code = $3, completed_at''')
sub(w, '      [id, message],\n    );\n    await addLog(id, "error", message);', '      [id, message, code],\n    );\n    await addLog(id, "error", message);')
sub(w, 'output?: unknown; error_message?: string };', 'output?: unknown; error?: { message?: string } };')
sub(w, 'throw new Error(run.error_message ?? `Nested run', 'throw new Error(run.error?.message ?? `Nested run')

sub("apps/agent/src/app.ts", '  app.get("/health"', '''  // What the worker needs to execute an agent: the current version snapshot, in this workspace only.
  app.post("/internal/agents/:id/definition", async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const scope = z
      .object({ organizationId: z.uuid(), workspaceId: z.uuid() })
      .parse(request.body);
    const agent = await repository.find(scope, id);
    if (!agent)
      return reply
        .code(404)
        .send({ error: { code: "NOT_FOUND", message: "Agent not found." } });
    const { version, instructions, tools, settings } = agent;
    return { id, version, instructions, tools, settings };
  });
  app.get("/health"''')

r = "apps/execution/src/modules/runs/runs.repository.ts"
sub(r, '  rerun_of: string | null;\n', '  rerun_of: string | null;\n  usage: unknown | null;\n')
sub(r, '    rerunOf: row.rerun_of ?? undefined,\n', '    rerunOf: row.rerun_of ?? undefined,\n    usage: row.usage ?? undefined,\n')
sub(r, '      created_at: Date;\n    }>(', '      created_at: Date;\n      usage: unknown | null;\n    }>(')
sub(r, 'message, step_id, created_at FROM', 'message, step_id, created_at, usage FROM')
sub(r, '      createdAt: log.created_at.toISOString(),\n', '      createdAt: log.created_at.toISOString(),\n      usage: log.usage ?? undefined,\n')

sub(".env.example", "OPENAI_API_KEY=", '''OPENAI_API_KEY=
# live (default) calls the provider of the agent's model; mock answers locally without keys.
LLM_MODE=live''')
sub("docker-compose.yml", '      APP_URL: ${APP_URL:-http://localhost:3000}\n    volumes:\n      - knowledge-data', '''      APP_URL: ${APP_URL:-http://localhost:3000}
      LLM_MODE: ${LLM_MODE:-live}
      ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}
      OPENAI_API_KEY: ${OPENAI_API_KEY:-}
    volumes:
      - knowledge-data''')
sub("apps/worker/package.json", '"typecheck": "tsc --noEmit",', '"typecheck": "tsc --noEmit && tsc --noEmit -p test",\n    "test": "tsx --test test/*.test.ts",')
