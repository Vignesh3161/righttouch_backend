import { randomUUID } from "node:crypto";
import { getRedisClient } from "./redisDedupe.js";

const inProcessLocks = new Set();

const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

/**
 * Single-lease distributed lock for scheduled/background jobs.
 * Uses Redis `SET key token NX PX ttlMs` when Redis is available, with an
 * in-process mutex fallback when running standalone/in unit tests.
 */
export const withCronLock = async (jobName, ttlMs, fn) => {
  const lockKey = `cron:lock:${jobName}`;
  const token = randomUUID();
  const redis = await getRedisClient().catch(() => null);

  if (redis) {
    const acquired = await redis
      .set(lockKey, token, { NX: true, PX: Math.max(1000, ttlMs) })
      .catch(() => null);
    if (!acquired) {
      return { skipped: true, reason: "lock_held" };
    }
    try {
      const result = await fn();
      return { skipped: false, result };
    } finally {
      await redis.eval(RELEASE_LUA, { keys: [lockKey], arguments: [token] }).catch(() => {});
    }
  }

  if (inProcessLocks.has(lockKey)) {
    return { skipped: true, reason: "local_lock_held" };
  }
  inProcessLocks.add(lockKey);
  try {
    const result = await fn();
    return { skipped: false, result };
  } finally {
    inProcessLocks.delete(lockKey);
  }
};
