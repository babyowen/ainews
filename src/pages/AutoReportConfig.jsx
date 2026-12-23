import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, Save, RefreshCw, Clock3, Plus, Trash2 } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import {
  buildAutoReportDownloadUrl,
  fetchAutoReportConfig,
  fetchAutoReportHistory,
  saveAutoReportConfig,
} from '../api/autoReport';
import './AutoReportConfig.css';

const EDITION_LAYOUT_OPTIONS = [
  { value: 'large-no-contact', label: '大字无联系人' },
];

const EMPTY_CONFIG = {
  enabled: false,
  defaults: {
    modelKey: 'deepseek-v4-pro-0813',
    promptId: '',
    minScore: 3,
    summaryVersion: 'short',
  },
  keywords: {},
  editions: [],
};

function editionLayoutText(layout) {
  return EDITION_LAYOUT_OPTIONS.find(item => item.value === layout)?.label || layout || '标准版';
}

function formatDate(value) {
  if (!value) return '-';
  return String(value).slice(0, 10);
}

function formatDateTime(value) {
  if (!value) return '-';
  return new Date(value).toLocaleString('zh-CN');
}

function statusText(status) {
  return {
    success: '成功',
    error: '失败',
    skipped: '跳过',
    pending: '等待',
    blocked: '报告失败，未生成',
  }[status] || status || '-';
}

function summaryVersionText(value) {
  return value === 'full' ? '全文' : '短摘要';
}

function formatNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toLocaleString('zh-CN') : '-';
}

