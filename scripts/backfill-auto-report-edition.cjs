#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { createConfigStore } = require('../services/configStore.cjs');
const { closePdfBrowser } = require('../server/pdf/playwrightBrowser.cjs');
const path = require('node:path');
const {
  EDITION_LAYOUTS,
  validateEditionBindings,
  createAutoReportService,
} = require('../services/autoReportService.cjs');
const { resolveAppDataDir } = require('../services/appDataPaths.cjs');
const { buildReportPdfFilename, renderReportPdf } = require('../server/pdf/renderReportPdf.cjs');
const { getWeeklyReportModel } = require('../services/weeklyReportModelConfig.cjs');
const { countPeriodNews } = require('../services/reportNewsCount.cjs');

const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

function formatYmd(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv, strict: true, allowPositionals: false,
    options: {
      username: { type: 'string' }, keyword: { type: 'string' },
      weeks: { type: 'string', default: '2' },
      layout: { type: 'string', default: 'large-no-contact' },
      'dry-run': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
    },
  });
  const args = {
    username: values.username, keyword: values.keyword,
    weeks: /^\d+$/.test(values.weeks) ? Number(values.weeks) : NaN,
    layout: values.layout, dryRun: values['dry-run'], help: values.help,
  };
  if (!args.help) validateArgs(args);
  return args;
}

function validateArgs({ username, keyword, weeks, layout }) {
  if (!username || !USERNAME_PATTERN.test(username) || username === 'admin') {
    throw new Error(`无效的专属版用户名: ${username || '(空)'}`);
  }
  if (!keyword || keyword.trim() !== keyword) {
    throw new Error('缺少 --keyword 参数');
  }
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 52) {
    throw new Error(`无效的 --weeks 参数（需为 1-52 的整数）: ${weeks}`);
  }
  if (!Object.hasOwn(EDITION_LAYOUTS, layout)) {
    throw new Error(`不支持的版式: ${layout}`);
  }
}

function resolveModelLabel(row, getModel) {
  if (row.model_key && typeof getModel === 'function') {
    try {
      const model = getModel(row.model_key);
      if (model?.label && model.key === row.model_key && (!row.model_used || row.model_used === model.model)) {
        return model.label;
      }
    } catch {
      // A retired model must not be relabeled as today's default.
    }
  }
  return row.model_used || row.model_key || '未知模型';
}

async function inspectLogSchema(pool) {
  let columns;
  try {
    [columns] = await pool.query('SHOW COLUMNS FROM auto_report_log');
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') throw new Error('auto_report_log 尚未初始化，预览未写入任何数据');
    throw error;
  }
  const names = new Set(columns.map(column => column.Field));
  const required = [
    'id', 'keyword', 'run_at', 'week_start', 'week_end', 'status', 'report_id',
    'news_count', 'total_news_count', 'model_used', 'model_key', 'prompt_id', 'prompt_name',
    'min_score', 'summary_version', 'source_word_count', 'prompt_char_count', 'pdf_status', 'pdf_filename', 'pdf_path',
  ];
  const missing = required.filter(name => !names.has(name));
  if (missing.length) throw new Error('请先完成日志表迁移，缺少字段 ' + missing.join(', '));
  if (!names.has('edition_username') && (names.has('edition_layout') || names.has('edition_user_id'))) {
    throw new Error('专属版字段不完整，请先完成日志表迁移');
  }
  return names;
}

