import crypto from 'node:crypto';
import { checkItemUpdate, compareVersions, getRemoteHeadSha } from './github.mjs';
import { parseFrontmatter } from './scanner.mjs';

export const MODELSCOPE_HOMEPAGE = 'https://www.modelscope.cn/skills';

const MODELSCOPE_SKILL_URL_RE =
  /^https:\/\/(?:www\.)?modelscope\.cn\/skills\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i;
const SHORTHAND_RE = /^@?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/;

export function isModelScopeUrl(input) {
  if (typeof input !== 'string') return false;
  return MODELSCOPE_SKILL_URL_RE.test(input.trim());
}

export function parseModelScopeUrl(input, { allowShorthand = false } = {}) {
  if (typeof input !== 'string') {
    throw new Error('魔搭 Skill 地址必须是字符串');
  }
  const trimmed = input.trim();
  if (!trimmed || /[\s;&|`$<>\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error('非法的魔搭 Skill 地址');
  }

  const m = trimmed.match(MODELSCOPE_SKILL_URL_RE);
  if (m) {
    const owner = m[1];
    const slug = m[2].replace(/\.git$/i, '');
    if (!owner || !slug) {
      throw new Error('魔搭 Skill 地址缺少作者或标识');
    }
    return {
      provider: 'modelscope',
      owner,
      slug,
      repoUrl: `https://www.modelscope.cn/skills/${owner}/${slug}`,
      gitUrl: `https://www.modelscope.cn/skills/${owner}/${slug}.git`,
      branch: null,
      subpath: ''
    };
  }

  if (allowShorthand) {
    const sm = trimmed.match(SHORTHAND_RE);
    if (sm) {
      const owner = sm[1];
      const slug = sm[2].replace(/\.git$/i, '');
      return {
        provider: 'modelscope',
        owner,
        slug,
        repoUrl: `https://www.modelscope.cn/skills/${owner}/${slug}`,
        gitUrl: `https://www.modelscope.cn/skills/${owner}/${slug}.git`,
        branch: null,
        subpath: ''
      };
    }
  }

  throw new Error('仅支持 https://www.modelscope.cn/skills/<owner>/<slug> 或 <owner>/<slug>');
}

export function parseModelScopeInputList(raw) {
  const tokens = Array.isArray(raw)
    ? raw.flatMap((x) => String(x || '').split(/[\s,，]+/))
    : String(raw || '').split(/[\s,，]+/);
  const seen = new Set();
  const out = [];

  for (const token of tokens) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const parsed = parseModelScopeUrl(trimmed, { allowShorthand: true });
    const dedupKey = `${parsed.owner.toLowerCase()}/${parsed.slug.toLowerCase()}`;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      out.push(parsed);
    }
  }

  if (out.length === 0) {
    throw new Error('请至少提供一个有效的魔搭 Skill 地址或 <owner>/<slug>');
  }
  return out;
}

