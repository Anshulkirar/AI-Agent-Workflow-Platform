import { createLogger, initErrorReporting, newTraceId, reportError, traceIdForRun, withContext } from "@agentflow/observability";
import { createPool } from "@agentflow/db";
import { fetchPublicUrl } from "@agentflow/safe-fetch";
import { createEntitlementsResolver, createMembershipResolver, internalHeaders, recordUrlSize, storageLimitBytes, storageLimitMessage, tenantHeaders } from "@agentflow/tenancy";
import { can, type TenantScope } from "@agentflow/types";
import { Redis } from "ioredis";
import { z } from "zod";
import { createLocalStorage } from "@agentflow/storage";
import { createEmbeddingProvider, toVector } from "@agentflow/embeddings";
import { backfillEmbeddings } from "./knowledge/backfill.js";
import { extractFile, normalizeText, splitText, stripHtml } from "./knowledge/extract.js";
import { fetchAgentDefinition, runAgent } from "./agent-run.js";
import { createLlmClient } from "./llm/client.js";
import { createToolsClient } from "./tools-client.js";
import { createKnowledgeClient } from "./knowledge-client.js";
import { LlmError } from "./llm/types.js";
import { emailVariables } from "./email-variables.js";
import { createMeter, CreditsExhaustedError } from "./metering.js";
import { createLlmBilling } from "./llm-billing.js";
import { startConsumers, type Source } from "./consumer.js";
import { createQueue } from "./queue.js";
import { executeLocalNode, WorkflowPaused, type WorkflowGraph, type WorkflowNode } from "./workflow-engine.js";
import { cancelOrphans, linkChild, runChildNode, runDelayNode, runWorkflowSegment, saveNodeRun, wakeRuns, type FlowRun } from "./flow-nodes.js";
import { expireApprovals, notifyApprovers, pauseRun } from "./approvals.js";
import { beginRun, completeRun, endAttempt, failRun, unfinishedRuns } from "./run-state.js";

const env = z
  .object({
    EXECUTION_DATABASE_URL: z.string().min(1),
    AUTH_DATABASE_URL: z.string().optional(),
      KNOWLEDGE_DATABASE_URL: z.string().min(1).optional(),
    REDIS_URL: z.string().min(1),
    INTERNAL_API_TOKEN: z.string().min(32, "INTERNAL_API_TOKEN must contain at least 32 characters"),
    AUTH_SERVICE_URL: z.string().default("http://127.0.0.1:4001"),
      WORKFLOW_SERVICE_URL: z.string().default("http://127.0.0.1:4002"),
      AGENT_SERVICE_URL: z.string().default("http://127.0.0.1:4003"),
      EXECUTION_SERVICE_URL: z.string().default("http://127.0.0.1:4004"),
      TOOLS_SERVICE_URL: z.string().default("http://127.0.0.1:4005"),
      KNOWLEDGE_SERVICE_URL: z.string().default("http://127.0.0.1:4006"),
      AGENT_RETRIEVAL_TOP_K: z.preprocess((value) => value || undefined, z.coerce.number().int().min(1).max(20).default(5)),
      WORKER_CONCURRENT_JOBS: z.coerce.number().int().min(1).max(32).default(4),
      // A job whose worker is silent this long is given to another one.
      QUEUE_LEASE_MS: z.preprocess((value) => value || undefined, z.coerce.number().int().min(5000).default(30_000)),
      QUEUE_MAX_DELIVERIES: z.preprocess((value) => value || undefined, z.coerce.number().int().min(1).max(20).default(3)),
      // Keep below the container's stop grace period.
      SHUTDOWN_TIMEOUT_MS: z.preprocess((value) => value || undefined, z.coerce.number().int().min(0).default(25_000)),
      EMAIL_PROVIDER: z.enum(["console","resend","sendgrid"]).default("console"),
      EMAIL_FROM: z.string().default("notifications@agentflow.local"),
      RESEND_API_KEY: z.string().optional(),
      SENDGRID_API_KEY: z.string().optional(),
      APP_URL: z.string().default("http://localhost:3000"),
      // An empty value in .env means "not set".
      KNOWLEDGE_STORAGE_DIR: z.preprocess((value) => value || undefined, z.string().default("./storage/knowledge")),
      EMBEDDING_PROVIDER: z.preprocess((value) => value || undefined, z.enum(["openai", "mock"]).default("openai")),
      EMBEDDING_MODEL: z.preprocess((value) => value || undefined, z.string().optional()),
      EMBEDDINGS_BASE_URL: z.preprocess((value) => value || undefined, z.string().optional()),
      LLM_MODE: z.preprocess((value) => value || undefined, z.enum(["live", "mock"]).default("live")),
      ANTHROPIC_API_KEY: z.string().trim().optional(),
      OPENAI_API_KEY: z.string().trim().optional(),
      AGENT_MAX_TOOL_ITERATIONS: z.preprocess((value) => value || undefined, z.coerce.number().int().min(1).max(50).default(8)),
      AGENT_MAX_TOTAL_TOKENS: z.preprocess((value) => value || undefined, z.coerce.number().int().min(1000).default(100_000)),
  })
  .parse(process.env);
