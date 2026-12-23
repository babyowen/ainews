const fs = require('fs');
const { applyWeeklyNewsRules, buildNewsContent, buildPotentialCustomerNewsContent } = require('./weeklyReportNews.cjs');
const path = require('path');
const { extractSection: sharedExtractSection } = require('./promptStore.cjs');
const { streamChat } = require('./modelClient.cjs');
const { getAutomaticReportModel } = require('./weeklyReportModelConfig.cjs');
const { applyWeeklyReportEditorialRules, appendWeeklyReportDateReminder } = require('./weeklyReportEditorial.cjs');
const { countPeriodNews } = require('./reportNewsCount.cjs');

const DEFAULT_AUTO_REPORT_CONFIG = {
  enabled: false,
  defaults: {
    modelKey: getAutomaticReportModel().key,
    promptId: '',
    minScore: 3,
    summaryVersion: 'short',
  },
  keywords: {},
  editions: [],
};

// 用户专属版式：同一份周报正文，按用户另渲染一份 PDF（issue #40）。
const EDITION_LAYOUTS = {
  'large-no-contact': { label: '大字无联系人', includeContact: false },
};
const DEFAULT_EDITION_LAYOUT = 'large-no-contact';
const EDITION_USERNAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

function normalizeEditions(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const editions = [];
  for (const raw of input) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const username = String(item.username || '').trim();
    const keyword = String(item.keyword || '').trim();
    if (!EDITION_USERNAME_PATTERN.test(username) || !keyword || username === 'admin') continue;
    const id = `${username}:${keyword}`;
    if (seen.has(id)) continue;
    seen.add(id);
    editions.push({
      id,
      username,
      keyword,
      layout: Object.hasOwn(EDITION_LAYOUTS, item.layout) ? item.layout : DEFAULT_EDITION_LAYOUT,
      enabled: Boolean(item.enabled),
    });
  }
  return editions;
}

// 返回该用户“已启用专属版”的关键词：这些关键词的标准版对他隐藏，只显示专属版。
function getUserEditionKeywords(config, username) {
  const editions = normalizeEditions(config?.editions);
  return editions
    .filter(edition => edition.enabled && edition.username === username)
    .map(edition => edition.keyword);
}

