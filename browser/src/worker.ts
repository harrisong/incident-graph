import { DatabasePool } from './database';
import { BrowserLab } from './lab';
import { Investigation, rules } from './investigation';
import { errorMessage } from './util';

let pool: DatabasePool | null = null;
let lab: BrowserLab | null = null;
let session: Investigation | null = null;

const progress = (message: string) => self.postMessage({ type: 'progress', message, phase: lab?.phase ?? 0 });

async function view() {
  if (!lab || !session) return null;
  const value = await lab.view();
  return { ...value, tool_calls: session.calls.length, retrieved_ids: [...session.retrieved] };
}

async function dispatch(method: string, args: Record<string, unknown>) {
  if (method === 'start') {
    if (!pool) {
      pool = new DatabasePool();
      try { await pool.boot(progress); }
      catch (error) { await pool.close(); pool = null; throw error; }
    }
    progress('Creating isolated experiment schemas in the three engines…');
    lab = new BrowserLab(pool, String(args.scenario), Number(args.seed));
    await lab.initialize();
    session = new Investigation(lab);
    return { view: await view(), version: pool.version };
  }
  if (!lab || !session) throw new Error('Start an experiment first');
  if (method === 'step' || method === 'run') {
    if (method === 'step') await lab.step(); else await lab.runAll(progress);
    if (lab.complete) session.started = performance.now();
    return view();
  }
  if (method === 'view') return view();
  if (method === 'query') return { result: await session.query(String(args.tool), (args.arguments || {}) as Record<string, unknown>), view: await view() };
  if (method === 'recover') return session.recovery(args.actions as string[], progress);
  if (method === 'evaluate') return session.evaluate(args.diagnosis, 'browser-manual', progress);
  if (method === 'baseline') {
    if (!lab.complete) throw new Error('Finish the scenario before running the reference investigator');
    session = new Investigation(lab);
    const started = performance.now();
    try {
      const diagnosis = await rules(session);
      return { report: await session.evaluate(diagnosis, 'browser-rules', progress), view: await view() };
    } catch (error) {
      return { report: await session.report(null, null, 'browser-rules', (performance.now() - started) / 1000, { type: 'InvestigationError', message: errorMessage(error) }), view: await view() };
    }
  }
  if (method === 'dump') {
    const snapshot = lab.snapshots.get(lab.backupPosition);
    if (!snapshot) throw new Error('This experiment has not produced a pg_dump artifact');
    return { sql: snapshot.sql, sha256: snapshot.sha256, filename: `${lab.scenario}-position-${snapshot.position}.sql` };
  }
  if (method === 'commands') return lab.db.commands;
  throw new Error('Unknown worker operation');
}

// One worker owns all three single-connection engines. Requests cannot interleave transactions.
let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<{ id: number; method: string; args: Record<string, unknown> }>) => {
  queue = queue.then(async () => {
    const { id, method, args } = event.data;
    try { self.postMessage({ id, result: await dispatch(method, args) }); }
    catch (error) { self.postMessage({ id, error: errorMessage(error) }); }
  });
};
