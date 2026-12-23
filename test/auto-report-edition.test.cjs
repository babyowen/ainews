const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildAutoReportConfig,
  canUserAccessAutoReport,
  createAutoReportService,
  getUserEditionKeywords,
  normalizeAutoReportConfig,
} = require('../services/autoReportService.cjs');
const { createConfigStore } = require('../services/configStore.cjs');
const { buildFooterTemplate, buildReportPdfHtml } = require('../server/pdf/reportPdfTemplate.cjs');
const { buildReportPdfFilename } = require('../server/pdf/renderReportPdf.cjs');
const { backfillAutoReportEdition, parseCliArgs, formatYmd } = require('../scripts/backfill-auto-report-edition.cjs');
const { createIsolatedApp } = require('./helpers/isolatedApp.cjs');

const logColumns = ('id run_at trigger_type week_start week_end keyword status report_id news_count total_news_count model_used ' +
  'error_message duration_ms pdf_status pdf_path pdf_filename pdf_error_message model_key prompt_id prompt_name min_score ' +
  'summary_version source_word_count prompt_char_count edition_username edition_layout edition_user_id created_at').split(' ');

function makeTempDir(prefix = 'edition-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function logFields(call) {
  const fields = call.sql.match(/auto_report_log\s*\(([^)]+)\)/)[1].split(',').map(key => key.trim());
  assert.equal(call.params.length, fields.length);
  return Object.fromEntries(fields.map((field, i) => [field, call.params[i]]));
}

// Serialize work only if both callers acquire the same advisory lock.
function withTestLocks(pool) {
  const queues = new Map();
  pool.getConnection = async () => {
    let unlock;
    return {
      async query(sql, params) {
        if (sql.includes('GET_LOCK')) {
          const last = queues.get(params[0]);
          queues.set(params[0], new Promise(resolve => { unlock = resolve; }));
          await last;
          return [[{ acquired: 1 }]];
        }
        if (sql.includes('RELEASE_LOCK')) { unlock(); unlock = null; return [[]]; }
        return pool.query(sql, params);
      },
      release() { assert.equal(unlock, null); },
    };
  };
  return pool;
}

function makeServicePool(rowsByKeyword = {}, totalsByKeyword = {}) {
  const calls = [];
  let nextId = 200;
  return withTestLocks({
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('COUNT(*) AS total_news_count')) {
        return [[{ total_news_count: totalsByKeyword[params[0]] ?? (rowsByKeyword[params[0]] || []).length }]];
      }
      if (sql.includes('FROM scored_news')) {
        return [rowsByKeyword[params[0]] || []];
      }
      if (sql.includes('INSERT INTO weekly_reports')) {
        return [{ insertId: nextId++ }];
      }
      if (sql.includes('INSERT INTO auto_report_log')) {
        return [{ insertId: nextId++ }];
      }
      if (sql.includes('SHOW COLUMNS FROM auto_report_log')) {
        return [[]];
      }
      if (sql.includes('ALTER TABLE auto_report_log') || sql.includes('CREATE TABLE')) {
        return [{}];
      }
      return [[]];
    },
  });
}

test('normalizeAutoReportConfig and buildAutoReportConfig sanitize editions and attach enabled ones', () => {
  const normalized = normalizeAutoReportConfig({
    enabled: true,
    keywords: { '公积金': { enabled: true } },
    editions: [
      { username: 'zh', keyword: '公积金', layout: 'large-no-contact', enabled: true },
      { username: 'zh', keyword: '公积金', layout: 'large-no-contact', enabled: false }, // duplicate ignored
      { username: 'admin', keyword: '公积金', enabled: true }, // admin ignored
      { username: 'bad user!', keyword: '公积金', enabled: true }, // invalid username ignored
      { username: 'other', keyword: '养老', layout: 'unknown', enabled: false },
    ],
  });

  assert.equal(normalized.editions.length, 2);
  assert.deepEqual(normalized.editions[0], {
    id: 'zh:公积金',
    username: 'zh',
    keyword: '公积金',
    layout: 'large-no-contact',
    enabled: true,
  });
  assert.equal(normalized.editions[1].layout, 'large-no-contact');
  assert.equal(normalized.editions[1].enabled, false);

  assert.deepEqual(getUserEditionKeywords(normalized, 'zh'), ['公积金']);
  assert.deepEqual(getUserEditionKeywords(normalized, 'other'), []);

  const built = buildAutoReportConfig(normalized);
  assert.deepEqual(built.enabledKeywords[0].editions, [
    { username: 'zh', layout: 'large-no-contact' },
  ]);
});

