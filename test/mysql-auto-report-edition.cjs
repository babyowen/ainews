'use strict';

// Explicit integration target. npm test needs no server or external credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { startMysql } = require('./helpers/isolatedMysql.cjs');
const { createIsolatedApp } = require('./helpers/isolatedApp.cjs');
const { createConfigStore } = require('../services/configStore.cjs');
const { createAutoReportService } = require('../services/autoReportService.cjs');
const { backfillAutoReportEdition } = require('../scripts/backfill-auto-report-edition.cjs');

const keyword = '公积金';
const layout = 'large-no-contact';
const edition = { username: 'zh', userId: 'abc12345-1111-4222-8333-123456789abc', keyword, layout, enabled: true };
const start = '2026-12-13';
const end = '2026-12-19';

async function createSources(pool) {
  await pool.query(`CREATE TABLE weekly_reports (
    id INT AUTO_INCREMENT PRIMARY KEY, keyword VARCHAR(50), start_date DATE, end_date DATE,
    report_content TEXT, model_used VARCHAR(100), news_count INT
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE scored_news (
    id INT AUTO_INCREMENT PRIMARY KEY, title TEXT, content TEXT, short_summary TEXT, source TEXT,
    fetchdate DATE, score VARCHAR(10), link TEXT, keyword VARCHAR(50), search_keyword VARCHAR(50),
    wordcount INT, sourceapi VARCHAR(40)
  ) ENGINE=InnoDB`);
}

// Snapshot of the auto_report_log schema before #40. Do not construct this
// fixture from today's CREATE TABLE statement, which would hide migration bugs.
const legacyDDL = `CREATE TABLE auto_report_log (
  id INT AUTO_INCREMENT PRIMARY KEY, run_at DATETIME NOT NULL, trigger_type VARCHAR(20) DEFAULT 'cron',
  week_start DATE NOT NULL, week_end DATE NOT NULL, keyword VARCHAR(50) NOT NULL, status VARCHAR(20) NOT NULL,
  report_id INT NULL, news_count INT DEFAULT 0, total_news_count INT NULL, model_used VARCHAR(100),
  error_message TEXT, duration_ms INT, pdf_status VARCHAR(20) DEFAULT 'pending', pdf_path VARCHAR(500),
  pdf_filename VARCHAR(255), pdf_error_message TEXT, model_key VARCHAR(100), prompt_id VARCHAR(100),
  prompt_name VARCHAR(255), min_score DECIMAL(4,1), summary_version VARCHAR(20), source_word_count INT DEFAULT 0,
  prompt_char_count INT DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_run_at (run_at), INDEX idx_keyword_status (keyword, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`;

async function seed(pool, outputDir, weekStart = start, weekEnd = end) {
  const [report] = await pool.query(
    'INSERT INTO weekly_reports (keyword, start_date, end_date, report_content) VALUES (?, ?, ?, ?)',
    [keyword, weekStart, weekEnd, '正文-' + weekStart]
  );
  const file = 'standard-' + report.insertId + '.pdf';
  fs.writeFileSync(path.join(outputDir, file), '%PDF-' + file);
  await pool.query(`INSERT INTO auto_report_log
    (run_at, week_start, week_end, keyword, status, report_id, news_count, total_news_count,
     model_used, model_key, pdf_status, pdf_path, pdf_filename, min_score, prompt_name)
    VALUES (?, ?, ?, ?, 'success', ?, 2, 10, 'historic-pro', 'deepseek-v4-pro', 'success', ?, ?, 3.5, '历史模板')`,
  [weekEnd + ' 05:00:00', weekStart, weekEnd, keyword, report.insertId, 'data/auto-report-pdfs/' + file, file]);
  return report.insertId;
}

