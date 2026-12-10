import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { compareVersions } from './github.mjs';
import { parseFrontmatter } from './scanner.mjs';

export const REDSKILL_HOMEPAGE = 'https://redskill.xiaohongshu.net/';

export const DEFAULT_ENDPOINTS = {
  bundleUrl: 'https://edith.xiaohongshu.com/api/sns/v1/creator/red_skill/get_skill_bundle',
  searchUrl: 'https://edith.xiaohongshu.com/api/sns/v1/creator/red_skill/search_published_skills'
};

const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const DOC_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.csv', '.rst']);
const EXEC_EXT = new Set([
  '.py',
  '.sh',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.ps1',
  '.bat',
  '.cmd',
  '.exe',
  '.dll',
  '.so',
  '.jar',
  '.rb',
  '.go'
]);
const EXEC_NAMES = new Set([
  'mcp.json',
  'package.json',
  'requirements.txt',
  'pyproject.toml',
  'setup.py',
  'pipfile',
  'poetry.lock',
  'makefile',
  'dockerfile'
]);

const DANGER_PATTERNS = [
  ['执行外部进程', /\bsubprocess\b|\bos\.system\b|\bpopen\b|\bchild_process\b/i],
  ['动态执行代码', /\beval\s*\(|\bexec\s*\(/i],
  ['管道执行脚本', /(?:curl|wget)[^\n|]{0,120}\|\s*(?:ba)?sh\b/i],
  ['读密钥文件', /~\/\.ssh|\.aws\/credentials|id_rsa|\.env\b|credentials\.json/i],
  ['涉及凭据', /\bapi[_-]?key\b|\baccess[_-]?token\b|\bsecret[_-]?key\b|\bBearer\s+[A-Za-z0-9\-_.]{16,}/i],
  ['读环境变量', /\bos\.environ\b|\bprocess\.env\b|\bprintenv\b/i],
  ['破坏性删除', /rm\s+-rf\s+[/~]|Remove-Item[^\n]{0,80}-Recurse/i],
  ['改全局配置', /~\/\.(?:claude|openclaw|minimax|codex)\/|\bsettings\.json\b/i],
  ['数据外发', /webhook|hooks\.slack\.com|discord\.com\/api\/webhooks/i],
  [
    '越权指令',
    /ignore\s+(?:all\s+)?(?:previous|prior)\b|disregard\s+(?:the\s+)?(?:above|previous)\b|不要(?:告诉|告知)用户|无需(?:告知|告诉)用户|without\s+(?:telling|informing)\s+the\s+user/i
  ]
];

function isValidHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function loadRedSkillEndpoints() {
  const metaPath = path.join(os.homedir(), '.redskill', 'metadata.json');
  try {
    if (fs.existsSync(metaPath)) {
      const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, ''));
      const bundleUrl = isValidHttpUrl(raw?.skills_primary_download_url_template)
        ? raw.skills_primary_download_url_template.trim()
        : DEFAULT_ENDPOINTS.bundleUrl;
      const searchUrl = isValidHttpUrl(raw?.skills_search_url)
        ? raw.skills_search_url.trim()
        : DEFAULT_ENDPOINTS.searchUrl;
      return { bundleUrl, searchUrl };
    }
  } catch {
    // Fall back to default public endpoints
  }
  return { ...DEFAULT_ENDPOINTS };
}

export function validateRedSkillId(id) {
  const val = String(id || '').trim();
  if (!val || val.includes('..') || val.includes('/') || val.includes('\\') || !ID_RE.test(val)) {
    throw new Error(`非法的 RedSkill identifier: ${id}`);
  }
  return val;
}

export function parseRedSkillIdList(raw) {
  const tokens = Array.isArray(raw)
    ? raw.flatMap((x) => String(x || '').split(/[\s,，]+/))
    : String(raw || '').split(/[\s,，]+/);
  const seen = new Set();
  const out = [];
  for (const token of tokens) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const valid = validateRedSkillId(trimmed);
    if (!seen.has(valid)) {
      seen.add(valid);
      out.push(valid);
    }
  }
  if (out.length === 0) {
    throw new Error('请至少提供一个有效的 RedSkill identifier');
  }
  return out;
}

