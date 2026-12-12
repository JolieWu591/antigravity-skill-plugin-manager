import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkItemUpdate, parseGitHubUrl } from './lib/github.mjs';
import {
  inspectGitHubRepo,
  inspectModelScopeSkills,
  inspectRedSkillIds,
  installFromGitHub,
  installFromModelScope,
  installFromRedSkill,
  manageRedSkillPack,
  updateItem
} from './lib/installer.mjs';
import {
  applyPreset,
  deleteCustomPreset,
  listPresets,
  saveCustomPreset,
  togglePluginState
} from './lib/lifecycle.mjs';
import {
  checkModelScopeUpdate,
  checkMultiSourcePluginUpdate,
  computeMultiSourceSha,
  isModelScopeUrl,
  parseModelScopeUrl
} from './lib/modelscope.mjs';
import { resolveDataDir } from './lib/paths.mjs';
import { checkRedSkillItemUpdate, searchRedSkills } from './lib/redskill.mjs';
import { loadRegistry, saveRegistry, upsertRegistryItem } from './lib/registry.mjs';
import { parseFrontmatter, scanInventory } from './lib/scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'ui');
const ASSETS_LOGO = path.resolve(__dirname, '../../assets/logo.svg');
const VERSION = '1.4.0';

function getInventoryWithPresets() {
  const inv = scanInventory(dataDir);
  return {
    ...inv,
    presets: listPresets(dataDir, inv)
  };
}

function parseFlagValue(argv, flagName) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === flagName) return argv[i + 1] ?? '';
    if (token.startsWith(`${flagName}=`)) return token.slice(flagName.length + 1);
  }
  return '';
}

const rawArgv = process.argv.slice(2);
const argsSet = new Set(rawArgv);
const isStandalone = argsSet.has('--standalone');
const portFlag = parseFlagValue(rawArgv, '--port');
const dataDirFlag = parseFlagValue(rawArgv, '--data-dir');
const dataDir = resolveDataDir(dataDirFlag || undefined);
fs.mkdirSync(dataDir, { recursive: true });

const hasSidecarSdkEnv = Boolean(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN
);

function readUiAsset(fileName) {
  if (fileName === 'logo.svg' && fs.existsSync(ASSETS_LOGO)) {
    return fs.readFileSync(ASSETS_LOGO, 'utf8');
  }
  return fs.readFileSync(path.join(UI_DIR, fileName), 'utf8');
}

const STATIC_ASSETS = {
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/logo.svg': { file: 'logo.svg', type: 'image/svg+xml; charset=utf-8' }
};

// In-memory async job registry for update & install tasks
const jobs = new Map();
let jobSeq = 0;

function createJob(title, runner) {
  jobSeq += 1;
  const id = `job-${Date.now()}-${jobSeq}`;
  const job = {
    id,
    title,
    status: 'running',
    logs: [],
    result: null,
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null
  };
  jobs.set(id, job);

  const onLog = (line) => {
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    job.logs.push(`[${stamp}] ${line}`);
  };

  Promise.resolve()
    .then(() => runner(onLog))
    .then((result) => {
      job.status = 'succeeded';
      job.result = result;
      job.finishedAt = new Date().toISOString();
    })
    .catch((err) => {
      const msg = err?.message || String(err);
      onLog(`错误: ${msg}`);
      job.status = 'failed';
      job.error = msg;
      job.finishedAt = new Date().toISOString();
    });

  return job;
}

