# 自动周报与 PDF 下载

## 概览

自动周报用于在每周日 05:00 自动生成一个完整周日到周六周期的关键词新闻周报，并导出带联系方式的 PDF。查询字段使用 `scored_news.fetchdate` 的 `yyyy-mm-dd` 日期格式。

该功能由 admin 配置；普通用户不能修改自动运行参数，但可以在 `/auto-report` 下载自己有权限关键词的自动周报 PDF。

## 配置入口

- 前端页面：`/auto-report`
- 配置文件：`config/auto-report-config.json`
- 模型配置：`config/weekly-report-models.json`
- Prompt 配置：`config/keyword-prompts.json`

admin 在页面中为每个关键词单独配置：

- 是否启用自动运行
- 自动周报统一使用 DeepSeek V4 Pro（开启思考，用户无需选择模型）；手动及其他分析默认仍为 Flash
- 使用哪个 Prompt
- 最低新闻分数
- 使用短摘要还是全文

保存时，只要至少一个关键词启用，配置文件中的 `enabled` 就会写为 `true`。未启用的关键词会保留参数，但不会进入自动任务队列。

## 运行机制

后端启动时会注册 cron：

```text
0 5 * * 0
timezone: Asia/Shanghai
```

主要实现文件：

- `server.cjs`：注册 cron、提供配置/状态/下载 API、限制下载路径。
- `services/autoReportService.cjs`：读取配置、计算周范围、查询新闻、调用 LLM、写入报告、生成 PDF、记录日志。
- `server/pdf/renderReportPdf.cjs`：生成带联系方式的周报 PDF。

自动任务会跳过未启用的关键词。若任务仍在运行，下一次触发会被跳过，避免并发生成同一批周报。

## 数据库

自动周报会写入或使用以下表：

- `scored_news`：按 `keyword`、`fetchdate`、`score` 查询入选新闻。
- `weekly_reports`：保存生成后的周报正文，自动周报和手动周报使用同一张历史表。
- `auto_report_log`：记录每个关键词的一次自动运行结果。

`auto_report_log` 包含运行参数和排查指标：

- `trigger_type`
- `week_start`
- `week_end`
- `keyword`
- `status`
- `news_count`
- `model_key`
- `model_used`
- `prompt_id`
- `prompt_name`
- `min_score`
- `summary_version`
- `source_word_count`
- `prompt_char_count`
- `pdf_status`
- `pdf_filename`
- `duration_ms`
- `error_message`
- `pdf_error_message`

## API

admin-only:

- `GET /api/config/auto-report`
- `POST /api/config/auto-report`
- `GET /api/auto-report/status`
- `POST /api/auto-report/trigger`

登录用户可用：

- `GET /api/auto-report/history`
- `GET /api/auto-report/download/:logId`

`history` 和 `download` 采用相同的权限规则。admin 可查看和下载全部版本。restricted 用户可以下载已授权关键词的所有标准版，以及用户名和账号 ID 均匹配本人的专属版。停用版式后不再生成新的专属版，仍可访问已有记录。撤销关键词权限后，两种版本都不可访问。下载端点会校验 PDF 路径必须位于 `data/auto-report-pdfs` 下。

## 本地 MySQL 集成测试

在安装了项目依赖的 macOS 或 Linux 上，以普通用户运行。需要 MySQL 8 的服务端程序，已验证 MySQL 8.4.11。若 `mysqld` 已在 PATH 中，可直接运行 `npm run test:mysql:editions`。也可指定可执行文件路径。

```bash
MYSQLD="$(brew --prefix mysql@8.4)/bin/mysqld" npm run test:mysql:editions
```

测试在私有临时目录中初始化独立实例，禁用 TCP 和 MySQL X，仅通过 Unix 套接字连接。它不读取项目数据库连接配置，也无需启动本机数据库服务。测试结束时关闭连接和实例，移除临时数据。日常 `npm test` 不依赖 MySQL。

用例覆盖旧表并发补列、迁移前只读预览、历史与下载权限、六个会话并发补历史、缺失文件修复、写入失败后重试，以及定时生成与补历史同时处理同一份报告。模型和 PDF 渲染使用测试替身，SQL、数据库锁和文件读写均实际执行。

## 运维检查

常用验证命令：

```bash
npm run build
npm run lint
node --test test/auto-report-service.test.cjs
node --test test/*.test.*
```

本地检查当前配置是否会被任务识别：

```bash
node - <<'NODE'
const { createConfigStore } = require('./services/configStore.cjs');
const { buildAutoReportConfig } = require('./services/autoReportService.cjs');
const config = createConfigStore().readEffectiveJson('auto-report-config.json');
console.log(buildAutoReportConfig(config).enabledKeywords);
NODE
```

如果页面显示启用状态和自动任务不一致，优先检查：

1. 通过 `configStore` 读取默认层和 `config/runtime/` 合并后的自动配置，核对关键词项的 `enabled`。
2. 关键词是否仍存在于生效用户配置的 admin `keywords` 中。
3. 对应 `promptId` 是否存在于 `promptStore` 读取的生效关键词模板中。
4. `AGENT_ROUTER_API_KEY` 是否已配置，`config/weekly-report-models.json` 的精确模型 ID 是否在供应商实时列表中；旧模型 key 会兼容映射到统一模型。

## 已核验官微的来源地区

「江苏机关事务」专题下已核验的极致了官微，在周报模型请求中独立附加发布账号、辖区和层级，帮助理解“我省、我市、我局”。手动与自动周报共用处理逻辑，来源地不直接视为事件发生地。固定和生产自定义提示词文件保持原样，规则只在符合条件的当次请求中追加。详见 [来源上下文与验证](weekly-wechat-context.md)。

2026-11-15首轮已成功生成，但内容质量仍有遗漏和旧闻问题，见[阶段交接与逐项结论](government-wechat-20261115-handoff.md)。运行成功只表示生成和保存完成，不等于编辑质量验收通过。