const log = createLogger("worker");
initErrorReporting("worker", log);
/** One event per line: { level, event, ...fields }. */
function emit({ level, event, ...fields }: { level: string; event: string } & Record<string, unknown>) {
  log[level === "error" ? "error" : "info"]({ event, ...fields }, event);
}
const llm = createLlmClient({
  mode: env.LLM_MODE,
  anthropicApiKey: env.ANTHROPIC_API_KEY,
  openaiApiKey: env.OPENAI_API_KEY,
});
const { meter, chargeRun, chargeToolCall } = createMeter(env.AUTH_SERVICE_URL, env.INTERNAL_API_TOKEN);
const tools = createToolsClient(env.TOOLS_SERVICE_URL, env.INTERNAL_API_TOKEN);
const knowledge = createKnowledgeClient(env.KNOWLEDGE_SERVICE_URL, env.INTERNAL_API_TOKEN);
const resolveMembership = createMembershipResolver(env.AUTH_SERVICE_URL, env.INTERNAL_API_TOKEN);
const resolveEntitlements = createEntitlementsResolver(env.AUTH_SERVICE_URL, env.INTERNAL_API_TOKEN);
const db = createPool(env.EXECUTION_DATABASE_URL);
const authDb = env.AUTH_DATABASE_URL ? createPool(env.AUTH_DATABASE_URL) : null;
const knowledgeDb = env.KNOWLEDGE_DATABASE_URL ? createPool(env.KNOWLEDGE_DATABASE_URL) : null;
const embedder = createEmbeddingProvider({
  provider: env.EMBEDDING_PROVIDER,
  apiKey: env.OPENAI_API_KEY,
  model: env.EMBEDDING_MODEL,
  baseUrl: env.EMBEDDINGS_BASE_URL,
});
const knowledgeFiles = createLocalStorage(env.KNOWLEDGE_STORAGE_DIR);
const llmBilling = createLlmBilling(db, env.AUTH_SERVICE_URL, env.INTERNAL_API_TOKEN);
// Re-sends model usage that could not be billed when it happened.
let flushing = false;
setInterval(() => {
  if (flushing) return;
  flushing = true;
  llmBilling.flush()
    .catch((error) => emit({ level: "error", event: "llm_billing_flush_failed", error: error instanceof Error ? error.message : String(error) }))
    .finally(() => { flushing = false; });
}, 30_000).unref();
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queueOptions = { leaseMs: env.QUEUE_LEASE_MS, maxDeliveries: env.QUEUE_MAX_DELIVERIES };
const executionQueue = createQueue(redis, "agentflow:execution:queue", queueOptions);
const knowledgeQueue = createQueue(redis, "agentflow:knowledge:queue", queueOptions);
const emailQueue = createQueue(redis, "agentflow:notifications:email", queueOptions);
emit({ level: "info", event: "worker_started", concurrency: env.WORKER_CONCURRENT_JOBS, llmMode: env.LLM_MODE });

