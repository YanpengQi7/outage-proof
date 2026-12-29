A short Redis outage signs everyone out

We run oauth2-proxy with `--session-store-type=redis`, `--provider=keycloak` and `--cookie-refresh=1m`. When Redis is away for a moment, everyone who opens a page during that time is signed out, although their session is still stored in Redis.

Steps:
1. Sign in and open a page. It works.
2. Stop Redis, keeping its data.
3. Reload the page.
4. Start Redis again and reload once more.

Expected: the user is still signed in once Redis is back.
Actual: the answer in step 3 deletes the session cookie (`Set-Cookie: _oauth2_proxy=; ... Expires` in the past), so in step 4 the user has to sign in again. The log says `Error loading cookied session: ..., removing session`.