function toFiniteScore(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeAutoReportConfig(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const defaults = raw.defaults && typeof raw.defaults === 'object' ? raw.defaults : {};
  const keywords = raw.keywords && typeof raw.keywords === 'object' ? raw.keywords : {};

  return {
    enabled: Boolean(raw.enabled),
    defaults: {
      modelKey: getAutomaticReportModel().key,
      promptId: String(defaults.promptId || DEFAULT_AUTO_REPORT_CONFIG.defaults.promptId),
      minScore: toFiniteScore(defaults.minScore, DEFAULT_AUTO_REPORT_CONFIG.defaults.minScore),
      summaryVersion: defaults.summaryVersion === 'full' ? 'full' : 'short',
    },
    keywords: Object.fromEntries(
      Object.entries(keywords).map(([keyword, cfg]) => {
        const item = cfg && typeof cfg === 'object' ? cfg : {};
        return [keyword, {
          enabled: Boolean(item.enabled),
          modelKey: getAutomaticReportModel().key,
          promptId: item.promptId ? String(item.promptId) : '',
          minScore: item.minScore === '' || item.minScore === undefined ? '' : toFiniteScore(item.minScore, ''),
          summaryVersion: item.summaryVersion === 'full' ? 'full' : (item.summaryVersion === 'short' ? 'short' : ''),
        }];
      })
    ),
    editions: normalizeEditions(raw.editions),
  };
}

function buildAutoReportConfig(input) {
  const config = normalizeAutoReportConfig(input);
  const enabledKeywords = Object.entries(config.keywords)
    .filter(([keyword, cfg]) => keyword && cfg.enabled)
    .map(([keyword, cfg]) => ({
      keyword,
      modelKey: cfg.modelKey || config.defaults.modelKey,
      promptId: cfg.promptId || config.defaults.promptId,
      minScore: cfg.minScore === '' ? config.defaults.minScore : cfg.minScore,
      summaryVersion: cfg.summaryVersion || config.defaults.summaryVersion,
      editions: config.editions
        .filter(edition => edition.enabled && edition.keyword === keyword)
        .map(({ username, layout }) => ({ username, layout })),
    }));

  return { ...config, enabledKeywords };
}

function validateAutoReportConfigReferences(input, {
  getModel,
  findKeywordPrompt,
  getWeeklyPrompts,
} = {}) {
  const config = buildAutoReportConfig(input);
  const errors = [];

  for (const item of config.enabledKeywords) {
    try {
      if (typeof getModel !== 'function') throw new Error('模型解析器未配置');
      getModel(item.modelKey);
    } catch (error) {
      errors.push(`${item.keyword} 引用了无效模型 ${item.modelKey || '(空)'}：${error.message}`);
    }

    if (item.promptId) {
      const prompt = typeof findKeywordPrompt === 'function'
        ? findKeywordPrompt(item.keyword, item.promptId)
        : null;
      if (!prompt?.systemPrompt || !prompt?.userPrompt) {
        errors.push(`${item.keyword} 引用了不存在或不完整的 Prompt：${item.promptId}`);
      }
    } else {
      const weekly = typeof getWeeklyPrompts === 'function' ? getWeeklyPrompts() : null;
      if (!weekly?.systemPrompt || !weekly?.userPrompt) {
        errors.push(`${item.keyword} 使用全局 Prompt，但全局 System/User Prompt 不完整`);
      }
    }
  }

  if (errors.length) {
    const error = new Error(`自动周报配置引用校验失败：${errors.join('；')}`);
    error.code = 'AUTO_REPORT_REFERENCE_INVALID';
    throw error;
  }
  return config;
}

function getYmdInTimeZone(date, timeZone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function getWeekdayInTimeZone(date, timeZone = 'Asia/Shanghai') {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
  }).format(date);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
}

function addDaysYmd(ymd, days) {
  const [year, month, day] = ymd.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function getAutoReportWeekRange(referenceDate = new Date(), timeZone = 'Asia/Shanghai') {
  const refYmd = getYmdInTimeZone(referenceDate, timeZone);
  const weekday = getWeekdayInTimeZone(referenceDate, timeZone);
  const daysSinceSaturday = (weekday - 6 + 7) % 7;
  const endDate = addDaysYmd(refYmd, -daysSinceSaturday);
  return {
    startDate: addDaysYmd(endDate, -6),
    endDate,
  };
}

function extractPromptSection(content, title) {
  // 复用 promptStore 的统一解析实现（与全项目其他解析点保持一致）
  const value = sharedExtractSection(content, title);
  return value === null ? '' : value.trim();
}

function loadPromptPair({ keyword, promptId, promptConfigPath, fallbackPromptsPath }) {
  if (promptId && promptConfigPath && fs.existsSync(promptConfigPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(promptConfigPath, 'utf-8'));
      const prompts = config.keywords?.[keyword]?.prompts || [];
      const selected = prompts.find(prompt => prompt.id === promptId);
      if (selected?.systemPrompt && selected?.userPrompt) {
        return {
          promptId: selected.id,
          promptName: selected.name || selected.id,
          systemPrompt: selected.systemPrompt,
          userPromptTemplate: selected.userPrompt,
        };
      }
    } catch (error) {
      throw new Error(`自动周报 Prompt ${keyword}/${promptId} 读取失败：${error.message}`);
    }
  }

  if (promptId) {
    throw new Error(`自动周报 Prompt 不存在或内容不完整：${keyword}/${promptId}`);
  }

  let content;
  try {
    content = fs.readFileSync(fallbackPromptsPath, 'utf-8');
  } catch (error) {
    throw new Error(`Fallback prompt file is not readable: ${error.message}`);
  }
  return {
    promptId: '',
    promptName: '默认 Prompt',
    systemPrompt: extractPromptSection(content, 'System Prompt'),
    userPromptTemplate: extractPromptSection(content, 'User Prompt'),
  };
}

