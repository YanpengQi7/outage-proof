// graphile_child.mjs REPO PORT MODE   idle | nap (3 s job without queries) | busy (3 s job that queries) | long (45 s job)
const [, , repo, port, mode] = process.argv, sleep = ms => new Promise(r => setTimeout(r, ms));
const { run } = await import(`${repo}/dist/index.js`);
let started, begun = new Promise(r => started = r);
const runner = await run({ connectionString: `postgres://app@127.0.0.1:${port}/postgres`, concurrency: 2, pollInterval: 1000, taskList: {
  nap: async p => { started(); await sleep(p.ms); if (p.ms > 9000) console.log('job done'); },
  busy: async (_p, h) => { started(); for (let i = 0; i < 15; i++) await h.query('select pg_sleep(0.2)'); } } });
if (mode === 'nap') await runner.addJob('nap', { ms: 3000 }); if (mode === 'long') await runner.addJob('nap', { ms: 45000 }); if (mode === 'busy') await runner.addJob('busy', {});
if (mode !== 'idle' && mode !== 'stop') await begun; else await sleep(1500);
if (mode === 'stop') process.stdin.once('data', async () => { process.stdin.destroy(); try { await runner.stop(); console.log('returned'); } catch (e) { console.log('returned with error', String(e).slice(0, 150)); } });
console.log('READY');
