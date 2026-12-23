const { randomUUID } = require('node:crypto');
const { resolveStoredPdfPath } = require('./appDataPaths.cjs');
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
      ...(item.userId ? { userId: item.userId } : {}),
      keyword,
      layout: Object.hasOwn(EDITION_LAYOUTS, item.layout) ? item.layout : DEFAULT_EDITION_LAYOUT,
      enabled: Boolean(item.enabled),
    });
  }
  return editions;
}

// 返回该用户“已启用专属版”的关键词：这些关键词的标准版对他隐藏，只显示专属版。
function getUserEditionKeywords(config, username, userId = null) {
  const editions = normalizeEditions(config?.editions);
  return editions
    .filter(edition => edition.enabled && edition.username === username && (edition.userId ?? null) === userId)
    .map(edition => edition.keyword);
}

// Existing accounts without IDs retain their legacy records. Newly created accounts
// always carry an immutable ID, even if a previous username becomes available again.
function validEditionOwner(user, keyword) {
  return user && user.role === 'restricted' && user.username !== 'admin'
    && EDITION_USERNAME_PATTERN.test(user.username)
    && Array.isArray(user.keywords) && user.keywords.includes(keyword);
}

function validateEditionBindings(editions, users) {
  if (!Array.isArray(editions)) throw new Error('专属版配置必须是数组');
  const seen = new Set();
  return editions.map(item => {
    const user = users.find(u => u.username === item?.username);
    const keyword = item?.keyword;
    if (typeof keyword !== 'string' || !keyword || keyword !== keyword.trim()
        || !validEditionOwner(user, keyword) || (item.userId != null && item.userId !== user.userId)) {
      throw new Error('专属版用户无效、账号已变更或没有该关键词权限，请刷新后重试');
    }
    if (typeof item.enabled !== 'boolean' || typeof item.layout !== 'string' || !Object.hasOwn(EDITION_LAYOUTS, item.layout)) {
      throw new Error('专属版开关或版式无效');
    }
    const id = user.username + ':' + keyword;
    if (seen.has(id)) throw new Error('同一用户和关键词只能配置一个专属版');
    seen.add(id);
    return { ...item, userId: user.userId };
  });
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
        .map(({ username, layout, userId }) => ({ username, layout, ...(userId ? { userId } : {}) })),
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
  const contactSuffix = includeContact && !edition ? '_带联系方式' : '';
  const editionSuffix = edition ? '_专属版' : '';
  return `AI新闻周报_${safe(keyword || '未命名')}_${safe(modelName || 'DeepSeek R1')}${contactSuffix}${editionSuffix}_${date.toISOString().slice(0, 10)}.pdf`;
}

