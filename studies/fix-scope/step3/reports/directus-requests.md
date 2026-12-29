Requests never get an answer if PostgreSQL stops answering

Directus 12.8.0 with PostgreSQL, `REDIS=redis://…`, `CACHE_ENABLED=true` and `CACHE_STORE=redis`. If PostgreSQL freezes while its connections stay open (the host hangs, or the network drops packets silently), requests that need it never get a response.

Steps:
1. Start Directus and log in.
2. Freeze PostgreSQL without closing its connections, for example `kill -STOP` on all its processes or `docker pause`.
3. Send `PATCH /users/me` with a new `title`.

Expected: an error response within a reasonable time.
Actual: no response after 150 seconds, when the client gave up.