test('configStore persists editions to runtime layer and merges them back', (t) => {
  const dir = makeTempDir('edition-config-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'config');
  fs.cpSync(path.join(__dirname, '../config'), configDir, {
    recursive: true,
    filter: p => !p.split(path.sep).includes('runtime'),
  });

  const store = createConfigStore({ configDir });
  const effective = store.readEffectiveJson('auto-report-config.json');
  const updated = normalizeAutoReportConfig({
    ...effective,
    editions: [{ username: 'zh', keyword: '公积金', layout: 'large-no-contact', enabled: true }],
  });
  store.commitJson('auto-report-config.json', updated);

  const runtime = store.readRuntimeJson('auto-report-config.json');
  assert.equal(runtime.editions.length, 1);
  assert.equal(runtime.editions[0].username, 'zh');

  const reloaded = store.readEffectiveJson('auto-report-config.json');
  assert.equal(reloaded.editions.length, 1);
  assert.equal(reloaded.editions[0].id, 'zh:公积金');
});

test('auto report cycle calls LLM once for 公积金 and renders both standard and zh exclusive PDFs', async (t) => {
  const outputDir = makeTempDir('edition-pdf-');
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));

  const pool = makeServicePool({
    '公积金': [
      { id: 1, title: '公积金政策', short_summary: '摘要', content: '全文', search_keyword: '南京', score: '4.5', wordcount: 100 },
    ],
  }, { '公积金': 12 });

  let llmCalls = 0;
  const pdfCalls = [];
  const service = createAutoReportService({
    pool,
    config: {
      enabled: true,
      defaults: { modelKey: 'deepseek-v4-pro-0813', promptId: '', minScore: 4, summaryVersion: 'short' },
      keywords: { '公积金': { enabled: true } },
      editions: [{ username: 'zh', keyword: '公积金', layout: 'large-no-contact', enabled: true }],
    },
    getWeeklyReportModel: () => ({ key: 'deepseek-v4-pro-0813', model: 'deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro' }),
    callLlm: async () => {
      llmCalls += 1;
      return '## 一、当周新闻综述\n\n公积金周报正文。';
    },
    renderPdf: async (payload) => {
      pdfCalls.push(payload);
      return Buffer.from(`%PDF-${payload.layout || 'standard'}`);
    },
    buildPdfFilename: buildReportPdfFilename,
    now: () => new Date('2026-12-20T05:00:00+08:00'),
    outputDir,
  });

  const cycle = await service.runAutoReportCycle({ triggerType: 'cron' });
  assert.equal(llmCalls, 1);
  assert.equal(pdfCalls.length, 2);

  // Standard PDF
  assert.equal(pdfCalls[0].includeContact, true);
  assert.equal(pdfCalls[0].layout, undefined);
  assert.match(cycle.results[0].pdfFilename, /_带联系方式_/);

  // Exclusive edition PDF
  assert.equal(pdfCalls[1].includeContact, false);
  assert.equal(pdfCalls[1].layout, 'large-no-contact');
  assert.equal(pdfCalls[1].reportContent, pdfCalls[0].reportContent);

  const edition = cycle.results[0].editions[0];
  assert.equal(edition.username, 'zh');
  assert.equal(edition.pdfStatus, 'success');
  assert.match(edition.pdfFilename, /_专属版_/);
  assert.doesNotMatch(edition.pdfFilename, /_带联系方式/);
  assert.match(path.basename(edition.pdfPath), /_专属版_zh\.pdf$/);
  assert.equal(fs.existsSync(path.join(outputDir, path.basename(edition.pdfPath))), true);

  // Two auto_report_log inserts sharing the same report_id
  const logInserts = pool.calls.filter(c => c.sql.includes('INSERT INTO auto_report_log'));
  assert.equal(logInserts.length, 2);
  const [standard, exclusive] = logInserts.map(logFields);
  assert.equal(standard.report_id, exclusive.report_id);
  assert.equal(standard.edition_username, null);
  assert.equal(exclusive.edition_username, 'zh');
  assert.equal(exclusive.edition_layout, 'large-no-contact');
});

test('skipped and failed standard runs mirror their status into exclusive edition logs', async (t) => {
  const outputDir = makeTempDir('edition-skip-');
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));

  const skipPool = makeServicePool({ '公积金': [] }, { '公积金': 0 });
  const skipService = createAutoReportService({
    pool: skipPool,
    config: {
      enabled: true,
      defaults: { modelKey: 'deepseek-v4-pro-0813', promptId: '', minScore: 4, summaryVersion: 'short' },
      keywords: { '公积金': { enabled: true } },
      editions: [{ username: 'zh', keyword: '公积金', layout: 'large-no-contact', enabled: true }],
    },
    getWeeklyReportModel: () => ({ key: 'deepseek-v4-pro-0813', model: 'deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro' }),
    callLlm: async () => { throw new Error('should not call llm'); },
    renderPdf: async () => Buffer.from('pdf'),
    outputDir,
  });

  const skipCycle = await skipService.runAutoReportCycle({ triggerType: 'cron' });
  assert.equal(skipCycle.results[0].status, 'skipped');
  assert.equal(skipCycle.results[0].editions[0].status, 'skipped');
  assert.equal(skipCycle.results[0].editions[0].username, 'zh');

  const failPool = makeServicePool({
    '公积金': [{ id: 1, title: 'A', short_summary: 'B', content: 'C', score: '5' }],
  });
  const failService = createAutoReportService({
    pool: failPool,
    config: {
      enabled: true,
      defaults: { modelKey: 'deepseek-v4-pro-0813', promptId: '', minScore: 4, summaryVersion: 'short' },
      keywords: { '公积金': { enabled: true } },
      editions: [{ username: 'zh', keyword: '公积金', layout: 'large-no-contact', enabled: true }],
    },
    getWeeklyReportModel: () => ({ key: 'deepseek-v4-pro-0813', model: 'deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro' }),
    callLlm: async () => { throw new Error('model timeout'); },
    renderPdf: async () => Buffer.from('pdf'),
    outputDir,
  });

  const failCycle = await failService.runAutoReportCycle({ triggerType: 'cron' });
  assert.equal(failCycle.results[0].status, 'error');
  assert.equal(failCycle.results[0].editions[0].status, 'error');
  assert.equal(failCycle.results[0].editions[0].pdfStatus, 'blocked');
  for (const pool of [skipPool, failPool]) {
    const logs = pool.calls.filter(c => c.sql.includes('INSERT INTO auto_report_log')).map(logFields);
    assert.equal(logs.length, 2);
    assert.equal(logs[1].status, logs[0].status);
    assert.equal(logs[1].pdf_status, logs[0].pdf_status);
    assert.equal(logs[1].edition_username, 'zh');
  }
});

