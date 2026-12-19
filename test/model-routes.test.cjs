const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const { applyWeeklyReportEditorialRules } = require('../services/weeklyReportEditorial.cjs');
const root = path.resolve(__dirname, '..');
const actualRequire = createRequire(path.join(root, 'server.cjs'));
const actualPolicy = actualRequire('./services/policyExtraction.cjs');
const policy = { 政策领域: [{ 政策类别: [{ 政策明细: [{ 内容: '额度80万元' }] }] }] };

// Execute actual registered routes with isolated SQL and model clients; never connect to production DB.
function loadApp({ failure, completion = '完整报告', configDir } = {}) {
  const crypto=require('node:crypto');
  const sessionSecret=crypto.randomUUID();
  const sessionPayload=Buffer.from(JSON.stringify({username:'admin'})).toString('base64url');
  const token=sessionPayload+'.'+crypto.createHmac('sha256',sessionSecret).update(sessionPayload).digest('base64url');
  const calls = [];
  const writes = [];
  const queries = [];
  const model = {
    redactError: String,
    async completeChat(messages, options) {
      calls.push({ messages, options });
      if (failure) throw new Error(failure);
      return options?.extra?.response_format ? JSON.stringify(policy) : completion;
    },
    async streamChat(messages, onDelta, options) {
      calls.push({ messages, options });
      onDelta('content', failure ? '部分内容' : completion);
      if (failure) throw new Error(failure);
      return completion;
    },
  };
  const fakePool = { async getConnection(){return {query:(sql,args)=>fakePool.query(sql,args),async rollback(){},release(){}};}, async query(sql, args) {
    queries.push({sql,args});
    if (/^SET TRANSACTION|^START TRANSACTION/.test(sql) || sql.includes('news_business_type_aliases')) return [[]];
    if (sql.includes('INSERT INTO weekly_reports')) { writes.push(args); return [{ insertId: 1 }]; }
    if (sql.includes('FROM scored_news')) return [[{
      id: 1, region: '南京', title: '南京提高公积金贷款额度', content: '南京发布新政策，提高公积金贷款额度至80万元。',
      short_summary: '南京发布新政策，提高贷款额度至80万元。', fetchdate: '2026-09-15', score: 5,
    }]];
    throw new Error(`Unexpected SQL in model route test: ${sql}`);
  } };
  function isolatedRequire(name) {
    if (name === './services/configStore.cjs' && configDir) return { createConfigStore: () => actualRequire(name).createConfigStore({ configDir }) };
    if (name === 'dotenv') return { config() {} };
    if (name === 'mysql2/promise') return { createPool: () => fakePool };
    if (name === 'node-cron') return { schedule() { throw new Error('Tests must not start scheduled jobs'); } };
    if (name === './services/modelClient.cjs') return model;
    if (name === './services/policyExtraction.cjs') return {
      ...actualPolicy,
      extractPolicy: (system, user, options) => actualPolicy.extractPolicy(system, user, { ...options, call: model.completeChat }),
    };
    return actualRequire(name);
  }
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'server.cjs'), 'utf8'), {
    require: isolatedRequire, module, __dirname: root, process: {env:{...process.env,KEYDIGEST_SESSION_SECRET:sessionSecret}}, Buffer,
    console: { log() {}, warn() {}, error() {} },
  }, { filename: 'server.cjs' });
  const app = module.exports;
  async function request(url, body, method = 'post') {
    const layer = app._router.stack.find(layer => layer.route?.methods[method] && (
      Array.isArray(layer.route.path) ? layer.route.path.includes(url) : layer.route.path === url
    ));
    assert.ok(layer, `route exists: ${url}`);
    const res = {
      statusCode: 200, headersSent: false, text: '',
      status(code) { this.statusCode = code; return this; },
      json(data) { this.data = data; return this; },
      setHeader() {}, flushHeaders() { this.headersSent = true; },
      write(text) { this.text += text; }, end() {},
    };
    await layer.route.stack[0].handle({ body, query: body || {}, headers: {authorization:`Bearer ${token}`}, get: name=>name.toLowerCase()==='authorization'?`Bearer ${token}`:undefined }, res);
    return res;
  }
  return { calls, writes, queries, request };
}
const reportBody = { keyword: '公积金', startDate: '2026-09-13', endDate: '2026-09-19', selectedNews: [{ title: '政策新闻', content: '测试政策正文' }], modelKey: 'deepseek-v4-pro' };