export default function AutoReportConfigPage() {
  const { user, authHeaders } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [config, setConfig] = useState(EMPTY_CONFIG);
  const [models, setModels] = useState([]);
  const [promptConfig, setPromptConfig] = useState({});
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [configReady, setConfigReady] = useState(false);
  const [reload, setReload] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [messageType, setMessageType] = useState('info');
  const [keywordFilter, setKeywordFilter] = useState('');
  const [expandedLogId, setExpandedLogId] = useState(null);
  const [availableUsers, setAvailableUsers] = useState([]);
  const [newEdition, setNewEdition] = useState({ username: '', keyword: '', layout: 'large-no-contact' });

  const headers = useMemo(() => authHeaders(), [authHeaders]);
  const visibleKeywords = useMemo(() => (
    user?.keywords || []
  ), [user?.keywords]);

  const configurableKeywords = useMemo(() => {
    const set = new Set(user?.keywords || []);
    return Array.from(set).filter(Boolean);
  }, [user?.keywords]);

  const enabledKeywordCount = useMemo(() => (
    configurableKeywords.filter(keyword => config.keywords?.[keyword]?.enabled).length
  ), [config.keywords, configurableKeywords]);

  const autoRunEnabled = enabledKeywordCount > 0;

  const sortedHistory = useMemo(() => {
    return [...history].sort((a, b) => {
      const aTime = new Date(a.run_at || a.created_at || 0).getTime();
      const bTime = new Date(b.run_at || b.created_at || 0).getTime();
      if (bTime !== aTime) return bTime - aTime;
      return Number(b.id || 0) - Number(a.id || 0);
    });
  }, [history]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const data = await fetchAutoReportHistory({ page: 1, limit: 50, keyword: keywordFilter }, headers);
      setHistory(data.data || []);
    } catch (error) {
      setMessageType('error');
      setMessage(error.message);
    } finally {
      setHistoryLoading(false);
    }
  }, [headers, keywordFilter]);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setConfigReady(false);
      try {
        const [modelRes, promptRes] = await Promise.all([
          fetch('/api/weekly-report/models', { headers }).then(async (res) => {
            if (!res.ok) throw new Error(`加载模型失败: HTTP ${res.status}`);
            return res.json();
          }),
          fetch('/api/config/keyword-prompts', { headers }).then(async (res) => {
            if (!res.ok) throw new Error(`加载 Prompt 失败: HTTP ${res.status}`);
            return res.json();
          }),
        ]);
        if (!active) return;
        setModels(Array.isArray(modelRes) ? modelRes : []);
        setPromptConfig(promptRes?.keywords || {});

        if (isAdmin) {
          const [configRes, usersRes] = await Promise.all([
            fetchAutoReportConfig(headers),
            fetch('/api/admin/users', { headers }).then(async res => {
              if (!res.ok) throw new Error(`加载专属版用户失败，HTTP ${res.status}`);
              return res.json();
            }),
          ]);
          if (!active) return;
          if (!configRes?.revision || !configRes.keywords || !Array.isArray(configRes.editions)
              || !Array.isArray(usersRes?.users)) throw new Error('配置或用户列表不完整，请重试');
          setConfig(configRes);
          setAvailableUsers(usersRes.users.filter(u => u.role === 'restricted' && /^[A-Za-z0-9_.-]{1,64}$/.test(u.username)));
          setNewEdition({ username: '', keyword: '', layout: 'large-no-contact' });
          setConfigReady(true);
        }
      } catch (error) {
        if (active) {
          setMessageType('error');
          setMessage(error.message);
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => { active = false; };
  }, [headers, isAdmin, reload]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const updateKeyword = (keyword, key, value) => {
    setConfig(current => ({
      ...current,
      keywords: {
        ...current.keywords,
        [keyword]: {
          modelKey: current.defaults.modelKey,
          promptId: '',
          minScore: current.defaults.minScore,
          summaryVersion: current.defaults.summaryVersion,
          ...(current.keywords?.[keyword] || {}),
          [key]: value,
        },
      },
    }));
  };

  const toggleKeywordEnabled = (keyword) => {
    setConfig(current => {
      const currentItem = current.keywords?.[keyword] || {};
      return {
        ...current,
        keywords: {
          ...current.keywords,
          [keyword]: {
            modelKey: currentItem.modelKey || current.defaults.modelKey,
            promptId: currentItem.promptId || '',
            minScore: currentItem.minScore === '' || currentItem.minScore === undefined ? current.defaults.minScore : currentItem.minScore,
            summaryVersion: currentItem.summaryVersion || current.defaults.summaryVersion,
            enabled: !currentItem.enabled,
          },
        },
      };
    });
  };

  const toggleEditionEnabled = (id) => {
    setConfig(current => ({
      ...current,
      editions: (current.editions || []).map(item => (
        item.id === id ? { ...item, enabled: !item.enabled } : item
      )),
    }));
  };

  const removeEdition = (id) => {
    setConfig(current => ({
      ...current,
      editions: (current.editions || []).filter(item => item.id !== id),
    }));
  };

  const handleAddEdition = () => {
    const username = newEdition.username.trim();
    const keyword = newEdition.keyword.trim();
    if (!selectedEditionUser || !editionKeywordOptions.includes(keyword)) {
      setMessageType('error');
      setMessage('请选择用户和关键词后再添加专属版');
      return;
    }
    const id = `${username}:${keyword}`;
    if ((config.editions || []).some(item => item.id === id)) {
      setMessageType('error');
      setMessage(`用户 ${username} 的「${keyword}」专属版已存在`);
      return;
    }
    setMessage('');
    setConfig(current => ({
      ...current,
      editions: [
        ...(current.editions || []),
        { id, username, userId: selectedEditionUser.userId, keyword, layout: newEdition.layout || 'large-no-contact', enabled: true },
      ],
    }));
    setNewEdition(current => ({ ...current, username: '', keyword: '' }));
  };

  const selectedEditionUser = useMemo(
    () => availableUsers.find(item => item.username === newEdition.username) || null,
    [availableUsers, newEdition.username]
  );

  const editionKeywordOptions = selectedEditionUser?.keywords?.filter(kw => configurableKeywords.includes(kw)) || [];

  const handleSave = async () => {
    if (!configReady || saving || loading) return;
    setSaving(true);
    setMessage('');
    try {
      const result = await saveAutoReportConfig({
        ...config,
        enabled: Object.values(config.keywords).some(item => item?.enabled),
      }, headers);
      if (!result.config?.revision) throw new Error('保存响应不完整，请刷新后核对配置');
      setConfig(result.config);
      setMessageType('success');
      setMessage('自动周报配置已保存');
    } catch (error) {
      if (error.status === 409) setConfigReady(false);
      setMessageType('error');
      setMessage(error.message);
    } finally {
      setSaving(false);
    }
  };

  const handleDownload = async (record) => {
    setMessage('');
    try {
      const response = await fetch(buildAutoReportDownloadUrl(record.id), {
        headers,
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const filename = record.pdf_filename || `自动周报_${record.keyword}_${formatDate(record.week_end)}.pdf`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setMessageType('error');
      setMessage(error.message);
    }
  };

  return (
    <div className="auto-report-config kd-page">
      <div className="kd-page-header">
        <div>
          <h1 className="kd-page-title">自动周报</h1>
          <p className="kd-page-subtitle">
            每周日上午 5:00 自动生成上周日到本周六的新闻周报并保存 PDF。
          </p>
        </div>
        <div className="arc-header-actions">
          {isAdmin && (
            <div className={`arc-status-card ${autoRunEnabled ? 'enabled' : 'disabled'}`}>
              <span>{autoRunEnabled ? '自动运行已启用' : '自动运行未启用'}</span>
              <strong><Clock3 size={15} /> 每周日 05:00</strong>
              <small>{autoRunEnabled ? `已启用 ${enabledKeywordCount} 个关键词` : '启用关键词后生效'}</small>
            </div>
          )}
        </div>
      </div>

      {message && <div className={`arc-message ${messageType === 'error' ? 'error' : 'success'}`}>{message}</div>}

      {isAdmin && (
        <section className="kd-panel arc-admin-panel">
          <div className="kd-panel-header">
            <div>
              <h2>自动运行设置</h2>
              <p>先打开关键词的自动运行开关，再设置 Prompt、最低分和摘要版本；自动周报统一使用 {models.find(model => model.isAutoReportDefault)?.label || 'DeepSeek V4 Pro'}，开启思考。</p>
            </div>
          </div>

          {!loading && !configReady && (
            <button type="button" className="arc-icon-btn" onClick={() => { setMessage(''); setReload(n => n + 1); }}>
              重新加载配置
            </button>
          )}
          <fieldset className="arc-config-fields" disabled={!configReady || loading || saving}>
          <div className="arc-keyword-table-wrap">
            <table className="arc-table arc-config-table">
              <thead>
                <tr>
                  <th>自动运行</th>
                  <th>关键词</th>
                  <th>模型</th>
                  <th>Prompt</th>
                  <th>最低分</th>
                  <th>内容</th>
                </tr>
              </thead>
              <tbody>
                {configurableKeywords.map(keyword => {
                  const item = config.keywords?.[keyword] || {};
                  const enabled = !!item.enabled;
                  const prompts = promptConfig?.[keyword]?.prompts || [];
                  return (
                    <tr key={keyword} className={enabled ? 'arc-row-enabled' : 'arc-row-disabled'}>
                      <td>
                        <label className={`arc-enable-switch ${enabled ? 'enabled' : 'disabled'}`}>
                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={() => toggleKeywordEnabled(keyword)}
                            aria-label={`${enabled ? '停用' : '启用'}${keyword}自动周报`}
                          />
                          <span aria-hidden="true" />
                          <em>{enabled ? '已启用' : '未启用'}</em>
                        </label>
                      </td>
                      <td>
                        <span className={`arc-keyword-name ${enabled ? 'enabled' : 'disabled'}`}>{keyword}</span>
                      </td>
                      <td>
                        <span>{models.find(model => model.key === (item.modelKey || config.defaults.modelKey))?.label || 'DeepSeek V4 Pro'}</span>
                      </td>
                      <td>
                        <select value={item.promptId || ''} onChange={event => updateKeyword(keyword, 'promptId', event.target.value)}>
                          <option value="">默认 Prompt</option>
                          {prompts.map(prompt => <option key={prompt.id} value={prompt.id}>{prompt.name || prompt.id}</option>)}
                        </select>
                      </td>
                      <td>
                        <input type="number" min="0" max="5" step="0.1" value={item.minScore ?? config.defaults.minScore} onChange={event => updateKeyword(keyword, 'minScore', Number(event.target.value))} />
                      </td>
                      <td>
                        <select value={item.summaryVersion || config.defaults.summaryVersion} onChange={event => updateKeyword(keyword, 'summaryVersion', event.target.value)}>
                          <option value="short">短摘要</option>
                          <option value="full">全文</option>
                        </select>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="arc-editions-section">
            <div className="arc-editions-header">
              <h3>用户专属版式</h3>
              <p>用户可下载已授权关键词的标准版和本人的专属版。两版共用正文，不增加模型调用。停用后不再生成新的专属版，已有记录仍可下载。</p>
            </div>

            {(config.editions || []).length > 0 && (
              <div className="arc-editions-table-wrap">
                <table className="arc-table arc-editions-table">
                  <thead>
                    <tr>
                      <th>启用</th>
                      <th>用户</th>
                      <th>关键词</th>
                      <th>版式</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(config.editions || []).map(edition => (
                      <tr key={edition.id} className={edition.enabled ? 'arc-row-enabled' : 'arc-row-disabled'}>
                        <td>
                          <label className={`arc-enable-switch ${edition.enabled ? 'enabled' : 'disabled'}`}>
                            <input
                              type="checkbox"
                              checked={Boolean(edition.enabled)}
                              onChange={() => toggleEditionEnabled(edition.id)}
                              aria-label={`${edition.enabled ? '停用' : '启用'}${edition.username}的${edition.keyword}专属版`}
                            />
                            <span aria-hidden="true" />
                            <em>{edition.enabled ? '已启用' : '未启用'}</em>
                          </label>
                        </td>
                        <td>{edition.username}</td>
                        <td>{edition.keyword}</td>
                        <td>{editionLayoutText(edition.layout)}</td>
                        <td>
                          <button
                            type="button"
                            className="arc-delete-btn"
                            onClick={() => removeEdition(edition.id)}
                          >
                            <Trash2 size={14} />
                            删除
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="arc-edition-add-row">
              <select
                aria-label="专属版用户"
                value={newEdition.username}
                onChange={event => {
                  const nextUser = event.target.value;
                  const matched = availableUsers.find(u => u.username === nextUser);
                  const options = matched?.keywords?.filter(kw => configurableKeywords.includes(kw)) || [];
                  const autoKeyword = options.length === 1 ? options[0] : '';
                  setNewEdition(current => ({ ...current, username: nextUser, keyword: autoKeyword }));
                }}
              >
                <option value="">选择用户</option>
                {availableUsers.map(u => (
                  <option key={u.username} value={u.username}>
                    {u.displayName && u.displayName !== u.username ? `${u.username} (${u.displayName})` : u.username}
                  </option>
                ))}
              </select>
              <select
                aria-label="专属版关键词"
                value={newEdition.keyword}
                onChange={event => setNewEdition(current => ({ ...current, keyword: event.target.value }))}
              >
                <option value="">选择关键词</option>
                {editionKeywordOptions.map(kw => <option key={kw} value={kw}>{kw}</option>)}
              </select>
              <select
                aria-label="专属版版式"
                value={newEdition.layout}
                onChange={event => setNewEdition(current => ({ ...current, layout: event.target.value }))}
              >
                {EDITION_LAYOUT_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
              <button type="button" className="arc-icon-btn" onClick={handleAddEdition} disabled={!editionKeywordOptions.includes(newEdition.keyword)}>
                <Plus size={15} />
                添加专属版
              </button>
            </div>
          </div>

            {selectedEditionUser && !editionKeywordOptions.length && <p>该用户没有可配置的关键词。</p>}
            {config.editions.some(item => item.enabled && !config.keywords[item.keyword]?.enabled) &&
              <p>部分专属版对应的关键词未开启自动运行，开启后才会生成新报告。</p>}
          </fieldset>
          <div className="arc-actions">
            <button type="button" className="arc-primary-btn" onClick={handleSave} disabled={saving || loading || !configReady}>
              <Save size={16} />
              {saving ? '保存中' : '保存配置'}
            </button>
            <span className="arc-status">启用至少一个关键词并保存后，系统会在每周日 05:00 自动运行。</span>
          </div>
        </section>
      )}

      <section className="kd-panel">
        <div className="kd-panel-header arc-history-header">
          <div>
            <h2>下载日志</h2>
            <p>只显示当前用户有关键词权限的自动周报，可检查运行参数和 PDF。</p>
          </div>
          <div className="arc-history-controls">
            <select value={keywordFilter} onChange={event => setKeywordFilter(event.target.value)}>
              <option value="">全部关键词</option>
              {visibleKeywords.map(keyword => <option key={keyword} value={keyword}>{keyword}</option>)}
            </select>
            <button type="button" className="arc-icon-btn" onClick={loadHistory} disabled={historyLoading}>
              <RefreshCw size={16} />
              刷新日志
            </button>
          </div>
        </div>

        <div className="arc-keyword-table-wrap">
          <table className="arc-table">
            <thead>
              <tr>
                <th>关键词</th>
                <th>周期</th>
                <th>状态</th>
                <th>参数</th>
                <th>新闻数</th>
                <th>字数</th>
                <th>模型</th>
                <th>PDF</th>
                <th>运行时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {sortedHistory.length === 0 && (
                <tr>
                  <td colSpan="10" className="arc-empty">{historyLoading ? '加载中...' : '暂无自动周报记录'}</td>
                </tr>
              )}
              {sortedHistory.map(record => (
                <React.Fragment key={record.id}>
                  <tr>
                    <td>
                      <span className="arc-history-keyword">
                        {record.keyword}
                        {record.edition_username ? (
                          <span className="arc-edition-badge">
                            {isAdmin ? `${record.edition_username} 专属版` : '专属版'}
                          </span>
                        ) : (
                          <span className="arc-edition-badge arc-standard-badge">标准版</span>
                        )}
                      </span>
                    </td>
                    <td>{formatDate(record.week_start)} - {formatDate(record.week_end)}</td>
                    <td>{statusText(record.status)}</td>
                    <td>
                      <button
                        type="button"
                        className="arc-link-btn"
                        onClick={() => setExpandedLogId(expandedLogId === record.id ? null : record.id)}
                      >
                        {Number(record.min_score) ? `${record.min_score}分以上` : '查看参数'}
                      </button>
                    </td>
                    <td>{record.news_count || 0}</td>
                    <td>{formatNumber(record.source_word_count)}</td>
                    <td>{record.model_used || '-'}</td>
                    <td>{record.status === 'error' && record.pdf_status === 'skipped' ? statusText('blocked') : statusText(record.pdf_status)}</td>
                    <td>{formatDateTime(record.run_at)}</td>
                    <td>
                      <button
                        type="button"
                        className="arc-download-btn"
                        disabled={record.pdf_status !== 'success'}
                        onClick={() => handleDownload(record)}
                      >
                        <Download size={15} />
                        下载
                      </button>
                    </td>
                  </tr>
                  {expandedLogId === record.id && (
                    <tr className="arc-log-detail-row">
                      <td colSpan="10">
                        <div className="arc-log-detail">
                          <span><strong>触发方式</strong>{record.trigger_type || '-'}</span>
                          <span><strong>模型 Key</strong>{record.model_key || '-'}</span>
                          <span><strong>Prompt</strong>{record.prompt_name || record.prompt_id || '默认 Prompt'}</span>
                          <span><strong>最低分</strong>{record.min_score ?? '-'}</span>
                          <span><strong>摘要版本</strong>{summaryVersionText(record.summary_version)}</span>
                          <span><strong>入选新闻</strong>{formatNumber(record.news_count)} 条</span>
                          {record.total_news_count != null && <span><strong>期间全部新闻</strong>{formatNumber(record.total_news_count)} 条</span>}
                          <span><strong>素材字数</strong>{formatNumber(record.source_word_count)} 字</span>
                          <span><strong>Prompt字符</strong>{formatNumber(record.prompt_char_count)}</span>
                          <span><strong>耗时</strong>{formatNumber(record.duration_ms)} ms</span>
                          <span><strong>PDF文件</strong>{record.pdf_filename || '-'}</span>
                          {record.edition_username && (
                            <>
                              <span><strong>专属用户</strong>{record.edition_username}</span>
                              <span><strong>版式</strong>{editionLayoutText(record.edition_layout)}</span>
                            </>
                          )}
                          {(record.error_message || record.pdf_error_message) && (
                            <span className="arc-log-error"><strong>{record.status === 'skipped' ? '说明' : '错误'}</strong>{record.error_message || record.pdf_error_message}</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
