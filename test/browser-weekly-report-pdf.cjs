// Optional real-Chromium regression. No DB, model calls, config writes or cron.
// Requires Poppler: PDFTOTEXT_BIN=/path/to/pdftotext node test/browser-weekly-report-pdf.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { renderReportPdf } = require('../server/pdf/renderReportPdf.cjs');
const { getPdfBrowser } = require('../server/pdf/playwrightBrowser.cjs');
const { buildReportPdfHtml, reportSideMarginMm } = require('../server/pdf/reportPdfTemplate.cjs');
const { renderWeeklyReportMarkdown } = require('../server/pdf/weeklyReportMarkdown.cjs');

const output = process.env.PDF_TEST_OUTPUT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-pdf-'));
const markers = [];
function marker(prefix, i) {
  const value = `${prefix}${String(i).padStart(3, '0')}`;
  markers.push(value);
  return value;
}
const lines = [
  '一、当周新闻综述', '本周新闻综述测试内容。', '',
  '## 二、当周重点新闻情况', '', '### 1. 长列表', '',
  ...Array.from({ length: 24 }, (_, i) => `- ${marker('LIST', i)} 这是需要完整保留的新闻内容。${'正文说明。'.repeat(10)}`), '',
  '### 2. 嵌套列表', '', '- 父条目',
  ...Array.from({ length: 16 }, (_, i) => `  - ${marker('NEST', i)} 嵌套新闻条目。${'新闻详情。'.repeat(6)}`), '',
  '### 3. 长引用', '',
  ...Array.from({ length: 22 }, (_, i) => `> ${marker('QUOTE', i)} ${'引用内容完整保留。'.repeat(5)}\n>`), '',
  '### 4. 长表格', '', '| TABLE_HEADER | 内容 |', '| --- | --- |',
  ...Array.from({ length: 40 }, (_, i) => `| ${marker('ROW', i)} | ${'表格内容。'.repeat(8)} |`),
  `| ${marker('TALL', 0)} | ${Array.from({ length: 65 }, (_, i) => `${marker('CELL', i)} ${'单行内容跨页保留。'.repeat(5)}`).join('<br>')} |`, '',
  '### 5. 超过一页的单条新闻', '',
  `- ${Array.from({ length: 65 }, (_, i) => `${marker('ITEM', i)} ${'同一条新闻的详细内容。'.repeat(4)}`).join(' ')}`, '',
  '### 6. 长代码块', '', '```text',
  ...Array.from({ length: 65 }, (_, i) => `${marker('CODE', i)} 示例文本`), '```', '',
  '## 三、当周核心观点摘录', '', '- 最后观点。', '', '*总结内容完整保留。*',
];
const payload = {
  keyword: '排版回归测试', startDate: '2026-10-04', endDate: '2026-10-10',
  newsCount: 1, totalNewsCount: 123, modelName: '固定正文，无模型调用', reportContent: lines.join('\n'), includeContact: false,
};

function extractText(pdf, mode = '-layout') {
  return execFileSync(process.env.PDFTOTEXT_BIN || 'pdftotext', [mode, pdf, '-'], { encoding: 'utf8' });
}