test('manual and legacy KIMI/SiliconFlow report routes use the unified model and save its real ID', async () => {
  for (const route of ['/api/generate-report', '/api/generate-kimi-report', '/api/generate-siliconflow-report']) {
    const app = loadApp();
    const res = await app.request(route, reportBody);
    assert.equal(res.statusCode, 200);
    assert.equal(app.calls[0].options.modelConfig.model, 'deepseek-v4.1-flash-1214');
    assert.match(app.calls[0].messages[1].content, /本次报告期严格为 2026-09-13 至 2026-09-19/);
    assert.ok(app.calls[0].messages[1].content.indexOf('测试政策正文') < app.calls[0].messages[1].content.indexOf('【出稿前必须完成的核对'));
    assert.equal(app.writes[0][4], 'deepseek-v4.1-flash-1214');
    assert.equal(res.data.debug.model, 'DeepSeek V4.1 Flash 1214');
  }
});

test('failed/truncated manual reports are not saved and expose an actionable error', async () => {
  for (const stream of [false, true]) {
    const app = loadApp({ failure: '模型输出已截断' });
    const res = await app.request('/api/generate-report', { ...reportBody, stream });
    assert.equal(app.writes.length, 0);
    if (stream) {
      assert.match(res.text, /"type":"error"/);
      assert.doesNotMatch(res.text, /"type":"done"/);
    } else {
      assert.equal(res.statusCode, 500);
      assert.match(res.data.details, /截断/);
    }
  }
});

test('streaming success is saved once and includes a done event', async () => {
  const app = loadApp();
  const res = await app.request('/api/generate-report', { ...reportBody, stream: true });
  assert.equal(app.writes.length, 1);
  assert.match(res.text, /"type":"done"/);
});

test('report modification uses the same provider for both transport modes', async () => {
  for (const stream of [false, true]) {
    const app = loadApp();
    const res = await app.request('/api/modify-report', { ...reportBody, originalReport: '报告', modifyRequest: '精简', stream });
    assert.equal(res.statusCode, 200);
    assert.equal(app.calls[0].options.modelConfig.provider, 'agent-router');
    assert.equal(app.writes.length, 0);
  }
});

test('policy extraction/compare reject empty inputs and use unified configuration', async () => {
  const app = loadApp();
  let res = await app.request('/api/policy/compare', { extractedPolicy: {} });
  assert.equal(res.statusCode, 400);
  assert.equal(app.calls.length, 0);
  res = await app.request('/api/policy/extract', { reportContent: '测试周报', modelKey: 'deepseek-v4-pro' });
  assert.equal(res.statusCode, 200);
  assert.equal(actualPolicy.countPolicyDetails(res.data.result), 1);
  assert.equal(app.calls[0].options.modelConfig.provider, 'agent-router');
  res = await app.request('/api/policy/compare', { extractedPolicy: policy, currentPolicy: policy });
  assert.equal(res.statusCode, 200);
  assert.equal(res.data.debug.modelId, 'deepseek-v4.1-flash-1214');
  assert.equal(app.writes.length, 0);
});

test('region reports retain filtering and route the actual generation to the unified model', async () => {
  const app = loadApp();
  const input={startDate:'2026-09-13',endDate:'2026-09-19',regions:[{name:'南京',level:'city'}]};
  const preview=await app.request('/api/policy/region-report/news',input,'get');
  const res = await app.request('/api/policy/region-report/generate', {
    previewHash:preview.data.previewHash,
    startDate: '2026-09-13', endDate: '2026-09-19', regions: [{ name: '南京', level: 'city' }],
    manualOverrides: { 1: true },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.data));
  assert.equal(res.data.meta.modelName, 'deepseek-v4.1-flash-1214');
  assert.equal(app.calls[0].options.modelConfig.provider, 'agent-router');
});