export async function fetchModelScopeRawText(owner, slug, ref, relPath) {
  const cleanRel = String(relPath || '')
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `https://www.modelscope.cn/skills/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}/resolve/${encodeURIComponent(ref)}/${cleanRel}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Antigravity-Extension-Hub/1.3.0' }
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function computeMultiSourceSha(skillSources = {}) {
  const keys = Object.keys(skillSources || {}).sort();
  const payload = keys
    .map((dir) => {
      const e = skillSources[dir] || {};
      const sha = e.latestSha || e.installedSha || '';
      const ver = e.latestVersion || e.installedVersion || '';
      return `${dir}:${e.sourceType || ''}:${sha}:${ver}`;
    })
    .join('\n');
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 7);
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function checkModelScopeUpdate(item, registryEntry = {}) {
  const checkedAt = new Date().toISOString();
  const rawUrl = registryEntry.repoUrl || item.repoUrl;
  if (!rawUrl) {
    return {
      sourceType: 'modelscope',
      status: 'untracked',
      lastCheckedAt: checkedAt
    };
  }

  try {
    const parsed = parseModelScopeUrl(rawUrl, { allowShorthand: true });
    const branch = registryEntry.branch || item.branch || parsed.branch || null;
    const subpath = registryEntry.subpath ?? item.subpath ?? parsed.subpath ?? '';
    const adapter = registryEntry.adapter || item.adapter || 'modelscope-skill';

    const { sha, shortSha, resolvedBranch } = await getRemoteHeadSha(parsed.gitUrl, branch);

    const skillPath = subpath ? `${subpath}/SKILL.md` : 'SKILL.md';
    const skillText = await fetchModelScopeRawText(parsed.owner, parsed.slug, sha, skillPath);
    let latestVersion = null;
    if (skillText) {
      const fm = parseFrontmatter(skillText);
      if (fm.version) latestVersion = String(fm.version);
    }

    const installedVersion = registryEntry.installedVersion || item.installedVersion || null;
    const installedSha = registryEntry.installedSha || item.installedSha || null;

    let status = 'unknown';
    const verCmp = latestVersion && installedVersion ? compareVersions(latestVersion, installedVersion) : null;
    const shaMatches =
      Boolean(installedSha) &&
      (sha.toLowerCase().startsWith(installedSha.toLowerCase()) ||
        installedSha.toLowerCase().startsWith(shortSha.toLowerCase()));

    if (verCmp !== null) {
      if (verCmp > 0) {
        status = 'update-available';
      } else if (verCmp === 0 && installedSha && !shaMatches) {
        status = 'update-available';
      } else {
        status = 'up-to-date';
      }
    } else if (installedSha) {
      status = shaMatches ? 'up-to-date' : 'update-available';
    } else if (latestVersion || shortSha) {
      status = 'unknown';
    }

    const latestSummary = latestVersion ? `魔搭 v${latestVersion} (@${shortSha})` : `魔搭 @${shortSha}`;

    return {
      sourceType: 'modelscope',
      repoUrl: parsed.repoUrl,
      branch: resolvedBranch,
      subpath,
      adapter,
      lastCheckedAt: checkedAt,
      latestVersion,
      latestSha: shortSha,
      latestFullSha: sha,
      latestDate: null,
      latestSummary,
      latestUrl: parsed.repoUrl,
      status,
      lastError: null
    };
  } catch (err) {
    return {
      sourceType: 'modelscope',
      lastCheckedAt: checkedAt,
      status: 'error',
      lastError: err?.message || String(err)
    };
  }
}

export async function checkMultiSourcePluginUpdate(
  item,
  registryEntry = {},
  { targetSkillDir = null } = {}
) {
  const checkedAt = new Date().toISOString();
  const baseMap =
    registryEntry.skillSources && typeof registryEntry.skillSources === 'object'
      ? { ...registryEntry.skillSources }
      : {};
  const allDirs = Object.keys(baseMap);
  if (allDirs.length === 0) {
    return {
      sourceType: 'multi-source',
      status: 'untracked',
      lastCheckedAt: checkedAt
    };
  }

  const dirsToCheck = targetSkillDir && baseMap[targetSkillDir] ? [targetSkillDir] : allDirs;
  const rows = await runPool(dirsToCheck, 4, async (dir) => {
    const entry = baseMap[dir] || {};
    if (entry.sourceType === 'modelscope' || isModelScopeUrl(entry.repoUrl)) {
      const res = await checkModelScopeUpdate(
        {
          repoUrl: entry.repoUrl,
          branch: entry.branch,
          subpath: entry.subpath,
          adapter: 'modelscope-skill',
          installedVersion: entry.installedVersion,
          installedSha: entry.installedSha
        },
        entry
      );
      return { dir, res };
    }
    const res = await checkItemUpdate(
      {
        repoUrl: entry.repoUrl,
        branch: entry.branch,
        subpath: entry.subpath,
        adapter: 'single-skill',
        installedVersion: entry.installedVersion,
        installedSha: entry.installedSha
      },
      entry
    );
    return { dir, res };
  });

  const nextMap = { ...baseMap };
  for (const { dir, res } of rows) {
    const prev = baseMap[dir] || {};
    nextMap[dir] = {
      ...prev,
      sourceType: res.sourceType || prev.sourceType || (isModelScopeUrl(prev.repoUrl) ? 'modelscope' : 'github'),
      repoUrl: res.repoUrl || prev.repoUrl || null,
      branch: res.branch || prev.branch || null,
      subpath: res.subpath ?? prev.subpath ?? '',
      installedVersion: prev.installedVersion || null,
      installedSha: prev.installedSha || null,
      latestVersion: res.latestVersion ?? prev.latestVersion ?? null,
      latestSha: res.latestSha ?? prev.latestSha ?? null,
      latestFullSha: res.latestFullSha ?? prev.latestFullSha ?? null,
      latestDate: res.latestDate ?? prev.latestDate ?? null,
      latestUrl: res.latestUrl || prev.latestUrl || prev.repoUrl || null,
      status: res.status || 'unknown',
      lastCheckedAt: res.lastCheckedAt || checkedAt,
      lastError: res.lastError || null
    };
  }

  const updatedSkills = [];
  const failedSkills = [];
  const unknownSkills = [];

  for (const dir of Object.keys(nextMap)) {
    const e = nextMap[dir];
    if (e.status === 'update-available') {
      const from = e.installedVersion
        ? `v${e.installedVersion}`
        : e.installedSha
          ? `@${e.installedSha}`
          : '?';
      const to = e.latestVersion
        ? `v${e.latestVersion}`
        : e.latestSha
          ? `@${e.latestSha}`
          : '?';
      updatedSkills.push({ dir, from, to });
    } else if (e.status === 'error') {
      failedSkills.push(`${dir}: ${e.lastError || '检查失败'}`);
    } else if (e.status === 'unknown') {
      unknownSkills.push(dir);
    }
  }

  const boundCount = Object.keys(nextMap).length;
  const totalDiskSkills = Array.isArray(item.skills) && item.skills.length > 0 ? item.skills.length : boundCount;

  let status = 'up-to-date';
  let lastError = null;
  if (failedSkills.length === boundCount) {
    status = 'error';
    lastError = failedSkills[0];
  } else if (updatedSkills.length > 0) {
    status = 'update-available';
  } else if (failedSkills.length > 0) {
    status = 'error';
    lastError = failedSkills.join('; ');
  } else if (unknownSkills.length > 0) {
    status = 'unknown';
  }

  const latestSummary =
    updatedSkills.length > 0
      ? `${updatedSkills.length} 项可更新: ${updatedSkills.map((u) => `${u.dir} ${u.from}→${u.to}`).join(', ')}`
      : `混合源（${boundCount}/${totalDiskSkills} 已绑定 · ${
          status === 'up-to-date' ? '均是最新' : status === 'unknown' ? '待同步基线' : '部分检查失败'
        }）`;

  return {
    sourceType: 'multi-source',
    adapter: 'multi-source-pack',
    skillSources: nextMap,
    lastCheckedAt: checkedAt,
    latestVersion: `${totalDiskSkills} skills`,
    latestSha: computeMultiSourceSha(nextMap),
    latestDate: null,
    latestSummary,
    latestUrl: null,
    status,
    lastError
  };
}
