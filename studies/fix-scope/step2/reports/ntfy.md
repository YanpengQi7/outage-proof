Valid token gets 401 while the database is unavailable

I run the ntfy server with PostgreSQL (`database-url`) and `auth-default-access: deny-all`. While the database is down, publishing with a valid access token is answered with `401 unauthorized`. Clients then treat their token as wrong, although nothing is wrong with it.

Steps:
1. Publish to a topic with a valid token. It succeeds with 200.
2. Stop PostgreSQL.
3. Publish again with the same token.

Expected: a server error (5xx), because the token is fine.
Actual: `{"code":40101,"http":401,"error":"unauthorized"}`. Once the database is back, the same token works again.
