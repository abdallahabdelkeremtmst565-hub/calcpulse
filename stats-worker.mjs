// Worker thread: runs dashboard queries on its own read-only connection, so the request thread keeps serving events.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { computeStats } from './stats.mjs';
let db;
const open = () => { db = new DatabaseSync(workerData.dbPath, { readOnly: true }); db.exec('pragma busy_timeout = 10000'); };
parentPort.on('message', m => {
  if (process.env.CP_TEST_HOOKS === '1' && m.s === '__crash_worker__') process.exit(1); // test hook: simulates a hard worker death (only with CP_TEST_HOOKS=1)
  try {
    if (!db) open();
    const t0 = Date.now();
    const body = computeStats(db, m.s, m.X);
    parentPort.postMessage({ id: m.id, body, ms: Date.now() - t0 });
  } catch (e) {
    try { db?.close(); } catch {}
    db = null; // reopen on the next call (for example after the file was replaced)
    parentPort.postMessage({ id: m.id, error: String(e.message || e) });
  }
});