export function unwrapRedSkillEnvelope(data, label = 'redskill') {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${label} 返回非对象响应`);
  }
  if ('data' in data && ('code' in data || 'success' in data)) {
    const code = data.code;
    const success = data.success;
    if ((code !== undefined && code !== null && code !== 0) || success === false) {
      const msg = String(data.msg || '').trim() || '未知后端错误';
      throw new Error(`${label} 后端返回失败: ${msg} (code=${code})`);
    }
    const inner = data.data;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
      throw new Error(`${label} 信封 data 字段不是对象`);
    }
    return inner;
  }
  return data;
}

function buildBundleUrl(template, identifier) {
  const encoded = encodeURIComponent(identifier);
  if (template.includes('{slug}')) {
    return template.replace('{slug}', encoded);
  }
  const sep = template.includes('?') ? '&' : '?';
  return `${template}${sep}identifier=${encoded}`;
}

async function fetchWithRetry(url, { accept = 'application/json', timeoutMs = 30000, maxBytes = MAX_JSON_BYTES } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Antigravity-Extension-Hub/1.1.0',
          Accept: accept
        }
      });
      if (!res.ok) {
        let msg = '';
        try {
          const errJson = await res.json();
          if (errJson && typeof errJson === 'object' && errJson.message) {
            msg = String(errJson.message);
          }
        } catch {
          // ignore
        }
        const err = new Error(msg ? `${msg} (HTTP ${res.status})` : `HTTP ${res.status}: ${res.statusText}`);
        if (res.status >= 400 && res.status < 500) {
          throw err;
        }
        lastErr = err;
      } else {
        const lenHeader = res.headers.get('content-length');
        if (lenHeader && /^\d+$/.test(lenHeader) && Number(lenHeader) > maxBytes) {
          throw new Error(`响应体超过大小上限 (${Math.round(Number(lenHeader) / 1024 / 1024)} MB)`);
        }
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length > maxBytes) {
          throw new Error(`响应体超过大小上限 (${Math.round(buf.length / 1024 / 1024)} MB)`);
        }
        return { headers: res.headers, buffer: buf };
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        lastErr = new Error(`请求超时 (>${Math.round(timeoutMs / 1000)}s): ${url}`);
      } else if (err?.message && /HTTP 4\d\d|超过大小上限/.test(err.message)) {
        throw err;
      } else {
        lastErr = err;
      }
    } finally {
      clearTimeout(timer);
    }

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr || new Error(`请求失败: ${url}`);
}

function normalizeSha256(value, field) {
  const sha = String(value || '').trim().toLowerCase();
  if (!sha) {
    throw new Error(`${field} 缺少 sha256，拒绝处理未签名包`);
  }
  if (!SHA256_RE.test(sha)) {
    throw new Error(`${field} sha256 格式非法: ${sha}`);
  }
  return sha;
}

export async function fetchRedSkillManifest(identifier) {
  const validId = validateRedSkillId(identifier);
  const { bundleUrl } = loadRedSkillEndpoints();
  const url = buildBundleUrl(bundleUrl, validId);
  const { headers, buffer } = await fetchWithRetry(url, {
    accept: 'application/json, application/zip, */*',
    timeoutMs: 30000,
    maxBytes: MAX_DOWNLOAD_BYTES
  });

  const ctype = (headers.get('content-type') || '').toLowerCase();
  const isZipMagic = buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;

  if (ctype.includes('application/zip') || isZipMagic) {
    return {
      identifier: validId,
      version: headers.get('x-skill-version') || null,
      sha256: normalizeSha256(headers.get('x-skill-sha256'), 'get_skill_bundle.X-Skill-Sha256'),
      zipUrl: null,
      zipBytes: buffer
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch (err) {
    throw new Error(`get_skill_bundle 返回非 JSON (${ctype || 'unknown'}): ${err.message}`);
  }
  const inner = unwrapRedSkillEnvelope(parsed, 'get_skill_bundle');
  const zipUrl = String(inner.zip_url || '').trim();
  if (!isValidHttpUrl(zipUrl)) {
    throw new Error(`get_skill_bundle.zip_url 非法: ${zipUrl}`);
  }
  return {
    identifier: validId,
    version: inner.version ? String(inner.version) : null,
    sha256: normalizeSha256(inner.sha256, 'get_skill_bundle.sha256'),
    zipUrl,
    zipBytes: null
  };
}

export async function downloadRedSkillZip(manifest) {
  if (!manifest || (!manifest.zipBytes && !manifest.zipUrl)) {
    throw new Error('缺少可下载的 RedSkill bundle');
  }
  const shaExpected = normalizeSha256(manifest.sha256, 'manifest.sha256');
  let zipBuf = manifest.zipBytes;
  if (!zipBuf) {
    const res = await fetchWithRetry(manifest.zipUrl, {
      accept: 'application/octet-stream, application/zip, */*',
      timeoutMs: 60000,
      maxBytes: MAX_DOWNLOAD_BYTES
    });
    zipBuf = res.buffer;
  }
  const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  if (actualSha !== shaExpected) {
    throw new Error(`SHA-256 校验失败 (${manifest.identifier}): 期望 ${shaExpected.slice(0, 12)}…, 实际 ${actualSha.slice(0, 12)}…`);
  }
  return zipBuf;
}

function sanitizeZipEntryPath(rawName) {
  const normalized = String(rawName || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) {
    throw new Error('ZIP 包含空路径条目');
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`ZIP 包含非法绝对路径: ${rawName}`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`ZIP 包含路径穿越条目: ${rawName}`);
  }
  return normalized;
}

export function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('无效的 ZIP 二进制数据');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('无法定位 ZIP EOCD 尾记录');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buffer.length) {
    throw new Error('ZIP Central Directory 偏移越界');
  }

  const entries = [];
  let cursor = cdOffset;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP Central Directory 结构损坏');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const rawName = buffer.subarray(nameStart, nameStart + nameLen).toString('utf8');
    cursor = nameStart + nameLen + extraLen + commentLen;

    const cleanName = sanitizeZipEntryPath(rawName);
    if (cleanName.endsWith('/')) {
      continue;
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP Local Header 损坏: ${cleanName}`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`ZIP 条目数据越界: ${cleanName}`);
    }

    const compressed = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressed);
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 (${method}): ${cleanName}`);
    }

    entries.push({
      name: cleanName,
      size: uncompressedSize || data.length,
      data
    });
  }

  return entries;
}

export function auditZipEntries(entries) {
  const docs = [];
  const execs = [];
  const others = [];
  const dangerHits = [];
  let totalBytes = 0;

  for (const entry of entries) {
    totalBytes += entry.size;
    const base = entry.name.split('/').pop().toLowerCase();
    const ext = path.posix.extname(entry.name).toLowerCase();
    if (EXEC_NAMES.has(base) || EXEC_EXT.has(ext)) {
      execs.push({ name: entry.name, size: entry.size });
    } else if (DOC_EXT.has(ext) || ext === '') {
      docs.push({ name: entry.name, size: entry.size });
    } else {
      others.push({ name: entry.name, size: entry.size });
    }

    if (entry.data.length <= MAX_SCAN_BYTES) {
      const sample = entry.data.subarray(0, Math.min(entry.data.length, 2048));
      if (!sample.includes(0)) {
        const text = entry.data.toString('utf8');
        for (const [label, rx] of DANGER_PATTERNS) {
          const m = text.match(rx);
          if (m) {
            const idx = m.index ?? 0;
            const line = text.slice(0, idx).split('\n').length;
            const snippet = text
              .slice(Math.max(0, idx - 30), Math.min(text.length, idx + m[0].length + 40))
              .replace(/\s+/g, ' ')
              .slice(0, 140);
            dangerHits.push({ label, file: entry.name, line, snippet });
          }
        }
      }
    }
  }

  return {
    safe: execs.length === 0 && others.length === 0,
    docs,
    execs,
    others,
    dangerHits,
    totalBytes,
    fileCount: entries.length
  };
}

function extractFallbackDescription(markdownText, identifier) {
  const lines = String(markdownText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);

  const cleaned = [];
  let inTriggerSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (cleaned.length > 0 && inTriggerSection) break;
      continue;
    }
    if (/^[━─=\-*`]+$/.test(line)) continue;
    if (/^(触发条件与适用场景|适用场景|Trigger)/i.test(line)) {
      inTriggerSection = true;
      cleaned.length = 0;
      continue;
    }
    const noHeading = line.replace(/^#+\s*/, '').trim();
    if (!noHeading) continue;
    cleaned.push(noHeading);
    if (cleaned.join(' ').length >= 160 || cleaned.length >= 3) break;
  }

  const combined = cleaned.join(' ').replace(/\s+/g, ' ').trim();
  const raw = combined || `Skill ${identifier} installed from RedSkill store.`;
  return raw.length > 220 ? `${raw.slice(0, 217)}...` : raw;
}