// Chunks indexed before pgvector, or with another model, are not searchable until embedded again.
if (knowledgeDb) {
  backfillEmbeddings(knowledgeDb, embedder).then(
    (chunks) => chunks && emit({ level: "info", event: "embeddings_backfilled", chunks }),
    // Retried at the next start.
    (error) => emit({ level: "error", event: "embedding_backfill_failed", error: error instanceof Error ? error.message : String(error) }),
  );
}

if (authDb) {
  const notificationPoll = setInterval(async () => {
    try {
      await authDb.query(
        `UPDATE notification_outbox SET status='pending',updated_at=now()
         WHERE status='processing' AND updated_at < now()-interval '15 minutes'`,
      );
      const pending = await authDb.query<{ id: string }>(
        `SELECT id FROM notification_outbox
         WHERE status='pending' AND next_attempt_at<=now()
         ORDER BY created_at LIMIT 100`,
      );
      if (pending.rows.length) await redis.rpush(emailQueue.name, ...pending.rows.map((row) => row.id));
      await authDb.query(
        `INSERT INTO notification_outbox (dedupe_key,recipient_email,recipient_name,template,subject,variables)
         SELECT 'renewal_reminder:' || s.organization_id || ':' || s.current_period_end::date,
                u.email,u.name,'renewal_reminder','Subscription renewal reminder','{}'::jsonb
         FROM organization_subscriptions s
         JOIN memberships m ON m.organization_id=s.organization_id AND m.role IN ('owner','admin')
         JOIN users u ON u.id=m.user_id
         WHERE s.status='active' AND s.current_period_end BETWEEN now() AND now()+interval '7 days'
         ON CONFLICT (recipient_email,dedupe_key) DO NOTHING`,
      );
    } catch (error) {
      emit({ level:"error", event:"notification_poll_failed", error:error instanceof Error ? error.message : String(error) });
    }
  }, 2000);
  notificationPoll.unref();
}

async function processEmail(id: string) {
  if (!authDb) return;
  const claimed = await authDb.query<{
    id: string; recipient_email: string; recipient_name: string; template: string; subject: string; variables: Record<string, unknown>; locale: string; attempts: number; max_attempts: number;
  }>(
    `UPDATE notification_outbox SET status='processing',attempts=attempts+1,updated_at=now()
     WHERE id=$1 AND status='pending'
     RETURNING id,recipient_email,recipient_name,template,subject,variables,locale,attempts,max_attempts`,
    [id],
  );
  const notification = claimed.rows[0];
  if (!notification) return;
  try {
    const variables = await emailVariables(notification, {
      url: env.AUTH_SERVICE_URL,
      headers: internalHeaders(env.INTERNAL_API_TOKEN),
    });
    if (!variables) {
      await authDb.query(
        "UPDATE notification_outbox SET status='failed',failed_at=now(),updated_at=now(),last_error='No longer valid' WHERE id=$1",
        [id],
      );
      return;
    }
    const body = renderEmail(notification.template, variables, notification.locale);
    await sendEmail(notification.recipient_email, notification.recipient_name, notification.subject, body);
    await authDb.query(
      "UPDATE notification_outbox SET status='sent',sent_at=now(),updated_at=now(),last_error=NULL WHERE id=$1",
      [id],
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Email delivery failed";
    const attempts = notification.attempts;
    if (attempts >= notification.max_attempts) {
      await authDb.query(
        "UPDATE notification_outbox SET status='failed',failed_at=now(),updated_at=now(),last_error=$2 WHERE id=$1",
        [id, message],
      );
    } else {
      const delaySeconds = Math.min(3600, 30 * (2 ** (attempts - 1)));
      await authDb.query(
        "UPDATE notification_outbox SET status='pending',next_attempt_at=now()+make_interval(secs=>$2),updated_at=now(),last_error=$3 WHERE id=$1",
        [id, delaySeconds, message],
      );
    }
  }
}

function renderEmail(template: string, variables: Record<string, unknown>, locale: string) {
  const templates: Record<string, string> = {
    welcome: "Welcome to AgentFlow, {{name}}.",
    organization_invitation: "You have been invited to join {{organization}} as {{role}}. Open your invitation in AgentFlow.",
    password_reset: "Reset your AgentFlow password: {{resetUrl}}\n\nThe link works once and expires one hour after you asked for it. If you didn't ask, ignore this email.",
    subscription_activated: "Your {{planCode}} subscription is active.",
    subscription_cancelled: "Your subscription cancellation has been requested.",
    subscription_reactivated: "Your subscription has been reactivated.",
    payment_successful: "Your payment of {{amount}} {{currency}} was successful.",
    payment_failed: "Your payment could not be processed.",
    low_credits: "Your organization has {{balance}} credits remaining.",
    usage_limit: "Your organization usage limit has been reached.",
    renewal_reminder: "Your subscription renews soon.",
    approval_requested: "The workflow \"{{workflow}}\" is waiting for your approval: {{url}}",
  };
  const indian: Record<string, string> = {
    welcome: "AgentFlow में आपका स्वागत है, {{name}}.",
    password_reset: "अपना AgentFlow पासवर्ड रीसेट करें: {{resetUrl}}",
    subscription_activated: "आपका {{planCode}} सब्सक्रिप्शन सक्रिय है.",
    payment_successful: "{{amount}} {{currency}} का आपका भुगतान सफल हुआ.",
  };
  const localized = locale.toLowerCase().startsWith("hi") ? indian : templates;
  const text = localized[template] ?? templates[template] ?? "Notification from AgentFlow";
  return text.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => String(variables[key] ?? ""));
}

