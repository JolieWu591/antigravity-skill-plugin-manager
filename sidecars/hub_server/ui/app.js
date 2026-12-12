(() => {
  'use strict';

const urlParams = new URLSearchParams(window.location.search);
const sidecarToken = urlParams.get('token') || '';

const state = {
  inventory: null,
  activeTab: 'external',
  search: '',
  expandedCards: new Set(),
  expandedSubPlugins: new Set(),
  busyKeys: new Set(),
  checkingAll: false,
  addSourceTab: 'github',
  inspectedRepo: null,
  inspectedModelScope: null,
  inspectedRedSkill: null,
  manageRsTargetKey: null,
  bindTargetKey: null,
  bindSkillDir: null,
  activeJobId: null,
  jobTimer: null
};

const els = {
  summaryPill: document.getElementById('summary-pill'),
  summaryMeta: document.getElementById('summary-meta'),
  btnCheckAll: document.getElementById('btn-check-all'),
  btnUpdateAll: document.getElementById('btn-update-all'),
  btnOpenAdd: document.getElementById('btn-open-add'),
  reloadBanner: document.getElementById('reload-banner'),
  btnDismissReload: document.getElementById('btn-dismiss-reload'),
  filterTabs: document.getElementById('filter-tabs'),
  countExternal: document.getElementById('count-external'),
  countSkills: document.getElementById('count-skills'),
  countManaged: document.getElementById('count-managed'),
  countAll: document.getElementById('count-all'),
  searchInput: document.getElementById('search-input'),
  cardsContainer: document.getElementById('cards-container'),
  jobDrawer: document.getElementById('job-drawer'),
  jobBadge: document.getElementById('job-badge'),
  jobTitle: document.getElementById('job-title'),
  jobLogs: document.getElementById('job-logs'),
  btnToggleDrawer: document.getElementById('btn-toggle-drawer'),
  btnCloseDrawer: document.getElementById('btn-close-drawer'),
  addModal: document.getElementById('add-modal'),
  btnCloseAdd: document.getElementById('btn-close-add'),
  btnCancelAdd: document.getElementById('btn-cancel-add'),
  addSourceTabs: document.getElementById('add-source-tabs'),
  addPaneGithub: document.getElementById('add-pane-github'),
  addPaneModelscope: document.getElementById('add-pane-modelscope'),
  addPaneRedskill: document.getElementById('add-pane-redskill'),
  addRepoUrl: document.getElementById('add-repo-url'),
  btnInspectRepo: document.getElementById('btn-inspect-repo'),
  inspectError: document.getElementById('inspect-error'),
  inspectPreview: document.getElementById('inspect-preview'),
  previewTypeBadge: document.getElementById('preview-type-badge'),
  previewRepoName: document.getElementById('preview-repo-name'),
  previewVersion: document.getElementById('preview-version'),
  previewDesc: document.getElementById('preview-desc'),
  previewCollision: document.getElementById('preview-collision'),
  installMode: document.getElementById('install-mode'),
  pluginNameWrap: document.getElementById('plugin-name-wrap'),
  installPluginName: document.getElementById('install-plugin-name'),
  previewSkillCount: document.getElementById('preview-skill-count'),
  btnToggleAllSkills: document.getElementById('btn-toggle-all-skills'),
  previewSkillsList: document.getElementById('preview-skills-list'),
  msInputs: document.getElementById('ms-inputs'),
  btnMsInspect: document.getElementById('btn-ms-inspect'),
  msInspectError: document.getElementById('ms-inspect-error'),
  msInspectPreview: document.getElementById('ms-inspect-preview'),
  msInstallMode: document.getElementById('ms-install-mode'),
  msPluginNameWrap: document.getElementById('ms-plugin-name-wrap'),
  msPluginMetaWrap: document.getElementById('ms-plugin-meta-wrap'),
  msPluginName: document.getElementById('ms-plugin-name'),
  msDisplayName: document.getElementById('ms-display-name'),
  msPluginDesc: document.getElementById('ms-plugin-desc'),
  msCollision: document.getElementById('ms-collision'),
  msPreviewList: document.getElementById('ms-preview-list'),
  rsSearchQuery: document.getElementById('rs-search-query'),
  btnRsSearch: document.getElementById('btn-rs-search'),
  rsSearchResults: document.getElementById('rs-search-results'),
  rsIdentifiers: document.getElementById('rs-identifiers'),
  btnRsInspect: document.getElementById('btn-rs-inspect'),
  rsInspectError: document.getElementById('rs-inspect-error'),
  rsInspectPreview: document.getElementById('rs-inspect-preview'),
  rsInstallMode: document.getElementById('rs-install-mode'),
  rsPluginNameWrap: document.getElementById('rs-plugin-name-wrap'),
  rsPluginMetaWrap: document.getElementById('rs-plugin-meta-wrap'),
  rsPluginName: document.getElementById('rs-plugin-name'),
  rsDisplayName: document.getElementById('rs-display-name'),
  rsPluginDesc: document.getElementById('rs-plugin-desc'),
  rsRiskyWrap: document.getElementById('rs-risky-wrap'),
  rsAllowRisky: document.getElementById('rs-allow-risky'),
  rsCollision: document.getElementById('rs-collision'),
  rsPreviewList: document.getElementById('rs-preview-list'),
  btnConfirmInstall: document.getElementById('btn-confirm-install'),
  manageRsModal: document.getElementById('manage-rs-modal'),
  btnCloseManageRs: document.getElementById('btn-close-manage-rs'),
  btnCancelManageRs: document.getElementById('btn-cancel-manage-rs'),
  manageRsTargetName: document.getElementById('manage-rs-target-name'),
  manageRsCurrentList: document.getElementById('manage-rs-current-list'),
  manageRsSearchQuery: document.getElementById('manage-rs-search-query'),
  btnManageRsSearch: document.getElementById('btn-manage-rs-search'),
  manageRsSearchResults: document.getElementById('manage-rs-search-results'),
  manageRsAddIds: document.getElementById('manage-rs-add-ids'),
  manageRsAllowRisky: document.getElementById('manage-rs-allow-risky'),
  manageRsError: document.getElementById('manage-rs-error'),
  btnConfirmManageRs: document.getElementById('btn-confirm-manage-rs'),
  bindModal: document.getElementById('bind-modal'),
  bindModalTitle: document.getElementById('bind-modal-title'),
  btnCloseBind: document.getElementById('btn-close-bind'),
  btnCancelBind: document.getElementById('btn-cancel-bind'),
  btnUnbindSource: document.getElementById('btn-unbind-source'),
  bindTargetName: document.getElementById('bind-target-name'),
  bindMultiHint: document.getElementById('bind-multi-hint'),
  bindRepoUrl: document.getElementById('bind-repo-url'),
  bindDetectedHint: document.getElementById('bind-detected-hint'),
  bindBranch: document.getElementById('bind-branch'),
  bindSubpath: document.getElementById('bind-subpath'),
  bindError: document.getElementById('bind-error'),
  btnConfirmBind: document.getElementById('btn-confirm-bind')
};

async function apiFetch(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  if (sidecarToken) {
    headers['x-sidecar-token'] = sidecarToken;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const fetchFn = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await fetchFn(path, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(iso) {
  if (!iso) return '尚未检查';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '尚未检查';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderSummary() {
  const inv = state.inventory;
  if (!inv) return;
  const s = inv.summary;

  els.countExternal.textContent = s.externalPluginCount;
  els.countSkills.textContent = s.standaloneSkillCount;
  els.countManaged.textContent = s.communityAndOfficialCount;
  els.countAll.textContent = s.totalCount;

  const autoUpdatable = inv.items.filter(
    (i) => i.status === 'update-available' && i.updateMode === 'auto-update'
  ).length;
  els.btnUpdateAll.disabled = autoUpdatable === 0 || state.checkingAll;
  els.btnCheckAll.disabled = state.checkingAll;
  els.btnCheckAll.textContent = state.checkingAll ? '正在检查...' : '检查全部更新';

  if (s.updatesAvailable > 0) {
    els.summaryPill.className = 'pill pill-warn';
    els.summaryPill.textContent = `已装 ${s.externalTotalCount} 个外部扩展 · 有 ${s.updatesAvailable} 项可更新`;
  } else if (inv.lastCheckAllAt) {
    els.summaryPill.className = 'pill pill-ok';
    els.summaryPill.textContent = `已装 ${s.externalTotalCount} 个外部扩展 · 均是最新`;
  } else {
    els.summaryPill.className = 'pill pill-neutral';
    els.summaryPill.textContent = `已装 ${s.externalTotalCount} 个外部扩展 · 待检查`;
  }

  els.summaryMeta.textContent = `上次检查: ${formatTime(inv.lastCheckAllAt)} · 已追踪上游 ${s.trackableCount} 项 · 全部插件/Skill 共 ${s.totalCount} 项`;
}

function filterItems(items) {
  const q = state.search.trim().toLowerCase();
  return items.filter((item) => {
    if (state.activeTab === 'external' && item.category !== 'external-plugin') return false;
    if (state.activeTab === 'skills' && item.category !== 'standalone-skill') return false;
    if (
      state.activeTab === 'managed' &&
      !['community-installer', 'official', 'self'].includes(item.category)
    ) {
      return false;
    }
    if (!q) return true;
    const hay = [
      item.displayName,
      item.id,
      item.description,
      item.repoUrl || '',
      ...(item.marketplacePlugins || []).flatMap((sp) => [sp.name, sp.description || '']),
      ...(item.skills || []).map((s) => s.name)
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

function getCategoryBadge(item) {
  if (item.category === 'external-plugin') {
    if (item.sourceType === 'redskill') {
      return '<span class="pill pill-info">外部插件 · RedSkill</span>';
    }
    if (item.sourceType === 'modelscope') {
      return '<span class="pill pill-info">外部插件 · 魔搭</span>';
    }
    if (item.sourceType === 'multi-source') {
      return '<span class="pill pill-info">外部插件 · 混合源</span>';
    }
    return item.adapter === 'claude-plugin' || item.adapter === 'claude-marketplace'
      ? '<span class="pill pill-info">外部插件 · Claude转换</span>'
      : '<span class="pill pill-info">外部插件</span>';
  }
  if (item.category === 'standalone-skill') {
    if (item.sourceType === 'redskill') {
      return '<span class="pill pill-info">独立 Skill · RedSkill</span>';
    }
    if (item.sourceType === 'modelscope') {
      return '<span class="pill pill-info">独立 Skill · 魔搭</span>';
    }
    return '<span class="pill pill-info">独立 Skill</span>';
  }
  if (item.category === 'community-installer') return '<span class="pill pill-neutral">社区特殊插件</span>';
  if (item.category === 'official') return '<span class="pill pill-neutral">官方商店</span>';
  return '<span class="pill pill-neutral">扩展中心自身</span>';
}

function hasTrackedUpstream(item) {
  return Boolean(
    item.repoUrl ||
      (item.sourceType === 'redskill' && item.redskillSkills && Object.keys(item.redskillSkills).length > 0) ||
      (item.skillSources && Object.keys(item.skillSources).length > 0)
  );
}

function getStatusBadge(item) {
  if (item.category === 'official') return '<span class="pill pill-neutral">官方自动托管</span>';
  if (item.category === 'self') return '<span class="pill pill-ok">运行中</span>';
  if (!hasTrackedUpstream(item)) return '<span class="pill pill-neutral">未绑定上游</span>';
  if (item.status === 'update-available') return '<span class="pill pill-warn">发现新版本</span>';
  if (item.status === 'up-to-date') return '<span class="pill pill-ok">已是最新</span>';
  if (item.status === 'error') {
    return `<span class="pill pill-err" title="${escapeHtml(item.lastError || '')}">检查失败</span>`;
  }
  return '<span class="pill pill-neutral">待检查</span>';
}

function renderCardActions(item) {
  const busy = state.busyKeys.has(item.key);
  const parts = [];
  const tracked = hasTrackedUpstream(item);

  if (item.category === 'official' || item.category === 'self') {
    return '';
  }

  if (tracked) {
    parts.push(
      `<button class="btn btn-sm" data-action="check" data-key="${escapeHtml(item.key)}" ${busy ? 'disabled' : ''}>${busy ? '处理中...' : '查更新'}</button>`
    );
  }

  if (item.updateMode === 'auto-update' && tracked) {
    if (item.status === 'update-available') {
      parts.push(
        `<button class="btn btn-sm btn-primary" data-action="update" data-key="${escapeHtml(item.key)}" ${busy ? 'disabled' : ''}>立即更新</button>`
      );
    } else {
      parts.push(
        `<button class="btn btn-sm" data-action="update" data-key="${escapeHtml(item.key)}" ${busy ? 'disabled' : ''}>重新同步</button>`
      );
    }
    if (item.sourceType === 'redskill' && item.kind === 'plugin') {
      parts.push(
        `<button class="btn btn-sm" data-action="manage-redskill" data-key="${escapeHtml(item.key)}" ${busy ? 'disabled' : ''}>管理 Skill</button>`
      );
    }
  } else if (item.updateMode === 'release-only' && item.repoUrl) {
    const releaseHref = item.latestUrl || `${item.repoUrl}/releases`;
    parts.push(
      `<a class="btn btn-sm" href="${escapeHtml(releaseHref)}" target="_blank" rel="noreferrer">查看 Release ↗</a>`
    );
  } else if (!tracked) {
    parts.push(
      `<button class="btn btn-sm btn-accent" data-action="bind" data-key="${escapeHtml(item.key)}">绑定上游源</button>`
    );
  }

  return parts.join('');
}

function renderCards() {
  const inv = state.inventory;
  if (!inv) return;
  const visible = filterItems(inv.items);
  if (visible.length === 0) {
    els.cardsContainer.innerHTML = `<div class="empty-state">当前分类下暂无匹配的扩展或 Skill。</div>`;
    return;
  }

  els.cardsContainer.innerHTML = visible
    .map((item) => {
      const expanded = state.expandedCards.has(item.key);
      const curVer = item.installedVersion
        ? item.installedVersion.endsWith('skills')
          ? item.installedVersion
          : `v${item.installedVersion}`
        : '';
      const curSha = item.installedSha ? `@${item.installedSha}` : '';
      const curText = [curVer, curSha].filter(Boolean).join(' ') || '未知版本';

      const latestVer = item.latestVersion
        ? item.latestVersion.endsWith('skills')
          ? item.latestVersion
          : `v${item.latestVersion}`
        : '';
      const latestSha = item.latestSha ? `@${item.latestSha}` : '';
      const latestText = [latestVer, latestSha].filter(Boolean).join(' ') || '尚未检测';
      const tracked = hasTrackedUpstream(item);

      const allowPerSkillBind =
        item.kind === 'plugin' &&
        item.category === 'external-plugin' &&
        item.sourceType !== 'redskill' &&
        item.adapter !== 'claude-marketplace' &&
        item.adapter !== 'claude-plugin' &&
        (item.sourceType === 'multi-source' || !tracked);

      const renderSkillChip = (s) => {
        const ms = s.skillSource || item.skillSources?.[s.dirName] || item.skillSources?.[s.name] || null;
        let verPill = '';
        if (ms) {
          const curTag = [ms.installedVersion ? `v${ms.installedVersion}` : '', ms.installedSha ? `@${ms.installedSha}` : '']
            .filter(Boolean)
            .join(' ');
          const latTag = [ms.latestVersion ? `v${ms.latestVersion}` : '', ms.latestSha ? `@${ms.latestSha}` : '']
            .filter(Boolean)
            .join(' ');
          const hasUpd = ms.status === 'update-available' && latTag;
          const txt = hasUpd ? `${curTag || '?'} → ${latTag}` : curTag || latTag || '已绑定';
          verPill = `<span class="skill-ver-pill ${hasUpd ? 'is-outdated' : ''}" title="${escapeHtml(
            ms.lastError || ''
          )}">${escapeHtml(txt)}</span>`;
        } else if (s.installedVersion || s.latestVersion || s.version) {
          const hasUpd = s.updateStatus === 'update-available' && s.latestVersion;
          const txt = hasUpd
            ? `v${s.installedVersion || '?'} → v${s.latestVersion}`
            : `v${s.installedVersion || s.latestVersion || s.version}`;
          verPill = `<span class="skill-ver-pill ${hasUpd ? 'is-outdated' : ''}">${escapeHtml(txt)}</span>`;
        }

        let srcPill = '';
        let skillActions = '';
        if (allowPerSkillBind) {
          const dirKey = s.dirName || s.name;
          if (ms?.repoUrl) {
            const isMs = ms.sourceType === 'modelscope' || String(ms.repoUrl).includes('modelscope.cn');
            srcPill = `<a class="skill-src-pill ${isMs ? 'src-ms' : 'src-gh'}" href="${escapeHtml(
              ms.repoUrl
            )}" target="_blank" rel="noreferrer">${isMs ? '魔搭' : 'GitHub'} ↗</a>`;
          } else {
            srcPill = '<span class="skill-src-pill src-none">未绑定</span>';
          }
          const actBtns = [
            `<button type="button" class="btn-link btn-xs" data-action="bind-skill" data-key="${escapeHtml(
              item.key
            )}" data-skill-dir="${escapeHtml(dirKey)}">${ms ? '换源' : '绑定源'}</button>`
          ];
          if (ms?.repoUrl) {
            actBtns.push(
              `<button type="button" class="btn-link btn-xs" data-action="check-skill" data-key="${escapeHtml(
                item.key
              )}" data-skill-dir="${escapeHtml(dirKey)}">查更新</button>`
            );
            if (ms.status === 'update-available') {
              actBtns.push(
                `<button type="button" class="btn-link btn-xs btn-xs-primary" data-action="update-skill" data-key="${escapeHtml(
                  item.key
                )}" data-skill-dir="${escapeHtml(dirKey)}">更新</button>`
              );
            }
          }
          skillActions = `<span class="skill-chip-actions">${actBtns.join('')}</span>`;
        }

        const isCmd = s.entryKind === 'command';
        const cmdPill = isCmd ? '<span class="skill-cmd-pill">/命令</span>' : '';
        const label = isCmd ? `/${s.name}` : s.name;
        return `<div class="skill-chip"><div class="skill-chip-head"><span class="skill-chip-name">${escapeHtml(
          label
        )}${cmdPill}${verPill}${srcPill}</span>${skillActions}</div><span class="skill-chip-desc" title="${escapeHtml(
          s.description
        )}">${escapeHtml(s.description || '无描述')}</span></div>`;
      };

      const hasMarketplace = Array.isArray(item.marketplacePlugins) && item.marketplacePlugins.length > 0;
      const searchQ = state.search.trim().toLowerCase();
      let skillsHtml = '';
      if (expanded && hasMarketplace) {
        const allSubKeys = item.marketplacePlugins.map((sp) => `${item.key}::${sp.name}`);
        const allSubExpanded = allSubKeys.length > 0 && allSubKeys.every((sk) => state.expandedSubPlugins.has(sk));
        const skillMap = new Map((item.skills || []).map((s) => [s.dirName || s.name, s]));
        const subCardsHtml = item.marketplacePlugins
          .map((sp) => {
            const subKey = `${item.key}::${sp.name}`;
            const memberNames = [...(sp.skills || []), ...(sp.commands || [])];
            const memberSkills = memberNames.map((n) => skillMap.get(n)).filter(Boolean);
            const searchMatchesMember =
              Boolean(searchQ) &&
              memberSkills.some(
                (s) =>
                  s.name.toLowerCase().includes(searchQ) ||
                  (s.description || '').toLowerCase().includes(searchQ)
              );
            const subExpanded = state.expandedSubPlugins.has(subKey) || searchMatchesMember;
            const cmdBadge =
              sp.commandCount > 0 ? `<span class="pill pill-info">${sp.commandCount} /命令</span>` : '';
            const innerGrid = subExpanded
              ? `<div class="subplugin-body"><div class="skills-drawer">${memberSkills.map(renderSkillChip).join('')}</div></div>`
              : '';
            return `<div class="subplugin-card">
              <button type="button" class="subplugin-header" data-action="toggle-subplugin" data-subkey="${escapeHtml(subKey)}">
                <div class="subplugin-header-main">
                  <div class="subplugin-title-row">
                    <span class="subplugin-name">${escapeHtml(sp.name)}</span>
                    <span class="pill pill-neutral">${sp.skillCount} Skill</span>
                    ${cmdBadge}
                  </div>
                  ${sp.description ? `<div class="subplugin-desc">${escapeHtml(sp.description)}</div>` : ''}
                </div>
                <span class="subplugin-chevron">${subExpanded ? '▴' : '▾'}</span>
              </button>
              ${innerGrid}
            </div>`;
          })
          .join('');
        skillsHtml = `<div class="subplugins-drawer">
          <div class="subplugins-toolbar">
            <span>共 ${item.marketplacePlugins.length} 个独立子插件（点击子插件展开内含 Skill 与斜杠命令）</span>
            <button type="button" class="btn-link" data-action="toggle-all-subplugins" data-key="${escapeHtml(item.key)}">${allSubExpanded ? '收起全部' : '展开全部'}</button>
          </div>
          ${subCardsHtml}
        </div>`;
      } else if (expanded && item.skills?.length) {
        skillsHtml = `<div class="skills-drawer">${item.skills.map(renderSkillChip).join('')}</div>`;
      }

      const toggleLabel = hasMarketplace
        ? `${item.marketplacePlugins.length} 个子插件 · ${item.skillCount} 项 ${expanded ? '▴' : '▾'}`
        : `${item.skillCount} 个 Skill ${expanded ? '▴' : '▾'}`;

      const locText = item.locations?.length ? item.locations.join(' + ') : '';
      const errorLine =
        item.status === 'error' && item.lastError
          ? `<span class="pill pill-err">${escapeHtml(item.lastError)}</span>`
          : '';
      const sourceLinkHtml =
        item.sourceType === 'multi-source'
          ? '<span class="meta-chip">上游: <code>混合多源（展开 Skill 列表管理）</code></span>'
          : item.repoUrl
            ? item.repoUrl.includes('modelscope.cn/skills/')
              ? `<a class="repo-link" href="${escapeHtml(item.repoUrl)}" target="_blank" rel="noreferrer">魔搭 · ${escapeHtml(
                  item.repoUrl.replace(/^https:\/\/(?:www\.)?modelscope\.cn\/skills\//, '')
                )} ↗</a>`
              : `<a class="repo-link" href="${escapeHtml(item.repoUrl)}" target="_blank" rel="noreferrer">${escapeHtml(
                  item.repoUrl.replace('https://github.com/', '')
                )} ↗</a>`
            : item.sourceType === 'redskill'
              ? `<a class="repo-link" href="${escapeHtml(
                  item.latestUrl || 'https://redskill.xiaohongshu.net/'
                )}" target="_blank" rel="noreferrer">RedSkill 商店 ↗</a>`
              : '';

      return `
      <article class="ext-card">
        <div class="ext-card-top">
          <div class="ext-title-block">
            <div class="ext-title-line">
              <span class="ext-name">${escapeHtml(item.displayName)}</span>
              <span class="ext-id">${escapeHtml(item.id)}</span>
              ${getCategoryBadge(item)}
              ${getStatusBadge(item)}
              ${item.disabled ? '<span class="pill pill-neutral">已禁用</span>' : ''}
            </div>
            ${item.description ? `<p class="ext-desc">${escapeHtml(item.description)}</p>` : ''}
          </div>
          <div class="ext-actions">
            ${renderCardActions(item)}
          </div>
        </div>
        <div class="ext-meta-row">
          <span class="meta-chip">当前: <code>${escapeHtml(curText)}</code></span>
          ${tracked ? `<span class="meta-chip">最新: <code>${escapeHtml(latestText)}</code></span>` : ''}
          ${item.latestSummary ? `<span class="meta-chip">摘要: ${escapeHtml(item.latestSummary)}</span>` : ''}
          ${locText ? `<span class="meta-chip">路径: <code>${escapeHtml(locText)}</code></span>` : ''}
          ${
            item.skillCount > 0
              ? `<button class="btn-link" data-action="toggle-skills" data-key="${escapeHtml(item.key)}" type="button">${escapeHtml(toggleLabel)}</button>`
              : ''
          }
          ${sourceLinkHtml}
          ${errorLine}
        </div>
        ${skillsHtml}
      </article>`;
    })
    .join('');
}

async function refreshInventory() {
  try {
    state.inventory = await apiFetch('/api/inventory');
    renderSummary();
    renderCards();
  } catch (err) {
    const msg = err?.message || String(err);
    els.summaryPill.className = 'pill pill-err';
    els.summaryPill.textContent = '加载失败';
    els.summaryMeta.textContent = `加载出错: ${msg}`;
    els.cardsContainer.innerHTML = `<div class="empty-state"><div class="inline-error">无法加载扩展列表：${escapeHtml(msg)}</div><div style="margin-top:10px;"><button class="btn btn-primary btn-sm" data-action="retry-load" type="button">重试</button></div></div>`;
  }
}

async function checkAll() {
  state.checkingAll = true;
  renderSummary();
  try {
    state.inventory = await apiFetch('/api/check', { method: 'POST', body: {} });
  } catch (err) {
    alert(`检查更新失败: ${err.message}`);
  } finally {
    state.checkingAll = false;
    renderSummary();
    renderCards();
  }
}

async function checkSingle(key, skillDir = null) {
  state.busyKeys.add(key);
  renderCards();
  try {
    state.inventory = await apiFetch('/api/check', {
      method: 'POST',
      body: skillDir ? { key, skillDir } : { key }
    });
  } catch (err) {
    alert(`检查失败: ${err.message}`);
  } finally {
    state.busyKeys.delete(key);
    renderSummary();
    renderCards();
  }
}

function startJobPolling(jobId, title) {
  if (state.jobTimer) clearInterval(state.jobTimer);
  state.activeJobId = jobId;
  els.jobDrawer.hidden = false;
  els.jobDrawer.classList.remove('collapsed');
  els.btnToggleDrawer.textContent = '收起';
  els.jobTitle.textContent = title;
  els.jobBadge.className = 'pill pill-info';
  els.jobBadge.textContent = '执行中';
  els.jobLogs.textContent = '任务已启动...\n';

  const poll = async () => {
    try {
      const job = await apiFetch(`/api/job?id=${encodeURIComponent(jobId)}`);
      els.jobLogs.textContent = (job.logs || []).join('\n') || '等待输出...';
      els.jobLogs.scrollTop = els.jobLogs.scrollHeight;

      if (job.status === 'succeeded') {
        clearInterval(state.jobTimer);
        state.jobTimer = null;
        els.jobBadge.className = 'pill pill-ok';
        els.jobBadge.textContent = '已完成';
        els.reloadBanner.hidden = false;
        await refreshInventory();
      } else if (job.status === 'failed') {
        clearInterval(state.jobTimer);
        state.jobTimer = null;
        els.jobBadge.className = 'pill pill-err';
        els.jobBadge.textContent = '失败';
      }
    } catch {
      // Keep polling briefly
    }
  };

  void poll();
  state.jobTimer = setInterval(poll, 700);
}

async function startUpdate(key, skillDir = null) {
  state.busyKeys.add(key);
  renderCards();
  try {
    const res = await apiFetch('/api/update', {
      method: 'POST',
      body: skillDir ? { key, skillDir } : { key }
    });
    startJobPolling(res.jobId, skillDir ? `正在更新 ${key} (${skillDir})` : `正在更新 ${key}`);
  } catch (err) {
    alert(`启动更新失败: ${err.message}`);
  } finally {
    state.busyKeys.delete(key);
    renderCards();
  }
}

async function startUpdateAll() {
  try {
    const res = await apiFetch('/api/update-all', { method: 'POST', body: {} });
    startJobPolling(res.jobId, '批量更新外部扩展');
  } catch (err) {
    alert(`启动批量更新失败: ${err.message}`);
  }
}

function switchAddSourceTab(tab) {
  state.addSourceTab = tab === 'redskill' ? 'redskill' : tab === 'modelscope' ? 'modelscope' : 'github';
  for (const btn of els.addSourceTabs.querySelectorAll('.tab')) {
    btn.classList.toggle('active', btn.dataset.sourceTab === state.addSourceTab);
  }
  els.addPaneGithub.hidden = state.addSourceTab !== 'github';
  els.addPaneModelscope.hidden = state.addSourceTab !== 'modelscope';
  els.addPaneRedskill.hidden = state.addSourceTab !== 'redskill';
  els.btnConfirmInstall.disabled =
    state.addSourceTab === 'github'
      ? !state.inspectedRepo
      : state.addSourceTab === 'modelscope'
        ? !state.inspectedModelScope
        : !state.inspectedRedSkill;
}

function openAddModal() {
  els.addModal.hidden = false;
  switchAddSourceTab('github');
  els.addRepoUrl.value = '';
  els.inspectError.hidden = true;
  els.inspectPreview.hidden = true;
  els.msInputs.value = '';
  els.msInspectError.hidden = true;
  els.msInspectPreview.hidden = true;
  els.rsSearchQuery.value = '';
  els.rsSearchResults.hidden = true;
  els.rsSearchResults.innerHTML = '';
  els.rsIdentifiers.value = '';
  els.rsInspectError.hidden = true;
  els.rsInspectPreview.hidden = true;
  els.rsAllowRisky.checked = false;
  els.btnConfirmInstall.disabled = true;
  state.inspectedRepo = null;
  state.inspectedModelScope = null;
  state.inspectedRedSkill = null;
  els.addRepoUrl.focus();
}

function closeAddModal() {
  els.addModal.hidden = true;
}

async function inspectRepo() {
  const url = els.addRepoUrl.value.trim();
  if (!url) return;
  els.inspectError.hidden = true;
  els.inspectPreview.hidden = true;
  els.btnConfirmInstall.disabled = true;
  els.btnInspectRepo.disabled = true;
  els.btnInspectRepo.textContent = '扫描中...';

  try {
    const data = await apiFetch('/api/inspect-repo', { method: 'POST', body: { url } });
    state.inspectedRepo = data;

    els.previewTypeBadge.textContent = data.detectedType;
    els.previewRepoName.textContent = `${data.owner}/${data.repo}`;
    els.previewVersion.textContent = [data.version ? `v${data.version}` : '', `@${data.shortSha}`]
      .filter(Boolean)
      .join(' ');
    els.previewDesc.textContent = data.description || '无描述';

    if (data.detectedType === 'single-skill') {
      els.installMode.value = 'skills';
      els.pluginNameWrap.hidden = true;
    } else {
      els.installMode.value = 'plugin';
      els.pluginNameWrap.hidden = false;
    }
    els.installPluginName.value = data.suggestedName || data.repo;

    const collisions = (data.skills || []).filter((s) => s.collision?.exists).map((s) => s.name);
    if (data.pluginCollision || collisions.length > 0) {
      els.previewCollision.hidden = false;
      els.previewCollision.textContent = `注意存在同名项（安装时会自动将旧版移入回收站备份）：${[
        data.pluginCollision ? `插件 ${data.suggestedName}` : null,
        collisions.length ? `Skill: ${collisions.join(', ')}` : null
      ]
        .filter(Boolean)
        .join('；')}`;
    } else {
      els.previewCollision.hidden = true;
    }

    els.previewSkillCount.textContent = data.skills.length;
    els.previewSkillsList.innerHTML = data.skills
      .map((s) => {
        const subTag =
          data.detectedType === 'claude-marketplace' && s.subPlugin
            ? `<span class="pill pill-neutral">[${escapeHtml(s.subPlugin)}]</span> `
            : '';
        const cmdTag = s.kind === 'command' ? ' <span class="skill-cmd-pill">/命令</span>' : '';
        return `
      <label class="preview-skill-item">
        <input type="checkbox" class="preview-skill-cb" value="${escapeHtml(s.relPath)}" checked />
        <span>${subTag}<strong>${escapeHtml(s.name)}</strong>${cmdTag} <span class="mono-muted">${escapeHtml(s.relPath)}</span></span>
      </label>`;
      })
      .join('');

    els.inspectPreview.hidden = false;
    els.btnConfirmInstall.disabled = false;
  } catch (err) {
    els.inspectError.hidden = false;
    els.inspectError.textContent = err.message;
  } finally {
    els.btnInspectRepo.disabled = false;
    els.btnInspectRepo.textContent = '扫描仓库';
  }
}

async function searchRedSkillStore(queryEl, resultsEl, targetTextareaEl, btnEl) {
  const q = queryEl.value.trim();
  if (!q) return;
  btnEl.disabled = true;
  btnEl.textContent = '搜索中...';
  resultsEl.hidden = true;
  try {
    const list = await apiFetch('/api/redskill/search', {
      method: 'POST',
      body: { query: q, limit: 20 }
    });
    if (!Array.isArray(list) || list.length === 0) {
      resultsEl.innerHTML = '<div class="field-hint">未搜到匹配 Skill，可直接输入已知 identifier。</div>';
    } else {
      resultsEl.innerHTML = list
        .map(
          (r) =>
            `<button type="button" class="rs-result-btn" data-rs-pick="${escapeHtml(r.identifier)}">
              <span><strong>${escapeHtml(r.name || r.identifier)}</strong> <span class="mono-muted">${escapeHtml(r.identifier)}</span></span>
              <span class="rs-result-meta">${escapeHtml(r.version ? `v${r.version}` : '')}${r.author ? ` · ${escapeHtml(r.author)}` : ''}</span>
            </button>`
        )
        .join('');
    }
    resultsEl.hidden = false;
  } catch (err) {
    resultsEl.innerHTML = `<div class="inline-error">搜索失败: ${escapeHtml(err.message)}</div>`;
    resultsEl.hidden = false;
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = '搜索';
  }
}

function appendIdentifierToTextarea(textareaEl, id) {
  const cur = textareaEl.value
    .split(/[\s,，]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!cur.includes(id)) {
    cur.push(id);
    textareaEl.value = cur.join('\n');
  }
}

async function inspectModelScope() {
  const raw = els.msInputs.value.trim();
  if (!raw) return;
  els.msInspectError.hidden = true;
  els.msInspectPreview.hidden = true;
  els.btnConfirmInstall.disabled = true;
  els.btnMsInspect.disabled = true;
  els.btnMsInspect.textContent = '扫描中...';

  try {
    const data = await apiFetch('/api/modelscope/inspect', {
      method: 'POST',
      body: { inputs: raw }
    });
    state.inspectedModelScope = data;
    els.msInstallMode.value = data.skills?.length === 1 ? 'skills' : 'plugin';
    const isPlugin = els.msInstallMode.value === 'plugin';
    els.msPluginNameWrap.hidden = !isPlugin;
    els.msPluginMetaWrap.hidden = !isPlugin;
    els.msPluginName.value = data.suggestedName || '';
    els.msDisplayName.value = '';
    els.msPluginDesc.value = '';

    const colls = (data.skills || []).filter((s) => s.collision?.exists).map((s) => s.skillDirName);
    if (data.pluginCollision || colls.length > 0) {
      els.msCollision.hidden = false;
      els.msCollision.textContent = `注意存在同名项（安装时会自动将旧版移入回收站备份）：${[
        data.pluginCollision && isPlugin ? `插件 ${data.suggestedName}` : null,
        colls.length ? `Skill: ${colls.join(', ')}` : null
      ]
        .filter(Boolean)
        .join('；')}`;
    } else {
      els.msCollision.hidden = true;
    }

    els.msPreviewList.innerHTML = (data.skills || [])
      .map((s) => {
        const verTag = s.version ? `v${s.version} · ` : '';
        const junkNote =
          s.junkCount > 0 ? ` <span class="pill pill-info">将自动清理 ${s.junkCount} 个垃圾文件</span>` : '';
        const scriptNote =
          s.scripts?.length > 0
            ? ` <span class="pill pill-warn">含 ${s.scripts.length} 个脚本</span>`
            : ' <span class="pill pill-ok">纯文档</span>';
        return `<div class="preview-skill-item">
          <span><strong>${escapeHtml(s.skillDirName)}</strong> <span class="mono-muted">${escapeHtml(
            `${s.owner}/${s.slug}`
          )} · ${escapeHtml(verTag)}@${escapeHtml(s.shortSha)} · ${s.fileCount} 文件</span>${scriptNote}${junkNote}</span>
        </div>`;
      })
      .join('');

    els.msInspectPreview.hidden = false;
    els.btnConfirmInstall.disabled = false;
  } catch (err) {
    els.msInspectError.hidden = false;
    els.msInspectError.textContent = err.message;
  } finally {
    els.btnMsInspect.disabled = false;
    els.btnMsInspect.textContent = '扫描预检';
  }
}

async function inspectRedSkill() {
  const raw = els.rsIdentifiers.value.trim();
  if (!raw) return;
  els.rsInspectError.hidden = true;
  els.rsInspectPreview.hidden = true;
  els.btnConfirmInstall.disabled = true;
  els.btnRsInspect.disabled = true;
  els.btnRsInspect.textContent = '预检中...';

  try {
    const data = await apiFetch('/api/redskill/inspect', {
      method: 'POST',
      body: { identifiers: raw }
    });
    state.inspectedRedSkill = data;
    els.rsInstallMode.value = 'plugin';
    els.rsPluginNameWrap.hidden = false;
    els.rsPluginMetaWrap.hidden = false;
    els.rsPluginName.value = data.suggestedName || '';
    els.rsDisplayName.value = '';
    els.rsPluginDesc.value = '';
    els.rsAllowRisky.checked = false;
    els.rsRiskyWrap.hidden = !data.hasRisky;

    const colls = (data.skills || []).filter((s) => s.collision?.exists).map((s) => s.identifier);
    if (data.pluginCollision || colls.length > 0) {
      els.rsCollision.hidden = false;
      els.rsCollision.textContent = `注意存在同名项（安装时会自动将旧版移入回收站备份）：${[
        data.pluginCollision ? `插件 ${data.suggestedName}` : null,
        colls.length ? `Skill: ${colls.join(', ')}` : null
      ]
        .filter(Boolean)
        .join('；')}`;
    } else {
      els.rsCollision.hidden = true;
    }

    els.rsPreviewList.innerHTML = (data.skills || [])
      .map((s) => {
        const auditBadge = s.safe
          ? '<span class="pill pill-ok">纯文档</span>'
          : `<span class="pill pill-warn">含非文档 ${s.execs.length + s.others.length} 项</span>`;
        const fmHint = s.missingFrontmatter ? ' <span class="pill pill-info">将自动补齐头部</span>' : '';
        return `<div class="preview-skill-item">
          <span><strong>${escapeHtml(s.identifier)}</strong> <span class="mono-muted">v${escapeHtml(s.version)} · ${s.fileCount} 文件</span> ${auditBadge}${fmHint}</span>
        </div>`;
      })
      .join('');

    els.rsInspectPreview.hidden = false;
    els.btnConfirmInstall.disabled = false;
  } catch (err) {
    els.rsInspectError.hidden = false;
    els.rsInspectError.textContent = err.message;
  } finally {
    els.btnRsInspect.disabled = false;
    els.btnRsInspect.textContent = '扫描预检';
  }
}

async function confirmInstall() {
  if (state.addSourceTab === 'modelscope') {
    const data = state.inspectedModelScope;
    if (!data) return;
    const mode = els.msInstallMode.value;
    const pluginName = els.msPluginName.value.trim() || data.suggestedName;
    const displayName = els.msDisplayName.value.trim() || pluginName;
    const description = els.msPluginDesc.value.trim();
    const inputs = (data.skills || []).map((s) => s.repoUrl);
    closeAddModal();
    try {
      const res = await apiFetch('/api/modelscope/install', {
        method: 'POST',
        body: { inputs, mode, pluginName, displayName, description }
      });
      startJobPolling(res.jobId, `安装魔搭 ${mode === 'plugin' ? displayName : `${inputs.length} 个 Skill`}`.trim());
    } catch (err) {
      alert(`启动安装失败: ${err.message}`);
    }
    return;
  }

  if (state.addSourceTab === 'redskill') {
    const data = state.inspectedRedSkill;
    if (!data) return;
    if (data.hasRisky && !els.rsAllowRisky.checked) {
      els.rsInspectError.hidden = false;
      els.rsInspectError.textContent = '检测到含脚本或非纯文档文件，请勾选确认后再安装';
      return;
    }
    const mode = els.rsInstallMode.value;
    const pluginName = els.rsPluginName.value.trim() || data.suggestedName;
    const displayName = els.rsDisplayName.value.trim() || pluginName;
    const description = els.rsPluginDesc.value.trim();
    const allowRisky = els.rsAllowRisky.checked;
    closeAddModal();
    try {
      const res = await apiFetch('/api/redskill/install', {
        method: 'POST',
        body: {
          identifiers: data.identifiers,
          mode,
          pluginName,
          displayName,
          description,
          allowRisky
        }
      });
      startJobPolling(res.jobId, `安装 RedSkill ${mode === 'plugin' ? displayName : ''}`.trim());
    } catch (err) {
      alert(`启动安装失败: ${err.message}`);
    }
    return;
  }

  const data = state.inspectedRepo;
  if (!data) return;
  const selectedSkills = Array.from(document.querySelectorAll('.preview-skill-cb:checked')).map(
    (cb) => cb.value
  );
  if (selectedSkills.length === 0) {
    els.inspectError.hidden = false;
    els.inspectError.textContent = '请至少勾选一个 Skill';
    return;
  }

  const mode = els.installMode.value;
  const pluginName = els.installPluginName.value.trim() || data.suggestedName;

  closeAddModal();
  try {
    const res = await apiFetch('/api/install-repo', {
      method: 'POST',
      body: {
        repoUrl: data.repoUrl,
        branch: data.branch,
        subpath: data.subpath,
        mode,
        pluginName,
        selectedSkills
      }
    });
    startJobPolling(res.jobId, `安装 ${data.owner}/${data.repo}`);
  } catch (err) {
    alert(`启动安装失败: ${err.message}`);
  }
}

function openManageRedSkillModal(key) {
  const item = state.inventory?.items?.find((i) => i.key === key);
  if (!item) return;
  state.manageRsTargetKey = key;
  els.manageRsTargetName.textContent = item.displayName;
  els.manageRsSearchQuery.value = '';
  els.manageRsSearchResults.hidden = true;
  els.manageRsSearchResults.innerHTML = '';
  els.manageRsAddIds.value = '';
  els.manageRsAllowRisky.checked = false;
  els.manageRsError.hidden = true;

  const ids = item.redskillSkills ? Object.keys(item.redskillSkills) : (item.skills || []).map((s) => s.dirName || s.name);
  els.manageRsCurrentList.innerHTML = ids
    .map((id) => {
      const meta = item.redskillSkills?.[id];
      const ver = meta?.installedVersion ? `v${meta.installedVersion}` : '';
      return `<label class="preview-skill-item">
        <input type="checkbox" class="manage-rs-remove-cb" value="${escapeHtml(id)}" />
        <span>移除 <strong>${escapeHtml(id)}</strong> <span class="mono-muted">${escapeHtml(ver)}</span></span>
      </label>`;
    })
    .join('');
  els.manageRsModal.hidden = false;
}

function closeManageRedSkillModal() {
  els.manageRsModal.hidden = true;
  state.manageRsTargetKey = null;
}

async function confirmManageRedSkill() {
  if (!state.manageRsTargetKey) return;
  const removeIds = Array.from(document.querySelectorAll('.manage-rs-remove-cb:checked')).map((c) => c.value);
  const addIds = els.manageRsAddIds.value.trim();
  const allowRisky = els.manageRsAllowRisky.checked;
  const key = state.manageRsTargetKey;

  els.btnConfirmManageRs.disabled = true;
  els.manageRsError.hidden = true;
  try {
    const res = await apiFetch('/api/redskill/manage', {
      method: 'POST',
      body: { key, removeIds, addIds, allowRisky }
    });
    closeManageRedSkillModal();
    startJobPolling(res.jobId, `调整 ${key} Skill`);
  } catch (err) {
    els.manageRsError.hidden = false;
    els.manageRsError.textContent = err.message;
  } finally {
    els.btnConfirmManageRs.disabled = false;
  }
}

function updateBindDetectedHint() {
  const val = els.bindRepoUrl.value.trim();
  if (!val) {
    els.bindDetectedHint.textContent = '自动识别 GitHub 仓库或魔搭 Skill 地址。';
    return;
  }
  if (/^https:\/\/(?:www\.)?modelscope\.cn\/skills\//i.test(val)) {
    els.bindDetectedHint.textContent = '已识别：魔搭 ModelScope（将使用 git ls-remote 零限流追踪）';
  } else if (/^https:\/\/github\.com\//i.test(val)) {
    els.bindDetectedHint.textContent = '已识别：GitHub 仓库（将使用 git ls-remote 零限流追踪）';
  } else {
    els.bindDetectedHint.textContent = '支持 https://github.com/owner/repo 或 https://www.modelscope.cn/skills/owner/slug';
  }
}

function openBindModal(key, skillDir = null) {
  const item = state.inventory?.items?.find((i) => i.key === key);
  if (!item) return;
  state.bindTargetKey = key;
  state.bindSkillDir = skillDir;

  if (skillDir) {
    const skillObj = (item.skills || []).find((s) => (s.dirName || s.name) === skillDir);
    const existingSrc = skillObj?.skillSource || item.skillSources?.[skillDir] || null;
    els.bindModalTitle.textContent = '绑定子 Skill 上游源';
    els.bindTargetName.textContent = `${item.displayName} / ${skillDir}`;
    els.bindMultiHint.hidden = true;
    els.bindRepoUrl.value = existingSrc?.repoUrl || '';
    els.bindBranch.value = existingSrc?.branch || '';
    els.bindSubpath.value = existingSrc?.subpath || '';
    els.btnUnbindSource.hidden = !existingSrc?.repoUrl;
  } else {
    els.bindModalTitle.textContent = '绑定上游源';
    els.bindTargetName.textContent = item.displayName;
    els.bindMultiHint.hidden = !(item.kind === 'plugin' && (item.skillCount || 0) >= 2 && !hasTrackedUpstream(item));
    els.bindRepoUrl.value = item.repoUrl || '';
    els.bindBranch.value = item.repoUrl ? item.branch || '' : '';
    els.bindSubpath.value = item.subpath || '';
    els.btnUnbindSource.hidden = !item.repoUrl;
  }

  updateBindDetectedHint();
  els.bindError.hidden = true;
  els.bindModal.hidden = false;
  els.bindRepoUrl.focus();
}

function closeBindModal() {
  els.bindModal.hidden = true;
  state.bindTargetKey = null;
  state.bindSkillDir = null;
}

async function confirmBind() {
  if (!state.bindTargetKey) return;
  const repoUrl = els.bindRepoUrl.value.trim();
  if (!repoUrl) {
    els.bindError.hidden = false;
    els.bindError.textContent = '请输入 GitHub 或魔搭仓库链接';
    return;
  }
  els.btnConfirmBind.disabled = true;
  els.bindError.hidden = true;
  try {
    state.inventory = await apiFetch('/api/bind-source', {
      method: 'POST',
      body: {
        key: state.bindTargetKey,
        ...(state.bindSkillDir ? { skillDir: state.bindSkillDir } : {}),
        repoUrl,
        branch: els.bindBranch.value.trim(),
        subpath: els.bindSubpath.value.trim()
      }
    });
    if (state.bindSkillDir) {
      state.expandedCards.add(state.bindTargetKey);
    }
    closeBindModal();
    renderSummary();
    renderCards();
  } catch (err) {
    els.bindError.hidden = false;
    els.bindError.textContent = err.message;
  } finally {
    els.btnConfirmBind.disabled = false;
  }
}

async function unbindSource() {
  if (!state.bindTargetKey) return;
  els.btnUnbindSource.disabled = true;
  els.bindError.hidden = true;
  try {
    state.inventory = await apiFetch('/api/bind-source', {
      method: 'POST',
      body: {
        key: state.bindTargetKey,
        ...(state.bindSkillDir ? { skillDir: state.bindSkillDir } : {}),
        unbind: true
      }
    });
    closeBindModal();
    renderSummary();
    renderCards();
  } catch (err) {
    els.bindError.hidden = false;
    els.bindError.textContent = err.message;
  } finally {
    els.btnUnbindSource.disabled = false;
  }
}

// Event listeners
els.btnCheckAll.addEventListener('click', checkAll);
els.btnUpdateAll.addEventListener('click', startUpdateAll);
els.btnOpenAdd.addEventListener('click', openAddModal);
els.btnDismissReload.addEventListener('click', () => {
  els.reloadBanner.hidden = true;
});

els.filterTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  state.activeTab = btn.dataset.tab;
  for (const t of els.filterTabs.querySelectorAll('.tab')) {
    t.classList.toggle('active', t === btn);
  }
  renderCards();
});

els.searchInput.addEventListener('input', (e) => {
  state.search = e.target.value;
  renderCards();
});

els.cardsContainer.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const key = btn.dataset.key;
  if (action === 'toggle-skills') {
    if (state.expandedCards.has(key)) state.expandedCards.delete(key);
    else state.expandedCards.add(key);
    renderCards();
  } else if (action === 'toggle-subplugin') {
    const subKey = btn.dataset.subkey;
    if (subKey) {
      if (state.expandedSubPlugins.has(subKey)) state.expandedSubPlugins.delete(subKey);
      else state.expandedSubPlugins.add(subKey);
      renderCards();
    }
  } else if (action === 'toggle-all-subplugins') {
    const item = state.inventory?.items?.find((i) => i.key === key);
    const subKeys = (item?.marketplacePlugins || []).map((sp) => `${key}::${sp.name}`);
    const allOpen = subKeys.length > 0 && subKeys.every((sk) => state.expandedSubPlugins.has(sk));
    for (const sk of subKeys) {
      if (allOpen) state.expandedSubPlugins.delete(sk);
      else state.expandedSubPlugins.add(sk);
    }
    renderCards();
  } else if (action === 'check') {
    void checkSingle(key);
  } else if (action === 'update') {
    void startUpdate(key);
  } else if (action === 'manage-redskill') {
    openManageRedSkillModal(key);
  } else if (action === 'bind') {
    openBindModal(key);
  } else if (action === 'bind-skill') {
    openBindModal(key, btn.dataset.skillDir || null);
  } else if (action === 'check-skill') {
    void checkSingle(key, btn.dataset.skillDir || null);
  } else if (action === 'update-skill') {
    void startUpdate(key, btn.dataset.skillDir || null);
  } else if (action === 'retry-load') {
    void refreshInventory();
  }
});

els.btnToggleDrawer.addEventListener('click', () => {
  const collapsed = els.jobDrawer.classList.toggle('collapsed');
  els.btnToggleDrawer.textContent = collapsed ? '展开' : '收起';
});
els.btnCloseDrawer.addEventListener('click', () => {
  els.jobDrawer.hidden = true;
});

els.addSourceTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-source-tab]');
  if (!btn) return;
  switchAddSourceTab(btn.dataset.sourceTab);
});
els.btnCloseAdd.addEventListener('click', closeAddModal);
els.btnCancelAdd.addEventListener('click', closeAddModal);
els.btnInspectRepo.addEventListener('click', inspectRepo);
els.btnMsInspect.addEventListener('click', inspectModelScope);
els.msInstallMode.addEventListener('change', () => {
  const isPlugin = els.msInstallMode.value === 'plugin';
  els.msPluginNameWrap.hidden = !isPlugin;
  els.msPluginMetaWrap.hidden = !isPlugin;
});
els.btnRsSearch.addEventListener('click', () => {
  void searchRedSkillStore(els.rsSearchQuery, els.rsSearchResults, els.rsIdentifiers, els.btnRsSearch);
});
els.rsSearchResults.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-rs-pick]');
  if (!btn) return;
  appendIdentifierToTextarea(els.rsIdentifiers, btn.dataset.rsPick);
});
els.btnRsInspect.addEventListener('click', inspectRedSkill);
els.rsInstallMode.addEventListener('change', () => {
  const isPlugin = els.rsInstallMode.value === 'plugin';
  els.rsPluginNameWrap.hidden = !isPlugin;
  els.rsPluginMetaWrap.hidden = !isPlugin;
});
els.btnConfirmInstall.addEventListener('click', confirmInstall);
els.installMode.addEventListener('change', () => {
  els.pluginNameWrap.hidden = els.installMode.value !== 'plugin';
});
els.btnToggleAllSkills.addEventListener('click', () => {
  const cbs = Array.from(document.querySelectorAll('.preview-skill-cb'));
  const allChecked = cbs.every((c) => c.checked);
  for (const c of cbs) c.checked = !allChecked;
});

els.btnCloseManageRs.addEventListener('click', closeManageRedSkillModal);
els.btnCancelManageRs.addEventListener('click', closeManageRedSkillModal);
els.btnManageRsSearch.addEventListener('click', () => {
  void searchRedSkillStore(
    els.manageRsSearchQuery,
    els.manageRsSearchResults,
    els.manageRsAddIds,
    els.btnManageRsSearch
  );
});
els.manageRsSearchResults.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-rs-pick]');
  if (!btn) return;
  appendIdentifierToTextarea(els.manageRsAddIds, btn.dataset.rsPick);
});
els.btnConfirmManageRs.addEventListener('click', confirmManageRedSkill);

els.btnCloseBind.addEventListener('click', closeBindModal);
els.btnCancelBind.addEventListener('click', closeBindModal);
els.btnUnbindSource.addEventListener('click', unbindSource);
els.btnConfirmBind.addEventListener('click', confirmBind);
els.bindRepoUrl.addEventListener('input', updateBindDetectedHint);

void refreshInventory();
})();