async function runWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function handleCheck(data = {}) {
  const inventory = scanInventory(dataDir);
  const targetKey = data?.key ? String(data.key) : null;
  const targetSkillDir = data?.skillDir ? String(data.skillDir).trim() : null;
  const isTrackable = (i) =>
    (Boolean(i.repoUrl) ||
      (i.sourceType === 'redskill' && i.redskillSkills && Object.keys(i.redskillSkills).length > 0) ||
      Boolean(i.skillSources && Object.keys(i.skillSources).length > 0)) &&
    i.category !== 'official' &&
    i.category !== 'self';
  const targets = targetKey
    ? inventory.items.filter((i) => i.key === targetKey)
    : inventory.items.filter(isTrackable);

  if (targetKey && targets.length === 0) {
    throw new Error(`未找到扩展: ${targetKey}`);
  }

  const reg = loadRegistry(dataDir);
  await runWithConcurrency(targets, 4, async (item) => {
    const existing = reg.items[item.key] || {};
    let checkRes;
    if (item.sourceType === 'redskill') {
      checkRes = await checkRedSkillItemUpdate(item, existing);
    } else if (item.sourceType === 'multi-source') {
      checkRes = await checkMultiSourcePluginUpdate(item, existing, { targetSkillDir });
    } else if (item.sourceType === 'modelscope' || isModelScopeUrl(item.repoUrl)) {
      checkRes = await checkModelScopeUpdate(item, existing);
    } else {
      checkRes = await checkItemUpdate(item, existing);
    }
    reg.items[item.key] = {
      ...existing,
      key: item.key,
      kind: item.kind,
      id: item.id,
      sourceType:
        checkRes.sourceType ||
        existing.sourceType ||
        item.sourceType ||
        (item.repoUrl ? (isModelScopeUrl(item.repoUrl) ? 'modelscope' : 'github') : null),
      repoUrl: checkRes.repoUrl !== undefined ? checkRes.repoUrl : existing.repoUrl ?? item.repoUrl ?? null,
      branch: checkRes.branch || existing.branch || item.branch || 'main',
      subpath: checkRes.subpath ?? existing.subpath ?? item.subpath ?? '',
      redskillSkills: checkRes.redskillSkills ?? existing.redskillSkills ?? item.redskillSkills ?? null,
      skillSources: checkRes.skillSources ?? existing.skillSources ?? item.skillSources ?? null,
      marketplacePlugins: existing.marketplacePlugins ?? item.marketplacePlugins ?? null,
      adapter: checkRes.adapter || existing.adapter || item.adapter,
      updateMode: existing.updateMode || item.updateMode,
      installedVersion: existing.installedVersion || item.installedVersion || null,
      installedSha: existing.installedSha || item.installedSha || null,
      lastCheckedAt: checkRes.lastCheckedAt,
      latestVersion: checkRes.latestVersion ?? existing.latestVersion ?? null,
      latestSha: checkRes.latestSha ?? existing.latestSha ?? null,
      latestFullSha: checkRes.latestFullSha ?? existing.latestFullSha ?? null,
      latestDate: checkRes.latestDate ?? existing.latestDate ?? null,
      latestSummary: checkRes.latestSummary ?? existing.latestSummary ?? null,
      latestUrl: checkRes.latestUrl !== undefined ? checkRes.latestUrl : existing.latestUrl ?? item.repoUrl ?? null,
      status: checkRes.status,
      lastError: checkRes.lastError || null
    };
  });

  if (!targetKey) {
    reg.lastCheckAllAt = new Date().toISOString();
  }
  saveRegistry(dataDir, reg);
  return getInventoryWithPresets();
}

function readLocalSkillFrontmatter(skillDirPath) {
  try {
    const md = path.join(skillDirPath, 'SKILL.md');
    if (fs.existsSync(md)) {
      return parseFrontmatter(fs.readFileSync(md, 'utf8'));
    }
  } catch {
    // ignore
  }
  return {};
}

