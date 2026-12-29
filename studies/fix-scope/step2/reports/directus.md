Process crashes when Redis becomes unavailable

Directus 12.8.0 with PostgreSQL, `REDIS=redis://…`, `CACHE_ENABLED=true`, `CACHE_STORE=redis` and `WEBSOCKETS_ENABLED=true`. When Redis goes away, Directus exits about 11 seconds later.

Steps:
1. Start Directus and log in.
2. Stop Redis.
3. Send one authenticated read, such as `GET /users/me`.

Expected: Directus stays up.
Actual: the process exits with code 1:

```
MaxRetriesPerRequestError: Reached the max retries per request limit (which is 20). Refer to "maxRetriesPerRequest" option for details.
    at Socket.<anonymous> (.../ioredis/built/redis/event_handler.js)
```

It looks like the log stream (`api/src/logger/logs-stream.ts`), which publishes every log line to Redis.