test('PDF template keeps standard layout intact and applies +2pt + no-contact for large-no-contact', () => {
  const standardHtml = buildReportPdfHtml({
    keyword: '公积金',
    startDate: '2026-12-13',
    endDate: '2026-12-19',
    newsCount: 15,
    totalNewsCount: 80,
    modelName: 'DeepSeek V4 Pro',
    reportContentHtml: '<h2>综述</h2><p>正文</p>',
    includeContact: true,
  });
  assert.match(standardHtml, /定制关键词联系人：/);
  assert.ok(standardHtml.includes('2026.12.13 - 12.19'));
  assert.doesNotMatch(standardHtml, /layout-large/);
  assert.match(buildFooterTemplate('2026/12/20 05:00'), /font-size:\s*9px/);

  const largeHtml = buildReportPdfHtml({
    keyword: '公积金',
    startDate: '2026-12-13',
    endDate: '2026-12-19',
    newsCount: 15,
    totalNewsCount: 80,
    modelName: 'DeepSeek V4 Pro',
    reportContentHtml: '<h2>综述</h2><p>正文</p>',
    includeContact: true, // even if true, large-no-contact suppresses contact
    layout: 'large-no-contact',
  });
  assert.doesNotMatch(largeHtml, /定制关键词联系人：/);
  assert.match(largeHtml, /<body class="layout-large">/);
  assert.match(largeHtml, /body\.layout-large\s*\{\s*font-size:\s*14pt;/);
  assert.match(largeHtml, /body\.layout-large \.report-body h1\s*\{\s*font-size:\s*26pt;/);
  assert.match(largeHtml, /body\.layout-large \.report-body h2\s*\{\s*font-size:\s*20pt;/);
  assert.match(largeHtml, /body\.layout-large \.report-body h3\s*\{\s*font-size:\s*16pt;/);
  assert.match(largeHtml, /body\.layout-large \.report-body h4\s*\{\s*font-size:\s*14pt;/);
  assert.match(largeHtml, /<h1 class="report-title">公积金新闻周报<\/h1>/);

  const largeFooter = buildFooterTemplate('2026/12/20 05:00', { layout: 'large-no-contact' });
  assert.match(largeFooter, /font-size:\s*calc\(9px \+ 2pt\)/);
  assert.match(largeFooter, /2026\/12\/20 05:00/);
  assert.match(largeFooter, /pageNumber/);

  const filename = buildReportPdfFilename({
    keyword: '公积金',
    modelName: 'DeepSeek V4 Pro',
    includeContact: false,
    edition: true,
    date: new Date('2026-12-20T05:00:00Z'),
  });
  assert.equal(filename, 'AI新闻周报_公积金_DeepSeek V4 Pro_专属版_2026-12-20.pdf');
  assert.equal(buildReportPdfFilename({
    keyword: '公积金', modelName: 'DeepSeek V4 Pro', includeContact: true, edition: true,
    date: new Date('2026-12-20T05:00:00Z'),
  }), filename);
});

test('canUserAccessAutoReport isolates exclusive editions per user', () => {
  const admin = { username: 'admin', role: 'admin', keywords: ['公积金'] };
  const zh = { username: 'zh', role: 'restricted', keywords: ['公积金'] };
  const yzgjj = { username: 'yzgjj', role: 'restricted', keywords: ['公积金'] };

  const stdRecord = { keyword: '公积金', edition_username: null };
  const zhRecord = { keyword: '公积金', edition_username: 'zh' };

  assert.equal(canUserAccessAutoReport(admin, stdRecord, []), true);
  assert.equal(canUserAccessAutoReport(admin, zhRecord, []), true);

  assert.equal(canUserAccessAutoReport(zh, zhRecord, ['公积金']), true);
  assert.equal(canUserAccessAutoReport(zh, stdRecord, ['公积金']), false);

  assert.equal(canUserAccessAutoReport(yzgjj, stdRecord, []), true);
  assert.equal(canUserAccessAutoReport(yzgjj, zhRecord, []), false);
});

test('auto-report download API enforce edition visibility for zh, yzgjj, and admin', async (t) => {
  const dir = makeTempDir('edition-api-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'config');
  const runtimeDir = path.join(configDir, 'runtime');
  const pdfDir = path.join(dir, 'auto-report-pdfs');
  fs.cpSync(path.join(__dirname, '../config'), configDir, {
    recursive: true,
    filter: p => !p.split(path.sep).includes('runtime'),
  });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(pdfDir, { recursive: true });

  fs.writeFileSync(path.join(runtimeDir, 'users.json'), JSON.stringify([
    { username: 'admin', displayName: 'Admin', password: 'pw', role: 'admin', keywords: ['公积金'], routes: ['/auto-report'] },
    { username: 'zh', displayName: 'ZH', password: 'pw', role: 'restricted', keywords: ['公积金'], routes: ['/auto-report'] },
    { username: 'yzgjj', displayName: 'YZGJJ', password: 'pw', role: 'restricted', keywords: ['公积金'], routes: ['/auto-report'] },
  ]));
  fs.writeFileSync(path.join(runtimeDir, 'auto-report-config.json'), JSON.stringify({
    editions: [{ id: 'zh:公积金', username: 'zh', keyword: '公积金', layout: 'large-no-contact', enabled: true }],
  }));

  fs.writeFileSync(path.join(pdfDir, 'std.pdf'), '%PDF-std');
  fs.writeFileSync(path.join(pdfDir, 'zh.pdf'), '%PDF-zh');

  const logRows = [
    { id: 1, keyword: '公积金', status: 'success', pdf_status: 'success', pdf_path: 'data/auto-report-pdfs/std.pdf', pdf_filename: 'std.pdf', edition_username: null, edition_layout: null },
    { id: 2, keyword: '公积金', status: 'success', pdf_status: 'success', pdf_path: 'data/auto-report-pdfs/zh.pdf', pdf_filename: 'zh_专属版.pdf', edition_username: 'zh', edition_layout: 'large-no-contact' },
  ];

  const pool = {
    async query(sql, params = []) {
      if (sql.includes('WHERE id = ?')) return [logRows.filter(r => String(r.id) === String(params[0]))];
      throw Error('unexpected query: ' + sql);
    },
  };

  const request = createIsolatedApp({ configDir, dataDir: dir, pool });

  const login = async (username) => {
    const res = await request('POST', '/api/auth/login', { username, password: 'pw' });
    assert.equal(res.status, 200);
    return res.body.token;
  };

  const [adminToken, zhToken, yzgjjToken] = await Promise.all([login('admin'), login('zh'), login('yzgjj')]);

  for (const [token, id, content] of [
    [adminToken, 1, '%PDF-std'], [adminToken, 2, '%PDF-zh'],
    [zhToken, 2, '%PDF-zh'], [yzgjjToken, 1, '%PDF-std'],
  ]) {
    const download = await request('GET', '/api/auto-report/download/' + id, null, token);
    assert.equal(download.status, 200);
    assert.equal(download.body.toString(), content);
    assert.ok(download.headers['Content-Disposition'].includes(encodeURIComponent(logRows[id - 1].pdf_filename)));
  }
  assert.equal((await request('GET', '/api/auto-report/download/invalid', null, zhToken)).status, 400);
  assert.equal((await request('GET', '/api/auto-report/download/2')).status, 401);
  // Download authorization checks
  const zhDownloadStd = await request('GET', '/api/auto-report/download/1', null, zhToken);
  assert.equal(zhDownloadStd.status, 403);

  const yzgjjDownloadZh = await request('GET', '/api/auto-report/download/2', null, yzgjjToken);
  assert.equal(yzgjjDownloadZh.status, 403);
});

test('backfillAutoReportEdition supports dry-run, renders without LLM, and is idempotent on repeat runs', async (t) => {
  const outputDir = makeTempDir('edition-backfill-');
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));

  const insertedLogs = [];
  let nextLogId = 500;
  const standardRows = [
    {
      id: 10,
      run_at: '2026-12-20T05:00:00.000Z',
      week_start: '2026-12-13',
      week_end: '2026-12-19',
      keyword: '公积金',
      report_id: 101,
      news_count: 14,
      total_news_count: 70,
      model_used: 'deepseek-v4-pro-0813',
      model_key: 'deepseek-v4-pro-0813',
      prompt_id: 'prompt-1',
      prompt_name: '公积金默认',
      min_score: 4,
      summary_version: 'short',
      source_word_count: 3000,
      prompt_char_count: 4200,
      report_content: '## 第二周公积金报告',
    },
    {
      id: 9,
      run_at: '2026-12-13T05:00:00.000Z',
      week_start: '2026-12-06',
      week_end: '2026-12-12',
      keyword: '公积金',
      report_id: 100,
      news_count: 11,
      total_news_count: 60,
      model_used: 'deepseek-v4-pro-0813',
      model_key: 'deepseek-v4-pro-0813',
      prompt_id: 'prompt-1',
      prompt_name: '公积金默认',
      min_score: 4,
      summary_version: 'short',
      source_word_count: 2500,
      prompt_char_count: 3800,
      report_content: '## 第一周公积金报告',
    },
  ];

  const pool = withTestLocks({
    async query(sql, params = []) {
      if (sql.includes('SHOW COLUMNS')) return [logColumns.map(Field => ({ Field }))];
      if (sql.includes('SELECT DISTINCT')) return [standardRows];
      if (sql.includes('INNER JOIN weekly_reports')) return [standardRows.filter(row => row.week_start === params[2])];
      if (sql.includes('HEX(edition_username)')) {
        return [insertedLogs.filter(row => row.report_id === params[0] && row.edition_username === params[1])];
      }
      if (sql.includes('INSERT INTO auto_report_log')) {
        const row = { id: nextLogId++, ...logFields({ sql, params }) };
        insertedLogs.push(row);
        return [{ insertId: row.id }];
      }
      return [[]];
    },
  });

  let renderCalls = 0;
  const fakeRender = async (payload) => {
    renderCalls += 1;
    assert.equal(payload.layout, 'large-no-contact');
    assert.equal(payload.includeContact, false);
    return Buffer.from(`%PDF-${payload.startDate}`);
  };

  // 1. Dry run: plans 2 weeks, writes nothing
  const drySummary = await backfillAutoReportEdition({
    pool,
    username: 'zh',
    keyword: '公积金',
    weeks: 2,
    dryRun: true,
    outputDir,
    renderPdf: fakeRender,
  });
  assert.equal(drySummary.matchedWeeks, 2);
  assert.deepEqual(drySummary.results.map(r => r.action), ['planned', 'planned']);
  assert.equal(renderCalls, 0);
  assert.equal(insertedLogs.length, 0);

  // 2. Real run: creates 2 PDFs and 2 logs
  const runSummary = await backfillAutoReportEdition({
    pool,
    username: 'zh',
    keyword: '公积金',
    weeks: 2,
    dryRun: false,
    outputDir,
    renderPdf: fakeRender,
  });
  assert.deepEqual(runSummary.results.map(r => r.action), ['created', 'created']);
  assert.equal(renderCalls, 2);
  assert.equal(insertedLogs.length, 2);
  assert.equal(insertedLogs[0].trigger_type, 'backfill');
  assert.equal(insertedLogs[0].edition_username, 'zh');
  assert.equal(fs.existsSync(path.join(outputDir, runSummary.results[0].storageFilename)), true);

  // 3. Repeat run: idempotent, skips both
  const repeatSummary = await backfillAutoReportEdition({
    pool,
    username: 'zh',
    keyword: '公积金',
    weeks: 2,
    dryRun: false,
    outputDir,
    renderPdf: fakeRender,
  });
  assert.deepEqual(repeatSummary.results.map(r => r.action), ['skipped_existing', 'skipped_existing']);
  assert.equal(renderCalls, 2);
  assert.equal(insertedLogs.length, 2);
});

const keyword = '公积金';
const binding = { username: 'zh', keyword, layout: 'large-no-contact', enabled: true };

function editionService(t, overrides = {}) {
  const outputDir = makeTempDir();
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const pool = makeServicePool({ [keyword]: [{ title: 'news', content: '正文', score: 4 }] });
  let calls = 0;
  const service = createAutoReportService({
    pool, outputDir, now: () => new Date('2026-12-20T05:00:00+08:00'),
    config: { enabled: true, keywords: { [keyword]: { enabled: true } }, editions: [binding] },
    getWeeklyReportModel: () => ({ model: 'model', label: 'DeepSeek V4 Pro' }),
    callLlm: async () => 'body' + (++calls), renderPdf: async p => Buffer.from(p.reportContent),
    buildPdfFilename: buildReportPdfFilename, ...overrides,
  });
  return { service, outputDir, pool };
}

test('same-day reruns keep every report immutable and preserve standard download names', async t => {
  const { service, outputDir, pool } = editionService(t);
  await service.runAutoReportCycle();
  await service.runAutoReportCycle();
  const logs = pool.calls.filter(c => c.sql.includes('INSERT INTO auto_report_log')).map(logFields);
  assert.equal(new Set(logs.map(row => row.pdf_path)).size, 4);
  assert.equal(logs[0].pdf_filename, 'AI新闻周报_公积金_DeepSeek V4 Pro_带联系方式_2026-12-19.pdf');
  assert.equal(logs[0].pdf_filename, logs[2].pdf_filename);
  assert.equal(logs[1].pdf_filename, logs[3].pdf_filename);
  assert.deepEqual(logs.map(row => fs.readFileSync(path.join(outputDir, path.basename(row.pdf_path)), 'utf8')),
    ['body1', 'body1', 'body2', 'body2']);
});

test('failed standard PDF mirrors its error without a second render', async t => {
  let renders = 0;
  const { service, pool } = editionService(t, { renderPdf: async () => { renders++; throw Error('render failed'); } });
  const cycle = await service.runAutoReportCycle();
  assert.equal(cycle.status, 'partial_failure');
  assert.equal(renders, 1);
  const logs = pool.calls.filter(c => c.sql.includes('INSERT INTO auto_report_log')).map(logFields);
  assert.equal(logs.length, 2);
  for (const row of logs) {
    assert.equal(row.status, 'success');
    assert.equal(row.pdf_status, 'error');
    assert.equal(row.pdf_error_message, 'render failed');
    assert.equal(row.pdf_path, null);
  }
});

test('failed edition log cleans up only the new edition and reports a partial failure', async t => {
  const { service, outputDir, pool } = editionService(t);
  const query = pool.query;
  pool.query = async (sql, params) => {
    if (sql.includes('INSERT INTO auto_report_log') && logFields({ sql, params }).edition_username) throw Error('log failed');
    return query(sql, params);
  };
  const cycle = await service.runAutoReportCycle();
  assert.equal(cycle.status, 'partial_failure');
  const [result] = cycle.results;
  assert.equal(result.editions[0].logErrorMessage, 'log failed');
  assert.deepEqual(fs.readdirSync(outputDir), [path.basename(result.pdfPath)]);
});

function fixture(t, pool) {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'config');
  fs.cpSync(path.join(__dirname, '../config'), configDir, {
    recursive: true, filter: p => !p.split(path.sep).includes('runtime'),
  });
  const store = createConfigStore({ configDir });
  const users = ['admin', 'zh', 'ZH', 'yzgjj', 'empty'].map(username => ({
    username, password: 'fixture', role: username === 'admin' ? 'admin' : 'restricted',
    routes: ['/auto-report'], keywords: username === 'empty' ? [] : username === 'zh' ? [keyword, '养老'] : [keyword],
  }));
  store.commitJson('users.json', users);
  const request = createIsolatedApp({ configDir, dataDir: dir, pool });
  const login = async username => (await request('POST', '/api/auth/login', { username, password: 'fixture' })).body.token;
  return { store, request, login, dir };
}

test('admin configuration is versioned, validated, restart-safe and explicit about clearing editions', async t => {
  const { store, request, login } = fixture(t);
  const file = 'auto-report-config.json';
  const original = fs.readFileSync(store.defaultPathOf(file));
  const token = await login('admin');
  const read = async () => (await request('GET', '/api/config/auto-report', null, token)).body;
  const save = body => request('POST', '/api/config/auto-report', body, token);
  const initial = await read();
  assert.equal((await save({ enabled: false, keywords: {}, editions: [] })).status, 409);
  assert.equal((await save({ ...initial, keywords: {} })).status, 400);
  for (const editions of [null, {}, [binding, binding], [{ ...binding, layout: 'wrong' }],
    [{ ...binding, username: 'empty' }], [{ ...binding, username: 'missing' }], [{ ...binding, enabled: 'no' }]]) {
    assert.equal((await save({ ...initial, editions })).status, 400);
  }
  const result = await save({ ...initial, editions: [binding] });
  assert.equal(result.status, 200);
  assert.equal((await save(initial)).status, 409);
  const updated = result.body.config;
  delete updated.editions;
  assert.equal((await save(updated)).status, 200);
  assert.equal(createConfigStore({ configDir: store.configDir }).readEffectiveJson(file).editions.length, 1);
  assert.equal((await save({ ...await read(), editions: [] })).status, 200);
  assert.deepEqual((await read()).editions, []);
  await save({ ...await read(), editions: [binding] });
  assert.equal((await request('POST', '/api/config/reset-default', { file }, token)).status, 200);
  assert.deepEqual((await read()).editions, []);
  assert.deepEqual(fs.readFileSync(store.defaultPathOf(file)), original);
});

test('recreated usernames cannot inherit sessions, bindings or exclusive downloads', async t => {
  const pool = { query: async () => [[{ keyword, edition_username: 'zh', edition_user_id: null }]] };
  const { request, store, login } = fixture(t, pool);
  const admin = await login('admin');
  const old = await login('zh');
  const stale = (await request('GET', '/api/config/auto-report', null, admin)).body;
  const file = 'auto-report-config.json';
  store.commitJson(file, { ...store.readDefaultJson(file), editions: [binding] });
  const create = () => request('POST', '/api/admin/users', {
    username: 'zh', password: 'fixture', keywords: [keyword], routes: ['/auto-report'],
  }, admin);
  const remove = () => request('DELETE', '/api/admin/users/zh', null, admin);
  assert.equal((await remove()).status, 200);
  assert.deepEqual(store.readEffectiveJson(file).editions, []);
  const first = (await create()).body.user;
  assert.ok(first.userId);
  assert.equal((await request('POST', '/api/config/auto-report', { ...stale, editions: [binding] }, admin)).status, 409);
  assert.equal((await request('GET', '/api/auth/me', null, old)).status, 401);
  const token = await login('zh');
  assert.equal((await request('GET', '/api/auto-report/download/1', null, token)).status, 403);
  const config = (await request('GET', '/api/config/auto-report', null, admin)).body;
  const saved = await request('POST', '/api/config/auto-report', { ...config, editions: [binding] }, admin);
  assert.equal(saved.body.config.editions[0].userId, first.userId);
  assert.deepEqual(getUserEditionKeywords(saved.body.config, 'zh', first.userId), [keyword]);
  await request('PUT', '/api/admin/users/zh', { keywords: [] }, admin);
  assert.deepEqual(store.readEffectiveJson(file).editions, []);
  await remove();
  const next = (await create()).body.user;
  assert.notEqual(next.userId, first.userId);
  assert.equal((await request('GET', '/api/auth/me', null, token)).status, 401);
  assert.equal(canUserAccessAutoReport(next, { keyword, edition_username: 'zh', edition_user_id: first.userId }), false);
});

test('strict CLI parsing rejects malformed preview switches and dates retain calendar days', () => {
  const args = ['--username', 'zh', '--keyword', keyword];
  assert.equal(parseCliArgs([...args, '--dry-run']).dryRun, true);
  for (const flags of [['--dryrun'], ['--weeks', '2.5'], ['--weeks', '0'], ['--weeks', '53'], ['--username', '--dry-run']]) {
    assert.throws(() => parseCliArgs([...args, ...flags]));
  }
  assert.equal(formatYmd(new Date(2026, 0, 1)), '2026-01-01');
  assert.equal(formatYmd('2025-12-31'), '2025-12-31');
});

test('dry-run preflight is read only on old, incomplete and uninitialized schemas', async t => {
  const outputDir = makeTempDir();
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  let fields = logColumns.filter(name => !name.startsWith('edition_'));
  const pool = { async query(sql) {
    if (sql.includes('SHOW COLUMNS')) {
      if (!fields) throw Object.assign(Error(), { code: 'ER_NO_SUCH_TABLE' });
      return [fields.map(Field => ({ Field }))];
    }
    assert.match(sql, /^SELECT DISTINCT/);
    assert.equal(sql.includes('l.edition_username IS NULL'), fields.includes('edition_username'));
    return [[]];
  } };
  const run = () => backfillAutoReportEdition({ ...binding, dryRun: true, pool, outputDir });
  await run();
  fields.push('edition_username');
  await run();
  fields = fields.filter(k => k !== 'total_news_count');
  await assert.rejects(run, /total_news_count/);
  fields = null;
  await assert.rejects(run, /尚未初始化/);
  assert.deepEqual(fs.readdirSync(outputDir), []);
});

// Node 20 still runs the portable service and route tests above. On newer Node
// releases also execute the actual SELECT, pagination, update and insert SQL.
const sqliteAvailable = require('node:module').isBuiltin('node:sqlite');
function sqlFixture(t, fields = logColumns) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const columns = fields.map(name => {
    if (name === 'id') return 'id INTEGER PRIMARY KEY';
    if (name === 'edition_username' || name === 'edition_user_id') return name + ' TEXT COLLATE NOCASE';
    return name;
  });
  db.exec('CREATE TABLE auto_report_log (' + columns.join(',') + ')');
  db.exec('CREATE TABLE weekly_reports (id INTEGER PRIMARY KEY, report_content TEXT)');
  const pool = withTestLocks({
    async query(sql, params = []) {
      if (sql.includes('SHOW COLUMNS')) return [fields.map(Field => ({ Field }))];
      if (sql.includes('CREATE TABLE IF NOT EXISTS')) return [[]];
      const query = db.prepare(sql.replace(' <=> ', ' IS '));
      if (sql.trim().startsWith('SELECT')) return [query.all(...params)];
      const result = query.run(...params);
      return [{ insertId: result.lastInsertRowid, affectedRows: result.changes }];
    },
  });
  return { pool, db };
}

test('history executes row and count filters across accounts, keywords, pagination and deactivation',
  { skip: !sqliteAvailable }, async t => {
    const { pool, db } = sqlFixture(t);
    const { request, login, store } = fixture(t, pool);
    const file = 'auto-report-config.json';
    store.commitJson(file, { ...store.readDefaultJson(file), editions: [binding] });
    const insert = db.prepare('INSERT INTO auto_report_log (keyword, edition_username, edition_user_id, week_start, pdf_path) VALUES (?,?,?,?,?)');
    for (const [name, topic, id] of [[null, keyword], ['zh', keyword], ['ZH', keyword], [null, '养老'], ['zh', keyword, 'retired']]) {
      insert.run(topic, name, id || null, '2026-12-13', 'private.pdf');
    }
    const read = async (name, query = '') => {
      const result = await request('GET', '/api/auto-report/history' + query, null, await login(name));
      assert.equal(result.status, 200);
      const { data, pagination } = result.body;
      assert.ok(data.every(r => r.week_start === '2026-12-13' && !('pdf_path' in r) && !('edition_user_id' in r)));
      return [pagination.total, data.map(row => row.id)];
    };
    assert.deepEqual(await read('zh'), [2, [4, 2]]);
    assert.deepEqual(await read('zh', '?limit=1&page=2'), [2, [2]]);
    assert.deepEqual(await read('zh', '?keyword=公积金'), [1, [2]]);
    assert.deepEqual(await read('ZH'), [2, [3, 1]]);
    assert.deepEqual(await read('yzgjj'), [1, [1]]);
    assert.deepEqual(await read('empty'), [0, []]);
    assert.deepEqual(await read('admin'), [5, [5, 4, 3, 2, 1]]);
    store.clearRuntime(file);
    assert.deepEqual(await read('zh'), [3, [4, 2, 1]]);
    const users = store.readRuntimeJson('users.json');
    users.find(u => u.username === 'zh').userId = 'new';
    store.commitJson('users.json', users);
    store.commitJson(file, { ...store.readDefaultJson(file), editions: [{ ...binding, userId: 'new' }] });
    insert.run(keyword, 'zh', 'new', '2026-12-13', 'new.pdf');
    insert.run(keyword, 'zh', 'NEW', '2026-12-13', 'different-owner.pdf');
    assert.deepEqual(await read('zh'), [2, [6, 4]]);
  });

test('dry-run recognizes a legacy owner before the account ID column is added',
  { skip: !sqliteAvailable }, async t => {
    const { db, pool } = sqlFixture(t, logColumns.filter(field => field !== 'edition_user_id'));
    const outputDir = makeTempDir();
    t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outputDir, 'old.pdf'), '%PDF-old');
    db.exec("INSERT INTO weekly_reports VALUES (1, 'body')");
    const insert = db.prepare(`INSERT INTO auto_report_log
      (keyword, report_id, week_start, week_end, run_at, status, pdf_status, edition_username, edition_layout, pdf_path)
      VALUES (?, 1, '2026-12-13', '2026-12-19', '2026-12-20 05:00:00', 'success', 'success', ?, ?, ?)`);
    insert.run(keyword, null, null, 'standard.pdf');
    insert.run(keyword, binding.username, binding.layout, 'old.pdf');
    const preview = userId => backfillAutoReportEdition({ ...binding, userId, pool, outputDir, dryRun: true });
    assert.equal((await preview()).results[0].action, 'skipped_existing');
    assert.equal((await preview('new')).results[0].action, 'planned');
  });