async function handleBindSource(data = {}) {
  const key = String(data.key || '').trim();
  const skillDir = data.skillDir ? String(data.skillDir).trim() : null;
  if (!key) {
    throw new Error('key 不能为空');
  }
  const inventory = scanInventory(dataDir);
  const item = inventory.items.find((i) => i.key === key);
  if (!item) {
    throw new Error(`未找到扩展: ${key}`);
  }

  if (data.unbind === true) {
    const reg = loadRegistry(dataDir);
    const existing = reg.items[key] || {};
    if (skillDir) {
      const nextSources = { ...(existing.skillSources || item.skillSources || {}) };
      delete nextSources[skillDir];
      if (Object.keys(nextSources).length === 0) {
        reg.items[key] = {
          ...existing,
          key,
          kind: item.kind,
          id: item.id,
          sourceType: null,
          repoUrl: null,
          skillSources: null,
          adapter: item.kind === 'plugin' ? 'native-plugin' : 'single-skill',
          updateMode: 'untracked',
          installedSha: null,
          latestVersion: null,
          latestSha: null,
          latestFullSha: null,
          latestSummary: null,
          latestUrl: null,
          status: 'untracked',
          lastError: null
        };
      } else {
        const compositeSha = computeMultiSourceSha(nextSources);
        const totalDiskSkills = (item.skills || []).length || Object.keys(nextSources).length;
        const outdated = Object.values(nextSources).filter((v) => v.status === 'update-available');
        const errored = Object.values(nextSources).filter((v) => v.status === 'error');
        const status =
          outdated.length > 0 ? 'update-available' : errored.length > 0 ? 'error' : 'up-to-date';
        reg.items[key] = {
          ...existing,
          key,
          kind: item.kind,
          id: item.id,
          sourceType: 'multi-source',
          repoUrl: null,
          adapter: 'multi-source-pack',
          updateMode: 'auto-update',
          skillSources: nextSources,
          installedVersion: `${totalDiskSkills} skills`,
          installedSha: compositeSha,
          latestVersion: `${totalDiskSkills} skills`,
          latestSha: compositeSha,
          latestSummary: `混合源（${Object.keys(nextSources).length}/${totalDiskSkills} 已绑定）`,
          status,
          lastError: null
        };
      }
    } else {
      reg.items[key] = {
        ...existing,
        key,
        kind: item.kind,
        id: item.id,
        sourceType: null,
        repoUrl: null,
        subpath: '',
        skillSources: null,
        adapter: item.kind === 'plugin' ? 'native-plugin' : 'single-skill',
        updateMode: 'untracked',
        installedSha: null,
        latestVersion: null,
        latestSha: null,
        latestFullSha: null,
        latestSummary: null,
        latestUrl: null,
        status: 'untracked',
        lastError: null
      };
    }
    saveRegistry(dataDir, reg);
    return getInventoryWithPresets();
  }

  const rawUrl = String(data.repoUrl || '').trim();
  if (!rawUrl) {
    throw new Error('repoUrl 不能为空');
  }

  const useModelScope = data.sourceType === 'modelscope' || isModelScopeUrl(rawUrl);
  const parsed = useModelScope ? parseModelScopeUrl(rawUrl, { allowShorthand: true }) : parseGitHubUrl(rawUrl);

  if (skillDir) {
    if (item.kind !== 'plugin') {
      throw new Error('仅 Plugin 类型支持按子 Skill 分别绑定上游源');
    }
    const diskSkill = (item.skills || []).find((s) => s.dirName === skillDir || s.name === skillDir);
    if (!diskSkill) {
      throw new Error(`插件 ${item.displayName} 中未找到子 Skill: ${skillDir}`);
    }
    const targetDirName = diskSkill.dirName || skillDir;
    const reg = loadRegistry(dataDir);
    const existing = reg.items[key] || {};
    const prevSources =
      existing.skillSources && typeof existing.skillSources === 'object' ? { ...existing.skillSources } : {};
    const prevEntry = prevSources[targetDirName] || {};
    const fm = readLocalSkillFrontmatter(path.join(item.path, 'skills', targetDirName));
    const installedVersion = data.installedVersion
      ? String(data.installedVersion).trim()
      : prevEntry.installedVersion || fm.version || diskSkill.version || null;
    const installedSha = data.installedSha
      ? String(data.installedSha).trim()
      : prevEntry.installedSha || null;

    prevSources[targetDirName] = {
      sourceType: useModelScope ? 'modelscope' : 'github',
      repoUrl: parsed.repoUrl,
      branch: data.branch ? String(data.branch).trim() : parsed.branch || null,
      subpath: data.subpath !== undefined ? String(data.subpath).trim() : parsed.subpath || '',
      installedVersion,
      installedSha,
      latestVersion: null,
      latestSha: null,
      latestUrl: parsed.repoUrl,
      status: 'unknown',
      lastError: null
    };

    upsertRegistryItem(dataDir, key, {
      kind: 'plugin',
      id: item.id,
      sourceType: 'multi-source',
      repoUrl: null,
      adapter: 'multi-source-pack',
      updateMode: 'auto-update',
      skillSources: prevSources,
      installedVersion: `${item.skillCount || Object.keys(prevSources).length} skills`
    });

    return handleCheck({ key, skillDir: targetDirName });
  }

  const localFm = item.kind === 'skill' && item.path ? readLocalSkillFrontmatter(item.path) : {};
  const installedVersion = data.installedVersion
    ? String(data.installedVersion).trim()
    : item.installedVersion || localFm.version || null;
  const installedSha = data.installedSha ? String(data.installedSha).trim() : item.installedSha || null;

  if (useModelScope) {
    const adapter = data.adapter || (item.kind === 'skill' ? 'modelscope-skill' : 'modelscope-plugin');
    upsertRegistryItem(dataDir, key, {
      kind: item.kind,
      id: item.id,
      sourceType: 'modelscope',
      repoUrl: parsed.repoUrl,
      branch: data.branch ? String(data.branch).trim() : '',
      subpath: data.subpath !== undefined ? String(data.subpath).trim() : '',
      skillSources: null,
      adapter,
      updateMode: 'auto-update',
      ...(installedVersion ? { installedVersion } : {}),
      ...(installedSha ? { installedSha } : {})
    });
    return handleCheck({ key });
  }

  const adapter =
    data.adapter ||
    (item.kind === 'skill' ? 'single-skill' : item.category === 'community-installer' ? 'external-release' : 'native-plugin');
  const updateMode = item.category === 'community-installer' ? 'release-only' : 'auto-update';

  upsertRegistryItem(dataDir, key, {
    kind: item.kind,
    id: item.id,
    sourceType: 'github',
    repoUrl: parsed.repoUrl,
    branch: data.branch || parsed.branch || 'main',
    subpath: data.subpath !== undefined ? String(data.subpath) : parsed.subpath || '',
    skillSources: null,
    adapter,
    updateMode,
    ...(installedVersion ? { installedVersion } : {}),
    ...(installedSha ? { installedSha } : {})
  });

  return handleCheck({ key });
}

