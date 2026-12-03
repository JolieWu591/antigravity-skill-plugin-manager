(() => {
  'use strict';

const urlParams = new URLSearchParams(window.location.search);
const sidecarToken = urlParams.get('token') || '';

const state = {
  inventory: null,
  activeTab: 'external',
  search: '',
  expandedCards: new Set(),
  busyKeys: new Set(),
  checkingAll: false,
  inspectedRepo: null,
  bindTargetKey: null,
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
  btnConfirmInstall: document.getElementById('btn-confirm-install'),
  bindModal: document.getElementById('bind-modal'),
  btnCloseBind: document.getElementById('btn-close-bind'),
  btnCancelBind: document.getElementById('btn-cancel-bind'),
  bindTargetName: document.getElementById('bind-target-name'),
  bindRepoUrl: document.getElementById('bind-repo-url'),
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
      ...(item.skills || []).map((s) => s.name)
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

function getCategoryBadge(item) {
  if (item.category === 'external-plugin') {
    return item.adapter === 'claude-plugin'
      ? '<span class="pill pill-info">外部插件 · Claude转换</span>'
      : '<span class="pill pill-info">外部插件</span>';
  }
  if (item.category === 'standalone-skill') return '<span class="pill pill-info">独立 Skill</span>';
  if (item.category === 'community-installer') return '<span class="pill pill-neutral">社区特殊插件</span>';
  if (item.category === 'official') return '<span class="pill pill-neutral">官方商店</span>';
  return '<span class="pill pill-neutral">扩展中心自身</span>';
}

function getStatusBadge(item) {
  if (item.category === 'official') return '<span class="pill pill-neutral">官方自动托管</span>';
  if (item.category === 'self') return '<span class="pill pill-ok">运行中</span>';
  if (!item.repoUrl) return '<span class="pill pill-neutral">未绑定上游</span>';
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

  if (item.category === 'official' || item.category === 'self') {
    return '';
  }

  if (item.repoUrl) {
    parts.push(
      `<button class="btn btn-sm" data-action="check" data-key="${escapeHtml(item.key)}" ${busy ? 'disabled' : ''}>${busy ? '处理中...' : '查更新'}</button>`
    );
  }

  if (item.updateMode === 'auto-update' && item.repoUrl) {
    if (item.status === 'update-available') {
      parts.push(
        `<button class="btn btn-sm btn-primary" data-action="update" data-key="${escapeHtml(item.key)}" ${busy ? 'disabled' : ''}>立即更新</button>`
      );
    } else {
      parts.push(
        `<button class="btn btn-sm" data-action="update" data-key="${escapeHtml(item.key)}" ${busy ? 'disabled' : ''}>重新同步</button>`
      );
    }
  } else if (item.updateMode === 'release-only' && item.repoUrl) {
    const releaseHref = item.latestUrl || `${item.repoUrl}/releases`;
    parts.push(
      `<a class="btn btn-sm" href="${escapeHtml(releaseHref)}" target="_blank" rel="noreferrer">查看 Release ↗</a>`
    );
  } else if (!item.repoUrl) {
    parts.push(
      `<button class="btn btn-sm btn-accent" data-action="bind" data-key="${escapeHtml(item.key)}">绑定 GitHub 源</button>`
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
      const curVer = item.installedVersion ? `v${item.installedVersion}` : '';
      const curSha = item.installedSha ? `@${item.installedSha}` : '';
      const curText = [curVer, curSha].filter(Boolean).join(' ') || '未知版本';

      const latestVer = item.latestVersion ? `v${item.latestVersion}` : '';
      const latestSha = item.latestSha ? `@${item.latestSha}` : '';
      const latestText = [latestVer, latestSha].filter(Boolean).join(' ') || '尚未检测';

      const skillsHtml =
        expanded && item.skills?.length
          ? `<div class="skills-drawer">${item.skills
              .map(
                (s) =>
                  `<div class="skill-chip"><span class="skill-chip-name">${escapeHtml(s.name)}</span><span class="skill-chip-desc" title="${escapeHtml(s.description)}">${escapeHtml(s.description || '无描述')}</span></div>`
              )
              .join('')}</div>`
          : '';

      const locText = item.locations?.length ? item.locations.join(' + ') : '';
      const errorLine =
        item.status === 'error' && item.lastError
          ? `<span class="pill pill-err">${escapeHtml(item.lastError)}</span>`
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
          ${item.repoUrl ? `<span class="meta-chip">最新: <code>${escapeHtml(latestText)}</code></span>` : ''}
          ${item.latestSummary ? `<span class="meta-chip">摘要: ${escapeHtml(item.latestSummary)}</span>` : ''}
          ${locText ? `<span class="meta-chip">路径: <code>${escapeHtml(locText)}</code></span>` : ''}
          ${
            item.skillCount > 0
              ? `<button class="btn-link" data-action="toggle-skills" data-key="${escapeHtml(item.key)}" type="button">${item.skillCount} 个 Skill ${expanded ? '▴' : '▾'}</button>`
              : ''
          }
          ${
            item.repoUrl
              ? `<a class="repo-link" href="${escapeHtml(item.repoUrl)}" target="_blank" rel="noreferrer">${escapeHtml(item.repoUrl.replace('https://github.com/', ''))} ↗</a>`
              : ''
          }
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

async function checkSingle(key) {
  state.busyKeys.add(key);
  renderCards();
  try {
    state.inventory = await apiFetch('/api/check', { method: 'POST', body: { key } });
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

async function startUpdate(key) {
  state.busyKeys.add(key);
  renderCards();
  try {
    const res = await apiFetch('/api/update', { method: 'POST', body: { key } });
    startJobPolling(res.jobId, `正在更新 ${key}`);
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

function openAddModal() {
  els.addModal.hidden = false;
  els.addRepoUrl.value = '';
  els.inspectError.hidden = true;
  els.inspectPreview.hidden = true;
  els.btnConfirmInstall.disabled = true;
  state.inspectedRepo = null;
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
      .map(
        (s) => `
      <label class="preview-skill-item">
        <input type="checkbox" class="preview-skill-cb" value="${escapeHtml(s.relPath)}" checked />
        <span><strong>${escapeHtml(s.name)}</strong> <span class="mono-muted">${escapeHtml(s.relPath)}</span></span>
      </label>`
      )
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

async function confirmInstall() {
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

function openBindModal(key) {
  const item = state.inventory?.items?.find((i) => i.key === key);
  if (!item) return;
  state.bindTargetKey = key;
  els.bindTargetName.textContent = item.displayName;
  els.bindRepoUrl.value = item.repoUrl || '';
  els.bindBranch.value = item.branch || 'main';
  els.bindSubpath.value = item.subpath || '';
  els.bindError.hidden = true;
  els.bindModal.hidden = false;
  els.bindRepoUrl.focus();
}

function closeBindModal() {
  els.bindModal.hidden = true;
  state.bindTargetKey = null;
}

async function confirmBind() {
  if (!state.bindTargetKey) return;
  const repoUrl = els.bindRepoUrl.value.trim();
  if (!repoUrl) {
    els.bindError.hidden = false;
    els.bindError.textContent = '请输入 GitHub 仓库链接';
    return;
  }
  els.btnConfirmBind.disabled = true;
  els.bindError.hidden = true;
  try {
    state.inventory = await apiFetch('/api/bind-source', {
      method: 'POST',
      body: {
        key: state.bindTargetKey,
        repoUrl,
        branch: els.bindBranch.value.trim() || 'main',
        subpath: els.bindSubpath.value.trim()
      }
    });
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
  } else if (action === 'check') {
    void checkSingle(key);
  } else if (action === 'update') {
    void startUpdate(key);
  } else if (action === 'bind') {
    openBindModal(key);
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

els.btnCloseAdd.addEventListener('click', closeAddModal);
els.btnCancelAdd.addEventListener('click', closeAddModal);
els.btnInspectRepo.addEventListener('click', inspectRepo);
els.btnConfirmInstall.addEventListener('click', confirmInstall);
els.installMode.addEventListener('change', () => {
  els.pluginNameWrap.hidden = els.installMode.value !== 'plugin';
});
els.btnToggleAllSkills.addEventListener('click', () => {
  const cbs = Array.from(document.querySelectorAll('.preview-skill-cb'));
  const allChecked = cbs.every((c) => c.checked);
  for (const c of cbs) c.checked = !allChecked;
});

els.btnCloseBind.addEventListener('click', closeBindModal);
els.btnCancelBind.addEventListener('click', closeBindModal);
els.btnConfirmBind.addEventListener('click', confirmBind);

void refreshInventory();
})();