function buildFinalUserPrompt({ template, keyword, startDate, endDate, newsList, summaryVersion, userTopic = '无特别要求' }) {
  const prompt = String(template || '')
    .replaceAll('{keyword}', keyword)
    .replaceAll('{startDate}', startDate)
    .replaceAll('{endDate}', endDate)
    .replaceAll('{news}', buildNewsContent(newsList, summaryVersion, keyword))
    .replaceAll('{qianzai_news}', buildPotentialCustomerNewsContent(newsList, summaryVersion, keyword))
    .replaceAll('{usertopic}', userTopic || '无特别要求');
  return appendWeeklyReportDateReminder(prompt, { startDate, endDate });
}

function getNewsText(news, summaryVersion) {
  return summaryVersion === 'short'
    ? (news.short_summary || news.content || '')
    : (news.content || news.short_summary || '');
}

function getSourceWordCount(newsList, summaryVersion) {
  return newsList.reduce((sum, news) => {
    const numericWordCount = Number(news.wordcount);
    if (Number.isFinite(numericWordCount) && numericWordCount > 0) {
      return sum + numericWordCount;
    }
    return sum + getNewsText(news, summaryVersion).length;
  }, 0);
}

function defaultBuildPdfFilename({ keyword, modelName, includeContact = true, edition = false, date = new Date() }) {
  const safe = value => String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const contactSuffix = includeContact ? '_带联系方式' : '';
  const editionSuffix = edition ? '_专属版' : '';
  return `AI新闻周报_${safe(keyword || '未命名')}_${safe(modelName || 'DeepSeek R1')}${contactSuffix}${editionSuffix}_${date.toISOString().slice(0, 10)}.pdf`;
}

// 专属版落盘文件名附带用户名，避免多个用户同关键词同日互相覆盖；下载时仍用不含用户名的展示文件名。
function buildEditionStorageFilename(displayFilename, username) {
  const safeUser = String(username || '').replace(/[^A-Za-z0-9_.-]/g, '_');
  return displayFilename.replace(/\.pdf$/i, `_${safeUser}.pdf`);
}

// editionKeywords：该用户已启用专属版的关键词（见 getUserEditionKeywords）。
function canUserAccessAutoReport(user, record, editionKeywords = []) {
  if (!user || !record) return false;
  if (user.role === 'admin' || user.username === 'admin') return true;
  if (!Array.isArray(user.keywords) || !user.keywords.includes(record.keyword)) return false;
  if (record.edition_username) return record.edition_username === user.username;
  return !editionKeywords.includes(record.keyword);
}

function sanitizeAutoReportRecord(record) {
  if (!record) return record;
  const { pdf_path, pdfPath, ...rest } = record;
  return rest;
}