async function sendEmail(to: string, name: string, subject: string, text: string) {
  if (env.EMAIL_PROVIDER === "console") {
  // The text can hold secrets such as reset links, so only a development worker prints it.
    console.log(JSON.stringify({ level:"info", event:"email_console", to, subject, ...(process.env.NODE_ENV !== "production" && { text }) }));
    return;
  }
  const recipient = name ? `${name} <${to}>` : to;
  if (env.EMAIL_PROVIDER === "resend") {
    if (!env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is not configured");
    const response = await fetch("https://api.resend.com/emails", {
      method:"POST",
      headers:{ authorization:`Bearer ${env.RESEND_API_KEY}`, "content-type":"application/json" },
      body:JSON.stringify({ from:env.EMAIL_FROM, to:[recipient], subject, text }),
    });
    if (!response.ok) throw new Error(`Resend returned ${response.status}`);
    return;
  }
  if (!env.SENDGRID_API_KEY) throw new Error("SENDGRID_API_KEY is not configured");
  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method:"POST",
    headers:{ authorization:`Bearer ${env.SENDGRID_API_KEY}`, "content-type":"application/json" },
    body:JSON.stringify({ from:{ email:env.EMAIL_FROM }, personalizations:[{ to:[{ email:to, name:name || undefined }] }], subject, content:[{ type:"text/plain", value:text }] }),
  });
  if (!response.ok) throw new Error(`SendGrid returned ${response.status}`);
}

const sources: Source[] = [
  {
    queue: executionQueue,
    handle: (id) => withContext({ runId: id, traceId: traceIdForRun(id) }, () => execute(id)),
    onDead: async (id) => {
      const message = "The run could not be processed after repeated attempts.";
      if (await failRun(db, id, message, "DEAD_LETTERED")) await addLog(id, "error", message);
    },
  },
];
// A queue this worker cannot serve is left for one that can.
if (knowledgeDb) {
  sources.push({
    queue: knowledgeQueue,
    handle: (id) => withContext({ jobId: id, traceId: newTraceId() }, () => processKnowledge(id)),
    onDead: async (id) => {
      await knowledgeDb.query("UPDATE knowledge_sources SET status = 'failed', error_message = 'Processing failed repeatedly.', updated_at = now() WHERE id = $1 AND status <> 'ready'", [id]);
    },
  });
}
if (authDb) {
  sources.push({
    queue: emailQueue,
    handle: (id) => withContext({ jobId: id, traceId: newTraceId() }, () => processEmail(id)),
    onDead: async (id) => {
      await authDb.query("UPDATE notification_outbox SET status = 'failed', failed_at = now(), updated_at = now(), last_error = 'Delivery failed repeatedly' WHERE id = $1 AND status <> 'sent'", [id]);
    },
  });
}
const consumers = startConsumers(sources, {
  concurrency: env.WORKER_CONCURRENT_JOBS,
  log: (level, event, fields) => emit({ level, event, ...fields }),
});

