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
const { backfillAutoReportEdition } = require('../scripts/backfill-auto-report-edition.cjs');
const { createIsolatedApp } = require('./helpers/isolatedApp.cjs');

function makeTempDir(prefix = 'edition-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeServicePool(rowsByKeyword = {}, totalsByKeyword = {}) {
  const calls = [];
  let nextId = 200;
  return {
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
  };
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
  assert.match(path.basename(edition.pdfPath), /_专属版_.*_zh\.pdf$/);
  assert.equal(fs.existsSync(path.join(outputDir, path.basename(edition.pdfPath))), true);

  // Two auto_report_log inserts sharing the same report_id
  const logInserts = pool.calls.filter(c => c.sql.includes('INSERT INTO auto_report_log'));
  assert.equal(logInserts.length, 2);
  assert.equal(logInserts[0].params[6], logInserts[1].params[6]); // report_id
  assert.equal(logInserts[0].params[23], null); // standard edition_username
  assert.equal(logInserts[1].params[23], 'zh'); // exclusive edition_username
  assert.equal(logInserts[1].params[24], 'large-no-contact');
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
  assert.match(largeFooter, /font-size:\s*12px/);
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

test('auto-report history and download API enforce edition visibility for zh, yzgjj, and admin', async (t) => {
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

  const sqlLog = [];
  const pool = {
    async query(sql, params = []) {
      sqlLog.push({ sql, params });
      if (sql.includes('WHERE id = ?')) {
        return [logRows.filter(r => String(r.id) === String(params[0]))];
      }
      if (sql.includes('COUNT(*) AS total')) {
        return [[{ total: logRows.length }]];
      }
      if (sql.includes('FROM auto_report_log')) {
        return [logRows];
      }
      return [[]];
    },
  };

  const request = createIsolatedApp({ configDir, dataDir: dir, pool });

  const login = async (username) => {
    const res = await request('POST', '/api/auth/login', { username, password: 'pw' });
    assert.equal(res.status, 200);
    return res.body.token;
  };

  const [adminToken, zhToken, yzgjjToken] = await Promise.all([login('admin'), login('zh'), login('yzgjj')]);

  // History query SQL verification
  sqlLog.length = 0;
  await request('GET', '/api/auto-report/history', null, zhToken);
  const zhHistorySql = sqlLog.find(q => q.sql.includes('COUNT(*) AS total'));
  assert.match(zhHistorySql.sql, /edition_username = \? OR \(edition_username IS NULL AND keyword NOT IN/);
  assert.deepEqual(Array.from(zhHistorySql.params), ['公积金', 'zh', '公积金']);

  sqlLog.length = 0;
  await request('GET', '/api/auto-report/history', null, yzgjjToken);
  const yzgjjHistorySql = sqlLog.find(q => q.sql.includes('COUNT(*) AS total'));
  assert.match(yzgjjHistorySql.sql, /\(edition_username IS NULL OR edition_username = \?\)/);
  assert.deepEqual(Array.from(yzgjjHistorySql.params), ['公积金', 'yzgjj']);

  sqlLog.length = 0;
  await request('GET', '/api/auto-report/history', null, adminToken);
  const adminHistorySql = sqlLog.find(q => q.sql.includes('COUNT(*) AS total'));
  assert.doesNotMatch(adminHistorySql.sql, /edition_username/);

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

  const pool = {
    async query(sql, params = []) {
      if (sql.includes('SHOW COLUMNS FROM auto_report_log')) {
        return [[{ Field: 'edition_username' }, { Field: 'edition_layout' }]];
      }
      if (sql.includes('INNER JOIN weekly_reports')) {
        return [standardRows];
      }
      if (sql.includes('AND edition_username = ?')) {
        const [kw, ws, we, user] = params;
        const found = insertedLogs.filter(
          r => r.keyword === kw && r.week_start === ws && r.week_end === we && r.edition_username === user
        );
        return [found];
      }
      if (sql.includes('INSERT INTO auto_report_log')) {
        const row = {
          id: nextLogId++,
          trigger_type: params[1],
          week_start: params[2],
          week_end: params[3],
          keyword: params[4],
          report_id: params[6],
          pdf_filename: params[13],
          edition_username: params[23],
          edition_layout: params[24],
        };
        insertedLogs.push(row);
        return [{ insertId: row.id }];
      }
      return [[]];
    },
  };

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
