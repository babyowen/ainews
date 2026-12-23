#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  EDITION_LAYOUTS,
  buildEditionStorageFilename,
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
  const args = {
    username: '',
    keyword: '',
    weeks: 2,
    layout: 'large-no-contact',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--username' && argv[i + 1]) {
      args.username = argv[++i];
    } else if (token === '--keyword' && argv[i + 1]) {
      args.keyword = argv[++i];
    } else if (token === '--weeks' && argv[i + 1]) {
      args.weeks = Number.parseInt(argv[++i], 10);
    } else if (token === '--layout' && argv[i + 1]) {
      args.layout = argv[++i];
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    }
  }
  return args;
}

function validateArgs({ username, keyword, weeks, layout }) {
  if (!USERNAME_PATTERN.test(String(username || '').trim()) || username === 'admin') {
    throw new Error(`无效的专属版用户名: ${username || '(空)'}`);
  }
  if (!String(keyword || '').trim()) {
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
      if (model?.label) return model.label;
    } catch {
      // 历史记录可能引用旧模型 key，回退到已保存的 model_used。
    }
  }
  return row.model_used || 'DeepSeek V4 Pro';
}

async function hasEditionColumns(pool) {
  const [columns] = await pool.query('SHOW COLUMNS FROM auto_report_log');
  const names = new Set(columns.map(column => column.Field));
  return names.has('edition_username') && names.has('edition_layout');
}

async function backfillAutoReportEdition({
  pool,
  username,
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

  const editionColumnsReady = dryRun ? await hasEditionColumns(pool) : true;
  const standardWhere = editionColumnsReady ? 'AND l.edition_username IS NULL' : '';

  const [candidateRows] = await pool.query(
    `SELECT l.id, l.run_at, l.week_start, l.week_end, l.keyword, l.report_id, l.news_count, l.total_news_count,
            l.model_used, l.model_key, l.prompt_id, l.prompt_name, l.min_score, l.summary_version,
            l.source_word_count, l.prompt_char_count, r.report_content
     FROM auto_report_log l
     INNER JOIN weekly_reports r ON r.id = l.report_id
     WHERE l.keyword = ?
       AND l.status = 'success'
       AND l.report_id IS NOT NULL
       ${standardWhere}
     ORDER BY l.week_end DESC, l.run_at DESC, l.id DESC
     LIMIT ?`,
    [keyword, Math.max(weeks * 5, 20)]
  );

  // 每个报告周期（week_start ~ week_end）只取最新的一条标准成功记录。
  const selectedRows = [];
  const seenWeeks = new Set();
  for (const row of candidateRows) {
    const startDate = formatYmd(row.week_start);
    const endDate = formatYmd(row.week_end);
    const weekKey = `${startDate}_${endDate}`;
    if (seenWeeks.has(weekKey)) continue;
    seenWeeks.add(weekKey);
    selectedRows.push({ ...row, startDate, endDate });
    if (selectedRows.length >= weeks) break;
  }

  const includeContact = EDITION_LAYOUTS[layout].includeContact;
  const results = [];

  for (const row of selectedRows) {
    let alreadyExists = false;
    if (editionColumnsReady) {
      const [existingRows] = await pool.query(
        `SELECT id, pdf_filename FROM auto_report_log
         WHERE keyword = ? AND week_start = ? AND week_end = ?
           AND edition_username = ? AND status = 'success' AND pdf_status = 'success'
         LIMIT 1`,
        [keyword, row.startDate, row.endDate, username]
      );
      if (existingRows.length > 0) {
        alreadyExists = true;
        results.push({
          action: 'skipped_existing',
          weekStart: row.startDate,
          weekEnd: row.endDate,
          reportId: row.report_id,
          existingLogId: existingRows[0].id,
          pdfFilename: existingRows[0].pdf_filename,
        });
      }
    }
    if (alreadyExists) continue;

    if (!row.report_content || !String(row.report_content).trim()) {
      results.push({
        action: 'skipped_empty_report',
        weekStart: row.startDate,
        weekEnd: row.endDate,
        reportId: row.report_id,
      });
      continue;
    }

    const modelName = resolveModelLabel(row, getModel);
    const runDate = row.run_at ? new Date(row.run_at) : new Date();
    const displayFilename = buildPdfFilename({
      keyword,
      modelName,
      includeContact,
      edition: true,
      date: Number.isNaN(runDate.getTime()) ? new Date() : runDate,
    });
    const storageFilename = buildEditionStorageFilename(displayFilename, username);

    if (dryRun) {
      results.push({
        action: 'planned',
        weekStart: row.startDate,
        weekEnd: row.endDate,
        reportId: row.report_id,
        pdfFilename: displayFilename,
        storageFilename,
      });
      continue;
    }

    const totalNewsCount = row.total_news_count != null
      ? row.total_news_count
      : await countPeriodNews(pool, { keyword, startDate: row.startDate, endDate: row.endDate });

    fs.mkdirSync(outputDir, { recursive: true });
    const pdfBuffer = await renderPdf({
      keyword,
      startDate: row.startDate,
      endDate: row.endDate,
      newsCount: row.news_count,
      totalNewsCount,
      modelName,
      reportContent: row.report_content,
      includeContact,
      layout,
    });
    fs.writeFileSync(path.join(outputDir, storageFilename), pdfBuffer);

    const logId = await service.writeLog({
      runAt: row.run_at || new Date(),
      triggerType: 'backfill',
      startDate: row.startDate,
      endDate: row.endDate,
      keyword,
      status: 'success',
      reportId: row.report_id,
      newsCount: row.news_count || 0,
      totalNewsCount,
      modelUsed: row.model_used,
      durationMs: 0,
      pdfStatus: 'success',
      pdfPath: path.join('data', 'auto-report-pdfs', storageFilename),
      pdfFilename: displayFilename,
      modelKey: row.model_key,
      promptId: row.prompt_id,
      promptName: row.prompt_name,
      minScore: row.min_score,
      summaryVersion: row.summary_version,
      sourceWordCount: row.source_word_count || 0,
      promptCharCount: row.prompt_char_count || 0,
      editionUsername: username,
      editionLayout: layout,
    });

    results.push({
      action: 'created',
      logId,
      weekStart: row.startDate,
      weekEnd: row.endDate,
      reportId: row.report_id,
      pdfFilename: displayFilename,
      storageFilename,
    });
  }

  return {
    username,
    keyword,
    layout,
    weeks,
    dryRun,
    matchedWeeks: selectedRows.length,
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
  const mysql = require('mysql2/promise');
  const pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    port: Number(process.env.DB_PORT || 3306),
    waitForConnections: true,
    connectionLimit: 2,
  });

  const dataDir = resolveAppDataDir({ fallbackDir: path.join(__dirname, '../data') });
  const outputDir = path.join(dataDir, 'auto-report-pdfs');

  try {
    const summary = await backfillAutoReportEdition({
      pool,
      username: args.username,
      keyword: args.keyword,
      weeks: args.weeks,
      layout: args.layout,
      dryRun: args.dryRun,
      outputDir,
    });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runCli()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('补生成专属版失败:', error.message);
      process.exit(1);
    });
}

module.exports = {
  backfillAutoReportEdition,
  formatYmd,
  parseCliArgs,
};