// Catches runs that were saved but never reached the queue.
const sweep = async () => {
  try {
    for (const id of await unfinishedRuns(db)) {
      if (await executionQueue.ensure(id)) emit({ level: "info", event: "run_requeued", id });
    }
  } catch (error) {
    emit({ level: "error", event: "run_sweep_failed", error: error instanceof Error ? error.message : String(error) });
  }
};
setInterval(sweep, 60_000).unref();
void sweep();

const notify = () => notifyApprovers(db, { url: env.AUTH_SERVICE_URL, token: env.INTERNAL_API_TOKEN }, env.APP_URL)
  .catch((error) => emit({ level: "error", event: "approval_notification_failed", error: error instanceof Error ? error.message : String(error) }));
let checkingApprovals = false;
setInterval(async () => {
  if (checkingApprovals) return;
  checkingApprovals = true;
  try {
    for (const id of await expireApprovals(db)) await addLog(id, "error", "The approval request timed out.");
    await notify();
  } catch (error) {
    emit({ level: "error", event: "approval_expiry_failed", error: error instanceof Error ? error.message : String(error) });
  } finally {
    checkingApprovals = false;
  }
}, 15_000).unref();

// Resumes runs whose delay or child run is over, and cancels children of runs that ended badly.
let waking = false;
setInterval(async () => {
  if (waking) return;
  waking = true;
  try {
    await cancelOrphans(db);
    for (const id of await wakeRuns(db)) await redis.rpush(executionQueue.name, id);
  } catch (error) {
    emit({ level: "error", event: "wake_failed", error: error instanceof Error ? error.message : String(error) });
  } finally {
    waking = false;
  }
}, 1000).unref();

