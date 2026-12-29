Celery worker does not exit after SIGTERM if PostgreSQL stops answering

Self-hosted, 1.21.1. If PostgreSQL freezes while its connections stay open (the host hangs, or the network drops packets silently), the Celery worker does not exit after SIGTERM.

Steps:
1. Start the worker with the gevent pool, as the Docker image does.
2. Freeze PostgreSQL without closing its connections, for example `kill -STOP` on all its processes or `docker pause`.
3. Let the worker pick up a task or two that use the database, such as `remove_app_and_related_data_task`.
4. Send SIGTERM to the worker.

Expected: the worker exits within a reasonable time.
Actual: it was still running after more than 4 minutes and had to be killed. The last log lines are `worker: Warm shutdown (MainProcess)` and `No active workflow runs found during Celery warm shutdown`. With a healthy database it exits in about 5 seconds.