async function checkEditions(page) {
  const link = 'https://example.org/' + 'x'.repeat(155) + 'ENDURL';
  const cell = 'Y'.repeat(100) + 'ENDCELL';
  const reportContent = [
    ...Array.from({ length: 6 }, (_, i) => '#'.repeat(i + 1) + ' 标题' + (i + 1)),
    '正文与 `INLINE`', '~~~\nCODEBLOCK\n~~~', link, '| 项目 | 数据 |\n|---|---|\n| 1 | ' + cell + ' |',
  ].join('\n\n');
  const selectors = [
    '.report-brand', '.report-title', '.report-meta-label', '.report-meta-value',
    '.report-news-count', '.report-model-value', '.report-body p', 'td',
    'pre', 'pre code', 'p code', ...[1, 2, 3, 4, 5, 6].map(i => '.report-body h' + i),
  ];
  let standard;
  for (const layout of ['standard', 'large-no-contact']) {
    await page.setViewportSize({ width: Math.floor((210 - 2 * reportSideMarginMm(layout)) * 96 / 25.4), height: 1000 });
    const data = {
      ...payload, layout, includeContact: true, reportContent, keyword: '公积金',
      newsCount: 12345678, totalNewsCount: 98765432, modelName: 'M'.repeat(28),
    };
    await page.setContent(buildReportPdfHtml({ ...data, reportContentHtml: renderWeeklyReportMarkdown(reportContent) }));
    await page.evaluate(() => document.fonts.ready);
    const metrics = await page.evaluate(selectors => ({
      sizes: selectors.map(selector => parseFloat(getComputedStyle(document.querySelector(selector)).fontSize) * 0.75),
      fits: [...document.querySelectorAll('.report-meta-value')].every(el => el.scrollWidth <= el.clientWidth + 1),
      cards: [...document.querySelectorAll('.report-meta-card')].map(el => el.textContent.replace(/\s/g, '')),
      totalSize: parseFloat(getComputedStyle(document.querySelector('.report-news-total')).fontSize) * 0.75,
    }), selectors);
    assert.ok(metrics.fits, layout + ': print overflow can scale the entire PDF');
    if (layout === 'standard') {
      assert.equal(metrics.cards[1], '新闻数量12345678/98765432');
      standard = metrics.sizes;
    } else {
      assert.equal(metrics.cards.length, 3);
      assert.equal(metrics.cards[1], '高分新闻12345678条（共98765432条）');
      assert.ok(Math.abs(metrics.totalSize - 11) < 0.01);
      selectors.forEach((name, i) => assert.ok(Math.abs(metrics.sizes[i] - standard[i] - 2) < 0.01, name + ' must grow by 2pt'));
    }

    const pdf = path.join(output, layout + '-wide.pdf');
    fs.writeFileSync(pdf, await renderReportPdf(data));
    // Content stream order keeps wrapped counts together across adjacent cards.
    const text = extractText(pdf, '-raw').replace(/\s/g, '');
    assert.equal(text.includes('定制关键词联系人'), layout === 'standard');
    assert.ok(!text.includes('专属版'));
    const counts = layout === 'standard' ? ['12345678/98765432'] : ['高分新闻12345678条（共98765432条）'];
    for (const value of [link, cell, data.modelName, ...counts, 'CODEBLOCK']) {
      assert.ok(text.includes(value), layout + ' clipped ' + value.slice(-12));
    }
  }
}

// A typical long news item fits on a fresh page. Keeping such items together
// used to waste nearly half of every page, even though oversized items split.
async function checkNewsPagination() {
  const items = Array.from({ length: 8 }, (_, i) =>
    `- **NEWS${i}** ${'缴存职工可以在线查询办理进度。'.repeat(28)} END${i}`);
  const pdf = path.join(output, 'large-news-list.pdf');
  fs.writeFileSync(pdf, await renderReportPdf({
    ...payload, layout: 'large-no-contact',
    reportContent: ['## 本周动态', items.slice(0, 4).join('\n\n'), '### 业务进展', items.slice(4).join('\n')].join('\n\n'),
  }));
  // Read in visual order and join lines that straddle a printed footer.
  const text = extractText(pdf).replace(/\s/g, '').replace(/KeyDigest[\d/:]+第\d+\/\d+页/g, '');
  assert.equal(text.split('缴存职工可以在线查询办理进度。').length - 1, 28 * items.length);
  const pages = extractText(pdf, '-bbox').match(/<page\b[\s\S]*?<\/page>/g);
  assert.ok(pages.length > 2);
  // A4 body ends around 791pt. Allow a heading and two lines to move together.
  for (const [index, page] of pages.slice(0, -1).entries()) {
    const bottoms = [...page.matchAll(/<word [^>]*yMax="([\d.]+)"/g)].map(m => Number(m[1])).filter(y => y < 805);
    assert.ok(Math.max(...bottoms) > 680, `news list left excessive whitespace on page ${index + 1}`);
  }
}