async function migration(t, root, connect) {
  const pool = connect('legacy', ['DATE']);
  const outputDir = path.join(root, 'legacy-files');
  fs.mkdirSync(outputDir);
  const preview = () => backfillAutoReportEdition({ ...edition, pool, outputDir, dryRun: true });
  await assert.rejects(preview, /尚未初始化/);
  assert.deepEqual((await pool.query('SHOW TABLES'))[0], []);
  await createSources(pool);
  await pool.query(legacyDDL);
  await seed(pool, outputDir);
  await pool.query(`INSERT INTO auto_report_log (run_at, week_start, week_end, keyword, status, pdf_status, error_message)
    VALUES (NOW(), ?, ?, ?, 'skipped','skipped','没有新闻'), (NOW(), ?, ?, ?, 'error','blocked','模拟失败')`,
  [start, end, keyword, start, end, keyword]);
  const rows = async () => (await pool.query('SELECT * FROM auto_report_log ORDER BY id'))[0];
  const ddl = async () => (await pool.query('SHOW CREATE TABLE auto_report_log'))[0][0]['Create Table'];
  const before = await rows();
  const schema = await ddl();
  assert.equal((await preview()).results[0].action, 'planned');
  assert.equal(await ddl(), schema);
  assert.deepEqual(await rows(), before);
  assert.deepEqual(fs.readdirSync(outputDir), ['standard-1.pdf']);
  const services = [pool, connect('legacy'), connect('legacy')].map(db => createAutoReportService({ pool: db }));
  await Promise.all(services.map(service => service.ensureLogTable()));
  const migrated = await ddl();
  await services[0].ensureLogTable();
  assert.equal(await ddl(), migrated);
  const [columns] = await pool.query('SHOW COLUMNS FROM auto_report_log');
  assert.deepEqual(columns.filter(c => c.Field.startsWith('edition_')).map(c => [c.Field, c.Type, c.Null, c.Default]), [
    ['edition_username', 'varchar(64)', 'YES', null],
    ['edition_layout', 'varchar(40)', 'YES', null],
    ['edition_user_id', 'char(36)', 'YES', null],
  ]);
  assert.deepEqual(await rows(), before.map(row => ({ ...row, edition_username: null, edition_layout: null, edition_user_id: null })));
  t.diagnostic('3 concurrent initializers + repeat, all original fields retained on success/skipped/error');
}

async function permissions(t, root, connect) {
  const pool = connect('current');
  const configDir = path.join(root, 'config');
  const outputDir = path.join(root, 'auto-report-pdfs');
  fs.mkdirSync(outputDir);
  fs.cpSync(path.resolve(__dirname, '../config'), configDir, {
    recursive: true, filter: p => !p.split(path.sep).includes('runtime'),
  });
  const store = createConfigStore({ configDir });
  const password = randomUUID();
  const users = ['admin', 'zh', 'ZH', 'yzgjj', 'empty'].map(username => ({
    username, password, role: username === 'admin' ? 'admin' : 'restricted', routes: ['/auto-report'],
    keywords: username === 'zh' ? [keyword, '养老'] : username === 'empty' ? [] : [keyword],
    ...(username === 'zh' ? { userId: edition.userId } : {}),
  }));
  store.commitJson('users.json', users);
  const file = 'auto-report-config.json';
  const config = { ...store.readDefaultJson(file), editions: [edition] };
  store.commitJson(file, config);
  const service = createAutoReportService({ pool, outputDir });
  await service.ensureLogTable();
  const [[column]] = await pool.query("SHOW FULL COLUMNS FROM auto_report_log LIKE 'edition_username'");
  assert.equal(column.Collation, 'utf8mb4_0900_ai_ci');
  const request = createIsolatedApp({ configDir, dataDir: root, pool });
  const login = async username => {
    const res = await request('POST', '/api/auth/login', { username, password });
    assert.equal(res.status, 200);
    return res.body.token;
  };
  const tokens = new Map();
  for (const { username } of users) tokens.set(username, await login(username));

  const entries = [
    {}, { editionUsername: 'zh', editionUserId: edition.userId },
    { editionUsername: 'ZH' }, { keyword: '养老' },
    { editionUsername: 'zh', editionUserId: randomUUID() }, { editionUsername: 'zh' },
    { editionUsername: 'zh', editionUserId: edition.userId.toUpperCase() },
  ];
  for (const [index, owner] of entries.entries()) {
    const id = index + 1;
    const name = 'private-' + id + '.pdf';
    fs.writeFileSync(path.join(outputDir, name), '%PDF-body-' + id);
    const saved = await service.writeLog({
      keyword, ...owner, startDate: start, endDate: end, reportId: 1,
      runAt: '2026-12-20 05:00:00', status: 'success', pdfStatus: 'success',
      editionLayout: owner.editionUsername ? layout : null,
      pdfPath: 'data/auto-report-pdfs/' + name, pdfFilename: '周报-' + id + '.pdf',
    });
    assert.equal(saved, id);
  }

  async function check(name, expected, query = '', total = expected.length) {
    const token = tokens.get(name);
    const result = await request('GET', '/api/auto-report/history' + query, null, token);
    assert.equal(result.status, 200, result.body?.details);
    assert.equal(result.body.pagination.total, total);
    assert.deepEqual(result.body.data.map(row => row.id), expected);
    for (const row of result.body.data) {
      assert.equal(row.week_start, start);
      assert.equal(row.week_end, end);
      assert.ok(!('edition_user_id' in row) && !('pdf_path' in row));
    }
    if (query) return;
    for (let id = 1; id <= entries.length; id++) {
      const pdf = await request('GET', '/api/auto-report/download/' + id, null, token);
      assert.equal(pdf.status, expected.includes(id) ? 200 : 403, name + ' log ' + id);
      if (pdf.status === 200) {
        assert.equal(pdf.body.toString(), '%PDF-body-' + id);
        assert.ok(pdf.headers['Content-Disposition'].includes(encodeURIComponent('周报-' + id + '.pdf')));
      }
    }
  }
  await check('admin', [7, 6, 5, 4, 3, 2, 1]);
  await check('zh', [4, 2, 1]);
  await check('zh', [2], '?page=2&limit=1', 3);
  await check('zh', [2, 1], '?keyword=公积金');
  await check('ZH', [3, 1]);
  await check('yzgjj', [1]);
  await check('empty', []);
  store.commitJson(file, { ...config, editions: [{ ...edition, enabled: false }] });
  await check('zh', [4, 2, 1]);
  const admin = tokens.get('admin');
  assert.equal((await request('PUT', '/api/admin/users/zh', { keywords: ['养老'] }, admin)).status, 200);
  await check('zh', [4]);
  assert.equal((await request('DELETE', '/api/admin/users/zh', null, admin)).status, 200);
  const created = await request('POST', '/api/admin/users', { username: 'zh', password, keywords: [keyword], routes: ['/auto-report'] }, admin);
  assert.equal(created.status, 200);
  assert.notEqual(created.body.user.userId, edition.userId);
  assert.equal((await request('GET', '/api/auto-report/history', null, tokens.get('zh'))).status, 401);
  tokens.set('zh', await login('zh'));
  await check('zh', [1]);
  t.diagnostic(column.Collation + ': verified 56 download responses against history, pagination and account changes');
}