function handleStartUpdate(data = {}) {
  const key = String(data.key || '').trim();
  const skillDir = data.skillDir ? String(data.skillDir).trim() : null;
  if (!key) {
    throw new Error('缺少参数 key');
  }
  const jobTitle = skillDir ? `更新 ${key} (${skillDir})` : `更新 ${key}`;
  const job = createJob(jobTitle, async (onLog) => {
    return updateItem(dataDir, key, onLog, { targetSkillDir: skillDir });
  });
  return { jobId: job.id };
}

function handleStartUpdateAll() {
  const inventory = scanInventory(dataDir);
  const targets = inventory.items.filter(
    (i) => i.status === 'update-available' && i.updateMode === 'auto-update'
  );
  if (targets.length === 0) {
    throw new Error('当前没有可自动更新的扩展');
  }
  const job = createJob(`批量更新 (${targets.length} 项)`, async (onLog) => {
    const results = [];
    for (const t of targets) {
      onLog(`=== 开始更新 ${t.displayName} ===`);
      results.push(await updateItem(dataDir, t.key, onLog));
    }
    return { updatedCount: results.length, results };
  });
  return { jobId: job.id };
}

function handleStartInstallRepo(data = {}) {
  if (!data?.repoUrl) {
    throw new Error('缺少参数 repoUrl');
  }
  const job = createJob(`安装 ${data.repoUrl}`, async (onLog) => {
    return installFromGitHub(dataDir, data, onLog);
  });
  return { jobId: job.id };
}

function handleStartInstallRedSkill(data = {}) {
  if (!data?.identifiers) {
    throw new Error('缺少参数 identifiers');
  }
  const job = createJob(`安装 RedSkill ${data.pluginName || ''}`.trim(), async (onLog) => {
    return installFromRedSkill(dataDir, data, onLog);
  });
  return { jobId: job.id };
}

function handleStartInstallModelScope(data = {}) {
  const raw = data?.inputs || data?.identifiers || data?.repoUrl;
  if (!raw) {
    throw new Error('缺少参数 inputs');
  }
  const job = createJob(`安装魔搭 ${data.pluginName || ''}`.trim(), async (onLog) => {
    return installFromModelScope(dataDir, data, onLog);
  });
  return { jobId: job.id };
}

