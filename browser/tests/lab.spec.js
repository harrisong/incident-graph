import { test, expect } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const scenarios = ['healthy-control', 'replica-lag-backup', 'network-partition', 'wal-corruption', 'duplicate-delivery', 'delayed-manifest', 'partial-restore', 'stale-control-plane', 'lost-update', 'out-of-order-replication', 'disk-full', 'ack-before-durability'];

async function idle(page, allowFailure = false) {
  await expect(page.locator('#start')).toBeEnabled({ timeout: 120000 });
  if (!allowFailure) expect(await page.locator('#notice').getAttribute('class'), await page.locator('#notice').innerText()).not.toContain('error');
}
async function start(page, scenario = 'replica-lag-backup', seed = 7) {
  await page.selectOption('#scenario', scenario);
  await page.fill('#seed', String(seed));
  await page.click('#start'); await idle(page);
  await expect(page.locator('#runtime-status')).toHaveText('3 PostgreSQL engines running');
}
async function run(page) { await page.click('#run'); await idle(page); }
async function tab(page, name) { await page.click('#tab-' + name); }
async function sql(page, target, query, allowFailure = false) {
  await tab(page, 'sql'); await page.selectOption('#sql-target', target); await page.fill('#sql', query);
  await page.click('#query-sql'); await idle(page, allowFailure);
}
async function plan(page, actions) {
  await tab(page, 'recovery'); await page.click('#clear-plan');
  for (const action of actions) { await page.selectOption('#action', action); await page.click('#add-action'); }
}
async function downloadReport(page, directory) {
  await tab(page, 'report'); const download = page.waitForEvent('download'); await page.click('#export-report');
  const file = await download; const filename = path.join(directory, file.suggestedFilename()); await file.saveAs(filename);
  return JSON.parse(await readFile(filename, 'utf8'));
}

test('all twelve fault families execute SQL and reference recoveries in the browser', async ({ page }, info) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const directory = info.outputPath('reports'); await mkdir(directory, { recursive: true });
  const requests = []; page.on('request', request => requests.push(request.url()));
  await page.goto('./');
  for (const scenario of scenarios) {
    await test.step(scenario, async () => {
      await start(page, scenario); await run(page); await tab(page, 'report');
      await page.click('#baseline'); await idle(page);
      await expect(page.locator('#report-result')).toContainText('GROUNDED SUCCESS');
      const report = await downloadReport(page, directory);
      expect(report.scores.grounded_success).toBe(true);
      expect(report.ground_truth.evidence_groups).toHaveLength(3);
      expect(Object.values(report.ground_truth.initial_invariants).every(Boolean)).toBe(scenario === 'healthy-control');
      expect(report.environment.postgres_version).toContain('PostgreSQL');
      expect(report.environment.postgres_version).toContain('wasm');
      expect(report.recovery.original_unchanged).toBe(true);
      expect(report.sql_commands.length).toBeGreaterThan(20);
      expect(report.measurements.tool_calls).toBe(1);
      if (scenario === 'replica-lag-backup') {
        expect(report.recovery.final_state.primary.row_count).toBe(9);
        expect(report.recovery.final_state.replica.row_count).toBe(9);
        expect(report.recovery.final_state.restored.row_count).toBe(9);
        expect(report.sql_commands.some(command => command.sql.startsWith('pg_dump (WebAssembly)'))).toBe(true);
      }
    });
  }
  expect(errors).toEqual([]);
  expect(requests.filter(url => !url.startsWith('http://127.0.0.1:4173/') && !url.startsWith('blob:'))).toEqual([]);
  await expect(page.locator('.history-card')).toHaveCount(12);
  await page.reload(); await expect(page.locator('.history-card')).toHaveCount(12);
});

