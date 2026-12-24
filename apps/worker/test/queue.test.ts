import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { Redis } from "ioredis";
import { startConsumers } from "../src/consumer.js";
import { createQueue } from "../src/queue.js";

const url = process.env.REDIS_URL;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300 && !(await done()); i++) await sleep(10);
  assert.ok(await done(), "timed out waiting");
};

describe("reliable queue", { skip: !url && "REDIS_URL is not set" }, () => {
  const redis = url ? new Redis(url) : (null as never);
  const prefix = `test:${randomUUID()}`;
  let n = 0;
  const make = (options = { leaseMs: 100, maxDeliveries: 3 }) => createQueue(redis, `${prefix}:${++n}`, options);

  after(async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });

  it("keeps a claimed job until it is acknowledged, in order", async () => {
    const queue = make();
    await redis.rpush(queue.name, "a", "b");
    const job = (await queue.claim())!;
    assert.equal(job.id, "a");
    assert.deepEqual(await redis.lrange(`${queue.name}:processing`, 0, -1), ["a"]);
    assert.equal(await queue.ack(job), true);
    assert.equal(await redis.llen(`${queue.name}:processing`), 0);
    assert.equal((await queue.claim())!.id, "b");
  });

  it("returns a crashed worker's jobs to the front, oldest first", async () => {
    const queue = make();
    await redis.rpush(queue.name, "a", "b", "c");
    await queue.claim();
    await queue.claim(); // and the worker dies
    assert.equal(await queue.reap(), 0); // the lease has not expired
    await sleep(150);
    assert.equal(await queue.reap(), 2);
    assert.deepEqual(await redis.lrange(queue.name, 0, -1), ["a", "b", "c"]);
  });

  it("ignores a worker that lost its lease", async () => {
    const queue = make();
    await redis.rpush(queue.name, "a");
    const stale = (await queue.claim())!;
    await sleep(150);
    await queue.reap();
    const current = (await queue.claim())!;
    assert.equal(current.deliveries, 2);
    assert.equal(await queue.heartbeat(stale), false);
    assert.equal(await queue.ack(stale), false);
    assert.equal(await queue.heartbeat(current), true);
  });

  it("never gives one id to two holders, and loses no repeat push", async () => {
    const queue = make();
    await redis.rpush(queue.name, "a");
    const job = (await queue.claim())!;
    await redis.rpush(queue.name, "a");
    assert.equal(await queue.claim(), null);
    await queue.ack(job);
    assert.equal((await queue.claim())!.id, "a");
  });

  it("dead-letters a job that keeps crashing, and retries the notification until it succeeds", async () => {
    const queue = make({ leaseMs: 30, maxDeliveries: 2 });
    await redis.rpush(queue.name, "poison");
    for (let i = 0; i < 2; i++) {
      assert.ok(await queue.claim());
      await sleep(60);
      await queue.reap();
    }
    assert.equal(await queue.claim(), null);
    assert.deepEqual(await redis.lrange(`${queue.name}:dead`, 0, -1), ["poison"]);
    await assert.rejects(queue.drainDead(async () => { throw new Error("database down"); }));
    const told: string[] = [];
    await queue.drainDead(async (id) => void told.push(id));
    await queue.drainDead(async (id) => void told.push(id));
    assert.deepEqual(told, ["poison"]);
  });

  it("does not push an id that is already waiting or held", async () => {
    const queue = make();
    assert.equal(await queue.ensure("a"), true);
    assert.equal(await queue.ensure("a"), false);
    await queue.claim();
    assert.equal(await queue.ensure("a"), false);
  });

  it("keeps the lease of a long job, and reruns one that asks or throws", async () => {
    const queue = make({ leaseMs: 90, maxDeliveries: 3 });
    const calls: string[] = [];
    const consumers = startConsumers(
      [{
        queue,
        async handle(id) {
          const first = !calls.includes(id);
          calls.push(id);
          if (id === "slow") await sleep(300);
          if (id === "retry" && first) return "retry";
          if (id === "throw" && first) throw new Error("boom");
        },
        onDead: async () => {},
      }],
      { concurrency: 2, idleMs: 10, reapMs: 20, log: () => {} },
    );
    await redis.rpush(queue.name, "slow", "retry", "throw");
    await until(async () => calls.length === 5 && (await redis.llen(`${queue.name}:processing`)) === 0);
    await consumers.stop(1000);
    assert.deepEqual([...calls].sort(), ["retry", "retry", "slow", "throw", "throw"]);
  });

  it("releases an unfinished job on shutdown without counting it", async () => {
    const queue = make({ leaseMs: 1000, maxDeliveries: 3 });
    let started = false;
    let finish = () => {};
    const consumers = startConsumers(
      [{ queue, handle: () => new Promise<void>((resolve) => { started = true; finish = resolve; }), onDead: async () => {} }],
      { concurrency: 1, idleMs: 10, log: () => {} },
    );
    await redis.rpush(queue.name, "a");
    await until(() => started);
    await consumers.stop(50);
    assert.deepEqual(await redis.lrange(queue.name, 0, -1), ["a"]);
    assert.equal((await queue.claim())!.deliveries, 1);
    finish(); // the old handler returning late must not remove the new holder's job
    await sleep(50);
    assert.equal(await redis.llen(`${queue.name}:processing`), 1);
  });
});
