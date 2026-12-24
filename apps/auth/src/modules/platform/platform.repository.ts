import type { Queryable } from "@agentflow/db";

export async function isPlatformAdmin(db: Queryable, userId: string) {
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM platform_administrators WHERE user_id=$1",
    [userId],
  );
  return Boolean(rows[0]);
}

export async function bootstrapPlatformAdmin(db: Queryable, email: string) {
  await db.query(
    `INSERT INTO platform_administrators (user_id)
     SELECT id FROM users WHERE email=$1
     ON CONFLICT (user_id) DO NOTHING`,
    [email],
  );
}

export async function overview(db: Queryable) {
  const [users, organizations, subscriptions, payments, failedPayments, usage] = await Promise.all([
    db.query<{ total_users: string; suspended_users: string }>(
      "SELECT count(*)::text total_users, count(*) FILTER (WHERE suspended_at IS NOT NULL)::text suspended_users FROM users",
    ),
    db.query<{ total_organizations: string }>("SELECT count(*)::text total_organizations FROM organizations"),
    db.query<{ active_subscriptions: string; free_customers: string; paid_customers: string }>(
      `SELECT count(*) FILTER (WHERE status IN ('active','trialing'))::text active_subscriptions,
              count(*) FILTER (WHERE plan_code='free')::text free_customers,
              count(*) FILTER (WHERE plan_code<> 'free')::text paid_customers
       FROM organization_subscriptions`,
    ),
    db.query<{ payment_count: string; succeeded_amount_minor: string }>(
      `SELECT count(*)::text payment_count, COALESCE(sum(amount_minor) FILTER (WHERE status='succeeded'),0)::text succeeded_amount_minor
       FROM payments`,
    ),
    db.query<{ failed_attempts: string }>(
      `SELECT count(*)::text failed_attempts FROM payment_attempts WHERE status='failed'`,
    ),
    db.query<{ usage_rows: string; credits_dedicated: string }>(
      `SELECT count(*)::text usage_rows, COALESCE(sum(credits) FILTER (WHERE credits < 0),0)::text credits_dedicated
       FROM usage_ledger`,
    ),
  ]);
  const mrr = await db.query<{ mrr_minor: string }>(
    `SELECT COALESCE(sum(
       CASE WHEN s.billing_interval='yearly' THEN COALESCE(p.yearly_cents,0)/12
            ELSE COALESCE(p.monthly_cents,0) END
     ) FILTER (WHERE s.status IN ('active','trialing') AND s.plan_code<> 'free'),0)::text mrr_minor
     FROM organization_subscriptions s JOIN subscription_plans p ON p.code=s.plan_code`,
  );
  return {
    users: {
      total: Number(users.rows[0]?.total_users ?? 0),
      suspended: Number(users.rows[0]?.suspended_users ?? 0),
    },
    organizations: Number(organizations.rows[0]?.total_organizations ?? 0),
    subscriptions: {
      active: Number(subscriptions.rows[0]?.active_subscriptions ?? 0),
      freeCustomers: Number(subscriptions.rows[0]?.free_customers ?? 0),
      paidCustomers: Number(subscriptions.rows[0]?.paid_customers ?? 0),
    },
    revenue: {
      mrrMinor: Number(mrr.rows[0]?.mrr_minor ?? 0),
      arrMinor: Number(mrr.rows[0]?.mrr_minor ?? 0) * 12,
    },
    payments: {
      count: Number(payments.rows[0]?.payment_count ?? 0),
      succeededAmountMinor: Number(payments.rows[0]?.succeeded_amount_minor ?? 0),
      failedAttempts: Number(failedPayments.rows[0]?.failed_attempts ?? 0),
    },
    usage: {
      ledgerRows: Number(usage.rows[0]?.usage_rows ?? 0),
      creditsDeducted: Math.abs(Number(usage.rows[0]?.credits_dedicated ?? 0)),
    },
  };
}

export async function users(db: Queryable) {
  const { rows } = await db.query(
    `SELECT u.id,u.email,u.name,u.role,u.created_at,u.suspended_at,
            (SELECT count(*)::int FROM platform_administrators p WHERE p.user_id=u.id) AS is_platform_admin
     FROM users u ORDER BY u.created_at DESC`,
  );
  return rows;
}

export async function organizations(db: Queryable) {
  const { rows } = await db.query(
    `SELECT o.id,o.name,o.slug,o.created_at,
            s.plan_code,s.status,s.billing_interval,
            (SELECT count(*)::int FROM memberships m WHERE m.organization_id=o.id) member_count
     FROM organizations o
     LEFT JOIN organization_subscriptions s ON s.organization_id=o.id
     ORDER BY o.created_at DESC`,
  );
  return rows;
}

export async function setUserSuspended(db: Queryable, userId: string, suspended: boolean) {
  await db.query("UPDATE users SET suspended_at=CASE WHEN $2 THEN now() ELSE NULL END,updated_at=now() WHERE id=$1", [userId, suspended]);
}

export async function updatePlan(db: Queryable, code: string, input: { name?: string; description?: string; monthlyCents?: number | null; yearlyCents?: number | null; active?: boolean }) {
  await db.query(
    `UPDATE subscription_plans SET
       name=COALESCE($2,name), description=COALESCE($3,description),
       monthly_cents=COALESCE($4,monthly_cents), yearly_cents=COALESCE($5,yearly_cents), active=COALESCE($6,active)
     WHERE code=$1`,
    [code, input.name ?? null, input.description ?? null, input.monthlyCents ?? null, input.yearlyCents ?? null, input.active ?? null],
  );
}

export async function updateSubscription(db: Queryable, organizationId: string, input: { planCode?: string; status?: string; interval?: string }) {
  await db.query(
    `UPDATE organization_subscriptions SET
       plan_code=COALESCE($2,plan_code), status=COALESCE($3,status), billing_interval=COALESCE($4,billing_interval),updated_at=now()
     WHERE organization_id=$1`,
    [organizationId, input.planCode ?? null, input.status ?? null, input.interval ?? null],
  );
}

export async function audit(db: Queryable, actorUserId: string, action: string, targetType: string, targetId?: string, metadata: unknown = {}) {
  await db.query(
    `INSERT INTO platform_audit_logs (actor_user_id,action,target_type,target_id,metadata)
     VALUES ($1,$2,$3,$4,$5)`,
    [actorUserId, action, targetType, targetId ?? null, JSON.stringify(metadata)],
  );
}

export async function auditLogs(db: Queryable) {
  const { rows } = await db.query(
    `SELECT l.id,l.action,l.target_type,l.target_id,l.metadata,l.created_at,u.email actor_email
     FROM platform_audit_logs l LEFT JOIN users u ON u.id=l.actor_user_id
     ORDER BY l.created_at DESC LIMIT 500`,
  );
  return rows;
}