// Store immutable files under the shared directory. Never derive a storage
// path from the display name (which can be long or repeat on the same day).
function publishPdf(dir, reportId, buffer, username) {
  const suffix = username ? '_专属版_' + username : '';
  if (username && !EDITION_USERNAME_PATTERN.test(username)) throw new Error('专属版用户名无效');
  const name = `report-${Number(reportId)}-${randomUUID()}${suffix}.pdf`;
  fs.mkdirSync(dir, { recursive: true });
  const temporary = path.join(dir, name + '.tmp');
  try {
    fs.writeFileSync(temporary, buffer, { flag: 'wx', mode: 0o600 });
    fs.linkSync(temporary, path.join(dir, name)); // atomic, never overwrites another file
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return path.join('data', 'auto-report-pdfs', name);
}

// MySQL advisory locks are connection scoped. Both cron and the standalone
// backfill recheck the same report under this lock before rendering.
async function withReportLock(pool, reportId, work) {
  const db = await pool.getConnection();
  const key = 'keydigest:edition:' + reportId;
  let locked = false;
  try {
    const [[row]] = await db.query('SELECT GET_LOCK(?, 60) AS acquired', [key]);
    locked = row?.acquired === 1;
    if (!locked) throw new Error('等待周报专属版写入锁超时');
    return await work(db);
  } finally {
    try {
      if (locked) await db.query('SELECT RELEASE_LOCK(?)', [key]);
      db.release();
    } catch {
      db.destroy();
    }
  }
}

// editionKeywords：该用户已启用专属版的关键词（见 getUserEditionKeywords）。
function canUserAccessAutoReport(user, record, editionKeywords = []) {
  if (!user || !record) return false;
  if (user.role === 'admin') return true;
  if (!Array.isArray(user.keywords) || !user.keywords.includes(record.keyword)) return false;
  if (record.edition_username != null || record.edition_user_id != null) {
    return record.edition_username === user.username && (record.edition_user_id ?? null) === (user.userId ?? null);
  }
  return !editionKeywords.includes(record.keyword);
}

function sanitizeAutoReportRecord(record) {
  if (!record) return record;
  const { pdf_path, pdfPath, edition_user_id, ...rest } = record;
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
        edition_user_id CHAR(36) NULL,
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
      ['edition_user_id', 'CHAR(36) NULL'],
    ];
    for (const [column, definition] of additions) {
      if (!existing.has(column)) {
        try {
          await pool.query(`ALTER TABLE auto_report_log ADD COLUMN ${column} ${definition}`);
        } catch (error) {
          // Another process may have completed this migration after SHOW COLUMNS.
          if (error.code !== 'ER_DUP_FIELDNAME') throw error;
        }
      }
    }
  }

  async function writeLog(entry, db = pool) {
    const [result] = await db.query(
      `INSERT INTO auto_report_log
       (run_at, trigger_type, week_start, week_end, keyword, status, report_id, news_count, model_used, error_message, duration_ms, pdf_status, pdf_path, pdf_filename, pdf_error_message,
        model_key, prompt_id, prompt_name, min_score, summary_version, source_word_count, prompt_char_count, total_news_count,
        edition_username, edition_layout, edition_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        entry.editionUserId ?? null,
      ]
    );
    return result.insertId;
  }

  async function findEdition(db, reportId, edition, { hasOwnerId = true } = {}) {
    // Preview may run before ADD COLUMN. Existing rows will all receive NULL,
    // which matches a legacy owner but never an account with a new ID.
    const ownerId = hasOwnerId ? 'edition_user_id' : 'NULL';
    const [rows] = await db.query(
      `SELECT id, report_id, pdf_path, pdf_filename FROM auto_report_log
       WHERE report_id = ? AND HEX(edition_username) = HEX(?) AND HEX(${ownerId}) <=> HEX(?)
         AND edition_layout = ? AND status = 'success' AND pdf_status = 'success'
       ORDER BY id DESC LIMIT 1`,
      [reportId, edition.username, edition.userId ?? null, edition.layout]
    );
    const existing = rows[0];
    if (!existing) return null;
    const file = resolveStoredPdfPath(outputDir, existing.pdf_path);
    const stat = file && fs.lstatSync(file, { throwIfNoEntry: false });
    return { ...existing, usable: Boolean(stat?.isFile() && stat.size) };
  }

  function editionEntry(base, edition) {
    return {
      ...base, editionUsername: edition.username, editionLayout: edition.layout, editionUserId: edition.userId,
      pdfPath: null, pdfFilename: null, logErrorMessage: undefined,
    };
  }

  function removeUnloggedPdf(entry) {
    if (!entry.pdfPath) return;
    fs.rmSync(resolveStoredPdfPath(outputDir, entry.pdfPath), { force: true });
    entry.pdfPath = null;
  }

  async function saveEdition(base, edition, reportPayload, modelName, date) {
    return withReportLock(pool, base.reportId, async db => {
      const existing = await findEdition(db, base.reportId, edition);
      if (existing?.usable) {
        return {
          action: 'skipped_existing', logId: existing.id, pdfPath: existing.pdf_path,
          pdfFilename: existing.pdf_filename, pdfStatus: 'success',
        };
      }
      const entry = editionEntry(base, edition);
      const includeContact = EDITION_LAYOUTS[edition.layout].includeContact;
      const pdfFilename = buildPdfFilename({ keyword: base.keyword, modelName, includeContact, edition: true, date });
      let logId;
      try {
        const buffer = await renderPdf({ ...reportPayload, modelName, includeContact, layout: edition.layout });
        entry.pdfPath = publishPdf(outputDir, base.reportId, buffer, edition.username);
        entry.pdfFilename = pdfFilename;
        entry.pdfStatus = 'success';
        entry.pdfErrorMessage = null;
      } catch (error) {
        if (base.triggerType === 'backfill') throw error;
        entry.pdfStatus = 'error';
        entry.pdfErrorMessage = error.message;
      }
      try {
        if (existing && entry.pdfPath) {
          const [update] = await db.query(
            'UPDATE auto_report_log SET pdf_path = ?, pdf_filename = ?, pdf_error_message = NULL WHERE id = ?',
            [entry.pdfPath, entry.pdfFilename, existing.id]
          );
          if (update.affectedRows !== 1) throw new Error('修复专属版记录失败');
          logId = existing.id;
        } else {
          logId = await writeLog(entry, db);
        }
      } catch (error) {
        removeUnloggedPdf(entry);
        throw error;
      }
      return {
        action: existing ? 'repaired' : 'created', logId, pdfPath: entry.pdfPath,
        pdfFilename: entry.pdfFilename, pdfStatus: entry.pdfStatus, pdfErrorMessage: entry.pdfErrorMessage,
      };
    });
  }

  async function writeEditionLogs(base, editions, reportPayload, modelName, date) {
    const results = [];
    for (const edition of editions) {
      const result = { username: edition.username, layout: edition.layout, status: base.status };
      if (base.pdfStatus === 'success') {
        try {
          Object.assign(result, await saveEdition(base, edition, reportPayload, modelName, date));
        } catch (error) {
          Object.assign(result, { logId: null, logErrorMessage: error.message, pdfStatus: 'error' });
        }
      } else {
        // No news, failed generation, or failed standard PDF: mirror the
        // standard state without rendering another PDF or copying its path.
        const entry = editionEntry(base, edition);
        result.logId = await tryWriteLog(entry);
        result.logErrorMessage = entry.logErrorMessage;
        result.pdfStatus = entry.pdfStatus;
        result.pdfErrorMessage = entry.pdfErrorMessage;
      }
      results.push(result);
    }
    return results;
  }

  async function tryWriteLog(entry) {
    try {
      return await writeLog(entry);
    } catch (error) {
      entry.logErrorMessage = error.message;
      try {
        removeUnloggedPdf(entry);
      } catch (cleanupError) {
        entry.logErrorMessage += '，清理未入库文件失败 ' + cleanupError.message;
      }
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
    const generatedAt = now();
    let pdfStatus = 'pending';
    let pdfPath = null;
    let pdfFilename = null;
    let pdfErrorMessage = null;

    try {
      if (!renderPdf) throw new Error('PDF renderer is not configured');
      pdfFilename = buildPdfFilename({ keyword, modelName, includeContact: true, date: generatedAt });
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
      pdfPath = publishPdf(outputDir, insertResult.insertId, pdfBuffer);
      pdfStatus = 'success';
    } catch (error) {
      pdfStatus = 'error';
      pdfErrorMessage = error.message;
    }

    const result = {
      keyword,
      startDate,
      endDate,
      triggerType,
      runAt: generatedAt,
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
    result.logId = await tryWriteLog(result);
    const reportPayload = { keyword, startDate, endDate, newsCount: newsRows.length, totalNewsCount, reportContent };
    result.editions = await writeEditionLogs(result, editions, reportPayload, modelName, generatedAt);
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

    const incomplete = results.some(item => [item, ...(item.editions || [])].some(
      log => log.logErrorMessage || log.pdfStatus === 'error' || log.status === 'error'
    ));
    return { status: incomplete ? 'partial_failure' : 'completed', ...range, results };
  }

  return {
    ensureLogTable,
    generateReportForKeyword,
    queryNews,
    readConfig,
    findEdition,
    saveEdition,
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
  validateEditionBindings,
  validEditionOwner,
  buildAutoReportConfig,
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