async function execute(id: string): Promise<"retry" | void> {
  const run = await db.query<{
    timeout_ms: number;
    source_type: string;
    source_id: string;
    input: unknown;
    user_id: string;
    organization_id: string;
    workspace_id: string;
    agent_version: number | null;
    tools_disabled: boolean;
  }>(
    "SELECT timeout_ms, source_type, source_id, input, user_id, organization_id, workspace_id, agent_version, tools_disabled FROM execution_runs WHERE id = $1",
    [id],
  );
  const row = run.rows[0];
  if (!row) return;
  const started = await beginRun(db, id, env.QUEUE_MAX_DELIVERIES);
  if (!started) return;
  if ("failed" in started) {
    await addLog(id, "error", started.failed);
    return;
  }
  const { attempt } = started;
  await addLog(id, "info", "Execution started");

  try {
    // The job may have waited in the queue: whoever started it must still be allowed to run things here.
    const tenant = { userId: row.user_id, organizationId: row.organization_id, workspaceId: row.workspace_id };
    const membership = await resolveMembership(tenant.userId, {
      organizationId: tenant.organizationId,
      workspaceId: tenant.workspaceId,
    });
    if (!membership || !can(membership.role, "runs:create")) {
      throw new Error("The user who started this run no longer has access to the workspace");
    }
    await chargeRun(tenant, id, row.source_type === "workflow" ? "workflow" : "agent");
    const output = row.source_type === "workflow"
      ? await executeWorkflow({ ...tenant, id, attempt, timeoutMs: row.timeout_ms }, row.source_id, row.input)
      : await runAgent(
          {
            db,
            llm,
            tools,
            knowledge: { client: knowledge, topK: env.AGENT_RETRIEVAL_TOP_K },
            addLog,
            saveToolStep: (runId, step) =>
              saveNodeRun(db, runId, { id: step.id, data: { kind: "tool", label: step.name } }, step.status, step.input, step.output, step.error, 1),
            beforeToolCall: (runId, callNumber) => chargeToolCall(tenant, runId, callNumber),
            billing: {
              assertCredits: () => llmBilling.assertCredits(tenant.organizationId),
              record: (runId, stepId, call) => llmBilling.record(tenant, runId, stepId, call),
            },
            limits: { maxToolIterations: env.AGENT_MAX_TOOL_ITERATIONS, maxTotalTokens: env.AGENT_MAX_TOTAL_TOKENS },
          },
          { runId: id, tenant },
          {
            ...(await fetchAgentDefinition(env.AGENT_SERVICE_URL, env.INTERNAL_API_TOKEN, row.source_id, tenant, row.agent_version ?? undefined)),
            toolsDisabled: row.tools_disabled,
          },
          row.input,
          row.timeout_ms,
        );
    if (await completeRun(db, id, attempt, output)) await addLog(id, "success", "Execution completed");
  } catch (error) {
    if (error instanceof WorkflowPaused) {
      const paused = await pauseRun(
        db,
        { id, attempt, userId: row.user_id, organizationId: row.organization_id, workspaceId: row.workspace_id },
        error.graph,
        error.requests,
      );
      if (paused) {
        if (error.requests.length) {
          await addLog(id, "info", `Waiting for approval: ${error.requests.map(({ node }) => node.data.label || node.id).join(", ")}`);
          await notify();
        } else {
          await addLog(id, "info", "Waiting for a delay or a sub-workflow");
        }
      }
      return;
    }
    const message = error instanceof Error ? error.message : "Execution failed";
    // Running again cannot fix a bad key or a rejected request.
    const unpaid = error instanceof CreditsExhaustedError;
    const permanent = unpaid || (error instanceof LlmError && !error.retryable);
    const code = unpaid ? "PAYMENT_REQUIRED" : error instanceof LlmError ? error.code : null;
    const outcome = await endAttempt(db, id, attempt, message, code, permanent);
    if (!outcome) return; // cancelled, or another worker has taken the run over
    // Everything needed to find and reproduce the failure, without the run's input or output.
    const context = {
      runId: id,
      sourceType: row.source_type,
      sourceId: row.source_id,
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      attempt,
      outcome,
      code: code ?? "EXECUTION_FAILED",
    };
    log.error({ err: error, event: "run_failed", ...context }, "run_failed");
    // Running out of credits is the customer's state, not a fault; retries are reported once, at the end.
    if (outcome === "failed" && !unpaid) reportError(error, context);
    await addLog(id, "error", message);
    if (outcome === "retry") return "retry";
  }
}

async function addLog(id: string, level: string, message: string) {
  await db.query(
    "INSERT INTO execution_logs (run_id, at_ms, level, message) SELECT $1, GREATEST(0, EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::integer, $2, $3 FROM execution_runs WHERE id = $1",
    [id, level, message],
  );
}

