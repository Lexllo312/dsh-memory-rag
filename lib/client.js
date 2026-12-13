// memory-rag 浏览器客户端：设置 →「记忆检索」页。
//
// 手写 harness ModuleLoader 格式（无需打包器），与 oss-prompt-optimizer 同构：
//   window.__ModuleLoader__.load({ id, factory: (require) => module.exports })
// 页面通过 slots.inject('settings.section') 挂进设置侧边栏。
//
// 数据通道：
//   - 读：POST /memory-rag/api/status（配置快照 + key 状态 + 库状态）
//   - 写配置：POST /memory-rag/api/settings.update（走宿主 settings.replace 真落盘）
//   - 写 key：POST /memory-rag/api/key.write（只进不出，永不回显）
//   - 动作：/test、/rebuild、/search
//
// 关键约束：不要用 ctx.settingsScope / configForms 直接改非 volatile 字段——那是 0.1.x 的
// 名字，0.2.0 已换成 configForms 且只覆盖 volatile。这里统一走自有 route，服务端用
// settings.replace 整节提交，行为与页面显示一致。
window.__ModuleLoader__.load({
  id: 'dsh-memory-rag',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var React = require('react')

    var name = 'memory-rag-client'
    var inject = []
    var API = '/memory-rag/api/'
    // 页面能改的字段必须与 host 的 settings.update 白名单一致。
    // 注意不要直接把 status.config 整体回写：其中可能混入只读字段（历史版本含 apiKeyEnv）。
    var EDITABLE_CONFIG_KEYS = [
      'enabled',
      'embedProvider',
      'rerankProvider',
      'localBaseUrl',
      'localEmbedModel',
      'localRerankModel',
      'localEmbedPath',
      'localRerankPath',
      'localDevice',
      'localAutoStart',
      'baseUrl',
      'embedModel',
      'rerankModel',
      'dims',
      'recallK',
      'injectK',
      'minScore',
    ]

    // ---------------- i18n ----------------
    var zh = {
      nav: '记忆检索',
      sub: 'dsh-memory-rag · 混合检索、版本与本地模型',
      'sec.api': 'API 接入',
      'sec.params': '检索参数',
      'sec.status': '运行状态',
      'sec.search': '检索预览',
      'f.embedSource': 'Embedding 来源',
      'f.rerankSource': 'Rerank 来源',
      'opt.api': '云端 API',
      'opt.local': '本地服务',
      'f.localBaseUrl': '本地服务地址',
      'f.localEmbed': '本地 Embedding 模型',
      'f.localRerank': '本地 Rerank 模型',
      'f.baseUrl': '云端 Base URL',
      'f.apiKey': 'API Key',
      'f.embed': 'Embedding 模型',
      'f.rerank': 'Rerank 模型',
      'f.dims': '向量维度',
      'f.recallK': '召回条数（每路）',
      'f.injectK': '注入条数',
      'f.minScore': '最低相关度',
      'f.includeHistory': '检索时包含历史版本',
      'f.enabled': '启用记忆检索',
      'h.baseUrl': '只填到域名即可（带不带 /compatible-mode/v1 都会自动规整）；embedding 与 rerank 的分支路径由插件拼接',
      'h.local': '指向 local/server.py 或任何兼容 OpenAI embeddings + Jina/TEI rerank 的本地服务；带不带 /v1 都会自动规整',
      'h.localModel': '发给本地服务的模型名，需与本地服务 /v1/models 返回的 id 一致',
      'h.localNoKey': '本地阶段默认不需要 API key；只要有一个阶段走云端，仍需配置 key',
      'h.localDims': '本地 Qwen3-Embedding-0.6B 原生 1024 维，dims 不能超过 1024；换维度需要重建索引',
      'h.localPerf': '本地 CPU 上 rerank 较慢，建议把召回条数调到 3~5；有 CUDA 版 torch 时用 --device cuda 启动服务',
      'f.localEmbedPath': 'Embedding 模型目录',
      'f.localRerankPath': 'Rerank 模型目录',
      'f.localPython': '本地 Python',
      'f.localDevice': '运行设备',
      'f.localAutoStart': '随 DSH 启动',
      'h.localPath': '模型目录的绝对路径；留空则按模型名从缓存加载',
      'h.localPython': '只读：默认用 local/.venv 或 PATH 中的 python；如需覆盖请在 cordis.patch.yml 或 MEMORY_RAG_PYTHON 中配置',
      'st.localPythonAuto': '自动（优先 local/.venv，否则 PATH）',
      'h.localDevice': 'auto 会自动选择 CUDA；也可固定 cpu / cuda',
      'h.localAutoStart': 'DSH 启动时自动拉起本地服务并加载已切到 local 的模型；需要先填模型目录',
      'btn.start': '启动',
      'btn.stop': '断开',
      'st.localRunning': '已运行',
      'st.localStopped': '未启动',
      'st.localDown': '未运行',
      'msg.localStarted': '已启动 {name}',
      'msg.localStopped': '已断开 {name}',
      'msg.localFail': '本地模型操作失败：',
      'msg.localStarting': '启动中…',
      'msg.localStopping': '断开中…',
      'h.model': '换模型或维度会让已有向量失效，需要重建索引',
      'h.modelPick': '换模型或维度会让已有向量失效，需要重建索引；点下拉框选择可用模型',
      'opt.current': '（当前，不在可用列表）',
      'h.key': '保存到宿主凭据库，只进不出，不会回显',
      'h.keyFallback': '当前生效的是兜底凭据，需在环境变量或凭据库管理；可在此保存插件专用 key 覆盖',
      'btn.test': '测试连接',
      'btn.save': '保存',
      'btn.rebuild': '重建索引',
      'btn.reset': '恢复全部默认',
      'btn.clearKey': '清除 key',
      'btn.search': '检索',
      'btn.models': '获取可用模型',
      'msg.modelsLoading': '获取中…',
      'msg.modelsOk': '已获取可用模型：embedding {e} 个 · rerank {r} 个（共 {n} 个模型）',
      'msg.modelsEmpty': '模型目录里没有匹配到向量类模型，请确认账号已开通 embedding / rerank',
      'msg.modelsFail': '获取模型失败：',
      'msg.modelsPartial': '（部分后端失败：{e}）',
      'key.configured': '已配置',
      'key.missing': '未配置',
      'key.source': '来源',
      'key.ref': '引用名',
      'st.chunks': '库内条目',
      'st.active': '有效条目',
      'st.history': '历史版本',
      'st.sourced': '带来源',
      'st.sections': '章节数',
      'st.provider': '接入方式',
      'st.model': '索引模型',
      'st.updated': '上次更新',
      'st.path': '存储位置',
      'st.never': '尚未建立',
      'ph.key': '粘贴 API key（保存后不回显）',
      'ph.search': '输入一句话，看会检索到哪些记忆',
      'msg.saved': '已保存',
      'msg.saveFail': '保存失败：',
      'msg.saving': '保存中…',
      'msg.testing': '测试中…',
      'msg.loading': '加载中…',
      'msg.loadFail': '加载失败：',
      'btn.retry': '重试',
      'msg.rebuildConfirm': '重建索引会用当前模型重算全部条目，过程中旧库保持可用。继续？',
      'msg.clearKeyConfirm': '确定清除已保存的插件专用 API Key？清除后若无兜底环境变量，云端后端将不可用。',
      'msg.resetConfirm': '恢复全部默认配置并立即保存？当前的模型、地址和检索参数都会被重置（已存记忆与 API Key 不会删除）。',
      'msg.emptyStore': '当前记忆库为空：在对话中让助手通过 memory_rag_add 记住重要约定或结论后，这里会显示统计并可直接预览检索。',
      'msg.changeModel': '改模型或维度将清空现有向量。保存后请点「重建索引」。',
      'msg.unsaved': '有未保存的修改：测试连接、重建索引、获取可用模型与本地启动使用已保存的配置，请先点「保存」。',
      'msg.noHits': '没有匹配条目',
      'msg.stale': '向量已过期：当前模型/维度与库内向量不一致，检索已暂停。点「重建索引」即可恢复（原文都还在，不会丢）。',
      'st.stale': '向量状态',
      'st.staleYes': '过期，需重建',
      'st.staleNo': '正常',
      'unit.entries': ' 条',
      'unit.chars': ' 字符',
    }
    var en = {
      nav: 'Memory RAG',
      sub: 'dsh-memory-rag · hybrid retrieval, versions & local models',
      'sec.api': 'API',
      'sec.params': 'Retrieval',
      'sec.status': 'Status',
      'sec.search': 'Search preview',
      'f.embedSource': 'Embedding source',
      'f.rerankSource': 'Rerank source',
      'opt.api': 'Cloud API',
      'opt.local': 'Local service',
      'f.localBaseUrl': 'Local service URL',
      'f.localEmbed': 'Local embedding model',
      'f.localRerank': 'Local rerank model',
      'f.baseUrl': 'Cloud base URL',
      'f.apiKey': 'API key',
      'f.embed': 'Embedding model',
      'f.rerank': 'Rerank model',
      'f.dims': 'Dimensions',
      'f.recallK': 'Recall (per channel)',
      'f.injectK': 'Inject',
      'f.minScore': 'Min score',
      'f.includeHistory': 'Include superseded versions',
      'f.enabled': 'Enable memory retrieval',
      'h.baseUrl': 'Host only — trailing slashes and /compatible-mode/v1 are normalized automatically',
      'h.local': 'Points at local/server.py or any local service exposing OpenAI embeddings + Jina/TEI rerank; /v1 is optional',
      'h.localModel': 'Model name sent to the local service; must match an id from its /v1/models',
      'h.localNoKey': 'Local stages need no API key; a cloud stage still requires one',
      'h.localDims': 'Local Qwen3-Embedding-0.6B is natively 1024-d; dims cannot exceed 1024 — rebuild after changing it',
      'h.localPerf': 'Rerank is slow on CPU — lower recall to 3~5; start the service with --device cuda if you have CUDA torch',
      'f.localEmbedPath': 'Embedding model directory',
      'f.localRerankPath': 'Rerank model directory',
      'f.localPython': 'Local Python',
      'f.localDevice': 'Device',
      'f.localAutoStart': 'Start with DSH',
      'h.localPath': 'Absolute model directory; leave empty to load by model id from cache',
      'h.localPython': 'Read-only: defaults to local/.venv then PATH; override via cordis.patch.yml or MEMORY_RAG_PYTHON',
      'st.localPythonAuto': 'auto (local/.venv, then PATH)',
      'h.localDevice': 'auto picks CUDA; can be fixed to cpu / cuda',
      'h.localAutoStart': 'Start the local service and load models set to local when DSH starts; model directories are required',
      'btn.start': 'Start',
      'btn.stop': 'Disconnect',
      'st.localRunning': 'running',
      'st.localStopped': 'not loaded',
      'st.localDown': 'not running',
      'msg.localStarted': 'Started {name}',
      'msg.localStopped': 'Disconnected {name}',
      'msg.localFail': 'Local model action failed: ',
      'msg.localStarting': 'Starting…',
      'msg.localStopping': 'Disconnecting…',
      'h.model': 'Changing model or dimensions invalidates vectors — rebuild afterwards',
      'h.modelPick': 'Changing model or dimensions invalidates vectors — rebuild afterwards; pick from the dropdown',
      'opt.current': '(current, not in available list)',
      'h.key': 'Stored in the host credential store; never echoed back',
      'h.keyFallback': 'Using fallback credential (manage via env/credential store); save a dedicated key here to override',
      'btn.test': 'Test connection',
      'btn.save': 'Save',
      'btn.rebuild': 'Rebuild index',
      'btn.reset': 'Reset all',
      'btn.clearKey': 'Clear key',
      'btn.search': 'Search',
      'btn.models': 'Fetch available models',
      'msg.modelsLoading': 'Fetching…',
      'msg.modelsOk': 'Models fetched: {e} embedding · {r} rerank (of {n} total)',
      'msg.modelsEmpty': 'No embedding/rerank models found — check that your account has them enabled',
      'msg.modelsFail': 'Failed to fetch models: ',
      'msg.modelsPartial': ' (some sources failed: {e})',
      'key.configured': 'configured',
      'key.missing': 'not configured',
      'key.source': 'source',
      'key.ref': 'reference',
      'st.chunks': 'Entries',
      'st.active': 'Active',
      'st.history': 'History',
      'st.sourced': 'With source',
      'st.sections': 'Sections',
      'st.provider': 'Source',
      'st.model': 'Index model',
      'st.updated': 'Updated',
      'st.path': 'Store path',
      'st.never': 'not built yet',
      'ph.key': 'Paste API key (never echoed after save)',
      'ph.search': 'Ask something to see which memories match',
      'msg.saved': 'Saved',
      'msg.saveFail': 'Save failed: ',
      'msg.loading': 'Loading…',
      'msg.loadFail': 'Failed to load: ',
      'msg.saving': 'Saving…',
      'msg.testing': 'Testing…',
      'btn.retry': 'Retry',
      'msg.rebuildConfirm': 'Rebuild recomputes every entry with the current model. The old store stays usable meanwhile. Continue?',
      'msg.clearKeyConfirm': 'Clear the stored dedicated API key? Cloud backends will stop working unless a fallback env var is configured.',
      'msg.resetConfirm': 'Reset all settings to defaults and save immediately? Current models, URLs, and retrieval params will be overwritten (stored memories and API key are kept).',
      'msg.emptyStore': 'The memory store is empty. Ask the assistant to save durable facts or conventions via memory_rag_add, then preview retrieval here.',
      'msg.changeModel': 'Changing model or dimensions clears existing vectors. Rebuild after saving.',
      'msg.unsaved': 'Unsaved changes: test, rebuild, model fetch, and local start use the saved config — click Save first.',
      'msg.noHits': 'No matches',
      'msg.stale': 'Vectors are stale: the current model/dimensions no longer match the stored vectors, so retrieval is paused. Click "Rebuild index" to recover — no text is lost.',
      'st.stale': 'Vector state',
      'st.staleYes': 'stale — rebuild needed',
      'st.staleNo': 'healthy',
      'unit.entries': ' entries',
      'unit.chars': ' chars',
    }
    var dict = { zh: zh, en: en }
    var lang = 'zh'
    var langListeners = []
    // DSH v0.2.2+ 内置语言已扩展到 zh/en/ja/es/fr/de/ru/pt（以及区域标签）。
    // 中文变体走 zh，其余非中文语言统一回退到 en，与宿主语言回退链一致。
    function resolveUiLang(active) {
      if (typeof active !== 'string') return null
      var norm = active.trim().toLowerCase()
      if (!norm) return null
      if (norm === 'zh' || norm.indexOf('zh-') === 0 || norm.indexOf('zh_') === 0) return 'zh'
      return 'en'
    }
    function notifyLang() {
      for (var i = 0; i < langListeners.length; i++) {
        try {
          langListeners[i]()
        } catch (error) {
          // 忽略单个监听器错误
        }
      }
    }
    function t(key) {
      var table = dict[lang] || zh
      return table[key] !== undefined ? table[key] : key
    }
    // 带占位符的字典项：{e} / {r} / {n} 这类槽位由调用方填值。
    function tf(key, vars) {
      return t(key).replace(/\{(\w+)\}/g, function (whole, name) {
        return vars && vars[name] !== undefined ? String(vars[name]) : whole
      })
    }

    // ---------------- styles ----------------
    // 样式表每次渲染都重建：只按 id 判断「已注入」会让插件热更新后的新样式永远
    // 不生效（旧 <style> 还在，函数直接 return），实测表现为改了配色页面没反应。
    var STYLE_REV = '6'
    function ensureStyles() {
      if (typeof document === 'undefined') return
      var existing = document.getElementById('mr-styles')
      if (existing && existing.getAttribute('data-rev') === STYLE_REV) return
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing)
      var style = document.createElement('style')
      style.id = 'mr-styles'
      style.setAttribute('data-rev', STYLE_REV)
      style.textContent = [
        '.mr-page{padding:4px 2px;font-size:13px}',
        '.mr-head{display:flex;align-items:center;gap:10px;margin-bottom:16px}',
        '.mr-title{font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}',
        '.mr-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a929d)}',
        '.mr-card{border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.08));border-radius:10px;padding:14px 16px;margin-bottom:12px}',
        '.mr-card-title{font-size:13px;font-weight:600;margin-bottom:12px;color:var(--dsw-alias-label-primary,inherit)}',
        '.mr-row{display:flex;align-items:flex-start;gap:12px;margin-bottom:10px}',
        '.mr-row:last-child{margin-bottom:0}',
        '.mr-label{flex:0 0 132px;padding-top:6px;color:var(--dsw-alias-label-secondary,#52606c)}',
        '.mr-control{flex:1;min-width:0}',
        '.mr-input{width:100%;box-sizing:border-box;padding:6px 9px;font:inherit;font-size:12px;border-radius:6px;border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit}',
        '.mr-input:focus{outline:2px solid var(--dsw-alias-brand-primary,#008b73);outline-offset:-1px}',
        '.mr-num{width:96px}',
        '.mr-key-input{width:240px;max-width:100%;flex:1;min-width:180px}',
        '.mr-readonly{padding:6px 0;font-size:12px;color:var(--dsw-alias-label-secondary,#52606c);word-break:break-all}',
        // 下拉框：原生 select 在深色主题里默认是浅底黑字，必须显式给底色和字色，
        // 否则和页面主题脱节（白底白字或黑底黑字都出现过）。自定义箭头用内联 SVG 背景，
        // 避免 appearance:none 后完全丢失指示。
        '.mr-select{width:100%;max-width:340px;appearance:none;-webkit-appearance:none;padding-right:28px;cursor:pointer;background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'10\' height=\'6\' viewBox=\'0 0 10 6\'%3E%3Cpath d=\'M1 1l4 4 4-4\' stroke=\'%238a929d\' stroke-width=\'1.5\' fill=\'none\' stroke-linecap=\'round\'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 9px center}',
        '.mr-select option{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115)}',
        '.mr-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a929d);margin-top:5px;line-height:1.5}',
        '.mr-btn{font:inherit;font-size:12px;padding:6px 14px;min-height:32px;border-radius:6px;border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.12));background:transparent;color:inherit;cursor:pointer;transition:background-color .15s ease,color .15s ease,border-color .15s ease}',
        // hover 规则必须排除 primary/danger：`.mr-btn:hover:not(:disabled)` 的优先级是
        // (0,3,0)，高于 `.mr-btn.primary` 的 (0,2,0) —— 通用 hover 会把主按钮的
        // 品牌色背景盖成浅色，而文字仍是前景白，于是白字白底、文字消失（实测症状）。
        '.mr-btn:not(.primary):not(.danger):hover:not(:disabled){background:var(--dsw-alias-button-floating-hover,rgba(127,127,127,.14))}',
        '.mr-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#008b73);outline-offset:1px}',
        '.mr-btn:disabled{opacity:.45;cursor:not-allowed}',
        // 主按钮完全沿用宿主自己的配对：fill 用 button-primary-fill，前景用
        // label-primary-foreground —— 这两者在明暗主题下成对切换，自己写 #fff
        // 会在深色主题里和浅色填充撞成一片。
        '.mr-btn.primary{border-color:var(--dsw-alias-button-primary-fill,#008b73);background:var(--dsw-alias-button-primary-fill,#008b73);color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}',
        '.mr-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#43454a);border-color:var(--dsw-alias-button-primary-hover,#43454a);color:var(--dsw-alias-label-primary-foreground,#fff)}',
        '.mr-btn.danger{border-color:#d7aaaa;color:#a34747}',
        '.mr-btn.danger:hover:not(:disabled){background:rgba(163,71,71,.1);color:#a34747}',
        '.mr-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}',
        '.mr-badge{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:5px;font-size:11px}',
        '.mr-badge.ok{background:#edf9f4;color:#00866d}',
        '.mr-badge.warn{background:#fdf3e7;color:#a4691a}',
        '.mr-badge.err{background:#fcf0f0;color:#a34747}',
        '.mr-msg{margin-top:10px;font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word}',
        '.mr-msg.ok{color:#00866d}',
        '.mr-msg.err{color:#a34747}',
        // 状态条固定在页面顶部（sticky）：按钮散落在各卡片里，结果若渲染在页面末尾，
        // 点完「测试连接」得往下滚才看得见。sticky 让它始终贴在可视区顶端。
        // 颜色写死（不依赖宿主 token）：成功绿 / 失败红，深浅主题下都要一眼可辨。
        '.mr-toast{position:sticky;top:0;z-index:5;display:block;padding:9px 12px;margin:0 0 12px;border-radius:8px;font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;border-left:3px solid transparent}',
        '.mr-toast.ok{background:#e8f8f1;color:#0a6b52;border:1px solid #a8ddc9;border-left:3px solid #12a37a}',
        '.mr-toast.err{background:#fdeeee;color:#9d2f2f;border:1px solid #f0bcbc;border-left:3px solid #d64545}',
        '.mr-kv{display:grid;grid-template-columns:132px 1fr;gap:6px 12px;font-size:12px}',
        '.mr-kv dt{color:var(--dsw-alias-label-tertiary,#8a929d)}',
        '.mr-kv dd{margin:0;overflow-wrap:anywhere}',
        '.mr-hit{padding:8px 0;border-top:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.06))}',
        '.mr-hit:first-child{border-top:none;padding-top:0}',
        '.mr-hit-head{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a929d);margin-bottom:3px}',
        '.mr-hit-body{line-height:1.6;white-space:pre-wrap;word-break:break-word}',
      ].join('')
      document.head.appendChild(style)
    }

    // ---------------- API ----------------
    function callApi(action, body) {
      return fetch(API + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
        credentials: 'same-origin',
      }).then(function (response) {
        var parsePayload =
          typeof response.text === 'function'
            ? response.text().then(function (raw) {
                if (!raw || raw.trim() === '') {
                  throw new Error('HTTP ' + response.status + '（空响应）')
                }
                try {
                  return JSON.parse(raw)
                } catch (error) {
                  throw new Error('HTTP ' + response.status + '：' + raw.slice(0, 160))
                }
              })
            : response.json()
        return parsePayload.then(function (payload) {
          if (!payload || payload.ok !== true) {
            var err = payload && payload.error ? payload.error : { message: 'HTTP ' + response.status }
            throw new Error(err.message || 'request failed')
          }
          return payload.value
        })
      })
    }

    // ---------------- 页面 ----------------
    function MemoryRagSection() {
      ensureStyles()
      var state = React.useState(null)
      var data = state[0]
      var setData = state[1]
      var draftState = React.useState({})
      var draft = draftState[0]
      var setDraft = draftState[1]
      var keyState = React.useState('')
      var keyInput = keyState[0]
      var setKeyInput = keyState[1]
      var busyState = React.useState({})
      var busy = busyState[0]
      var setBusy = busyState[1]
      var msgState = React.useState(null)
      var msg = msgState[0]
      var setMsg = msgState[1]
      var queryState = React.useState('')
      var query = queryState[0]
      var setQuery = queryState[1]
      var hitsState = React.useState(null)
      var hits = hitsState[0]
      var setHits = hitsState[1]
      var loadErrorState = React.useState('')
      var loadError = loadErrorState[0]
      var setLoadError = loadErrorState[1]
      // 可用模型目录（仅 embedding / rerank 两类，宿主侧已过滤）。null = 还没拉过。
      var modelsState = React.useState(null)
      var models = modelsState[0]
      var setModels = modelsState[1]
      // 本地服务状态：reachable / embed.loaded / rerank.loaded，由宿主轮询 local.status。
      var localState = React.useState(null)
      var local = localState[0]
      var setLocal = localState[1]
      // 检索预览是否把 superseded 版本也纳入；默认 false，与自动注入一致。
      var includeHistoryState = React.useState(false)
      var includeHistory = includeHistoryState[0]
      var setIncludeHistory = includeHistoryState[1]
      // 注意：前 11 个 useState 槽位顺序供离线测试夹具定位，新增 hook 必须放在后面。
      var flashTimerRef = React.useRef(null)
      var langTickState = React.useState(0)
      var setLangTick = langTickState[1]

      function isBusy(key) {
        if (!busy) return false
        if (typeof busy === 'string') return busy === key
        return Boolean(busy[key])
      }
      function setActionBusy(key, active) {
        setBusy(function (current) {
          var next = {}
          if (current && typeof current === 'object') {
            for (var k in current) {
              if (current[k]) next[k] = true
            }
          }
          if (active) next[key] = true
          else delete next[key]
          return next
        })
      }

      React.useEffect(function () {
        var onLang = function () {
          setLangTick(function (n) {
            return n + 1
          })
        }
        langListeners.push(onLang)
        return function () {
          var idx = langListeners.indexOf(onLang)
          if (idx >= 0) langListeners.splice(idx, 1)
          if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
        }
      }, [])

      // keepDraft=true 用于「保存 key / 重建」这类不改配置的动作：只刷新状态，不覆盖
      // 用户刚填但还没保存的本地地址/模型。
      function reload(options) {
        callApi('status')
          .then(function (value) {
            setData(value)
            if (!options || !options.keepDraft) setDraft(value.config)
          })
          .catch(function (error) {
            // 首屏失败必须进 loadError：否则 !data 分支会把页面永远停在「加载中…」，
            // 真实原因（route 400 / 未挂载 / 网络）一个都看不见。
            setLoadError(String(error.message || error))
            setMsg({ kind: 'err', text: String(error.message || error) })
          })
      }

      React.useEffect(reload, [])

      function refreshLocal() {
        return callApi('local.status')
          .then(setLocal)
          .catch(function (error) {
            setLocal({ reachable: false, error: String(error.message || error) })
          })
      }

      var pollLocalNeeded =
        draft.embedProvider === 'local' ||
        draft.rerankProvider === 'local' ||
        Boolean(data && data.config && (data.config.embedProvider === 'local' || data.config.rerankProvider === 'local'))

      // 只在任一阶段使用本地后端时才每 3 秒轮询 local.status，纯云端模式不再空打本地端口。
      React.useEffect(
        function () {
          if (!pollLocalNeeded) return undefined
          var cancelled = false
          var inFlight = false
          function poll() {
            if (cancelled || inFlight) return
            inFlight = true
            callApi('local.status')
              .then(function (value) {
                if (!cancelled) setLocal(value)
              })
              .catch(function (error) {
                if (!cancelled) setLocal({ reachable: false, error: String(error.message || error) })
              })
              .finally(function () {
                inFlight = false
              })
          }
          poll()
          if (typeof setInterval !== 'function') return undefined
          var timer = setInterval(poll, 3000)
          // 浏览器里没有 unref；Node 测试环境里有，避免页面组件测试被定时器挂住进程。
          if (timer && typeof timer.unref === 'function') timer.unref()
          return function () {
            cancelled = true
            clearInterval(timer)
          }
        },
        [pollLocalNeeded],
      )

      // 首屏自动拉一次模型目录：否则用户得先点一次「获取可用模型」才知道有哪些可选，
      // 而标签本身就是「帮你少打字」的，藏在一个按钮后面等于没用上。
      // 静默失败：没配 key / 网络不通时不该在首屏甩一条红字，用户点按钮时才报错。
      React.useEffect(function () {
        callApi('models')
          .then(function (value) {
            setModels({
              embedding: value.embedding || [],
              rerank: value.rerank || [],
              total: value.total || 0,
              byProvider: value.byProvider || null,
            })
          })
          .catch(function () {
            // 保持 models = null：模型字段退回纯输入框，页面照常可用
          })
      }, [])

      // sticky 状态条：默认 6 秒自动收起（成功类），错误与长文本常驻等用户关闭 ——
      // 「连接正常：embedding 397 ms（1024 维）· rerank 161 ms」这类结果一闪就没
      // 等于没显示，用户还得重测一次。
      function flash(kind, text) {
        var body = String(text === undefined || text === null ? '' : text)
        if (flashTimerRef.current) {
          clearTimeout(flashTimerRef.current)
          flashTimerRef.current = null
        }
        setMsg({ kind: kind, text: body })
        var transient = kind === 'ok' && body.length <= 40
        if (!transient || typeof setTimeout !== 'function') return
        flashTimerRef.current = setTimeout(function () {
          flashTimerRef.current = null
          setMsg(function (current) {
            return current && current.text === body ? null : current
          })
        }, 6000)
      }

      function field(key, value) {
        var next = {}
        for (var k in draft) next[k] = draft[k]
        next[key] = value
        setDraft(next)
      }

      function editableSection() {
        var section = {}
        for (var i = 0; i < EDITABLE_CONFIG_KEYS.length; i++) {
          var key = EDITABLE_CONFIG_KEYS[i]
          if (draft[key] !== undefined) section[key] = draft[key]
        }
        return section
      }

      function save() {
        setActionBusy('save', true)
        var before = data && data.config ? data.config : {}
        var spaceChanged =
          (draft.embedProvider || 'api') !== (before.embedProvider || 'api') ||
          draft.dims !== before.dims ||
          (draft.embedProvider === 'local' ? draft.localEmbedModel : draft.embedModel) !==
            (before.embedProvider === 'local' ? before.localEmbedModel : before.embedModel)
        callApi('settings.update', { section: editableSection() })
          .then(function (value) {
            flash('ok', t('msg.saved') + (spaceChanged ? ' ' + t('msg.changeModel') : ''))
            return callApi('status').then(function (fresh) {
              setData(fresh)
              setDraft(fresh.config)
            })
          })
          .catch(function (error) {
            flash('err', t('msg.saveFail') + String(error.message || error))
          })
          .finally(function () {
            setActionBusy('save', false)
          })
      }

      function saveKey() {
        if (keyInput.trim() === '') return
        setActionBusy('key', true)
        callApi('key.write', { value: keyInput })
          .then(function (value) {
            setKeyInput('')
            flash(value.ok ? 'ok' : 'err', value.message)
            reload({ keepDraft: true })
          })
          .catch(function (error) {
            flash('err', String(error.message || error))
          })
          .finally(function () {
            setActionBusy('key', false)
          })
      }

      function clearKey() {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('msg.clearKeyConfirm'))) return
        setActionBusy('key', true)
        callApi('key.clear')
          .then(function (value) {
            flash(value.ok ? 'ok' : 'err', value.message)
            reload({ keepDraft: true })
          })
          .catch(function (error) {
            flash('err', String(error.message || error))
          })
          .finally(function () {
            setActionBusy('key', false)
          })
      }

      function test() {
        setActionBusy('test', true)
        callApi('test')
          .then(function (value) {
            flash(value.ok ? 'ok' : 'err', value.message)
          })
          .catch(function (error) {
            flash('err', String(error.message || error))
          })
          .finally(function () {
            setActionBusy('test', false)
          })
      }

      function localAction(action, target) {
        var name = target === 'embed' ? draft.localEmbedModel : draft.localRerankModel
        var busyKey = 'local:' + target
        setActionBusy(busyKey, true)
        var req =
          action === 'start'
            ? callApi('local.start', { target: target })
            : callApi('local.stop', { target: target })
        req
          .then(function (value) {
            setLocal(value)
            flash('ok', tf(action === 'start' ? 'msg.localStarted' : 'msg.localStopped', { name: name }))
            if (action === 'start' && !models) {
              callApi('models')
                .then(function (catalog) {
                  setModels({
                    embedding: catalog.embedding || [],
                    rerank: catalog.rerank || [],
                    total: catalog.total || 0,
                    byProvider: catalog.byProvider || null,
                  })
                })
                .catch(function () {
                  // 静默忽略
                })
            }
          })
          .catch(function (error) {
            flash('err', t('msg.localFail') + String(error.message || error))
            refreshLocal()
          })
          .finally(function () {
            setActionBusy(busyKey, false)
          })
      }

      function rebuild() {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('msg.rebuildConfirm'))) return
        setActionBusy('rebuild', true)
        callApi('rebuild')
          .then(function (value) {
            flash(value.ok ? 'ok' : 'err', value.message)
            reload({ keepDraft: true })
          })
          .catch(function (error) {
            flash('err', String(error.message || error))
          })
          .finally(function () {
            setActionBusy('rebuild', false)
          })
      }

      function search() {
        if (query.trim() === '') return
        setActionBusy('search', true)
        callApi('search', { query: query, limit: 5, includeSuperseded: includeHistory === true })
          .then(function (value) {
            setHits(value.hits || [])
          })
          .catch(function (error) {
            flash('err', String(error.message || error))
          })
          .finally(function () {
            setActionBusy('search', false)
          })
      }

      // 拉取可用模型（只要 embedding / rerank）。结果不进 draft —— 选模型才写 draft，
      // 免得「获取一下」就顺手改了配置。
      function fetchModels() {
        setActionBusy('models', true)
        callApi('models')
          .then(function (value) {
            var next = {
              embedding: value.embedding || [],
              rerank: value.rerank || [],
              total: value.total || 0,
              byProvider: value.byProvider || null,
            }
            setModels(next)
            if (next.embedding.length === 0 && next.rerank.length === 0) {
              flash('err', t('msg.modelsEmpty'))
              return
            }
            var partial =
              value.errors && value.errors.length
                ? tf('msg.modelsPartial', { e: value.errors.join('；') })
                : ''
            flash(
              'ok',
              tf('msg.modelsOk', { e: next.embedding.length, r: next.rerank.length, n: next.total }) + partial,
            )
          })
          .catch(function (error) {
            flash('err', t('msg.modelsFail') + String(error.message || error))
          })
          .finally(function () {
            setActionBusy('models', false)
          })
      }

      function resetAll() {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('msg.resetConfirm'))) return
        var defaults = {
          enabled: true,
          embedProvider: 'api',
          rerankProvider: 'api',
          localBaseUrl: 'http://127.0.0.1:19191',
          localEmbedModel: 'Qwen/Qwen3-Embedding-0.6B',
          localRerankModel: 'Qwen/Qwen3-Reranker-0.6B',
          localEmbedPath: '',
          localRerankPath: '',
          localDevice: 'auto',
          localAutoStart: true,
          baseUrl: 'https://dashscope.aliyuncs.com',
          embedModel: 'qwen3.7-text-embedding',
          rerankModel: 'qwen3.7-text-rerank',
          dims: 1024,
          recallK: 20,
          injectK: 5,
          minScore: 0.05,
        }
        setActionBusy('save', true)
        callApi('settings.update', { section: defaults })
          .then(function () {
            flash('ok', t('msg.saved'))
            reload()
          })
          .catch(function (error) {
            flash('err', t('msg.saveFail') + String(error.message || error))
          })
          .finally(function () {
            setActionBusy('save', false)
          })
      }

      if (!data) {
        // 首屏失败要显示真实原因，不能一直「加载中…」——那会把 route 400、
        // 插件未挂载、网络错误全糊成一句无信息量的话。
        return React.createElement(
          'div',
          { className: 'mr-page' },
          React.createElement('div', { className: 'mr-title' }, t('nav')),
          loadError
            ? React.createElement(
                'div',
                { className: 'mr-msg err' },
                t('msg.loadFail') + loadError,
                React.createElement(
                  'div',
                  null,
                  React.createElement(
                    'button',
                    {
                      className: 'mr-btn',
                      style: { marginTop: '10px' },
                      onClick: function () {
                        setLoadError('')
                        reload()
                      },
                    },
                    t('btn.retry'),
                  ),
                ),
              )
            : t('msg.loading'),
        )
      }

      var keyInfo = data.key || {}
      var store = data.store || {}
      var savedConfig = data.config || {}
      var savedEmbedProvider = savedConfig.embedProvider === 'local' ? 'local' : 'api'
      var savedRerankProvider = savedConfig.rerankProvider === 'local' ? 'local' : 'api'
      var dirty = false
      try {
        dirty = JSON.stringify(draft) !== JSON.stringify(savedConfig)
      } catch (error) {
        // 序列化失败时按未保存处理，宁可多提示一次
        dirty = true
      }
      var keyBadge = keyInfo.configured
        ? React.createElement(
            'span',
            { className: 'mr-badge ok' },
            '● ' +
              t('key.configured') +
              (keyInfo.source ? ' · ' + keyInfo.source : '') +
              (keyInfo.masked ? ' · ' + keyInfo.masked : ''),
          )
        : React.createElement('span', { className: 'mr-badge warn' }, '○ ' + t('key.missing'))

      function row(label, control, hint) {
        var kids = [React.createElement('div', { className: 'mr-label', key: 'l' }, label)]
        var right = [React.createElement('div', { key: 'c' }, control)]
        if (hint) right.push(React.createElement('div', { className: 'mr-hint', key: 'h' }, hint))
        kids.push(React.createElement('div', { className: 'mr-control', key: 'r' }, right))
        return React.createElement('div', { className: 'mr-row', key: label }, kids)
      }

      // 用 radio 而不是 select：模型下拉框已经有 2 个，来源再用 select 会让
      // check-models 的「2 个下拉框」断言与真实页面语义都变模糊。
      function radioGroup(name, value, options) {
        return React.createElement(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'center', minHeight: '32px' } },
          options.map(function (option) {
            return React.createElement(
              'label',
              { key: option.value, style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
              React.createElement('input', {
                type: 'radio',
                name: name,
                checked: value === option.value,
                onChange: function () {
                  field(name, option.value)
                },
              }),
              option.label,
            )
          }),
        )
      }

      // 来源行右侧：本地模型的状态点 + 启动/断开。云端来源不渲染。
      function localStatusControl(target) {
        var info = local && local[target] ? local[target] : null
        var checking = local === null
        var reachable = local && local.reachable === true
        var loaded = Boolean(info && info.loaded)
        var kind = checking ? 'warn' : !reachable ? 'err' : loaded ? 'ok' : 'warn'
        var label = checking ? t('msg.loading') : !reachable ? t('st.localDown') : loaded ? t('st.localRunning') : t('st.localStopped')
        var action = loaded ? 'stop' : 'start'
        var busyHere = isBusy('local:' + target)
        return React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto' }, title: local && local.error ? local.error : undefined },
          React.createElement('span', { className: 'mr-badge ' + kind }, (kind === 'ok' ? '● ' : '○ ') + label),
          React.createElement(
            'button',
            {
              className: 'mr-btn' + (action === 'stop' ? ' danger' : ''),
              disabled: busyHere,
              onClick: function () {
                localAction(action, target)
              },
            },
            busyHere ? (action === 'stop' ? t('msg.localStopping') : t('msg.localStarting')) : action === 'stop' ? t('btn.stop') : t('btn.start'),
          ),
        )
      }

      function sourceControl(fieldName, value, target) {
        var group = radioGroup(fieldName, value, providerOptions)
        if (value !== 'local') return group
        return React.createElement(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', width: '100%' } },
          group,
          localStatusControl(target),
        )
      }

      function textInput(value, onChange, placeholder, extraClass, extraProps) {
        var props = {
          className: 'mr-input' + (extraClass ? ' ' + extraClass : ''),
          value: value === undefined || value === null ? '' : value,
          placeholder: placeholder || '',
          onChange: function (event) {
            onChange(event.target.value)
          },
        }
        if (extraProps) {
          for (var k in extraProps) props[k] = extraProps[k]
        }
        return React.createElement('input', props)
      }

      function numInput(value, onChange, extraClass) {
        return React.createElement('input', {
          className: 'mr-input mr-num' + (extraClass ? ' ' + extraClass : ''),
          type: 'number',
          value: value === undefined || value === null ? '' : value,
          onChange: function (event) {
            var raw = event.target.value
            onChange(raw === '' ? '' : Number(raw))
          },
        })
      }

      // 模型字段 = 下拉框（选项来自 /models 的向量类结果）。
      //
      // 两种退化情形必须保住，否则会把用户卡死：
      //   ① 模型列表还没拉到 / 拉取失败 → 退回自由输入框，页面照常可用；
      //   ② 当前配置的模型不在列表里（旧模型下线、手填的别名、切了别的供应商）
      //      → 把它作为「当前值」选项保留在第一位，不然一打开就被悄悄改成列表首项，
      //      用户还没点保存，配置就已经在视觉上被换掉了。
      function modelField(kind, fieldName, value, placeholder, provider) {
        // 混合模式下不能把本地模型塞进云端下拉框：按当前阶段的后端取列表。
        var scoped = models && models.byProvider ? models.byProvider[provider || 'api'] : null
        var list = models
          ? models.byProvider
            ? scoped && scoped[kind]
              ? scoped[kind]
              : []
            : models[kind] || []
          : []
        var current = String(value === undefined || value === null ? '' : value)

        if (list.length === 0) {
          return React.createElement(
            'div',
            null,
            textInput(current, function (v) { field(fieldName, v) }, placeholder),
          )
        }

        var known = list.indexOf(current) >= 0
        var options = []
        if (!known && current !== '') {
          // 当前值不在目录里：置顶并标注，避免视觉上「被换掉」
          options.push(
            React.createElement('option', { value: current, key: '__current' }, current + ' ' + t('opt.current')),
          )
        }
        list.forEach(function (id) {
          options.push(React.createElement('option', { value: id, key: id }, id))
        })

        return React.createElement(
          'select',
          {
            className: 'mr-input mr-select mr-model-select',
            value: current,
            onChange: function (event) {
              field(fieldName, event.target.value)
            },
          },
          options,
        )
      }

      var embedProvider = draft.embedProvider === 'local' ? 'local' : 'api'
      var rerankProvider = draft.rerankProvider === 'local' ? 'local' : 'api'
      var usesApi = embedProvider === 'api' || rerankProvider === 'api'
      var usesLocal = embedProvider === 'local' || rerankProvider === 'local'
      var providerOptions = [
        { value: 'api', label: t('opt.api') },
        { value: 'local', label: t('opt.local') },
      ]
      var apiCardChildren = [
        React.createElement('div', { className: 'mr-card-title', key: 'title' }, t('sec.api')),
        row(t('f.embedSource'), sourceControl('embedProvider', embedProvider, 'embed')),
        row(t('f.rerankSource'), sourceControl('rerankProvider', rerankProvider, 'rerank')),
      ]
      if (usesApi) {
        var canClearKey = keyInfo.configured && keyInfo.primaryConfigured !== false
        var keyHint =
          t('h.key') +
          (keyInfo.ref ? ' · ' + t('key.ref') + ': ' + keyInfo.ref : '') +
          (keyInfo.configured && keyInfo.primaryConfigured === false ? ' · ' + t('h.keyFallback') : '') +
          (usesLocal ? ' · ' + t('h.localNoKey') : '')
        apiCardChildren.push(
          row(t('f.baseUrl'), textInput(draft.baseUrl, function (v) { field('baseUrl', v) }, 'https://dashscope.aliyuncs.com'), t('h.baseUrl')),
          row(
            t('f.apiKey'),
            React.createElement(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
              React.createElement('div', { style: { minWidth: '150px' } }, keyBadge),
              textInput(keyInput, setKeyInput, t('ph.key'), 'mr-key-input', { type: 'password', autoComplete: 'off' }),
              React.createElement('button', { className: 'mr-btn', disabled: isBusy('key') || keyInput.trim() === '', onClick: saveKey }, t('btn.save')),
              canClearKey
                ? React.createElement('button', { className: 'mr-btn danger', disabled: isBusy('key'), onClick: clearKey }, t('btn.clearKey'))
                : null,
            ),
            keyHint,
          ),
        )
      }
      if (usesLocal) {
        var readonlyLocalPython =
          data.readonly && typeof data.readonly.localPython === 'string' && data.readonly.localPython.trim() !== ''
            ? data.readonly.localPython
            : t('st.localPythonAuto')
        apiCardChildren.push(
          row(
            t('f.localBaseUrl'),
            textInput(draft.localBaseUrl, function (v) { field('localBaseUrl', v) }, 'http://127.0.0.1:19191'),
            t('h.local'),
          ),
          row(
            t('f.localAutoStart'),
            React.createElement('input', {
              type: 'checkbox',
              checked: draft.localAutoStart !== false,
              onChange: function (event) {
                field('localAutoStart', event.target.checked)
              },
            }),
            t('h.localAutoStart'),
          ),
          row(
            t('f.localDevice'),
            React.createElement(
              'select',
              {
                className: 'mr-input mr-select',
                value: draft.localDevice || 'auto',
                onChange: function (event) {
                  field('localDevice', event.target.value)
                },
              },
              ['auto', 'cpu', 'cuda'].map(function (value) {
                return React.createElement('option', { value: value, key: value }, value)
              }),
            ),
            t('h.localDevice'),
          ),
          row(
            t('f.localPython'),
            React.createElement('div', { className: 'mr-readonly' }, readonlyLocalPython),
            t('h.localPython'),
          ),
        )
      }
      if (embedProvider === 'local') {
        apiCardChildren.push(
          row(
            t('f.localEmbed'),
            modelField('embedding', 'localEmbedModel', draft.localEmbedModel, 'Qwen/Qwen3-Embedding-0.6B', 'local'),
            t('h.localModel'),
          ),
          row(
            t('f.localEmbedPath'),
            textInput(draft.localEmbedPath, function (v) { field('localEmbedPath', v) }, 'D:\\Models\\Qwen3-Embedding-0.6B'),
            t('h.localPath'),
          ),
        )
      } else {
        apiCardChildren.push(
          row(
            t('f.embed'),
            modelField('embedding', 'embedModel', draft.embedModel, 'qwen3.7-text-embedding', 'api'),
            models && models.embedding && models.embedding.length > 0 ? t('h.modelPick') : t('h.model'),
          ),
        )
      }
      if (rerankProvider === 'local') {
        apiCardChildren.push(
          row(
            t('f.localRerank'),
            modelField('rerank', 'localRerankModel', draft.localRerankModel, 'Qwen/Qwen3-Reranker-0.6B', 'local'),
            t('h.localModel'),
          ),
          row(
            t('f.localRerankPath'),
            textInput(draft.localRerankPath, function (v) { field('localRerankPath', v) }, 'D:\\Models\\Qwen3-Reranker-0.6B'),
            t('h.localPath'),
          ),
        )
      } else {
        apiCardChildren.push(
          row(t('f.rerank'), modelField('rerank', 'rerankModel', draft.rerankModel, 'qwen3.7-text-rerank', 'api')),
        )
      }
      apiCardChildren.push(
        React.createElement(
          'div',
          { className: 'mr-actions', key: 'actions' },
          // 保存中要显示文案：只给 disabled 不给文字会变成一个空白框，看起来像坏了。
          React.createElement('button', { className: 'mr-btn primary', disabled: isBusy('save'), onClick: save }, isBusy('save') ? t('msg.saving') : t('btn.save')),
          React.createElement('button', { className: 'mr-btn', disabled: isBusy('test'), onClick: test }, isBusy('test') ? t('msg.testing') : t('btn.test')),
          React.createElement('button', { className: 'mr-btn', disabled: isBusy('models'), onClick: fetchModels }, isBusy('models') ? t('msg.modelsLoading') : t('btn.models')),
          React.createElement('button', { className: 'mr-btn', disabled: isBusy('save'), onClick: resetAll }, t('btn.reset')),
        ),
      )
      if (dirty) {
        apiCardChildren.push(
          React.createElement('div', { className: 'mr-hint', key: 'dirty' }, t('msg.unsaved')),
        )
      }
      var apiCard = React.createElement('div', { className: 'mr-card' }, apiCardChildren)

      var paramCard = React.createElement(
        'div',
        { className: 'mr-card' },
        React.createElement('div', { className: 'mr-card-title' }, t('sec.params')),
        row(
          t('f.dims'),
          React.createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' } },
            numInput(draft.dims, function (v) { field('dims', v) }),
            React.createElement('span', { style: { fontSize: '11px', color: '#8a929d' } }, t('f.recallK') + ' '),
            numInput(draft.recallK, function (v) { field('recallK', v) }),
            React.createElement('span', { style: { fontSize: '11px', color: '#8a929d' } }, t('f.injectK') + ' '),
            numInput(draft.injectK, function (v) { field('injectK', v) }),
          ),
          embedProvider === 'local' ? t('h.localDims') + '。' + t('h.localPerf') : t('h.model'),
        ),
        row(t('f.minScore'), numInput(draft.minScore, function (v) { field('minScore', v) })),
        row(
          t('f.enabled'),
          React.createElement('input', {
            type: 'checkbox',
            checked: draft.enabled !== false,
            onChange: function (event) {
              field('enabled', event.target.checked)
            },
          }),
        ),
      )

      var updated = store.updatedAt ? new Date(store.updatedAt).toLocaleString() : t('st.never')
      // 过期状态必须显眼：否则用户只看到「检索突然不出结果」，会以为是插件坏了。
      var staleBadge = store.stale
        ? React.createElement('span', { className: 'mr-badge err' }, '● ' + t('st.staleYes'))
        : React.createElement('span', { className: 'mr-badge ok' }, '● ' + t('st.staleNo'))
      var statusCard = React.createElement(
        'div',
        { className: 'mr-card' },
        React.createElement('div', { className: 'mr-card-title' }, t('sec.status')),
        store.stale
          ? React.createElement('div', { className: 'mr-toast err', style: { position: 'static', marginBottom: '12px' } }, t('msg.stale'))
          : null,
        !store.stale && Number(store.chunks || 0) === 0
          ? React.createElement('div', { className: 'mr-hint', style: { marginBottom: '12px' } }, t('msg.emptyStore'))
          : null,
        React.createElement(
          'dl',
          { className: 'mr-kv' },
          React.createElement('dt', null, t('st.chunks')),
          React.createElement('dd', null, String(store.chunks || 0) + t('unit.entries')),
          React.createElement('dt', null, t('st.active')),
          React.createElement('dd', null, String(store.active ?? store.chunks ?? 0) + t('unit.entries')),
          React.createElement('dt', null, t('st.history')),
          React.createElement('dd', null, String(store.superseded || 0) + t('unit.entries')),
          React.createElement('dt', null, t('st.sourced')),
          React.createElement('dd', null, String(store.sourced || 0) + t('unit.entries')),
          React.createElement('dt', null, t('st.sections')),
          React.createElement('dd', null, String(store.sections || 0)),
          React.createElement('dt', null, t('st.provider')),
          React.createElement(
            'dd',
            null,
            'Embedding: ' + (savedEmbedProvider === 'local' ? t('opt.local') : t('opt.api')) +
              ' · Rerank: ' + (savedRerankProvider === 'local' ? t('opt.local') : t('opt.api')),
          ),
          React.createElement('dt', null, t('st.model')),
          React.createElement('dd', null, String(store.model || '') + ' · ' + String(store.dims || '') + ' dims'),
          React.createElement('dt', null, t('st.stale')),
          React.createElement('dd', null, staleBadge),
          React.createElement('dt', null, t('st.updated')),
          React.createElement('dd', null, updated),
          React.createElement('dt', null, t('st.path')),
          React.createElement('dd', null, String(store.path || '')),
        ),
        React.createElement(
          'div',
          { className: 'mr-actions' },
          React.createElement('button', { className: 'mr-btn', disabled: isBusy('rebuild'), onClick: rebuild }, isBusy('rebuild') ? '…' : t('btn.rebuild')),
        ),
      )

      var searchCard = React.createElement(
        'div',
        { className: 'mr-card' },
        React.createElement('div', { className: 'mr-card-title' }, t('sec.search')),
        React.createElement(
          'div',
          { style: { display: 'flex', gap: '8px' } },
          textInput(query, setQuery, t('ph.search'), '', {
            onKeyDown: function (event) {
              if (event.key === 'Enter' && !isBusy('search')) search()
            },
          }),
          React.createElement('button', { className: 'mr-btn', disabled: isBusy('search'), onClick: search }, t('btn.search')),
        ),
        React.createElement(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px', fontSize: '12px', cursor: 'pointer' } },
          React.createElement('input', {
            type: 'checkbox',
            checked: includeHistory === true,
            onChange: function (event) {
              setIncludeHistory(event.target.checked)
            },
          }),
          t('f.includeHistory'),
        ),
        hits === null
          ? null
          : hits.length === 0
            ? React.createElement('div', { className: 'mr-hint', style: { marginTop: '10px' } }, t('msg.noHits'))
            : React.createElement(
                'div',
                { style: { marginTop: '12px' } },
                hits.map(function (hit) {
                  var when = hit.eventAt || hit.createdAt
                  var date = when ? new Date(when).toLocaleDateString() : ''
                  var source = hit.sourceSessionId ? 'src:' + String(hit.sourceSessionId).slice(0, 12) : ''
                  var meta = [hit.section, date, source, hit.status === 'superseded' ? 'superseded' : '', (hit.matchedBy || []).join('+')]
                    .filter(Boolean)
                    .join(' · ')
                  return React.createElement(
                    'div',
                    { className: 'mr-hit', key: hit.id },
                    React.createElement(
                      'div',
                      { className: 'mr-hit-head' },
                      meta + ' · ' + Number(hit.score).toFixed(4) + ' · ' + hit.stage,
                    ),
                    React.createElement('div', { className: 'mr-hit-body' }, hit.text),
                  )
                }),
              ),
      )

      // 状态条移到页面顶部并 sticky，点完按钮不用往下滚。
      // 不带关闭按钮：错误与长结果常驻，下一条消息自然覆盖它（flash 的收起策略见上）。
      var message = msg
        ? React.createElement(
            'div',
            { className: 'mr-toast ' + (msg.kind === 'ok' ? 'ok' : 'err'), role: 'status' },
            msg.text,
          )
        : null

      return React.createElement(
        'div',
        { className: 'mr-page' },
        React.createElement(
          'div',
          { className: 'mr-head' },
          React.createElement('div', null,
            React.createElement('div', { className: 'mr-title' }, t('nav')),
            React.createElement('div', { className: 'mr-sub' }, t('sub')),
          ),
        ),
        message,
        apiCard,
        paramCard,
        statusCard,
        searchCard,
      )
    }

    // ---------------- 导航图标（settings.section.icon） ----------------
    // DSH v0.2.2+ 设置侧边栏图标贡献，按与 settings.section 相同的 id 匹配。
    function MemoryRagIcon(props) {
      var size = props && typeof props.size === 'number' ? props.size : 16
      var strokeWidth = props && props.active ? 2 : 1.75
      return React.createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        React.createElement('ellipse', { cx: '11', cy: '6', rx: '7', ry: '2.8' }),
        React.createElement('path', { d: 'M4 6v5.5c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V6' }),
        React.createElement('path', { d: 'M4 11.5V17c0 1.55 3.13 2.8 7 2.8.8 0 1.56-.06 2.27-.17' }),
        React.createElement('circle', { cx: '17.5', cy: '17.5', r: '2.8' }),
        React.createElement('path', { d: 'M19.5 19.5 21.5 21.5' }),
      )
    }

    // ---------------- apply ----------------
    async function apply(ctx) {
      var slots = ctx.get('slots')
      if (slots === undefined) return

      // locale 面是可选服务：它由 dsh-client-locale 异步 provide，本插件的 apply()
      // 可能先跑。所以不在 apply 开始时把结果固定成 null —— 每次用的时候现查，
      // 否则「locale 晚到」会让字典永远注册不上（全页显示原始 key）。
      function localeFace() {
        try {
          var live = ctx.get('locale')
          return live && typeof live.register === 'function' ? live : null
        } catch (error) {
          return null
        }
      }

      var dictsRegistered = false
      function ensureDictionary() {
        if (dictsRegistered) return
        var face = localeFace()
        if (!face) return
        dictsRegistered = true
        try {
          ctx.effect(function () {
            try {
              return face.register('memory-rag-client', dict)
            } catch (error) {
              // 插件热更新时旧 fiber 的注册可能还在，运行时会拒绝重复的
              // namespace+locale（"already has locale"）。旧字典内容等价，继续即可。
              console.warn('[memory-rag] dictionary registration skipped:', error && error.message)
              return undefined
            }
          })
        } catch (error) {
          console.warn('[memory-rag] locale effect failed:', error && error.message)
        }
      }
      ensureDictionary()

      // 语言跟随宿主；同样每次现查，并在支持 subscribe 时监听切换动态重渲染。
      var localeSubscribed = false
      function refreshLang() {
        try {
          var face = localeFace()
          if (!face) return
          var snapshot =
            typeof face.getSnapshot === 'function'
              ? face.getSnapshot()
              : typeof face.getLocale === 'function'
                ? face.getLocale()
                : null
          if (!snapshot) return
          var active = typeof snapshot.active === 'string' ? snapshot.active : ''
          var resolved = resolveUiLang(active)
          if (resolved && resolved !== lang) {
            lang = resolved
            notifyLang()
          }
          if (!localeSubscribed && typeof face.subscribe === 'function') {
            localeSubscribed = true
            try {
              ctx.effect(function () {
                return face.subscribe(function () {
                  refreshLang()
                })
              })
            } catch (error) {
              // 不阻断主流程
            }
          }
        } catch (error) {
          // 读不到就保持当前语言
        }
      }
      refreshLang()

      slots.inject('settings.section', function () {
        ensureDictionary()
        refreshLang()
        return slots.register(
          {
            name: 'settings.section',
            id: 'memory-rag',
            order: 88,
            label: function () {
              return t('nav')
            },
          },
          MemoryRagSection,
        )
      })

      slots.inject('settings.section.icon', function () {
        return slots.register(
          {
            name: 'settings.section.icon',
            id: 'memory-rag',
          },
          MemoryRagIcon,
        )
      })
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})