test('backfill selects distinct weeks, serializes competing jobs and repairs missing PDFs by report ID',
  { skip: !sqliteAvailable }, async t => {
    const { db, pool } = sqlFixture(t);
    const outputDir = makeTempDir();
    t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
    function seed(id, start, end) {
      db.prepare('INSERT INTO weekly_reports VALUES (?,?)').run(id, 'body-' + id);
      db.prepare(`INSERT INTO auto_report_log
        (keyword, report_id, week_start, week_end, run_at, status, pdf_status, total_news_count, model_key, model_used)
        VALUES (?,?,?,?,?, 'success', 'success', 42, 'deepseek-v4-pro', 'old-pro')`)
        .run(keyword, id, start, end, end + ' 05:00:00');
    }
    seed(1, '2026-12-06', '2026-12-12');
    for (let id = 2; id <= 25; id++) seed(id, '2026-12-13', '2026-12-19');
    const renders = [];
    const run = (options = {}) => backfillAutoReportEdition({
      ...binding, userId: 'owner', pool, outputDir, weeks: 2, renderPdf: async data => {
        assert.equal(data.modelName, 'old-pro');
        renders.push(data.reportContent);
        await new Promise(resolve => setImmediate(resolve));
        return Buffer.from(data.reportContent);
      }, ...options,
    });
    const preview = await run({ dryRun: true });
    assert.deepEqual(preview.results.map(r => r.reportId), [25, 1]);
    assert.equal(renders.length, 0);
    const jobs = await Promise.all([run(), run()]);
    assert.deepEqual(renders, ['body-25', 'body-1']);
    const logs = () => db.prepare('SELECT * FROM auto_report_log WHERE edition_username IS NOT NULL').all();
    assert.equal(logs().length, 2);
    assert.ok(logs().every(row => row.edition_user_id === 'owner'));
    assert.equal((await run({ userId: 'OWNER', dryRun: true })).results[0].action, 'planned');
    assert.deepEqual(jobs.flatMap(job => job.results.map(r => r.action)).sort(),
      ['created', 'created', 'skipped_existing', 'skipped_existing']);
    const oldFile = path.join(outputDir, jobs[0].results[0].storageFilename);
    fs.unlinkSync(oldFile);
    assert.equal((await run({ dryRun: true })).results[0].action, 'planned_repair');
    const repair = (await run()).results[0];
    assert.equal(repair.action, 'repaired');
    assert.equal(repair.logId, jobs[0].results[0].logId);
    assert.equal(logs().length, 2);
    seed(26, '2026-12-13', '2026-12-19');
    await assert.rejects(run({ renderPdf: async () => { throw Error('renderer failed'); } }), /renderer failed/);
    assert.equal(logs().length, 2);
    assert.equal((await run()).results[0].reportId, 26);
    assert.equal(logs().length, 3);
    assert.equal(fs.readFileSync(path.join(outputDir, repair.storageFilename), 'utf8'), 'body-25');
    assert.equal((await run({ username: 'ZH', userId: 'other', weeks: 1 })).results[0].action, 'created');
  });

