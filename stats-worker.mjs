// Worker thread: runs dashboard queries on its own read-only connection, so the request thread keeps serving events.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { computeStats } from './stats.mjs';
let db, QE, QC;
if (process.env.CP_TEST_HOOKS === '1' && process.env.CP_TEST_WORKER_FAIL === '1') process.exit(1); // test hook: the worker dies at start-up
const open = () => { db = new DatabaseSync(workerData.dbPath, { readOnly: true }); db.exec('pragma busy_timeout = 10000'); };
parentPort.on('message', m => {
  if (process.env.CP_TEST_HOOKS === '1' && m.s === '__crash_worker__') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); process.exit(1); } // test hook: simulates a hard worker death (only with CP_TEST_HOOKS=1)
  try {
    if (!db) open();
    const t0 = Date.now();
    if (m.op === 'events') { // export rows (calcpulse-events/1)
      const rows = (QE ??= db.prepare("select id, ts, name, path, vid, cc from ev where site=? and id>? and ts>=? and ts<=? and vid is not null and vid not like 'erased-%' order by id limit ?")).all(...m.args);
      return parentPort.postMessage({ id: m.id, rows, ms: Date.now() - t0 });
    }
    if (m.op === 'csvpage') { // one page of the CSV export
      const rows = (QC ??= db.prepare('select id, ts, path, name, ref, dev, props from ev where site=? and id>? order by id limit 5000')).all(...m.args);
      return parentPort.postMessage({ id: m.id, rows, ms: Date.now() - t0 });
    }
    const body = computeStats(db, m.s, m.X);
    parentPort.postMessage({ id: m.id, body, ms: Date.now() - t0 });
  } catch (e) {
    try { db?.close(); } catch {}
    db = null; QE = QC = undefined; // reopen on the next call (for example after the file was replaced)
    parentPort.postMessage({ id: m.id, error: String(e.message || e) });
  }
});