function createAutoReportService(options) {
  const {
    pool,
    config,
    configPath,
    loadConfig,
    promptStore,
    promptConfigPath = path.join(__dirname, '../config/keyword-prompts.json'),
    fallbackPromptsPath = path.join(__dirname, '../config/prompts.md'),
    outputDir = path.join(__dirname, '../data/auto-report-pdfs'),
    getWeeklyReportModel,
    callLlm,
    renderPdf,
    buildPdfFilename = defaultBuildPdfFilename,
    now = () => new Date(),
  } = options;

  if (!pool) throw new Error('pool is required');

  function readConfig() {
    if (typeof loadConfig === 'function') return buildAutoReportConfig(loadConfig());
    if (config) return buildAutoReportConfig(config);
    if (!configPath || !fs.existsSync(configPath)) return buildAutoReportConfig(null);
    return buildAutoReportConfig(JSON.parse(fs.readFileSync(configPath, 'utf-8')));
  }

  // 优先走 promptStore（默认层+运行时层合并后的生效配置）；未注入时退回旧的文件路径模式（测试兼容）
  function resolvePromptPair(keyword, promptId) {
    if (promptStore) {
      const selected = promptStore.findKeywordPrompt(keyword, promptId);
      if (selected?.systemPrompt && selected?.userPrompt) {
        return {
          promptId: selected.id,
          promptName: selected.name || selected.id,
          systemPrompt: selected.systemPrompt,
          userPromptTemplate: selected.userPrompt,
        };
      }
      if (promptId) {
        throw new Error(`自动周报 Prompt 不存在或内容不完整：${keyword}/${promptId}`);
      }
      const weekly = promptStore.getWeeklyPrompts();
      if (!weekly.systemPrompt || !weekly.userPrompt) {
        throw new Error('Fallback prompt file is not readable');
      }
      return {
        promptId: '',
        promptName: '默认 Prompt',
        systemPrompt: weekly.systemPrompt,
        userPromptTemplate: weekly.userPrompt,
      };
    }
    return loadPromptPair({ keyword, promptId, promptConfigPath, fallbackPromptsPath });
  }

  async function ensureLogTable() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS auto_report_log (
        id INT AUTO_INCREMENT PRIMARY KEY,
        run_at DATETIME NOT NULL,
        trigger_type VARCHAR(20) DEFAULT 'cron',
        week_start DATE NOT NULL,
        week_end DATE NOT NULL,
        keyword VARCHAR(50) NOT NULL,
        status VARCHAR(20) NOT NULL,
        report_id INT NULL,
        news_count INT DEFAULT 0,
        total_news_count INT NULL,
        model_used VARCHAR(100),
        error_message TEXT,
        duration_ms INT,
        pdf_status VARCHAR(20) DEFAULT 'pending',
        pdf_path VARCHAR(500),
        pdf_filename VARCHAR(255),
        pdf_error_message TEXT,
        model_key VARCHAR(100),
        prompt_id VARCHAR(100),
        prompt_name VARCHAR(255),
        min_score DECIMAL(4,1),
        summary_version VARCHAR(20),
        source_word_count INT DEFAULT 0,
        prompt_char_count INT DEFAULT 0,
        edition_username VARCHAR(64) NULL,
        edition_layout VARCHAR(40) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_run_at (run_at),
        INDEX idx_keyword_status (keyword, status)
      )
    `);
    await ensureLogMetricColumns();
  }

  async function ensureLogMetricColumns() {
    const [columns] = await pool.query('SHOW COLUMNS FROM auto_report_log');
    const existing = new Set(columns.map(column => column.Field));
    const additions = [
      ['model_key', 'VARCHAR(100)'],
      ['prompt_id', 'VARCHAR(100)'],
      ['prompt_name', 'VARCHAR(255)'],
      ['min_score', 'DECIMAL(4,1)'],
      ['summary_version', 'VARCHAR(20)'],
      ['source_word_count', 'INT DEFAULT 0'],
      ['prompt_char_count', 'INT DEFAULT 0'],
      ['total_news_count', 'INT NULL'],
      ['edition_username', 'VARCHAR(64) NULL'],
      ['edition_layout', 'VARCHAR(40) NULL'],
    ];
    for (const [column, definition] of additions) {
      if (!existing.has(column)) {
        await pool.query(`ALTER TABLE auto_report_log ADD COLUMN ${column} ${definition}`);
      }
    }
  }

  async function writeLog(entry) {
    const [result] = await pool.query(
      `INSERT INTO auto_report_log
       (run_at, trigger_type, week_start, week_end, keyword, status, report_id, news_count, model_used, error_message, duration_ms, pdf_status, pdf_path, pdf_filename, pdf_error_message,
        model_key, prompt_id, prompt_name, min_score, summary_version, source_word_count, prompt_char_count, total_news_count,
        edition_username, edition_layout)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.runAt || now(),
        entry.triggerType || 'cron',
        entry.startDate,
        entry.endDate,
        entry.keyword,
        entry.status,
        entry.reportId || null,
        entry.newsCount || 0,
        entry.modelUsed || null,
        entry.errorMessage || null,
        entry.durationMs || 0,
        entry.pdfStatus || null,
        entry.pdfPath || null,
        entry.pdfFilename || null,
        entry.pdfErrorMessage || null,
        entry.modelKey || null,
        entry.promptId || null,
        entry.promptName || null,
        entry.minScore === undefined ? null : entry.minScore,
        entry.summaryVersion || null,
        entry.sourceWordCount || 0,
        entry.promptCharCount || 0,
        entry.totalNewsCount ?? null,
        entry.editionUsername || null,
        entry.editionLayout || null,
      ]
    );
    return result.insertId;
  }

  // 专属版日志与标准版状态保持一致（跳过/失败同样写一条），只替换 PDF 相关字段。
  async function writeEditionLogs(baseEntry, editions, pdfResults = []) {
    const editionResults = [];
    for (const [index, edition] of editions.entries()) {
      const pdf = pdfResults[index] || {};
      const entry = {
        ...baseEntry,
        editionUsername: edition.username,
        editionLayout: edition.layout,
        pdfStatus: pdf.pdfStatus ?? baseEntry.pdfStatus,
        pdfPath: pdf.pdfPath ?? null,
        pdfFilename: pdf.pdfFilename ?? null,
        pdfErrorMessage: pdf.pdfErrorMessage ?? null,
      };
      const logId = await tryWriteLog(entry);
      editionResults.push({
        username: edition.username,
        layout: edition.layout,
        status: baseEntry.status,
        pdfStatus: entry.pdfStatus,
        pdfPath: entry.pdfPath,
        pdfFilename: entry.pdfFilename,
        pdfErrorMessage: entry.pdfErrorMessage,
        logId,
        logErrorMessage: entry.logErrorMessage,
      });
    }
    return editionResults;
  }

  async function renderEditionPdf({ edition, reportPayload, modelName, date }) {
    const layout = Object.hasOwn(EDITION_LAYOUTS, edition.layout) ? edition.layout : DEFAULT_EDITION_LAYOUT;
    const includeContact = EDITION_LAYOUTS[layout].includeContact;
    try {
      if (!renderPdf) throw new Error('PDF renderer is not configured');
      fs.mkdirSync(outputDir, { recursive: true });
      const displayFilename = buildPdfFilename({ keyword: reportPayload.keyword, modelName, includeContact, edition: true, date });
      const storageFilename = buildEditionStorageFilename(displayFilename, edition.username);
      const pdfBuffer = await renderPdf({ ...reportPayload, modelName, includeContact, layout });
      fs.writeFileSync(path.join(outputDir, storageFilename), pdfBuffer);
      return {
        pdfStatus: 'success',
        pdfPath: path.join('data', 'auto-report-pdfs', storageFilename),
        pdfFilename: displayFilename,
        pdfErrorMessage: null,
      };
    } catch (error) {
      return { pdfStatus: 'error', pdfPath: null, pdfFilename: null, pdfErrorMessage: error.message };
    }
  }

  async function tryWriteLog(entry) {
    try {
      return await writeLog(entry);
    } catch (error) {
      entry.logErrorMessage = error.message;
      return null;
    }
  }

  async function queryNews({ keyword, startDate, endDate, minScore }) {
    const [rows] = await pool.query(
      `SELECT id, title, content, short_summary, source, fetchdate, score, link, keyword, search_keyword, wordcount, sourceapi
       FROM scored_news
       WHERE keyword = ? AND fetchdate BETWEEN ? AND ?
         AND (score IS NOT NULL AND score != '' AND CAST(score AS DECIMAL) >= ?)
       ORDER BY CAST(score AS DECIMAL) DESC, fetchdate DESC`,
      [keyword, startDate, endDate, minScore]
    );
    return rows;
  }

  async function generateReportForKeyword(params) {
    const metrics = { startedAt: Date.now() };
    try {
      return await generateReportWithMetrics(params, metrics);
    } catch (error) {
      error.reportMetrics = { ...metrics, durationMs: Date.now() - metrics.startedAt };
      throw error;
    }
  }

  async function generateReportWithMetrics(params, metrics) {
    const startedAt = Date.now();
    const {
      keyword,
      startDate,
      endDate,
      modelKey,
      promptId,
      minScore,
      summaryVersion = 'short',
      triggerType = 'manual',
      editions = [],
    } = params;

    // 先解析模型和 Prompt；即使本周期没有新闻，也不能把损坏的显式引用静默记为 skipped。
    const modelConfig = getWeeklyReportModel(modelKey);
    const promptPair = resolvePromptPair(keyword, promptId);
    promptPair.systemPrompt = applyWeeklyReportEditorialRules(promptPair.systemPrompt);
    Object.assign(metrics, { modelUsed: modelConfig.model, promptName: promptPair.promptName });
    const newsRows = await queryNews({ keyword, startDate, endDate, minScore });
    metrics.newsCount = newsRows.length;
    const totalNewsCount = await countPeriodNews(pool, { keyword, startDate, endDate });
    metrics.totalNewsCount = totalNewsCount;
    if (newsRows.length === 0) {
      const skipped = {
        keyword,
        startDate,
        endDate,
        status: 'skipped',
        newsCount: 0,
        totalNewsCount,
        errorMessage: totalNewsCount === 0 ? '本报告期没有采集到该关键词新闻' : `本报告期共 ${totalNewsCount} 条新闻，无新闻达到 ${minScore} 分门槛`,
        modelUsed: null,
        durationMs: Date.now() - startedAt,
        pdfStatus: 'skipped',
        modelKey,
        promptId,
        minScore,
        summaryVersion,
        sourceWordCount: 0,
        promptCharCount: 0,
      };
      const skippedLogEntry = { ...skipped, triggerType };
      skipped.logId = await tryWriteLog(skippedLogEntry);
      skipped.logErrorMessage = skippedLogEntry.logErrorMessage;
      skipped.editions = await writeEditionLogs({ ...skipped, triggerType }, editions);
      return skipped;
    }

    const systemPrompt = applyWeeklyNewsRules(promptPair.systemPrompt, newsRows, keyword);
    const userPrompt = buildFinalUserPrompt({
      template: promptPair.userPromptTemplate,
      keyword,
      startDate,
      endDate,
      newsList: newsRows,
      summaryVersion,
    });
    const promptCharCount = systemPrompt.length + userPrompt.length;
    const sourceWordCount = getSourceWordCount(newsRows, summaryVersion);
    Object.assign(metrics, { promptCharCount, sourceWordCount });

    let reportContent;
    if (callLlm) {
      reportContent = await callLlm({
        keyword,
        modelConfig,
        systemPrompt,
        userPrompt,
        newsRows,
      });
    } else {
      reportContent = await defaultCallLlm({ modelConfig, systemPrompt, userPrompt });
    }

    if (typeof reportContent !== 'string' || !reportContent.trim()) {
      throw new Error('模型未返回有效报告内容');
    }

    const [insertResult] = await pool.query(
      `INSERT INTO weekly_reports (keyword, start_date, end_date, report_content, model_used, news_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [keyword, startDate, endDate, reportContent, modelConfig.model, newsRows.length]
    );

    const modelName = modelConfig.label || modelConfig.model;
    let pdfStatus = 'pending';
    let pdfPath = null;
    let pdfFilename = null;
    let pdfErrorMessage = null;

    try {
      if (!renderPdf) throw new Error('PDF renderer is not configured');
      fs.mkdirSync(outputDir, { recursive: true });
      pdfFilename = buildPdfFilename({ keyword, modelName, includeContact: true, date: now() });
      const pdfFilePath = path.join(outputDir, pdfFilename);
      const pdfBuffer = await renderPdf({
        keyword,
        startDate,
        endDate,
        newsCount: newsRows.length,
        totalNewsCount,
        modelName,
        reportContent,
        includeContact: true,
      });
      fs.writeFileSync(pdfFilePath, pdfBuffer);
      // 持久化 release 相对引用：新版本按文件名映射到 shared，旧版本回滚时也能沿 data 符号链接读取。
      pdfPath = path.join('data', 'auto-report-pdfs', pdfFilename);
      pdfStatus = 'success';
    } catch (error) {
      pdfStatus = 'error';
      pdfErrorMessage = error.message;
    }

    const result = {
      keyword,
      startDate,
      endDate,
      status: 'success',
      reportId: insertResult.insertId,
      newsCount: newsRows.length,
      totalNewsCount,
      modelUsed: modelConfig.model,
      durationMs: Date.now() - startedAt,
      pdfStatus,
      pdfPath,
      pdfFilename,
      pdfErrorMessage,
      modelKey: modelConfig.key || modelKey,
      promptId: promptPair.promptId || '',
      promptName: promptPair.promptName || '',
      minScore,
      summaryVersion,
      sourceWordCount,
      promptCharCount,
    };
    const resultLogEntry = { ...result, triggerType };
    result.logId = await tryWriteLog(resultLogEntry);
    result.logErrorMessage = resultLogEntry.logErrorMessage;

    // 专属版复用同一份正文，不再调用模型。
    const reportPayload = { keyword, startDate, endDate, newsCount: newsRows.length, totalNewsCount, reportContent };
    const editionPdfs = [];
    for (const edition of editions) {
      editionPdfs.push(await renderEditionPdf({ edition, reportPayload, modelName, date: now() }));
    }
    result.editions = await writeEditionLogs({ ...result, triggerType }, editions, editionPdfs);
    return result;
  }

  async function runAutoReportCycle({ triggerType = 'cron', referenceDate = now() } = {}) {
    const activeConfig = readConfig();
    if (!activeConfig.enabled) {
      return { status: 'disabled', results: [] };
    }

    const range = getAutoReportWeekRange(referenceDate);
    const results = [];
    for (const keywordConfig of activeConfig.enabledKeywords) {
      try {
        const result = await generateReportForKeyword({
          ...keywordConfig,
          ...range,
          triggerType,
        });
        results.push(result);
      } catch (error) {
        const metrics = error.reportMetrics || {};
        const failed = {
          keyword: keywordConfig.keyword,
          startDate: range.startDate,
          endDate: range.endDate,
          status: 'error',
          newsCount: metrics.newsCount || 0,
          totalNewsCount: metrics.totalNewsCount ?? null,
          modelUsed: metrics.modelUsed || keywordConfig.modelKey,
          errorMessage: error.message,
          durationMs: metrics.durationMs || 0,
          pdfStatus: 'blocked',
          modelKey: keywordConfig.modelKey,
          promptId: keywordConfig.promptId,
          promptName: metrics.promptName,
          minScore: keywordConfig.minScore,
          summaryVersion: keywordConfig.summaryVersion,
          sourceWordCount: metrics.sourceWordCount || 0,
          promptCharCount: metrics.promptCharCount || 0,
        };
        const failedLogEntry = { ...failed, triggerType };
        failed.logId = await tryWriteLog(failedLogEntry);
        failed.logErrorMessage = failedLogEntry.logErrorMessage;
        failed.editions = await writeEditionLogs({ ...failed, triggerType }, keywordConfig.editions || []);
        results.push(failed);
      }
    }

    return { status: 'completed', ...range, results };
  }

  return {
    ensureLogTable,
    generateReportForKeyword,
    queryNews,
    readConfig,
    renderEditionPdf,
    runAutoReportCycle,
    writeLog,
  };
}

async function defaultCallLlm({ modelConfig, systemPrompt, userPrompt, timeoutMs = 480000, fetchImpl = fetch, retryDelayMs = 1500 }) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  // Streaming lets the gateway send headers/reasoning while a large report is
  // being generated. Buffer locally and persist only a complete final response.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await streamChat(messages, () => {}, { modelConfig, timeoutMs, fetchImpl });
    } catch (error) {
      if (!error.retryable || attempt === 2) {
        if (attempt > 1) error.message = `模型请求失败（已尝试 ${attempt} 次）：${error.message}`;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
  }
}

module.exports = {
  DEFAULT_AUTO_REPORT_CONFIG,
  EDITION_LAYOUTS,
  buildAutoReportConfig,
  buildEditionStorageFilename,
  canUserAccessAutoReport,
  getUserEditionKeywords,
  normalizeEditions,
  createAutoReportService,
  defaultCallLlm,
  getAutoReportWeekRange,
  getSourceWordCount,
  loadPromptPair,
  normalizeAutoReportConfig,
  sanitizeAutoReportRecord,
  validateAutoReportConfigReferences,
};