async function backfillAutoReportEdition({
  pool,
  username,
  userId,
  keyword,
  weeks = 2,
  layout = 'large-no-contact',
  dryRun = false,
  outputDir,
  renderPdf = renderReportPdf,
  buildPdfFilename = buildReportPdfFilename,
  getModel = getWeeklyReportModel,
  ensureLogTable,
} = {}) {
  validateArgs({ username, keyword, weeks, layout });
  if (!pool) throw new Error('pool is required');
  if (!outputDir) throw new Error('outputDir is required');

  const service = createAutoReportService({
    pool,
    outputDir,
    getWeeklyReportModel: getModel,
    renderPdf,
    buildPdfFilename,
  });

  if (!dryRun) {
    if (typeof ensureLogTable === 'function') {
      await ensureLogTable();
    } else {
      await service.ensureLogTable();
    }
  }

  const columns = await inspectLogSchema(pool);
  const canPreviewEdition = columns.has('edition_username') && columns.has('edition_layout');
  const hasOwnerId = columns.has('edition_user_id');
  const standardWhere = [
    columns.has('edition_username') ? 'AND l.edition_username IS NULL' : '',
    hasOwnerId ? 'AND l.edition_user_id IS NULL' : '',
  ].join(' ');
  const edition = { username, userId, layout };
  // LIMIT applies to periods, not attempts. Do not require MySQL 8 window functions.
  const sourceWhere = `l.keyword = ? AND HEX(l.keyword) = HEX(?) AND l.status = 'success'
    AND l.pdf_status = 'success' ${standardWhere}`;
  const [periods] = await pool.query(
    `SELECT DISTINCT l.week_start, l.week_end
     FROM auto_report_log l INNER JOIN weekly_reports r ON r.id = l.report_id
     WHERE ${sourceWhere} ORDER BY l.week_end DESC, l.week_start DESC LIMIT ?`,
    [keyword, keyword, weeks]
  );
  const results = [];
  for (const week of periods) {
    const startDate = formatYmd(week.week_start);
    const endDate = formatYmd(week.week_end);
    const [[row]] = await pool.query(
      `SELECT l.*, r.report_content
       FROM auto_report_log l INNER JOIN weekly_reports r ON r.id = l.report_id
       WHERE ${sourceWhere} AND l.week_start = ? AND l.week_end = ?
       ORDER BY l.run_at DESC, l.id DESC LIMIT 1`,
      [keyword, keyword, startDate, endDate]
    );
    if (!row) throw new Error('补历史期间标准记录发生变化，请重新预览');
    const period = { weekStart: startDate, weekEnd: endDate, reportId: row.report_id };
    if (!String(row.report_content || '').trim()) {
      results.push({ ...period, action: 'skipped_empty_report' });
      continue;
    }
    const modelName = resolveModelLabel(row, getModel);
    const date = new Date(row.run_at);
    if (!Number.isFinite(date.getTime())) throw new Error('无效的标准版运行时间，日志 ' + row.id);
    if (dryRun) {
      const existing = canPreviewEdition
        ? await service.findEdition(pool, row.report_id, edition, { hasOwnerId })
        : null;
      results.push({
        ...period, action: existing?.usable ? 'skipped_existing' : existing ? 'planned_repair' : 'planned',
        existingLogId: existing?.id,
        pdfFilename: existing?.usable ? existing.pdf_filename : buildPdfFilename({
          keyword, modelName, includeContact: EDITION_LAYOUTS[layout].includeContact, edition: true, date,
        }),
      });
      continue;
    }
    const totalNewsCount = row.total_news_count ?? await countPeriodNews(pool, { keyword, startDate, endDate });
    const payload = { keyword, startDate, endDate, newsCount: row.news_count, totalNewsCount };
    const saved = await service.saveEdition({
      ...payload, runAt: row.run_at, triggerType: 'backfill', status: 'success', reportId: row.report_id,
      modelUsed: row.model_used, modelKey: row.model_key, promptId: row.prompt_id, promptName: row.prompt_name,
      minScore: row.min_score, summaryVersion: row.summary_version,
      sourceWordCount: row.source_word_count, promptCharCount: row.prompt_char_count,
    }, edition, { ...payload, reportContent: row.report_content }, modelName, date);
    results.push({
      ...period, action: saved.action, logId: saved.logId,
      pdfFilename: saved.pdfFilename, storageFilename: path.basename(saved.pdfPath),
    });
  }

  return {
    username,
    keyword,
    layout,
    weeks,
    dryRun,
    matchedWeeks: periods.length,
    results,
  };
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/backfill-auto-report-edition.cjs --username <user> --keyword <kw> [--weeks 2] [--layout large-no-contact] [--dry-run]');
    return;
  }

  require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
  const store = createConfigStore();
  const users = store.readRuntimeJson('users.json') ?? store.readDefaultJson('users.json');
  const [owner] = validateEditionBindings([{ ...args, enabled: true }], users);
  const binding = store.readEffectiveJson('auto-report-config.json').editions?.find(item =>
    item.username === owner.username && item.userId === owner.userId && item.keyword === owner.keyword
    && item.enabled === true && item.layout === owner.layout);
  if (!binding) throw new Error('请先为该用户启用对应的专属版配置');
  const mysql = require('mysql2/promise');
  const pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    port: Number(process.env.DB_PORT || 3306),
    dateStrings: ['DATE'],
    waitForConnections: true,
    connectionLimit: 2,
  });

  try {
    const dataDir = resolveAppDataDir({ fallbackDir: path.join(__dirname, '../data') });
    const outputDir = path.join(dataDir, 'auto-report-pdfs');
    const summary = await backfillAutoReportEdition({
      pool,
      username: args.username,
      userId: owner.userId,
      keyword: args.keyword,
      weeks: args.weeks,
      layout: args.layout,
      dryRun: args.dryRun,
      outputDir,
    });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await Promise.all([pool.end(), closePdfBrowser()]);
  }
}

if (require.main === module) {
  runCli().catch((error) => {
    console.error('补生成专属版失败:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  backfillAutoReportEdition,
  formatYmd,
  parseCliArgs,
};