// Observe a real queue in MySQL, rather than inferring contention from how
// many times a JS callback happened to run. Workers have separate pools.
async function waitForQueue(observer, reportId, expectedWaiters) {
  const key = 'keydigest:edition:' + reportId;
  const [[{ holder }]] = await observer.query('SELECT IS_USED_LOCK(?) AS holder', [key]);
  assert.ok(holder, 'render must run under the database lock');
  let waiters;
  for (let i = 0; i < 100; i++) {
    const [processes] = await observer.query('SHOW FULL PROCESSLIST');
    waiters = processes.filter(p => p.Id !== holder && p.Info?.includes('GET_LOCK(') && p.Info.includes(key));
    if (waiters.length >= expectedWaiters) return new Set([holder, ...waiters.map(p => p.Id)]).size;
    await delay(25);
  }
  assert.fail('Expected ' + expectedWaiters + ' actual lock waiters, got ' + waiters.length);
}

async function backfill(t, root, connect) {
  const pool = connect('backfills', ['DATE']);
  const outputDir = path.join(root, 'backfill-files');
  fs.mkdirSync(outputDir);
  await createSources(pool);
  await pool.query(legacyDDL);
  await createAutoReportService({ pool }).ensureLogTable();
  const older = await seed(pool, outputDir, '2026-12-06', '2026-12-12');
  let newest;
  for (let i = 0; i < 21; i++) newest = await seed(pool, outputDir);
  const workers = Array.from({ length: 6 }, (_, index) => connect('backfills', index % 2 ? ['DATE'] : false));
  const renders = [];
  const run = (db, options = {}) => backfillAutoReportEdition({
    ...edition, pool: db, outputDir, weeks: 2,
    renderPdf: async payload => {
      renders.push(payload.startDate);
      if (renders.length === 1) {
        assert.equal(await waitForQueue(pool, newest, workers.length - 1), workers.length);
      }
      assert.equal(payload.modelName, 'historic-pro');
      assert.equal(payload.layout, layout);
      assert.equal(payload.includeContact, false);
      return Buffer.from('%PDF-' + payload.reportContent);
    },
    ...options,
  });
  const logs = async () => (await pool.query(
    'SELECT * FROM auto_report_log WHERE edition_username IS NOT NULL ORDER BY id'
  ))[0];
  async function checkReleased(id) {
    const [[row]] = await pool.query('SELECT IS_FREE_LOCK(?) AS released', ['keydigest:edition:' + id]);
    assert.equal(row.released, 1);
  }
  const preview = await run(pool, { dryRun: true });
  assert.deepEqual(preview.results.map(r => r.reportId), [newest, older]);
  assert.equal(renders.length, 0);
  assert.equal((await logs()).length, 0);
  const jobs = await Promise.all(workers.map(db => run(db)));
  for (const job of jobs) {
    assert.deepEqual(job.results.map(r => r.reportId), [newest, older]);
    assert.deepEqual(job.results.map(r => r.weekStart), [start, '2026-12-06']);
  }
  const results = jobs.flatMap(job => job.results);
  assert.equal(results.filter(r => r.action === 'created').length, 2);
  assert.equal(results.filter(r => r.action === 'skipped_existing').length, 10);
  assert.deepEqual(renders, [start, '2026-12-06']);
  const saved = await logs();
  assert.deepEqual(saved.map(r => r.report_id), [newest, older]);
  const files = () => fs.readdirSync(outputDir).filter(name => name.startsWith('report-')).sort();
  assert.equal(files().length, 2);
  for (const row of saved) {
    await checkReleased(row.report_id);
    assert.equal(row.edition_user_id, edition.userId);
    assert.equal(row.edition_username, 'zh');
    assert.equal(row.min_score, '3.5');
    assert.equal(row.prompt_name, '历史模板');
    assert.equal(row.trigger_type, 'backfill');
    assert.equal(row.week_start, row.report_id === newest ? start : '2026-12-06');
    assert.equal(fs.readFileSync(path.join(outputDir, path.basename(row.pdf_path)), 'utf8'), '%PDF-正文-' + row.week_start);
  }
  t.diagnostic('6 MySQL sessions (1 owner + 5 waiting), 2 weeks, 2 writes, 10 skips');
  const archive = await run(pool);
  assert.ok(archive.results.every(r => r.action === 'skipped_existing'));
  fs.unlinkSync(path.join(outputDir, path.basename(saved[0].pdf_path)));
  assert.equal((await run(pool, { dryRun: true })).results[0].action, 'planned_repair');
  const repairs = await Promise.all(workers.map(db => run(db, { weeks: 1 })));
  assert.equal(repairs.filter(job => job.results[0].action === 'repaired').length, 1);
  assert.ok(repairs.every(job => job.results[0].logId === saved[0].id));
  assert.equal((await logs()).length, 2);
  assert.equal(files().length, 2);
  const next = await seed(pool, outputDir);
  await assert.rejects(run(pool, { renderPdf: async () => { throw Error('fixture render failure'); } }), /fixture render failure/);
  await checkReleased(next);
  const before = files();
  await pool.query("ALTER TABLE auto_report_log ADD CONSTRAINT test_write_failure CHECK (edition_username IS NULL OR report_id <> ?)", [next]);
  await assert.rejects(run(pool), { code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
  assert.deepEqual(files(), before);
  await checkReleased(next);
  await pool.query('ALTER TABLE auto_report_log DROP CHECK test_write_failure');
  const recovered = await run(pool);
  assert.equal(recovered.results[0].action, 'created');
  assert.equal(recovered.results[0].reportId, next);
  assert.equal((await logs()).length, 3);
  await checkReleased(next);
  t.diagnostic('missing file repaired once, failed render and rejected INSERT released the lock, retry succeeded');
}

async function upgrade(t, root, connect) {
  const pool = connect('partial');
  const outputDir = path.join(root, 'partial-files');
  fs.mkdirSync(outputDir);
  await createSources(pool);
  await pool.query(legacyDDL);
  await pool.query('ALTER TABLE auto_report_log ADD edition_username VARCHAR(64) NULL, ADD edition_layout VARCHAR(40) NULL');
  const id = await seed(pool, outputDir);
  fs.writeFileSync(path.join(outputDir, 'edition.pdf'), '%PDF-original');
  await pool.query(`INSERT INTO auto_report_log
    (run_at, week_start, week_end, keyword, status, report_id, pdf_status, pdf_path, pdf_filename, edition_username, edition_layout)
    VALUES (NOW(), ?, ?, ?, 'success', ?, 'success', 'edition.pdf', '专属版.pdf', 'zh', ?)`, [start, end, keyword, id, layout]);
  const run = (dryRun, username = 'zh', userId) => backfillAutoReportEdition({
    pool, outputDir, keyword, username, userId, layout, dryRun,
    renderPdf: async () => Buffer.from('%PDF-another-owner'),
  });
  const planned = await run(true);
  assert.equal((await run(true, 'ZH')).results[0].action, 'planned');
  assert.equal((await run(true, 'zh', edition.userId)).results[0].action, 'planned');
  assert.equal((await pool.query("SHOW COLUMNS FROM auto_report_log LIKE 'edition_user_id'"))[0].length, 0);
  const actual = await run(false);
  assert.equal(actual.results[0].action, 'skipped_existing');
  assert.equal(planned.results[0].action, actual.results[0].action, 'preview must recognize legacy owners before migration');
  assert.equal((await run(false, 'ZH')).results[0].action, 'created');
  assert.equal((await run(false, 'ZH')).results[0].action, 'skipped_existing');
  assert.equal((await run(false, 'zh', edition.userId)).results[0].action, 'created');
  assert.equal((await run(false, 'zh', edition.userId)).results[0].action, 'skipped_existing');
  assert.equal((await run(true, 'zh', edition.userId.toUpperCase())).results[0].action, 'planned');
  assert.equal(fs.readFileSync(path.join(outputDir, 'edition.pdf'), 'utf8'), '%PDF-original');
  t.diagnostic('two-column legacy ownership and exact case preserved across migration');
}

async function racing(t, root, connect) {
  const pool = connect('racing');
  const observer = connect('racing');
  const worker = connect('racing', ['DATE']);
  const outputDir = path.join(root, 'race-files');
  await createSources(pool);
  await pool.query(`INSERT INTO scored_news (title, content, short_summary, keyword, score, fetchdate)
    VALUES ('标题', '正文', '摘要', ?, '5', ?)`, [keyword, start]);
  let competing;
  let calls = 0;
  let renders = 0;
  const service = createAutoReportService({
    pool, outputDir, now: () => new Date('2026-12-20T05:00:00+08:00'),
    config: { enabled: true, keywords: { [keyword]: { enabled: true } }, editions: [edition] },
    getWeeklyReportModel: () => ({ key: 'historic', model: 'historic', label: 'model' }),
    callLlm: async () => { calls++; return 'shared body'; },
    renderPdf: async payload => {
      renders++;
      if (payload.layout) {
        const [[source]] = await observer.query('SELECT report_id FROM auto_report_log WHERE edition_username IS NULL');
        competing = backfillAutoReportEdition({
          ...edition, pool: worker, outputDir, weeks: 1,
          renderPdf: async () => { throw Error('duplicate render'); },
        });
        await Promise.race([
          waitForQueue(observer, source.report_id, 1),
          competing.then(() => assert.fail('backfill bypassed the generation lock')),
        ]);
      }
      return Buffer.from('%PDF-' + (payload.layout || 'standard') + '-' + payload.reportContent);
    },
  });
  await service.ensureLogTable();
  const cycle = await service.runAutoReportCycle();
  const filled = await competing;
  assert.equal(cycle.status, 'completed', JSON.stringify(cycle.results));
  assert.equal(filled.results[0].action, 'skipped_existing');
  assert.equal(calls, 1);
  assert.equal(renders, 2);
  const [logs] = await pool.query('SELECT * FROM auto_report_log ORDER BY id');
  const [reports] = await pool.query('SELECT id, report_content FROM weekly_reports');
  assert.deepEqual(reports, [{ id: logs[0].report_id, report_content: 'shared body' }]);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].report_id, logs[1].report_id);
  assert.equal(logs[0].edition_username, null);
  assert.equal(logs[0].edition_user_id, null);
  assert.equal(logs[1].edition_user_id, edition.userId);
  assert.match(logs[0].pdf_filename, /_带联系方式_/);
  assert.match(logs[1].pdf_filename, /_专属版_/);
  const contents = logs.map(row => fs.readFileSync(path.join(outputDir, path.basename(row.pdf_path)), 'utf8'));
  assert.deepEqual(contents, ['%PDF-standard-shared body', '%PDF-large-no-contact-shared body']);
  assert.equal(fs.readdirSync(outputDir).length, 2);
  t.diagnostic('1 synthetic model call, 1 report, 2 PDFs, 2 matching log rows');
}

test('isolated MySQL 8 · automatic report editions', async t => {
  const { root, connect } = await startMysql(t);
  await t.test('legacy migration and read-only preview', child => migration(child, root, connect));
  await t.test('new schema, history and downloads', child => permissions(child, root, connect));
  await t.test('concurrent backfill, repair and rollback', child => backfill(child, root, connect));
  await t.test('upgrade previously generated two-column editions', child => upgrade(child, root, connect));
  await t.test('automatic generation contends with backfill', child => racing(child, root, connect));
});