test('manual SQL, read-only enforcement, query languages, ordered recovery, and artifact integrity', async ({ page }, info) => {
  await page.goto('./'); await start(page);
  await page.click('#step'); await idle(page);
  await expect(page.locator('[data-target=primary] .db-number')).toContainText('7');
  await expect(page.locator('[data-target=replica] .db-number')).toContainText('0');
  await run(page);
  await sql(page, 'primary', 'SELECT version(), pg_is_in_recovery();');
  await expect(page.locator('#sql-result')).toContainText('PostgreSQL');
  await expect(page.locator('#sql-result')).toContainText('wasm');
  await sql(page, 'replica', 'SELECT * FROM incident_status;');
  await expect(page.locator('#sql-result tbody td').first()).toHaveText('7');
  await sql(page, 'restored', 'SELECT * FROM incident_status;');
  await expect(page.locator('#sql-result tbody td').first()).toHaveText('7');
  await sql(page, 'primary', 'WITH removed AS (DELETE FROM accounts RETURNING *) SELECT * FROM removed;', true);
  await expect(page.locator('#notice')).toHaveClass(/error/);
  await sql(page, 'primary', 'SELECT count(*) AS count FROM accounts;');
  await expect(page.locator('#sql-result tbody td').first()).toHaveText('9');
  await sql(page, 'primary', 'SELECT generate_series(1,1000) AS number;');
  await expect(page.locator('#sql-result')).toContainText('truncated to 200');
  await expect(page.locator('#sql-result tbody tr')).toHaveCount(200);

  await tab(page, 'metrics'); await page.click('#query-metrics'); await idle(page);
  await expect(page.locator('#metric-result')).toContainText('replication_lag_positions');
  await expect(page.locator('#metric-result .event')).toHaveCount(1);
  await page.fill('#promql', 'rate(incident_lab_replication_lag_positions[5m])');
  await page.click('#query-metrics'); await idle(page, true);
  await expect(page.locator('#notice')).toContainText('Local PromQL subset');
  await tab(page, 'evidence');
  await page.locator('.query-help summary').click();
  await page.fill('#logql', '{service_name="incident-lab-backup"} | benchmark_run_id="$RUN_ID" |= "Snapshot object persisted"');
  await page.click('#query-logql'); await idle(page);
  await expect(page.locator('#observations .event')).toHaveCount(1);

  await plan(page, ['rebuild_backup', 'wait_for_replica']); await page.click('#recover'); await idle(page, true);
  await expect(page.locator('#recovery-result')).toContainText('RECOVERY FAILED');
  await plan(page, ['wait_for_replica', 'rebuild_backup']); await page.click('#recover'); await idle(page);
  await expect(page.locator('#recovery-result')).toContainText('RECOVERY VERIFIED');
  await sql(page, 'restored', 'SELECT count(*) AS count FROM accounts;');
  await expect(page.locator('#sql-result tbody td').first()).toHaveText('7'); // original evidence did not change

  await tab(page, 'report'); await page.fill('#summary', 'I guessed the cause without selecting the supporting observations.'); await page.selectOption('#cause', 'replication_lag');
  await page.click('#evaluate'); await idle(page, true);
  await expect(page.locator('#report-result')).toContainText('INVESTIGATION DID NOT PASS');
  const directory = info.outputPath('reports'); await mkdir(directory, { recursive: true });
  const failed = await downloadReport(page, directory);
  expect(failed.scores.root_cause_f1).toBe(1); expect(failed.scores.evidence_f1).toBe(0);
  await page.click('#baseline'); await idle(page);
  const good = await downloadReport(page, directory);
  expect(good.scores.grounded_success).toBe(true); expect(good.run_id).not.toBe(failed.run_id);
  await expect(page.locator('.history-card')).toHaveCount(2);
  await page.setInputFiles('#import-report', { name: 'report.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(good)) });
  await idle(page); await expect(page.locator('#notice')).toContainText('passes hash and score');
  good.observations[0].message = 'tampered';
  await page.setInputFiles('#import-report', { name: 'tampered.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(good)) });
  await idle(page, true); await expect(page.locator('#notice')).toContainText('fixture hash does not match');
});

test('offline boot and alternate seed work with three fresh engines; mobile has no overflow', async ({ page, context }) => {
  await page.goto('./');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, { timeout: 60000 });
  await expect(page.locator('#offline-status')).toContainText('Offline cache ready');
  await context.setOffline(true);
  await page.reload(); await start(page, 'ack-before-durability', 19); await run(page);
  await plan(page, ['enforce_durable_ack']); await page.click('#recover'); await idle(page, true);
  await expect(page.locator('#recovery-result')).toContainText('RECOVERY FAILED');
  await plan(page, ['replay_client_journal', 'enforce_durable_ack']); await page.click('#recover'); await idle(page, true);
  await expect(page.locator('#recovery-result')).toContainText('RECOVERY FAILED');
  await plan(page, ['enforce_durable_ack', 'replay_client_journal']); await page.click('#recover'); await idle(page);
  await expect(page.locator('#recovery-result')).toContainText('RECOVERY VERIFIED');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await tab(page, 'sql'); await sql(page, 'primary', 'SELECT * FROM accounts ORDER BY id;');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.click('#cancel'); await expect(page.locator('#runtime-status')).toHaveText('Worker stopped');
});

test('same seed reproduces identical fixture content and pg_dump bytes', async ({ page }, info) => {
  await page.goto('./');
  const directory = info.outputPath('reports'); await mkdir(directory, { recursive: true });
  const hashes = [];
  for (const seed of [7, 7, 19]) {
    await start(page, 'replica-lag-backup', seed); await run(page); await tab(page, 'report');
    await page.click('#baseline'); await idle(page);
    const report = await downloadReport(page, directory);
    expect(report.environment.pg_dump_version).toMatch(/^19\./);
    hashes.push(report.fixture_sha256);
  }
  expect(hashes[0]).toBe(hashes[1]); expect(hashes[2]).not.toBe(hashes[0]);
});