test('legacy log migration only adds nullable edition columns and is repeatable', async () => {
  const fields = new Set(logColumns.filter(name => !name.startsWith('edition_')));
  const added = [];
  const pool = { async query(sql) {
    if (sql.includes('CREATE TABLE IF NOT EXISTS')) return [[]];
    if (sql.startsWith('SHOW COLUMNS')) return [Array.from(fields, Field => ({ Field }))];
    const match = sql.match(/^ALTER TABLE auto_report_log ADD COLUMN (edition_\w+) (?:VAR)?CHAR\(\d+\) NULL$/);
    assert.ok(match, sql);
    fields.add(match[1]);
    added.push(match[1]);
    if (match[1] === 'edition_username') throw Object.assign(Error('concurrent migration'), { code: 'ER_DUP_FIELDNAME' });
    return [[]];
  } };
  const service = createAutoReportService({ pool });
  await service.ensureLogTable();
  await service.ensureLogTable();
  assert.deepEqual(added, ['edition_username', 'edition_layout', 'edition_user_id']);
});

test('failure of one exclusive PDF leaves the standard PDF and other owners intact', async t => {
  let renders = 0;
  const { service, pool, outputDir } = editionService(t, {
    config: {
      enabled: true, keywords: { [keyword]: { enabled: true } },
      editions: [{ ...binding, userId: 'one' }, { ...binding, username: 'second', userId: 'two' }],
    },
    renderPdf: async () => {
      if (++renders === 2) throw Error('exclusive render error');
      return Buffer.from('render-' + renders);
    },
  });
  const cycle = await service.runAutoReportCycle();
  assert.equal(cycle.status, 'partial_failure');
  const logs = pool.calls.filter(c => c.sql.includes('INSERT INTO auto_report_log')).map(logFields);
  assert.deepEqual(logs.map(row => row.pdf_status), ['success', 'error', 'success']);
  assert.deepEqual(logs.map(row => row.edition_user_id), [null, 'one', 'two']);
  assert.equal(logs[1].pdf_path, null);
  assert.equal(new Set(logs.map(row => row.report_id)).size, 1);
  assert.equal(fs.readdirSync(outputDir).length, 2);
});

test('lock timeout does not publish an unguarded edition or leak its connection', async t => {
  const { service, pool, outputDir } = editionService(t);
  let released = false;
  pool.getConnection = async () => ({
    query: async () => [[{ acquired: 0 }]],
    release() { released = true; },
  });
  const cycle = await service.runAutoReportCycle();
  assert.equal(released, true);
  assert.equal(cycle.status, 'partial_failure');
  assert.match(cycle.results[0].editions[0].logErrorMessage, /锁超时/);
  assert.equal(fs.readdirSync(outputDir).length, 1);
});
