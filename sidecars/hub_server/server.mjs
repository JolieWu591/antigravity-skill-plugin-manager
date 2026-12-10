import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkItemUpdate, parseGitHubUrl } from './lib/github.mjs';
import {
  inspectGitHubRepo,
  inspectRedSkillIds,
  installFromGitHub,
  installFromRedSkill,
  manageRedSkillPack,
  updateItem
} from './lib/installer.mjs';
import { resolveDataDir } from './lib/paths.mjs';
import { checkRedSkillItemUpdate, searchRedSkills } from './lib/redskill.mjs';
import { loadRegistry, saveRegistry, upsertRegistryItem } from './lib/registry.mjs';
import { scanInventory } from './lib/scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'ui');
const ASSETS_LOGO = path.resolve(__dirname, '../../assets/logo.svg');
const VERSION = '1.2.0';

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
  const isTrackable = (i) =>
    (Boolean(i.repoUrl) ||
      (i.sourceType === 'redskill' && i.redskillSkills && Object.keys(i.redskillSkills).length > 0)) &&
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
    const checkRes =
      item.sourceType === 'redskill'
        ? await checkRedSkillItemUpdate(item, existing)
        : await checkItemUpdate(item, existing);
    reg.items[item.key] = {
      ...existing,
      key: item.key,
      kind: item.kind,
      id: item.id,
      sourceType: checkRes.sourceType || existing.sourceType || item.sourceType || (item.repoUrl ? 'github' : null),
      repoUrl: checkRes.repoUrl !== undefined ? checkRes.repoUrl : existing.repoUrl || item.repoUrl || null,
      branch: checkRes.branch || existing.branch || item.branch || 'main',
      subpath: checkRes.subpath ?? existing.subpath ?? item.subpath ?? '',
      redskillSkills: checkRes.redskillSkills ?? existing.redskillSkills ?? item.redskillSkills ?? null,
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
      latestUrl: checkRes.latestUrl ?? existing.latestUrl ?? item.repoUrl ?? null,
      status: checkRes.status,
      lastError: checkRes.lastError || null
    };
  });

  if (!targetKey) {
    reg.lastCheckAllAt = new Date().toISOString();
  }
  saveRegistry(dataDir, reg);
  return scanInventory(dataDir);
}

async function handleBindSource(data = {}) {
  const key = String(data.key || '').trim();
  const rawUrl = String(data.repoUrl || '').trim();
  if (!key || !rawUrl) {
    throw new Error('key 与 repoUrl 不能为空');
  }
  const inventory = scanInventory(dataDir);
  const item = inventory.items.find((i) => i.key === key);
  if (!item) {
    throw new Error(`未找到扩展: ${key}`);
  }
  const parsed = parseGitHubUrl(rawUrl);
  const adapter =
    data.adapter ||
    (item.kind === 'skill' ? 'single-skill' : item.category === 'community-installer' ? 'external-release' : 'native-plugin');
  const updateMode = item.category === 'community-installer' ? 'release-only' : 'auto-update';

  upsertRegistryItem(dataDir, key, {
    kind: item.kind,
    id: item.id,
    repoUrl: parsed.repoUrl,
    branch: data.branch || parsed.branch || 'main',
    subpath: data.subpath !== undefined ? String(data.subpath) : parsed.subpath || '',
    adapter,
    updateMode
  });

  return handleCheck({ key });
}

function handleStartUpdate(data = {}) {
  const key = String(data.key || '').trim();
  if (!key) {
    throw new Error('缺少参数 key');
  }
  const job = createJob(`更新 ${key}`, async (onLog) => {
    return updateItem(dataDir, key, onLog);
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
  sidecarApp.api('/api/inventory', () => scanInventory(dataDir), 'GET');
  sidecarApp.api('/api/job', (data) => handleGetJob(data), 'GET');
  sidecarApp.api('/api/check', (data) => handleCheck(data), 'POST');
  sidecarApp.api('/api/update', (data) => handleStartUpdate(data), 'POST');
  sidecarApp.api('/api/update-all', () => handleStartUpdateAll(), 'POST');
  sidecarApp.api('/api/inspect-repo', (data) => inspectGitHubRepo(data?.url, dataDir), 'POST');
  sidecarApp.api('/api/install-repo', (data) => handleStartInstallRepo(data), 'POST');
  sidecarApp.api('/api/bind-source', (data) => handleBindSource(data), 'POST');
  sidecarApp.api('/api/redskill/search', (data) => searchRedSkills(data?.query, data?.limit), 'POST');
  sidecarApp.api('/api/redskill/inspect', (data) => inspectRedSkillIds(data?.identifiers), 'POST');
  sidecarApp.api('/api/redskill/install', (data) => handleStartInstallRedSkill(data), 'POST');
  sidecarApp.api('/api/redskill/manage', (data) => handleStartManageRedSkill(data), 'POST');

  await sidecarApp.run();

  const watchedPaths = [
    path.join(__dirname, 'server.mjs'),
    ...['paths.mjs', 'registry.mjs', 'scanner.mjs', 'github.mjs', 'redskill.mjs', 'recycle.mjs', 'installer.mjs'].map((f) =>
      path.join(__dirname, 'lib', f)
    )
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
          sendJson(res, 200, scanInventory(dataDir));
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
