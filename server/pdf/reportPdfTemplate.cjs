function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(dateString) {
  if (!dateString) return '';
  // SQL DATE represents a calendar day, independent of the renderer's timezone.
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateString)) return dateString.replaceAll('-', '/');
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return String(dateString);
  return date.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function formatDateRange(startDate, endDate) {
  const start = formatDate(startDate).replace(/\//g, '.');
  const end = formatDate(endDate).replace(/\//g, '.');
  const sameYear = /^\d{4}\.\d{2}\.\d{2}$/.test(start)
    && /^\d{4}\.\d{2}\.\d{2}$/.test(end)
    && start.slice(0, 4) === end.slice(0, 4);
  return `${start} - ${sameYear ? end.slice(5) : end}`;
}

function formatGeneratedAt(date = new Date()) {
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

// 大字版式：所有文字在标准版基础上 +2pt（正文 12→14pt，小四→四号），放在标准样式之后覆盖。
const LARGE_LAYOUT_CSS = `
      body.layout-large { font-size: 14pt; }
      body.layout-large .report-brand { font-size: 10pt; }
      body.layout-large .report-title { font-size: 33.5pt; }
      body.layout-large .report-meta-label { font-size: 9.5pt; }
      body.layout-large .report-meta-value { font-size: 12.5pt; }
      body.layout-large .report-news-count { font-size: 14pt; }
      body.layout-large .report-news-total { font-size: 11pt; color: #526980; }
      .layout-large .report-count-unit { font-size: 11pt; margin-left: 1mm; }
      body.layout-large .report-model-value.is-long { font-size: 11.5pt; }
      body.layout-large .report-body h1 { font-size: 26pt; }
      body.layout-large .report-body h2 { font-size: 20pt; }
      body.layout-large .report-body h3 { font-size: 16pt; }
      body.layout-large .report-body h4 { font-size: 14pt; }
      /* Chromium defaults are 0.83em and 0.67em of the standard 12pt body. */
      body.layout-large .report-body h5 { font-size: calc(12pt * 0.83 + 2pt); }
      body.layout-large .report-body h6 { font-size: calc(12pt * 0.67 + 2pt); }
      body.layout-large .report-body h5,
      body.layout-large .report-body h6 { break-after: avoid-page; }
      body.layout-large .report-body > p:last-child:has(> em:only-child) { break-before: avoid-page; }
      body.layout-large .report-body pre { font-size: 11.5pt; }
      body.layout-large .report-body code { font-size: 11.4pt; }

      /* Keep the saturated colour behind the title only, above the metadata. */
      .layout-large .report-cover {
        margin-bottom: 6mm;
        padding: 0;
        background: linear-gradient(110deg, #18395d 0%, #205678 58%, #227d86 100%);
        border-radius: 2.5mm 2.5mm 0 0;
        border-top: 0;
      }
      .layout-large .report-cover-inner {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        align-items: center;
      }
      .layout-large .report-cover-lines {
        grid-area: 1 / 1 / 3 / -1;
        place-self: end;
        width: 48%;
        height: 24mm;
      }
      .layout-large .report-brand {
        grid-area: 1 / 1;
        margin: 4mm 0 0 6mm;
        color: #d5ebf2;
        letter-spacing: .1em;
      }
      .layout-large .report-brand::before { background: #f3cf8c; }
      .layout-large .report-title { grid-area: 2 / 1 / 3 / -1; margin: 1.2mm 6mm 4.5mm; }
      .layout-large .report-meta {
        grid-column: 1 / -1;
        grid-template-columns: 34% 33% 33%;
        gap: 0;
        margin: 0;
        padding: 3.2mm 0;
        background: #edf4f8;
        border-bottom: .25mm solid #c2d4df;
      }
      .layout-large .report-meta .report-meta-card {
        padding: 0 4mm;
        background: none;
        color: #536b7e;
        border-radius: 0;
      }
      .layout-large .report-meta-card + .report-meta-card { border-left: .25mm solid #cad8df; }
      .layout-large .report-meta-label { margin-bottom: 1mm; }
      .layout-large .report-news-count { color: #156962; }
      .layout-large .report-body h2 {
        padding-left: 3mm;
        border-left: 1.2mm solid #237976;
        color: #173958;
        line-height: 1.22;
      }
      .layout-large .report-body h3 { margin-bottom: 1.8mm; color: #204766; }
      .layout-large .report-body h3 + p:has(+ ul, + ol) { break-after: avoid-page; }
      .layout-large .report-body :is(p, li) { color: #26394b; text-align: justify; text-wrap: pretty; }
      .layout-large .report-body :is(p, ul, ol) { margin-bottom: 3mm; }
      .layout-large .report-body li::marker { color: #267c79; }
      /* Markdown emits both tight (li) and loose (li > p) news lists.
         Keep two lines on either side of a break, not the entire news item. */
      .layout-large .report-body li,
      .layout-large .report-body li > p {
        break-inside: auto;
        orphans: 2;
        widows: 2;
      }
      .layout-large .report-body li > p:last-child { margin-bottom: 0; }
      .layout-large .report-body li:not(:last-child) { margin-bottom: 3mm; }
`;

function reportSideMarginMm(layout) {
  return layout === 'large-no-contact' ? 20 : 14;
}

function buildReportPdfHtml({ keyword, startDate, endDate, newsCount, totalNewsCount, modelName, reportContentHtml, includeContact = false, layout = 'standard' }) {
  const largeLayout = layout === 'large-no-contact';
  // 大字专属版一律不展示联系人。
  const showContact = includeContact && !largeLayout;
  const reportTitle = keyword === '江苏省国资委' ? '省属国企新闻周报' : `${keyword}新闻周报`;
  const dateRange = formatDateRange(startDate, endDate);
  const modelLabel = String(modelName || 'DeepSeek R1');
  // Historical callers without a known total must not imply selected = all.
  const totalCountLabel = escapeHtml(totalNewsCount ?? '—');
  const countContext = largeLayout
    ? (totalNewsCount == null ? '' : `<span class="report-news-total">（共${totalCountLabel}条）</span>`)
    : `<span class="report-news-total">/${totalCountLabel}</span>`;

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(reportTitle)}</title>
    <style>
      @page {
        size: A4;
      }

      :root {
        color-scheme: light;
        --ink: #1f344c;
        --ink-soft: #54687d;
        --line: rgba(27, 56, 90, 0.14);
        --accent: #38a6a5;
        --accent-deep: #203547;
        --paper: #ffffff;
        --panel: #f4f7fb;
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        margin: 0;
        padding: 0;
        background: var(--paper);
        color: var(--ink);
        font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", sans-serif;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }

      body {
        font-size: 12pt;
        line-height: 1.8;
      }

      .report-document {
        width: 100%;
      }

      .report-cover {
        position: relative;
        margin: 0 0 9mm;
        padding: 8mm 10mm 6mm;
        border-radius: 4mm;
        border-top: 1mm solid #5ba7a7;
        overflow: hidden;
        color: #ffffff;
        background: linear-gradient(115deg, #1c3448 0%, #245361 65%, #32757b 100%);
        page-break-inside: avoid;
        break-inside: avoid;
      }

      .report-brand {
        display: flex;
        align-items: center;
        gap: 2.5mm;
        margin-bottom: 3.5mm;
        color: #b5d4d8;
        font-size: 8pt;
        font-weight: 600;
        letter-spacing: 0.16em;
      }

      .report-brand::before {
        content: "";
        width: 7mm;
        height: 0.5mm;
        background: #78b9b7;
      }

      .report-title {
        margin: 0 0 2.5mm;
        font-size: 31.5pt;
        line-height: 1.25;
        font-weight: 700;
        letter-spacing: 0.025em;
        overflow-wrap: anywhere;
      }

      .report-subtitle {
        margin: 0;
        color: #bbccd4;
        font-size: 9pt;
        line-height: 1.6;
        letter-spacing: 0.04em;
      }

      .report-meta {
        display: grid;
        grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.72fr) minmax(0, 1.2fr);
        gap: 3mm;
        margin-top: 5mm;
      }

      .report-meta-card {
        min-width: 0;
        padding: 3mm 3.5mm;
        border-radius: 2.8mm;
        background: #edf4fb;
        color: #375f80;
      }

      .report-meta-card:nth-child(2) {
        background: #e9f5f1;
        color: #367969;
      }

      .report-meta-card:nth-child(3) {
        background: #f0f2fa;
        color: #586b96;
      }

      .report-meta-label {
        display: flex;
        align-items: center;
        gap: 1.6mm;
        margin-bottom: 1.8mm;
        color: inherit;
        font-size: 7.5pt;
        line-height: 1.4;
        letter-spacing: 0.08em;
      }

      .report-meta-label svg {
        width: 3.4mm;
        height: 3.4mm;
        flex: none;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.7;
        stroke-linecap: round;
        stroke-linejoin: round;
      }

      .report-meta-value {
        display: block;
        color: #20394e;
        font-size: 10.5pt;
        line-height: 1.4;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        overflow-wrap: anywhere;
      }

      .report-news-count {
        font-size: 12pt;
        letter-spacing: -0.02em;
      }

      /* Only wrap between the two counts when they cannot fit together. */
      .report-news-count > span {
        display: inline-block;
        max-width: 100%;
      }

      .report-news-total {
        font-size: 9pt;
        font-weight: 500;
      }

      /* Preserve unusually long custom model labels instead of clipping them. */
      .report-model-value.is-long {
        font-size: 9.5pt;
      }

      .report-contact {
        margin-top: 3.5mm;
        text-align: right;
        color: #b2c8d1;
        font-size: 7.5pt;
        line-height: 1.45;
        letter-spacing: 0.01em;
      }

      .report-body {
        width: 100%;
        /* Wrap long links without changing normal tables' intrinsic column widths. */
        overflow-wrap: break-word;
      }

      .report-body > :first-child {
        margin-top: 0;
      }

      .report-body h1,
      .report-body h2,
      .report-body h3,
      .report-body h4 {
        color: var(--accent-deep);
        font-weight: 700;
        letter-spacing: 0.02em;
        page-break-after: avoid;
        break-after: avoid-page;
      }

      .report-body h1 {
        margin: 0 0 4.5mm;
        padding-bottom: 2.6mm;
        border-bottom: 0.55mm solid rgba(39, 98, 175, 0.18);
        font-size: 24pt;
        line-height: 1.24;
      }

      .report-body h2 {
        margin: 7mm 0 3mm;
        font-size: 18pt;
        line-height: 1.34;
      }

      .report-body h3 {
        margin: 5mm 0 2.4mm;
        font-size: 14pt;
        line-height: 1.42;
      }

      .report-body h4 {
        margin: 4.5mm 0 2mm;
        font-size: 12pt;
        line-height: 1.48;
        color: #45617f;
      }

      .report-body p,
      .report-body ul,
      .report-body ol,
      .report-body blockquote,
      .report-body pre,
      .report-body table {
        margin: 0 0 3.8mm;
      }

      .report-body p {
        text-align: justify;
        color: #2b3f56;
        orphans: 3;
        widows: 3;
      }

      /* Keep a concluding italic summary together instead of a one-line tail. */
      .report-body > p:last-child:has(> em:only-child) {
        page-break-inside: avoid;
        break-inside: avoid;
      }

      .report-body ul,
      .report-body ol,
      .report-body blockquote,
      .report-body pre,
      .report-body table {
        page-break-inside: auto;
        break-inside: auto;
      }

      .report-body ul,
      .report-body ol {
        padding-left: 6mm;
      }

      .report-body li {
        margin: 0 0 2mm;
        color: #2b3f56;
        orphans: 2;
        widows: 2;
        page-break-inside: avoid;
        break-inside: avoid;
      }

      /* A parent list item must not keep its entire nested list together. */
      .report-body li:has(> ul),
      .report-body li:has(> ol) {
        page-break-inside: auto;
        break-inside: auto;
      }

      .report-body li:last-child {
        margin-bottom: 0;
      }

      .report-body strong {
        color: #173453;
        font-weight: 700;
      }

      .report-body em {
        color: #50647c;
        font-style: italic;
      }

      .report-body a {
        color: #1b65c2;
        text-decoration: none;
      }

      .report-body blockquote {
        padding: 3.5mm 4mm;
        border-left: 0.9mm solid var(--accent);
        border-radius: 0 3.2mm 3.2mm 0;
        background: linear-gradient(90deg, rgba(46, 121, 216, 0.08), rgba(46, 121, 216, 0.015));
      }

      .report-body pre {
        padding: 3.6mm 4mm;
        border: 0.35mm solid rgba(23, 52, 87, 0.08);
        border-radius: 3.2mm;
        background: var(--panel);
        white-space: pre-wrap;
        word-break: break-word;
        font-size: 9.5pt;
        line-height: 1.7;
        font-family: "SFMono-Regular", "Consolas", "Liberation Mono", monospace;
      }

      .report-body code {
        padding: 0.5mm 1.3mm;
        border-radius: 1.4mm;
        background: rgba(23, 52, 83, 0.08);
        color: #134574;
        font-size: 9.4pt;
        font-family: "SFMono-Regular", "Consolas", "Liberation Mono", monospace;
      }

      .report-body hr {
        margin: 5.2mm 0;
        border: 0;
        border-top: 0.35mm solid var(--line);
      }

      .report-body table {
        width: 100%;
        border-collapse: collapse;
      }

      .report-body th,
      .report-body td {
        padding: 2.4mm 2.8mm;
        border: 0.35mm solid rgba(23, 52, 87, 0.10);
        text-align: left;
        vertical-align: top;
      }

      .report-body th {
        background: #f3f7fb;
        color: #1f3d5e;
        font-weight: 700;
      }

      .report-body thead {
        display: table-header-group;
      }

      .report-body tr {
        page-break-inside: avoid;
        break-inside: avoid;
      }
${largeLayout ? LARGE_LAYOUT_CSS : ''}    </style>
  </head>
  <body${largeLayout ? ' class="layout-large"' : ''}>
    <main class="report-document">
      <section class="report-cover">
        <div class="report-cover-inner">
          ${largeLayout ? `<svg class="report-cover-lines" aria-hidden="true" viewBox="0 0 320 96" preserveAspectRatio="none" fill="none" stroke="#a4e7df" stroke-opacity=".28">
            <path d="M0 100 C150 98 183 32 330 20 M40 100 C165 95 205 49 330 33 M80 100 C187 92 234 64 330 46 M120 100 C215 90 267 75 330 60"/>
          </svg>` : ''}
          <div class="report-brand">${largeLayout ? 'KeyDigest' : 'AI新闻周报'}</div>
          <h1 class="report-title">${escapeHtml(reportTitle)}</h1>
          ${largeLayout ? '' : '<p class="report-subtitle">人工智能驱动的新闻分析与洞察</p>'}
          <div class="report-meta">
            <div class="report-meta-card">
              <span class="report-meta-label"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 11h18m-13 4h2m4 0h2"/></svg>报告周期</span>
              <strong class="report-meta-value">${escapeHtml(dateRange)}</strong>
            </div>
            <div class="report-meta-card">
              <span class="report-meta-label"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h8M8 11h8M8 15h3m3 0h2M8 18h8"/></svg>${largeLayout ? '高分新闻' : '新闻数量'}</span>
              <strong class="report-meta-value report-news-count"><span>${escapeHtml(newsCount)}${largeLayout ? '<span class="report-count-unit">条</span>' : ''}</span>${countContext}</strong>
            </div>
            <div class="report-meta-card">
              <span class="report-meta-label"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3"/></svg>AI 模型</span>
              <strong class="report-meta-value report-model-value${modelLabel.length > 28 ? ' is-long' : ''}">${escapeHtml(modelLabel)}</strong>
            </div>
          </div>
          ${showContact ? '<div class="report-contact">定制关键词联系人：顾芷西-13305150560</div>' : ''}
        </div>
      </section>

      <article class="report-body">
        ${reportContentHtml}
      </article>
    </main>
  </body>
</html>`;
}

function buildFooterTemplate(generatedAtText, { layout = 'standard' } = {}) {
  const large = layout === 'large-no-contact';
  const footerFontSize = large ? 'calc(9px + 2pt)' : '9px';
  return `
    <div style="
      width: 100%;
      font-size: ${footerFontSize};
      color: #6c8098;
      ${large ? `margin: 0 ${reportSideMarginMm(layout)}mm; padding-top: 2mm; border-top: 1px solid #ccd9e0;` : 'padding: 0 10mm;'}
      box-sizing: border-box;
      font-family: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif;
      display: flex;
      align-items: center;
      justify-content: space-between;
    ">
      ${large ? '<span style="color:#204766;font-weight:600;letter-spacing:.06em">KeyDigest</span>' : ''}<span>${escapeHtml(generatedAtText)}</span>
      <span>
        第 <span class="pageNumber"></span> / <span class="totalPages"></span> 页
      </span>
    </div>
  `;
}

module.exports = {
  reportSideMarginMm,
  buildFooterTemplate,
  buildReportPdfHtml,
  formatGeneratedAt,
  formatDateRange,
};