test('unified generation routes consume runtime prompts without modifying Git defaults', async () => {
  const os = require('node:os');
  const { createConfigStore } = require('../services/configStore.cjs');
  const { createPromptStore, upsertSection } = require('../services/promptStore.cjs');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-runtime-config-'));
  try {
    fs.cpSync(path.join(root, 'config'), configDir, { recursive: true, filter: p => !path.relative(path.join(root, 'config'), p).split(path.sep).includes('runtime') });
    const configStore = createConfigStore({ configDir });
    const promptStore = createPromptStore({ configStore });
    const defaultWeekly = fs.readFileSync(path.join(configDir, 'prompts.md'), 'utf8');
    let weekly = upsertSection(defaultWeekly, 'System Prompt', 'RUNTIME_WEEKLY');
    weekly = upsertSection(weekly, 'Modify System Prompt', 'RUNTIME_MODIFY');
    configStore.commitText('prompts.md', weekly);
    promptStore.savePolicyPrompt('extraction', 'RUNTIME_EXTRACT {report}');
    promptStore.savePolicyPrompt('comparison', 'RUNTIME_COMPARE {current} {extracted}');
    const keywordPrompt = promptStore.getKeywordLibrary().keywords['公积金'].prompts[0];
    promptStore.saveKeywordPrompt({ ...keywordPrompt, keyword: '公积金', promptId: keywordPrompt.id, systemPrompt: 'RUNTIME_KEYWORD' });
    const regionPrompt = promptStore.getRegionLibrary().prompts.find(p => p.isDefault);
    promptStore.saveRegionPrompt({ ...regionPrompt, promptId: regionPrompt.id, systemPrompt: 'RUNTIME_REGION' });
    const app = loadApp({ configDir });
    for (const route of ['/api/generate-report', '/api/generate-kimi-report', '/api/generate-siliconflow-report']) {
      const response = await app.request(route, reportBody);
      assert.equal(response.statusCode, 200);
      assert.equal(app.calls.at(-1).messages[0].content, applyWeeklyReportEditorialRules('RUNTIME_WEEKLY'));
    }
    await app.request('/api/generate-report', { ...reportBody, promptId: keywordPrompt.id });
    assert.equal(app.calls.at(-1).messages[0].content, applyWeeklyReportEditorialRules('RUNTIME_KEYWORD'));
    await app.request('/api/modify-report', { ...reportBody, originalReport: '报告', modifyRequest: '精简' });
    assert.equal(app.calls.at(-1).messages[0].content, applyWeeklyReportEditorialRules('RUNTIME_MODIFY'));
    await app.request('/api/policy/extract', { reportContent: '正文' });
    assert.match(app.calls.at(-1).messages[1].content, /RUNTIME_EXTRACT/);
    await app.request('/api/policy/compare', { extractedPolicy: policy, currentPolicy: policy });
    assert.match(app.calls.at(-1).messages[1].content, /RUNTIME_COMPARE/);
    const regionInput={startDate:'2026-09-13',endDate:'2026-09-19',regions:[{name:'南京',level:'city'}]};
    const preview=await app.request('/api/policy/region-report/news',regionInput,'get');
    await app.request('/api/policy/region-report/generate', { previewHash:preview.data.previewHash, startDate: '2026-09-13', endDate: '2026-09-19', regions: [{ name: '南京', level: 'city' }], manualOverrides: { 1: true } });
    assert.ok(app.calls.at(-1).messages[0].content.startsWith('RUNTIME_REGION'));
    assert.ok(app.calls.every(call => call.options.modelConfig.model === 'deepseek-v4.1-flash-1214'));
    assert.equal(fs.readFileSync(path.join(configDir, 'prompts.md'), 'utf8'), defaultWeekly);
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});

const governmentArticle = {
  id: 160215, keyword: '江苏机关事务', sourceapi: '极致了api', source: '鹭岛后勤',
  link: 'https://mp.weixin.qq.com/s?__biz=MzIwMTU0MzE1Nw%3D%3D&mid=123&idx=1',
  title: '为民解忧办实事 锦旗致谢暖人心', content: '我局处理了办公用房渗水问题。全文保持原样。',
  short_summary: '我局处理了办公用房渗水问题。', score: 3,
};

test('government weekly manual and preview requests include independent verified geography without changing articles', async () => {
  for (const summaryVersion of ['short', 'full']) {
    for (const route of ['/api/preview-report-message','/api/generate-report','/api/generate-kimi-report','/api/generate-siliconflow-report']) {
      const input = { ...reportBody, keyword:'江苏机关事务', selectedNews:[structuredClone(governmentArticle)], summaryVersion };
      const before=structuredClone(input);
      const app=loadApp(); const res=await app.request(route,input);
      assert.equal(res.statusCode,200);
      const user=route.includes('preview')?res.data.debug.userPrompt:app.calls[0].messages[1].content;
      const system=route.includes('preview')?res.data.debug.systemPrompt:app.calls[0].messages[0].content;
      assert.match(user,/来源上下文[^\n]*鹭岛后勤[^\n]*福建省厦门市[^\n]*市级/);
      assert.ok(user.includes(`新闻1标题:${governmentArticle.title}\n新闻1内容:${summaryVersion==='short'?governmentArticle.short_summary:governmentArticle.content}`));
      assert.match(system,/账号辖区不等于事件发生地/);
      assert.match(system,/转载/);
      assert.match(system,/# 机关事务周报分组与地区呈现/);
      assert.deepEqual(input,before);
      if(route.includes('preview')) assert.equal(app.calls.length,0);
    }
  }
});

test('streaming government weekly request receives the same geography as non-streaming',async()=>{
  const app=loadApp();
  await app.request('/api/generate-report',{...reportBody,keyword:'江苏机关事务',selectedNews:[governmentArticle],summaryVersion:'short',stream:true});
  assert.match(app.calls[0].messages[1].content,/福建省厦门市/);
  assert.match(app.calls[0].messages[0].content,/账号辖区不等于事件发生地/);
  assert.match(app.calls[0].messages[0].content,/# 机关事务周报分组与地区呈现/);
});

test('weekly news query retains provider identity for subsequent manual selection',async()=>{
  const app=loadApp();
  await app.request('/api/weekly-news',{keyword:'江苏机关事务',startDate:'2026-11-08',endDate:'2026-11-14'},'get');
  assert.match(app.queries[0].sql,/\bsourceapi\b/);
});

test('government generation preserves runtime prompts and non-government model messages',async()=>{
  const os=require('node:os');const crypto=require('node:crypto');
  const {createConfigStore}=require('../services/configStore.cjs');
  const {createPromptStore}=require('../services/promptStore.cjs');
  const configDir=fs.mkdtempSync(path.join(os.tmpdir(),'government-runtime-prompts-'));
  try {
    fs.cpSync(path.join(root,'config'),configDir,{recursive:true,filter:p=>!path.relative(path.join(root,'config'),p).split(path.sep).includes('runtime')});
    const store=createConfigStore({configDir}),prompts=createPromptStore({configStore:store});
    prompts.saveKeywordPrompt({keyword:'江苏机关事务',promptId:'geo-test',name:'保持原样的生产自定义',description:'测试中创建的独立运行时模板',systemPrompt:'珍贵自定义提示词\n保留全部格式  ',userPrompt:'固定开头\n{news}\n固定结尾'});
    const runtimePath=path.join(configDir,'runtime','keyword-prompts.json');
    const before=fs.readFileSync(runtimePath);const defaultBefore=fs.readFileSync(path.join(configDir,'keyword-prompts.json'));
    const app=loadApp({configDir});
    await app.request('/api/generate-report',{...reportBody,keyword:'江苏机关事务',selectedNews:[governmentArticle],promptId:'geo-test',summaryVersion:'short'});
    assert.ok(app.calls[0].messages[0].content.startsWith(applyWeeklyReportEditorialRules('珍贵自定义提示词\n保留全部格式  ')));
    assert.match(app.calls[0].messages[1].content,/固定开头\n来源上下文/);
    assert.ok(app.calls[0].messages[1].content.includes('固定结尾'));
    await app.request('/api/generate-report',{...reportBody,selectedNews:[governmentArticle]});
    assert.doesNotMatch(app.calls[1].messages.map(m=>m.content).join('\n'),/来源上下文|官微来源地域使用规则|机关事务周报分组与地区呈现/);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(runtimePath)).digest('hex'),crypto.createHash('sha256').update(before).digest('hex'));
    assert.deepEqual(fs.readFileSync(path.join(configDir,'keyword-prompts.json')),defaultBefore);
  } finally {fs.rmSync(configDir,{recursive:true,force:true});}
});

test('shared builder preserves manual non-government empty-title payloads',async()=>{
  const app=loadApp();
  await app.request('/api/generate-report',{...reportBody,selectedNews:[{title:'',content:'保留正文'}],summaryVersion:'full'});
  assert.ok(app.calls[0].messages[1].content.includes('新闻1标题:\n新闻1内容:保留正文'));
});


test('manual government website-only report gets grouped layout without fabricated publisher evidence',async()=>{
  const app=loadApp();
  await app.request('/api/generate-report',{...reportBody,keyword:'江苏机关事务',selectedNews:[{...governmentArticle,sourceapi:'serp_bing',link:'https://example.org/news'}]});
  assert.match(app.calls[0].messages[0].content,/# 机关事务周报分组与地区呈现/);
  assert.doesNotMatch(app.calls[0].messages.map(m=>m.content).join('\n'),/来源上下文：|# 官微来源地域使用规则/);
});

test('preview is byte-identical to the selected runtime template and model used by all generation routes',async()=>{
  const os=require('node:os');
  const {createConfigStore}=require('../services/configStore.cjs');
  const {createPromptStore}=require('../services/promptStore.cjs');
  const configDir=fs.mkdtempSync(path.join(os.tmpdir(),'weekly-preview-parity-'));
  try{
    fs.cpSync(path.join(root,'config'),configDir,{recursive:true,filter:p=>!path.relative(path.join(root,'config'),p).split(path.sep).includes('runtime')});
    const store=createConfigStore({configDir}),prompts=createPromptStore({configStore:store});
    for(const keyword of ['江苏机关事务','公积金']) prompts.saveKeywordPrompt({keyword,promptId:'parity',name:'自定义测试模板',description:'预览一致性',systemPrompt:'CUSTOM_SYSTEM_'+keyword,userPrompt:'CUSTOM_USER\n{startDate}/{endDate}\n{news}\n{usertopic}'});
    const files=['keyword-prompts.json','runtime/keyword-prompts.json','prompts.md'].map(p=>path.join(configDir,p));
    const before=files.map(p=>fs.readFileSync(p));
    for(const keyword of ['江苏机关事务','公积金'])for(const summaryVersion of ['short','full'])for(const promptId of ['parity','missing-id','']){
      const input={...reportBody,keyword,promptId,modelKey:'deepseek-v4-pro-0813',selectedNews:[governmentArticle],userPrompt:'保留普通动态',summaryVersion};
      const app=loadApp({configDir});const preview=await app.request('/api/preview-report-message',input);
      assert.equal(preview.statusCode,200);assert.equal(app.calls.length,0);assert.equal(app.writes.length,0);
      for(const route of ['/api/generate-report','/api/generate-kimi-report','/api/generate-siliconflow-report'])for(const stream of [false,true]){
        const response=await app.request(route,{...input,stream});assert.equal(response.statusCode,200);
        const call=app.calls.at(-1);
        assert.equal(preview.data.debug.systemPrompt,call.messages[0].content);
        assert.equal(preview.data.debug.userPrompt,call.messages[1].content);
        const debug=stream?JSON.parse(response.text.split('\n').find(l=>l.startsWith('data: ')&&l.includes('"type":"debug"')).slice(6)).data:response.data.debug;
        assert.deepEqual(preview.data.debug,debug);
        assert.equal(debug.modelKey,'deepseek-v4-pro-0813');
        assert.equal(debug.promptId,promptId==='parity'?'parity':'');
      }
    }
    files.forEach((p,i)=>assert.deepEqual(fs.readFileSync(p),before[i]));
  }finally{fs.rmSync(configDir,{recursive:true,force:true});}
});

test('explicit model selection keeps its original thinking settings and registry intact',async()=>{
  const {getWeeklyReportModel}=require('../services/weeklyReportModelConfig.cjs');
  const original=getWeeklyReportModel('deepseek-v4.1-flash-1214');
  assert.equal(original.thinking.type,'disabled');
  for(const [keyword,expected] of [['江苏机关事务','disabled'],['公积金','disabled']]){
    const app=loadApp();
    await app.request('/api/generate-report',{...reportBody,keyword,modelKey:'deepseek-v4.1-flash-1214',selectedNews:[governmentArticle]});
    assert.equal(app.calls[0].options.modelConfig.thinking.type,expected);
    assert.equal(app.calls[0].options.modelConfig.model,original.model);
  }
  assert.deepEqual(getWeeklyReportModel('deepseek-v4.1-flash-1214'),original);
});