(async () => {
  const browser = await getPdfBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(buildReportPdfHtml({ ...payload, reportContentHtml: renderWeeklyReportMarkdown(payload.reportContent) }));
    await page.emulateMedia({ media: 'print' });
    const headings = await page.locator('.report-body h2').evaluateAll(nodes => nodes.map(node => ({
      text: node.textContent, size: getComputedStyle(node).fontSize, weight: getComputedStyle(node).fontWeight,
    })));
    assert.equal(headings.length, 3);
    assert.ok(headings.every(h => h.size === '24px' && h.weight === '700'));
    await page.close();

    // Match the A4 printable width (210 - 14 * 2 mm), not a desktop viewport.
    const header = await browser.newPage({ viewport: { width: 688, height: 1000 } });
    for (const includeContact of [false, true]) {
      for (const [newsCount, totalNewsCount] of [[0, 0], [21, 123], [241, 931], [99999, 999999]]) {
        for (const modelName of ['DeepSeek V4 Pro', 'DeepSeek V4.1 Flash 1214']) {
          await header.setContent(buildReportPdfHtml({ ...payload, keyword: '烟草服务银行', newsCount, totalNewsCount, modelName, includeContact, reportContentHtml: '<p>测试正文</p>' }));
          await header.emulateMedia({ media: 'print' });
          await header.evaluate(() => document.fonts.ready);
          const metrics = await header.evaluate(() => {
            const count = document.querySelector('.report-news-count');
            const box = count.getBoundingClientRect();
            const style = getComputedStyle(count);
            return { text: count.textContent, height: box.height, lineHeight: parseFloat(style.lineHeight), fits: count.scrollWidth <= count.clientWidth,
              cardsFit: [...document.querySelectorAll('.report-meta-value')].every(el => el.scrollWidth <= el.clientWidth) };
          });
          assert.equal(metrics.text, `${newsCount}/${totalNewsCount}`);
          assert.ok(metrics.height <= metrics.lineHeight + 1, 'count must occupy exactly one line');
          assert.ok(metrics.fits && metrics.cardsFit, `header must not overflow: ${JSON.stringify({ newsCount, totalNewsCount, modelName, metrics })}`);
        }
      }
    }
    for (const modelName of ['DeepSeek V4 Pro', 'International-Model-20261220', 'M'.repeat(100)]) {
      await header.setContent(buildReportPdfHtml({
        ...payload, modelName, newsCount: 12345678, totalNewsCount: 12345678,
        layout: 'large-no-contact', includeContact: true, reportContentHtml: '<p>专属正文</p>',
      }));
      await header.evaluate(() => document.fonts.ready);
      assert.equal(await header.locator('.report-contact').count(), 0);
      assert.ok(await header.locator('.report-meta-value').evaluateAll(nodes =>
        nodes.every(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1)));
      assert.ok(await header.locator('.report-body p').evaluate(el =>
        Math.abs(parseFloat(getComputedStyle(el).fontSize) * 0.75 - 14) < 0.01));
    }
    fs.mkdirSync(output, { recursive: true });
    await checkEditions(header);
    await header.close();
    await checkNewsPagination();

    for (const layout of ['standard', 'large-no-contact']) {
      const pdf = path.join(output, layout + '-pagination-edge-cases.pdf');
      fs.writeFileSync(pdf, await renderReportPdf({ ...payload, layout }));
      const text = extractText(pdf);
      if (layout === 'standard') assert.match(text, /1\s*\/\s*123/);
      else {
        const raw = extractText(pdf, '-raw').replace(/\s/g, '');
        assert.ok(raw.includes('高分新闻1条（共123条）'));
        assert.ok(!raw.includes('专属版'));
      }
      for (const value of markers) {
        assert.equal(text.split(value).length - 1, 1, `${value} must appear exactly once, including oversized rows/items`);
      }
      assert.ok(text.split('TABLE_HEADER').length - 1 >= 2, 'A split table must repeat its header');
      const pages = text.split('\f').filter(p => p.trim());
      assert.ok(pages.length > 3, 'Fixture must exercise pagination');
      for (const [i, content] of pages.entries()) {
        assert.ok(content.replace(/\s/g, '').includes(`第${i + 1}/${pages.length}页`));
        assert.match(content, /\d{4}\/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}/);
        const body = content.replace(/KeyDigest/g, '').replace(/第\s*\d+\s*\/\s*\d+\s*页/g, '')
          .replace(/\d{4}\/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}/g, '').trim();
        assert.ok(body, `Page ${i + 1} must have body content`);
      }
      console.log(JSON.stringify({ status: 'passed', markers: markers.length, pages: pages.length, pdf }));
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
