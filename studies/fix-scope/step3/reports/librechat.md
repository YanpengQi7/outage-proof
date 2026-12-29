`/readyz` still answers 200 while MongoDB is down

LibreChat 0.8.9 with `USE_REDIS=true`. We use `/readyz` to decide whether an instance gets traffic. When MongoDB goes away, `/readyz` keeps answering `200 OK`, so users are still sent to an instance that cannot load or save anything.

Steps:
1. Start LibreChat and wait until `/readyz` answers 200.
2. Stop MongoDB.
3. Request `/readyz`.

Expected: 503 until MongoDB is back.
Actual: `200 OK` for as long as MongoDB is down (I watched it for 45 seconds).
