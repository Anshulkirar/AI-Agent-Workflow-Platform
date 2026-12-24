import type { Queryable } from "@agentflow/db";

export async function enqueue(
  db: Queryable,
  input: {
    dedupeKey: string;
    recipientEmail: string;
    recipientName?: string;
    template: string;
    subject: string;
    variables?: unknown;
    locale?: string;
  },
) {
  await db.query(
    `INSERT INTO notification_outbox
       (dedupe_key,recipient_email,recipient_name,template,subject,variables,locale)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (recipient_email,dedupe_key) DO NOTHING`,
    [input.dedupeKey, input.recipientEmail.toLowerCase(), input.recipientName ?? "", input.template, input.subject, JSON.stringify(input.variables ?? {}), input.locale ?? "en-US"],
  );
}