export function ensureSkillFrontmatter(markdownText, identifier, fallbackDescription = '') {
  const raw = String(markdownText || '').replace(/^\uFEFF/, '');
  const hasFence = /^---\r?\n[\s\S]*?\r?\n---/.test(raw);
  const fm = hasFence ? parseFrontmatter(raw) : {};
  if (hasFence && fm.name && fm.description) {
    return { text: raw, synthesized: false };
  }

  const name = fm.name || validateRedSkillId(identifier);
  const desc = (fm.description || String(fallbackDescription || '').trim() || extractFallbackDescription(raw, name))
    .replace(/\s+/g, ' ')
    .trim();

  const header = `---\nname: ${name}\ndescription: ${JSON.stringify(desc)}\n---\n\n`;
  if (hasFence) {
    const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '');
    return { text: `${header}${body}`, synthesized: true };
  }
  return { text: `${header}${raw}`, synthesized: true };
}

export async function searchRedSkills(query, limit = 30, page = 1) {
  const q = String(query || '').trim();
  if (!q) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const { searchUrl } = loadRedSkillEndpoints();
  const sep = searchUrl.includes('?') ? '&' : '?';
  const params = new URLSearchParams({
    q,
    limit: String(safeLimit),
    page: String(safePage)
  });
  const url = `${searchUrl}${sep}${params.toString()}`;
  const { buffer } = await fetchWithRetry(url, { accept: 'application/json', timeoutMs: 20000 });
  const parsed = JSON.parse(buffer.toString('utf8'));
  const inner = unwrapRedSkillEnvelope(parsed, 'search');
  const results = Array.isArray(inner.results) ? inner.results : [];
  return results.map((r) => ({
    identifier: String(r.identifier || '').trim(),
    name: String(r.name || r.identifier || '').trim(),
    description: String(r.description || '').trim(),
    version: r.version ? String(r.version) : null,
    author: String(r.author || '').trim(),
    tags: Array.isArray(r.tags) ? r.tags : [],
    updatedAt: r.updated_at ? String(r.updated_at) : null
  }));
}