function handleStartManageRedSkill(data = {}) {
  if (!data?.key) {
    throw new Error('缺少参数 key');
  }
  const job = createJob(`调整 ${data.key} Skill 列表`, async (onLog) => {
    return manageRedSkillPack(dataDir, data, onLog);
  });
  return { jobId: job.id };
}

function handleGetJob(data = {}) {
  const id = String(data.id || '').trim();
  const job = jobs.get(id);
  if (!job) {
    throw new Error(`未找到任务: ${id}`);
  }
  return job;
}

if (!isStandalone && hasSidecarSdkEnv) {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const sidecarApp = new SidecarApp();

  const serveHtml = () =>
    new Response(readUiAsset('index.html'), { contentType: 'text/html; charset=utf-8' });
  sidecarApp.page('/', serveHtml);
  sidecarApp.page('/global', serveHtml);
  sidecarApp.page('/pane', serveHtml);

  for (const [route, meta] of Object.entries(STATIC_ASSETS)) {
    sidecarApp.page(route, () => new Response(readUiAsset(meta.file), { contentType: meta.type }));
    sidecarApp.api(route, () => new Response(readUiAsset(meta.file), { contentType: meta.type }), 'GET');
  }

  sidecarApp.api('/api/health', () => ({ ok: true, version: VERSION, dataDir }), 'GET');
  sidecarApp.api('/api/inventory', () => getInventoryWithPresets(), 'GET');
  sidecarApp.api('/api/job', (data) => handleGetJob(data), 'GET');
  sidecarApp.api('/api/check', (data) => handleCheck(data), 'POST');
  sidecarApp.api('/api/update', (data) => handleStartUpdate(data), 'POST');
  sidecarApp.api('/api/update-all', () => handleStartUpdateAll(), 'POST');
  sidecarApp.api('/api/plugin/toggle', (data) => togglePluginState(dataDir, data?.id, data?.enabled), 'POST');
  sidecarApp.api('/api/presets/apply', (data) => applyPreset(dataDir, data?.presetId), 'POST');
  sidecarApp.api('/api/presets/save', (data) => saveCustomPreset(dataDir, data), 'POST');
  sidecarApp.api('/api/presets/delete', (data) => deleteCustomPreset(dataDir, data?.presetId), 'POST');
  sidecarApp.api('/api/inspect-repo', (data) => inspectGitHubRepo(data?.url, dataDir), 'POST');
  sidecarApp.api('/api/install-repo', (data) => handleStartInstallRepo(data), 'POST');
  sidecarApp.api('/api/bind-source', (data) => handleBindSource(data), 'POST');
  sidecarApp.api('/api/redskill/search', (data) => searchRedSkills(data?.query, data?.limit), 'POST');
  sidecarApp.api('/api/redskill/inspect', (data) => inspectRedSkillIds(data?.identifiers), 'POST');
  sidecarApp.api('/api/redskill/install', (data) => handleStartInstallRedSkill(data), 'POST');
  sidecarApp.api('/api/redskill/manage', (data) => handleStartManageRedSkill(data), 'POST');
  sidecarApp.api('/api/modelscope/inspect', (data) => inspectModelScopeSkills(data?.inputs || data?.url, dataDir), 'POST');
  sidecarApp.api('/api/modelscope/install', (data) => handleStartInstallModelScope(data), 'POST');

  await sidecarApp.run();

  const watchedPaths = [
    path.join(__dirname, 'server.mjs'),
    ...[
      'paths.mjs',
      'registry.mjs',
      'scanner.mjs',
      'lifecycle.mjs',
      'github.mjs',
      'modelscope.mjs',
      'redskill.mjs',
      'recycle.mjs',
      'installer.mjs'
    ].map((f) => path.join(__dirname, 'lib', f))
  ];
  const readCodeSig = () =>
    watchedPaths
      .map((p) => {
        try {
          const st = fs.statSync(p);
          return `${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch {
          return 'missing';
        }
      })
      .join('|');
  const bootSig = readCodeSig();
  const watchTimer = setInterval(async () => {
    const curSig = readCodeSig();
    if (curSig !== bootSig && !curSig.includes('missing')) {
      clearInterval(watchTimer);
      try {
        await sidecarApp.close();
      } catch {}
      process.exit(0);
    }
  }, 3000);
  if (typeof watchTimer.unref === 'function') watchTimer.unref();
} else {
  const port = portFlag !== '' ? parseInt(portFlag, 10) : 0;

  const sendJson = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET') {
      if (url.pathname === '/' || url.pathname === '/global' || url.pathname === '/pane') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(readUiAsset('index.html'));
        return;
      }
      if (url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end('window.sidecar = window.sidecar || {};');
        return;
      }
      if (STATIC_ASSETS[url.pathname]) {
        const meta = STATIC_ASSETS[url.pathname];
        res.writeHead(200, { 'Content-Type': meta.type });
        res.end(readUiAsset(meta.file));
        return;
      }
      if (url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, version: VERSION, dataDir });
        return;
      }
      if (url.pathname === '/api/inventory') {
        try {
          sendJson(res, 200, getInventoryWithPresets());
        } catch (err) {
          sendJson(res, 500, { error: err?.message || String(err) });
        }
        return;
      }
      if (url.pathname === '/api/job') {
        try {
          sendJson(res, 200, handleGetJob({ id: url.searchParams.get('id') }));
        } catch (err) {
          sendJson(res, 404, { error: err?.message || String(err) });
        }
        return;
      }
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', async () => {
        try {
          const data = body ? JSON.parse(body) : {};
          if (url.pathname === '/api/check') {
            sendJson(res, 200, await handleCheck(data));
            return;
          }
          if (url.pathname === '/api/update') {
            sendJson(res, 200, handleStartUpdate(data));
            return;
          }
          if (url.pathname === '/api/update-all') {
            sendJson(res, 200, handleStartUpdateAll());
            return;
          }
          if (url.pathname === '/api/plugin/toggle') {
            sendJson(res, 200, await togglePluginState(dataDir, data?.id, data?.enabled));
            return;
          }
          if (url.pathname === '/api/presets/apply') {
            sendJson(res, 200, await applyPreset(dataDir, data?.presetId));
            return;
          }
          if (url.pathname === '/api/presets/save') {
            sendJson(res, 200, saveCustomPreset(dataDir, data));
            return;
          }
          if (url.pathname === '/api/presets/delete') {
            sendJson(res, 200, deleteCustomPreset(dataDir, data?.presetId));
            return;
          }
          if (url.pathname === '/api/inspect-repo') {
            sendJson(res, 200, await inspectGitHubRepo(data?.url, dataDir));
            return;
          }
          if (url.pathname === '/api/install-repo') {
            sendJson(res, 200, handleStartInstallRepo(data));
            return;
          }
          if (url.pathname === '/api/bind-source') {
            sendJson(res, 200, await handleBindSource(data));
            return;
          }
          if (url.pathname === '/api/redskill/search') {
            sendJson(res, 200, await searchRedSkills(data?.query, data?.limit));
            return;
          }
          if (url.pathname === '/api/redskill/inspect') {
            sendJson(res, 200, await inspectRedSkillIds(data?.identifiers));
            return;
          }
          if (url.pathname === '/api/redskill/install') {
            sendJson(res, 200, handleStartInstallRedSkill(data));
            return;
          }
          if (url.pathname === '/api/redskill/manage') {
            sendJson(res, 200, handleStartManageRedSkill(data));
            return;
          }
          if (url.pathname === '/api/modelscope/inspect') {
            sendJson(res, 200, await inspectModelScopeSkills(data?.inputs || data?.url, dataDir));
            return;
          }
          if (url.pathname === '/api/modelscope/install') {
            sendJson(res, 200, handleStartInstallModelScope(data));
            return;
          }
          sendJson(res, 404, { error: 'Not found' });
        } catch (err) {
          sendJson(res, 500, { error: err?.message || String(err) });
        }
      });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(Number.isNaN(port) ? 0 : port, '127.0.0.1', () => {
    const addr = server.address();
    console.log(`[extension-hub standalone] listening on http://127.0.0.1:${addr.port}`);
  });
}
