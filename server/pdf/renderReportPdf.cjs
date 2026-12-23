const { renderWeeklyReportMarkdown } = require('./weeklyReportMarkdown.cjs');
const { PdfRendererUnavailableError, getPdfBrowser } = require('./playwrightBrowser.cjs');
const { buildFooterTemplate, buildReportPdfHtml, formatGeneratedAt, reportSideMarginMm } = require('./reportPdfTemplate.cjs');

function sanitizeFilenamePart(value = '') {
  return String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildReportPdfFilename({ keyword, modelName, includeContact = false, edition = false, date = new Date() }) {
  const dateText = date.toISOString().split('T')[0];
  const safeKeyword = sanitizeFilenamePart(keyword || '未命名');
  const safeModel = sanitizeFilenamePart(modelName || 'DeepSeek R1');
  const contactSuffix = includeContact && !edition ? '_带联系方式' : '';
  const editionSuffix = edition ? '_专属版' : '';
  return `AI新闻周报_${safeKeyword}_${safeModel}${contactSuffix}${editionSuffix}_${dateText}.pdf`;
}

async function renderReportPdf(payload) {
  const browser = await getPdfBrowser();
  const sideMargin = reportSideMarginMm(payload.layout);
  const page = await browser.newPage({
    viewport: {
      // Measure tables at the actual A4 printable width.
      width: Math.floor((210 - 2 * sideMargin) * 96 / 25.4),
      height: 1754,
      deviceScaleFactor: 1,
    },
  });

  try {
    const generatedAt = formatGeneratedAt(new Date());
    const reportContentHtml = renderWeeklyReportMarkdown(payload.reportContent);
    const html = buildReportPdfHtml({
      ...payload,
      reportContentHtml,
    });

    await page.setContent(html, {
      waitUntil: 'load',
    });
    await page.emulateMedia({ media: 'print' });
    await page.evaluate(async () => {
      if (document.fonts?.ready) {
        await document.fonts.ready;
      }
      // A single wide cell can make Chromium shrink or clip the entire PDF.
      // Preserve the original column sizing for tables that already fit.
      for (const table of document.querySelectorAll('.report-body table')) {
        if (table.offsetWidth > table.parentElement.clientWidth) {
          table.style.overflowWrap = 'anywhere';
        }
      }
    });

    return await page.pdf({
      format: 'A4',
      printBackground: true,
      displayHeaderFooter: true,
      preferCSSPageSize: true,
      headerTemplate: '<div></div>',
      footerTemplate: buildFooterTemplate(generatedAt, { layout: payload.layout }),
      margin: {
        top: '14mm',
        right: sideMargin + 'mm',
        bottom: '18mm',
        left: sideMargin + 'mm',
      },
    });
  } catch (error) {
    if (error instanceof PdfRendererUnavailableError) {
      throw error;
    }
    throw new Error(`PDF 生成失败: ${error.message}`);
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = {
  buildReportPdfFilename,
  PdfRendererUnavailableError,
  renderReportPdf,
};