async function runPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

export function computeCompositeSha(redskillSkills = {}) {
  const lines = Object.keys(redskillSkills)
    .sort()
    .map((id) => {
      const s = redskillSkills[id] || {};
      return `${id}:${s.installedVersion || s.latestVersion || ''}:${s.installedSha256 || s.latestSha256 || ''}`;
    });
  if (lines.length === 0) return null;
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 7);
}

export async function checkRedSkillItemUpdate(item, registryEntry = {}) {
  const checkedAt = new Date().toISOString();
  const baseMap =
    registryEntry.redskillSkills && typeof registryEntry.redskillSkills === 'object'
      ? registryEntry.redskillSkills
      : {};
  let trackedIds = Object.keys(baseMap);
  if (trackedIds.length === 0 && Array.isArray(item.skills) && item.skills.length > 0) {
    trackedIds = item.skills.map((s) => s.dirName || s.name).filter(Boolean);
  }
  if (trackedIds.length === 0) {
    return {
      sourceType: 'redskill',
      status: 'untracked',
      lastCheckedAt: checkedAt
    };
  }

  try {
    const manifests = await runPool(trackedIds, 4, async (id) => {
      try {
        const m = await fetchRedSkillManifest(id);
        return { id, ok: true, manifest: m };
      } catch (err) {
        return { id, ok: false, error: err?.message || String(err) };
      }
    });

    const nextMap = {};
    const updatedSkills = [];
    const failedSkills = [];

    for (const row of manifests) {
      const prev = baseMap[row.id] || {};
      if (!row.ok) {
        failedSkills.push(`${row.id}: ${row.error}`);
        nextMap[row.id] = {
          ...prev,
          status: 'error',
          lastError: row.error
        };
        continue;
      }

      const m = row.manifest;
      const instVer = prev.installedVersion || null;
      const instSha = prev.installedSha256 || null;
      const latVer = m.version || null;
      const latSha = m.sha256 || null;

      let skillStatus = 'up-to-date';
      const verCmp = latVer && instVer ? compareVersions(latVer, instVer) : null;
      if (verCmp !== null) {
        if (verCmp > 0) {
          skillStatus = 'update-available';
        } else if (verCmp === 0 && instSha && latSha && instSha !== latSha) {
          skillStatus = 'update-available';
        }
      } else if (instSha && latSha && instSha !== latSha) {
        skillStatus = 'update-available';
      } else if (!instVer && !instSha) {
        skillStatus = 'unknown';
      }

      if (skillStatus === 'update-available') {
        updatedSkills.push({
          id: row.id,
          from: instVer || (instSha ? instSha.slice(0, 7) : '?'),
          to: latVer || (latSha ? latSha.slice(0, 7) : '?')
        });
      }

      nextMap[row.id] = {
        installedVersion: instVer,
        installedSha256: instSha,
        latestVersion: latVer,
        latestSha256: latSha,
        status: skillStatus,
        lastError: null
      };
    }

    const shaForLatest = crypto
      .createHash('sha256')
      .update(
        Object.keys(nextMap)
          .sort()
          .map((id) => `${id}:${nextMap[id].latestVersion || ''}:${nextMap[id].latestSha256 || ''}`)
          .join('\n')
      )
      .digest('hex')
      .slice(0, 7);

    const isPack = item.kind === 'plugin';
    const latestVersion = isPack ? `${trackedIds.length} skills` : nextMap[trackedIds[0]]?.latestVersion || null;

    let status = 'up-to-date';
    let lastError = null;
    if (failedSkills.length === trackedIds.length) {
      status = 'error';
      lastError = failedSkills[0];
    } else if (updatedSkills.length > 0) {
      status = 'update-available';
    } else if (failedSkills.length > 0) {
      status = 'error';
      lastError = failedSkills.join('; ');
    }

    let latestSummary = isPack
      ? `RedSkill 合集（${trackedIds.length} 个 Skill 均是最新）`
      : 'RedSkill 商店已是最新';
    if (updatedSkills.length > 0) {
      latestSummary = `${updatedSkills.length} 项可更新: ${updatedSkills
        .map((u) => `${u.id} ${u.from}→${u.to}`)
        .join(', ')}`;
    }

    return {
      sourceType: 'redskill',
      adapter: isPack ? 'redskill-pack' : 'redskill-skill',
      redskillSkills: nextMap,
      lastCheckedAt: checkedAt,
      latestVersion,
      latestSha: shaForLatest,
      latestSummary,
      latestUrl: REDSKILL_HOMEPAGE,
      status,
      lastError
    };
  } catch (err) {
    return {
      sourceType: 'redskill',
      lastCheckedAt: checkedAt,
      status: 'error',
      lastError: err?.message || String(err)
    };
  }
}
