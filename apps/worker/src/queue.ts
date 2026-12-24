import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

/*
 * At-least-once queue on the Redis lists that producers already RPUSH to. Per queue:
 *   <q>                 waiting ids, oldest first
 *   <q>:processing      ids a worker holds (LMOVE target)
 *   <q>:leases          zset: id -> when its holder is presumed dead (Redis clock, ms)
 *   <q>:owners          id -> token of the current holder
 *   <q>:deliveries      id -> times claimed without being handled
 *   <q>:again           ids pushed again while held; queued once the holder finishes
 *   <q>:dead            ids given up on (dead-letter list)
 *   <q>:dead:unhandled  dead ids whose owner has not been told yet
 * Every step is one Lua script, so a crash can never leave a job between two structures.
 */

const NOW = "local t = redis.call('TIME') local now = t[1] * 1000 + math.floor(t[2] / 1000) ";

const scripts = {
  // KEYS: queue processing leases owners deliveries again. ARGV: token leaseMs
  claim: `${NOW}
    while true do
      local id = redis.call('LINDEX', KEYS[1], 0)
      if not id then return nil end
      if redis.call('ZSCORE', KEYS[3], id) then
        redis.call('LPOP', KEYS[1])
        redis.call('SADD', KEYS[6], id)
      else
        redis.call('LMOVE', KEYS[1], KEYS[2], 'LEFT', 'RIGHT')
        redis.call('ZADD', KEYS[3], now + ARGV[2], id)
        redis.call('HSET', KEYS[4], id, ARGV[1])
        return { id, redis.call('HINCRBY', KEYS[5], id, 1) }
      end
    end`,
  // KEYS: leases owners. ARGV: id token leaseMs
  heartbeat: `${NOW}
    if redis.call('HGET', KEYS[2], ARGV[1]) ~= ARGV[2] then return 0 end
    redis.call('ZADD', KEYS[1], 'XX', now + ARGV[3], ARGV[1])
    return 1`,
  // KEYS: queue processing leases owners deliveries again. ARGV: id token outcome delayMs
  settle: `${NOW}
    local id, outcome = ARGV[1], ARGV[3]
    if redis.call('HGET', KEYS[4], id) ~= ARGV[2] then return 0 end
    redis.call('HDEL', KEYS[4], id)
    if outcome == 'delay' then
      redis.call('ZADD', KEYS[3], now + ARGV[4], id)
      return 1
    end
    redis.call('LREM', KEYS[2], 1, id)
    redis.call('ZREM', KEYS[3], id)
    local again = redis.call('SREM', KEYS[6], id) == 1
    if outcome == 'release' then
      redis.call('HINCRBY', KEYS[5], id, -1)
      redis.call('LPUSH', KEYS[1], id)
    else
      redis.call('HDEL', KEYS[5], id)
      if outcome == 'retry' or again then redis.call('RPUSH', KEYS[1], id) end
    end
    return 1`,
  // KEYS: queue processing leases owners deliveries again dead unhandled. ARGV: maxDeliveries
  reap: `${NOW}
    local expired = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now, 'LIMIT', 0, 100)
    local requeued = 0
    -- Newest first, so that pushing to the head leaves the oldest in front.
    for i = #expired, 1, -1 do
      local id = expired[i]
      redis.call('LREM', KEYS[2], 1, id)
      redis.call('ZREM', KEYS[3], id)
      redis.call('HDEL', KEYS[4], id)
      redis.call('SREM', KEYS[6], id)
      if tonumber(redis.call('HGET', KEYS[5], id) or '0') >= tonumber(ARGV[1]) then
        redis.call('HDEL', KEYS[5], id)
        redis.call('RPUSH', KEYS[7], id)
        redis.call('SADD', KEYS[8], id)
      else
        redis.call('LPUSH', KEYS[1], id)
        requeued = requeued + 1
      end
    end
    return requeued`,
  // KEYS: queue processing. ARGV: id
  ensure: `
    if redis.call('LPOS', KEYS[1], ARGV[1]) or redis.call('LPOS', KEYS[2], ARGV[1]) then return 0 end
    redis.call('RPUSH', KEYS[1], ARGV[1])
    return 1`,
};

export type Job = { id: string; token: string; deliveries: number };

export function createQueue(redis: Redis, name: string, { leaseMs = 30_000, maxDeliveries = 3 } = {}) {
  const [processing, leases, owners, deliveries, again, dead, unhandled] = ["processing", "leases", "owners", "deliveries", "again", "dead", "dead:unhandled"].map((suffix) => `${name}:${suffix}`) as [string, string, string, string, string, string, string];
  const state = [name, processing, leases, owners, deliveries, again];
  const run = (script: string, keys: string[], ...args: (string | number)[]) => redis.eval(script, keys.length, ...keys, ...args);
  const settle = async (job: Job, outcome: "ack" | "retry" | "release" | "delay", delayMs = 0) =>
    (await run(scripts.settle, state, job.id, job.token, outcome, delayMs)) === 1;

  return {
    name,
    leaseMs,
    async claim(): Promise<Job | null> {
      const token = randomUUID();
      const result = (await run(scripts.claim, state, token, leaseMs)) as [string, number] | null;
      return result && { id: result[0], token, deliveries: result[1] };
    },
    /** False when the lease was lost: another worker may have the job now. */
    heartbeat: async (job: Job) => (await run(scripts.heartbeat, [leases, owners], job.id, job.token, leaseMs)) === 1,
    /** Each of these does nothing, and returns false, if this holder no longer owns the job. */
    ack: (job: Job) => settle(job, "ack"),
    /** Handled, but should run again. */
    retry: (job: Job) => settle(job, "retry"),
    /** Not finished because the worker is stopping: goes back to the front, and does not count. */
    release: (job: Job) => settle(job, "release"),
    /** The handler threw: redelivered after a growing delay, and counted against the limit. */
    fail: (job: Job) => settle(job, "delay", Math.min(leaseMs, 1000 * 2 ** job.deliveries)),
    /** Requeues jobs whose holder stopped renewing; dead-letters those out of deliveries. */
    reap: async () => (await run(scripts.reap, [...state, dead, unhandled], maxDeliveries)) as number,
    /** Tells the owner about dead jobs. One stays listed until `handle` succeeds. */
    async drainDead(handle: (id: string) => Promise<void>) {
      for (const id of await redis.smembers(unhandled)) {
        await handle(id);
        await redis.srem(unhandled, id);
      }
    },
    /** Pushes an id only if it is neither waiting nor held. */
    ensure: async (id: string) => (await run(scripts.ensure, [name, processing], id)) === 1,
  };
}

export type Queue = ReturnType<typeof createQueue>;
