import type { Job, Queue } from "./queue.js";

export type Source = {
  queue: Queue;
  /** Returns "retry" to run the job again; throws if it could not be handled at all. */
  handle: (id: string) => Promise<"retry" | void>;
  /** Called for a dead-lettered job, until it succeeds. */
  onDead: (id: string) => Promise<void>;
};

type Log = (level: "info" | "error", event: string, fields: Record<string, unknown>) => void;

/** Runs `concurrency` consumers over the sources, earlier sources first. */
export function startConsumers(sources: Source[], { concurrency, idleMs = 500, reapMs = 5000, log }: { concurrency: number; idleMs?: number; reapMs?: number; log: Log }) {
  let stopping = false;
  const held = new Map<Job, Queue>();
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function process(source: Source, job: Job) {
    const { queue } = source;
    held.set(job, queue);
    const startedAt = Date.now();
    const beat = setInterval(() => {
      queue.heartbeat(job).then(
        (owned) => owned || log("error", "lease_lost", { queue: queue.name, id: job.id }),
        (error) => log("error", "heartbeat_failed", { queue: queue.name, id: job.id, error: message(error) }),
      );
    }, queue.leaseMs / 3);
    try {
      const outcome = await source.handle(job.id);
      await (outcome === "retry" ? queue.retry(job) : queue.ack(job));
      log("info", "job_completed", { queue: queue.name, id: job.id, deliveries: job.deliveries, durationMs: Date.now() - startedAt });
    } catch (error) {
      log("error", "job_failed", { queue: queue.name, id: job.id, deliveries: job.deliveries, error: message(error) });
      await queue.fail(job);
    } finally {
      clearInterval(beat);
      held.delete(job);
    }
  }

  async function consume() {
    while (!stopping) {
      try {
        let worked = false;
        for (const source of sources) {
          if (stopping) break;
          const job = await source.queue.claim();
          if (!job) continue;
          // Claimed while shutdown began: hand it straight back.
          if (stopping) await source.queue.release(job);
          else await process(source, job);
          worked = true;
          break;
        }
        if (!worked && !stopping) await sleep(idleMs);
      } catch (error) {
        log("error", "worker_error", { error: message(error) });
        await sleep(1000);
      }
    }
  }

  async function recover() {
    for (const { queue, onDead } of sources) {
      try {
        const requeued = await queue.reap();
        if (requeued) log("info", "jobs_recovered", { queue: queue.name, count: requeued });
        await queue.drainDead(async (id) => {
          log("error", "job_dead_lettered", { queue: queue.name, id });
          await onDead(id);
        });
      } catch (error) {
        log("error", "recovery_failed", { queue: queue.name, error: message(error) });
      }
    }
  }

  const consumers = Array.from({ length: concurrency }, consume);
  let recovering = false;
  const reaper = setInterval(() => {
    if (recovering) return;
    recovering = true;
    void recover().finally(() => (recovering = false));
  }, reapMs);

  return {
    /** Stops claiming, waits for running jobs, and returns unfinished ones to their queue. */
    async stop(timeoutMs: number) {
      stopping = true;
      clearInterval(reaper);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(consumers), new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
      clearTimeout(timer);
      for (const [job, queue] of held) {
        await queue.release(job);
        log("info", "job_released", { queue: queue.name, id: job.id });
      }
    },
  };
}
