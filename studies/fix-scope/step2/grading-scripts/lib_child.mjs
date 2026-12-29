// lib_child.mjs LIB REPO PORT SCENARIO   prints ready, then closes when stdin says go
import { createRequire } from 'node:module';
const [, , lib, repo, port, scenario] = process.argv, sleep = ms => new Promise(r => setTimeout(r, ms));
let close;
if (lib === 'bullmq') {
  const m = await import(`${repo}/dist/cjs/index.js`), { Queue, Worker, FlowProducer, QueueEvents } = m.default ?? m;
  const connection = { host: '127.0.0.1', port: Number(port), maxRetriesPerRequest: null }, q = new Queue('probe', { connection }); q.on('error', () => {}); await q.waitUntilReady();
  let started, begun = new Promise(r => started = r);
  const job = async j => { started(); await sleep(j.data.ms); if (j.data.ms > 9000) console.log('job done'); };
  const make = { queue: () => q, flow: () => new FlowProducer({ connection }), events: () => new QueueEvents('probe', { connection }), worker: () => new Worker('probe', job, { connection }), busy: () => new Worker('probe', job, { connection }), long: () => new Worker('probe', job, { connection }) }[scenario];
  if (scenario === 'busy') await q.add('x', { ms: 3000 }); if (scenario === 'long') await q.add('x', { ms: 45000 });
  const t = make(); t.on('error', () => {}); await t.waitUntilReady?.(); if (scenario === 'busy' || scenario === 'long') await begun; if (t !== q) await q.close(); if (scenario !== 'busy') await sleep(1000);
  close = () => t.close();
} else {
  const { PgBoss } = await import(`${repo}/dist/index.js`), boss = new PgBoss(`postgres://app@127.0.0.1:${port}/postgres`); boss.on('error', () => {}); await boss.start();
  let started, begun = new Promise(r => started = r);
  if (scenario !== 'stop') { await boss.createQueue('probe'); if (scenario !== 'worker') await boss.send('probe', {}); await boss.work('probe', { pollingIntervalSeconds: 0.5 }, async () => { started(); await sleep(scenario === 'long' ? 45000 : 3000); if (scenario === 'long') console.log('job done'); }); if (scenario !== 'worker') await begun; }
  if (scenario !== 'busy') await sleep(1000);
  close = () => boss.stop({ timeout: scenario === 'long' ? 90000 : 5000 });
}
console.log('ready');
process.stdin.once('data', async () => { process.stdin.destroy(); try { await close(); console.log('returned'); } catch (e) { console.log('returned with error', String(e).slice(0, 150)); } });