async function processKnowledge(id: string) {
  if (!knowledgeDb) return;
  const sourceResult = await knowledgeDb.query<{
    type: string;
    file_kind: string | null;
    storage_path: string | null;
    source_url: string | null;
    text_content: string | null;
    status: string;
    organization_id: string;
    workspace_id: string;
  }>("SELECT type, file_kind, storage_path, source_url, text_content, status, organization_id, workspace_id FROM knowledge_sources WHERE id = $1", [id]);
  const source = sourceResult.rows[0];
  if (!source || source.status === "ready") return;
  const owner = { organizationId: source.organization_id, workspaceId: source.workspace_id };

  try {
    await meter(owner, "document_processing", 1, `knowledge-document:${id}`);
    await knowledgeDb.query(
      "UPDATE knowledge_sources SET status = 'processing', attempts = attempts + 1, stage = CASE WHEN type = 'file' THEN 'parsing' WHEN type = 'url' THEN 'crawling' ELSE 'chunking' END, progress = 10, updated_at = now() WHERE id = $1",
      [id],
    );
    let text = source.text_content ?? "";
    let pages: number | null = null;
    if (source.type === "url") {
      // The URL is user input: only public addresses, on every redirect.
      text = stripHtml((await fetchPublicUrl(source.source_url!)).body);
      const plan = await resolveEntitlements(owner.organizationId);
      const size = { id, workspaceId: owner.workspaceId, bytes: Buffer.byteLength(text), maxBytes: storageLimitBytes(plan) };
      if (!(await recordUrlSize(knowledgeDb, size))) throw new Error(storageLimitMessage(plan));
    }
    if (source.type === "file") {
      const data = await knowledgeFiles.get(source.storage_path!).catch(() => {
        throw new Error("The uploaded file is missing from storage. Delete this source and upload it again.");
      });
      const extracted = await extractFile(source.file_kind ?? "", data);
      text = extracted.text;
      pages = extracted.pages ?? null;
    } else {
      text = normalizeText(text);
    }
    if (!text) throw new Error("No text could be extracted from the source.");

    await knowledgeDb.query("UPDATE knowledge_sources SET stage = 'chunking', progress = 45, updated_at = now() WHERE id = $1", [id]);
    const chunks = splitText(text);
    await knowledgeDb.query("UPDATE knowledge_sources SET stage = 'embedding', progress = 75, updated_at = now() WHERE id = $1", [id]);
    // Before the transaction, so no connection is held while the provider answers.
    const vectors = await embedder.embed(chunks);
    // All chunks or none: a failure part-way must not leave half a document searchable.
    const client = await knowledgeDb.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM knowledge_chunks WHERE source_id = $1", [id]);
      for (let index = 0; index < chunks.length; index++) {
        await client.query(
          "INSERT INTO knowledge_chunks (source_id, chunk_index, content, token_count, embedding, embedding_model) VALUES ($1,$2,$3,$4,$5,$6)",
          [id, index, chunks[index]!, Math.max(1, Math.round(chunks[index]!.length / 4)), toVector(vectors[index]!), embedder.model],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await knowledgeDb.query(
      `UPDATE knowledge_sources SET status = 'ready', stage = 'indexing', progress = 100,
       chunk_count = $2, token_count = $3, preview = $4, pages = $5, processed_at = now(),
       error_message = NULL, updated_at = now() WHERE id = $1`,
      [id, chunks.length, Math.max(1, Math.round(text.length / 4)), text.slice(0, 2000), pages],
    );
    await knowledgeDb.query("UPDATE knowledge_sources SET stage = NULL, updated_at = now() WHERE id = $1", [id]);
    await meter(owner, "knowledge_storage", Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / (1024 * 1024))), `knowledge-storage:${id}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Knowledge processing failed";
    await knowledgeDb.query(
      "UPDATE knowledge_sources SET status = 'failed', error_message = $2, updated_at = now() WHERE id = $1",
      [id, message],
    );
  }
}

type RunTenant = TenantScope & { userId: string };

async function lookupWorkflow(workflowId: string, scope: TenantScope, version?: number) {
  const response = await fetch(`${env.WORKFLOW_SERVICE_URL.replace(/\/$/, "")}/internal/workflows/${workflowId}/lookup`, {
    method: "POST",
    headers: { "content-type": "application/json", ...internalHeaders(env.INTERNAL_API_TOKEN) },
    body: JSON.stringify({ organizationId: scope.organizationId, workspaceId: scope.workspaceId, ...(version && { version }) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Workflow source returned ${response.status}`);
  return await response.json() as { name: string; version: number; graph: WorkflowGraph };
}

async function executeWorkflow(run: FlowRun, workflowId: string, input: unknown) {
  const output = await runWorkflowSegment(db, run, input, () => lookupWorkflow(workflowId, run),
    (node, nodeInput, remainingMs) => executeWorkflowNode(run, node, nodeInput, remainingMs));
  await db.query("UPDATE execution_runs SET output=$2 WHERE id=$1", [run.id, JSON.stringify(output)]);
  return output;
}

async function executeWorkflowNode(run: FlowRun, node: WorkflowNode, input: unknown, timeoutMs: number): Promise<unknown> {
  const runId = run.id;
  const tenant: RunTenant = { userId: run.userId, organizationId: run.organizationId, workspaceId: run.workspaceId };
  const kind = node.data.kind;
  const local = executeLocalNode(node, input);
  if (local) return local.output;
  if (kind === "delay") return runDelayNode(db, runId, node, input);
  if (kind === "subworkflow" || kind === "loop") {
    return runChildNode({ db, lookupWorkflow, enqueue: (id) => redis.rpush(executionQueue.name, id) }, run, node, input);
  }
  if (kind === "tool") {
    const id = node.data.toolId;
    if (!id) throw new Error("Tool node has no toolId");
    await chargeToolCall(tenant, runId, node.id);
    const response = await fetch(`${env.TOOLS_SERVICE_URL.replace(/\/$/, "")}/internal/tools/${id}/execute`, {
      method: "POST",
      headers: { "content-type": "application/json", ...internalHeaders(env.INTERNAL_API_TOKEN) },
      body: JSON.stringify({ ...tenant, input: input ?? {} }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Tool returned ${response.status}`);
    const executed = await response.json() as { result: unknown };
    return executed.result;
  }
  if (kind === "agent" || kind === "llm") {
    const agentId = String(node.data.config?.agentId ?? "");
    if (kind === "agent" && !agentId) throw new Error("Agent node has no agentId");
    const response = await authenticatedFetch(`${env.EXECUTION_SERVICE_URL.replace(/\/$/, "")}/runs`, tenant, {
      method: "POST",
      body: JSON.stringify({ sourceType: "agent", sourceId: agentId || "00000000-0000-0000-0000-000000000000", input: typeof input === "string" ? input : JSON.stringify(input), timeoutMs: Math.min(timeoutMs, 300000), maxAttempts: 1 }),
      // A retried workflow gets the same child run back, so the node is not paid for twice.
      headers: { "content-type": "application/json", "idempotency-key": `node:${runId}:${node.id}` },
    });
    if (!response.ok) throw new Error(`Agent execution returned ${response.status}`);
    const child = await response.json() as { id: string; status: string };
    await linkChild(db, runId, node.id, child.id);
    if (child.status === "failed" || child.status === "cancelled") await requeue(child.id);
    return pollRun(child.id, tenant, timeoutMs);
  }
  throw new Error(`Unsupported workflow node kind: ${kind}`);
}

/** Runs an earlier attempt's unsuccessful child again, under the same id and therefore the same charge. */
async function requeue(runId: string) {
  const reset = await db.query(
    `UPDATE execution_runs SET status = 'queued', attempt = 0, error_code = NULL, error_message = NULL,
     started_at = NULL, completed_at = NULL, updated_at = now() WHERE id = $1 AND status IN ('failed', 'cancelled')`,
    [runId],
  );
  if (reset.rowCount) await redis.rpush(executionQueue.name, runId);
}

/** Calls a service as the run's user, inside the run's workspace. The service re-checks both. */
async function authenticatedFetch(url: string, tenant: RunTenant, init?: RequestInit) {
  return fetch(url, {
    ...init,
    headers: { ...(init?.headers ?? {}), ...tenantHeaders(tenant) },
    signal: AbortSignal.timeout(Math.max(100, 30000)),
  });
}

async function pollRun(runId: string, tenant: RunTenant, timeoutMs: number) {
  const deadline = Date.now() + Math.min(timeoutMs, 300000);
  while (Date.now() < deadline) {
    const response = await authenticatedFetch(`${env.EXECUTION_SERVICE_URL.replace(/\/$/, "")}/runs/${runId}`, tenant);
    if (!response.ok) throw new Error(`Nested run returned ${response.status}`);
    const run = await response.json() as { status: string; output?: unknown; error?: { message?: string } };
    if (run.status === "completed") return run.output ?? {};
    if (run.status === "failed" || run.status === "cancelled") throw new Error(run.error?.message ?? `Nested run ${run.status}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Agent execution timed out");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void consumers.stop(env.SHUTDOWN_TIMEOUT_MS)
      .then(() => Promise.all([redis.quit(), db.end(), knowledgeDb ? knowledgeDb.end() : Promise.resolve(), authDb ? authDb.end() : Promise.resolve()]))
      .then(() => process.exit(0))
      .catch((error) => {
        reportError(error);
        emit({ level: "error", event: "shutdown_failed", error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      });
  });
}
