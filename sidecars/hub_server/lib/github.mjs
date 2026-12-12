import { execFileAsync, resolveGhExe, resolveGitExe } from './paths.mjs';
import { parseFrontmatter } from './scanner.mjs';

const GITHUB_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree\/([^/?#]+)(?:\/([^?#]+))?)?)?\/?$/i;

export function parseGitHubUrl(input) {
  if (typeof input !== 'string') {
    throw new Error('GitHub URL must be a string');
  }
  const trimmed = input.trim();
  if (!trimmed || /[\s;&|`$<>\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error('Invalid or unsafe GitHub URL');
  }
  const m = trimmed.match(GITHUB_URL_RE);
  if (!m) {
    throw new Error('Only https://github.com/<owner>/<repo> URLs are supported');
  }
  const owner = m[1];
  const repo = m[2];
  const branch = m[3] ? decodeURIComponent(m[3]) : null;
  const subpath = m[4] ? m[4].replace(/^\/+|\/+$/g, '') : '';
  return {
    repoUrl: `https://github.com/${owner}/${repo}`,
    owner,
    repo,
    branch,
    subpath
  };
}

export async function getRemoteHeadSha(repoUrl, preferredBranch = null) {
  const gitExe = resolveGitExe();
  let sha = null;
  let resolvedBranch = preferredBranch || 'main';

  if (preferredBranch) {
    const { stdout } = await execFileAsync(
      gitExe,
      ['ls-remote', repoUrl, `refs/heads/${preferredBranch}`],
      { timeout: 20000 }
    );
    const line = stdout.trim().split(/\r?\n/).find(Boolean);
    if (line) {
      sha = line.split(/\s+/)[0];
    }
  }

  if (!sha) {
    const { stdout } = await execFileAsync(
      gitExe,
      ['ls-remote', '--symref', repoUrl, 'HEAD'],
      { timeout: 20000 }
    );
    const lines = stdout.trim().split(/\r?\n/);
    for (const line of lines) {
      const sym = line.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/);
      if (sym) {
        resolvedBranch = sym[1];
      } else if (line.includes('\tHEAD') || /\sHEAD$/.test(line)) {
        sha = line.split(/\s+/)[0];
      }
    }
  }

  if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(`Could not resolve remote HEAD SHA for ${repoUrl}`);
  }

  return {
    sha,
    shortSha: sha.slice(0, 7),
    resolvedBranch
  };
}

export async function fetchRawText(owner, repo, ref, relPath) {
  const cleanRel = relPath.replace(/^\/+/, '');
  const url = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${cleanRel}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Antigravity-Extension-Hub/1.0' }
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRawJson(owner, repo, ref, relPath) {
  const text = await fetchRawText(owner, repo, ref, relPath);
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

async function tryGhApiJson(endpoint) {
  const ghExe = resolveGhExe();
  if (!ghExe) return null;
  try {
    const { stdout } = await execFileAsync(ghExe, ['api', endpoint], { timeout: 10000 });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

export function compareVersions(a, b) {
  if (!a || !b) return null;
  const clean = (v) =>
    String(v)
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10));
  const pa = clean(a);
  const pb = clean(b);
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
    return String(a).trim() === String(b).trim() ? 0 : null;
  }
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

export async function checkItemUpdate(item, registryEntry = {}) {
  const checkedAt = new Date().toISOString();
  const rawUrl = registryEntry.repoUrl || item.repoUrl;
  if (!rawUrl) {
    return {
      sourceType: 'github',
      status: 'untracked',
      lastCheckedAt: checkedAt
    };
  }

  try {
    const parsed = parseGitHubUrl(rawUrl);
    const branch = registryEntry.branch || item.branch || parsed.branch || null;
    const subpath = registryEntry.subpath ?? item.subpath ?? parsed.subpath ?? '';
    const adapter = registryEntry.adapter || item.adapter || 'native-plugin';

    const { sha, shortSha, resolvedBranch } = await getRemoteHeadSha(parsed.repoUrl, branch);

    let latestVersion = null;
    let latestSummary = null;
    let latestDate = null;
    let latestUrl = parsed.repoUrl;

    if (adapter === 'claude-plugin') {
      const manifest = await fetchRawJson(parsed.owner, parsed.repo, sha, '.claude-plugin/plugin.json');
      if (manifest?.version) {
        latestVersion = String(manifest.version);
      }
      if (Array.isArray(manifest?.skills)) {
        latestSummary = `官方正式 ${manifest.skills.length} 个 Skill`;
      }
    } else if (adapter === 'claude-marketplace') {
      const manifest = await fetchRawJson(parsed.owner, parsed.repo, sha, '.claude-plugin/marketplace.json');
      if (manifest?.version) {
        latestVersion = String(manifest.version);
      }
      if (Array.isArray(manifest?.plugins)) {
        const activePlugins = manifest.plugins.filter(
          (p) => !/\bMoved to\b|\bonly say where each one went\b|\bdeprecated\b/i.test(String(p?.description || ''))
        );
        const installedSha = registryEntry.installedSha || item.installedSha || '';
        const shaSame =
          Boolean(installedSha) &&
          (sha.toLowerCase().startsWith(installedSha.toLowerCase()) ||
            installedSha.toLowerCase().startsWith(shortSha.toLowerCase()));
        if (shaSame && Array.isArray(registryEntry.marketplacePlugins) && registryEntry.marketplacePlugins.length > 0) {
          const skillSum = registryEntry.marketplacePlugins.reduce((acc, p) => acc + (p.skillCount || 0), 0);
          const cmdSum = registryEntry.marketplacePlugins.reduce((acc, p) => acc + (p.commandCount || 0), 0);
          latestSummary = `${registryEntry.marketplacePlugins.length} 个子插件 · ${skillSum} Skill + ${cmdSum} 命令`;
        } else {
          latestSummary = `官方 ${activePlugins.length} 个子插件合集`;
        }
      }
    } else if (adapter === 'native-plugin') {
      const manifest =
        (await fetchRawJson(parsed.owner, parsed.repo, sha, 'plugin.json')) ||
        (await fetchRawJson(parsed.owner, parsed.repo, sha, '.antigravity-plugin/plugin.json'));
      if (manifest?.version) {
        latestVersion = String(manifest.version);
      }
    } else if (adapter === 'external-release') {
      const rel = await tryGhApiJson(`repos/${parsed.owner}/${parsed.repo}/releases/latest`);
      if (rel?.tag_name) {
        latestVersion = String(rel.tag_name).replace(/^v/i, '');
        latestSummary = rel.name || rel.tag_name;
        latestDate = rel.published_at || null;
        latestUrl = rel.html_url || `${parsed.repoUrl}/releases`;
      } else {
        const pkg =
          (await fetchRawJson(parsed.owner, parsed.repo, sha, 'plugin.json')) ||
          (await fetchRawJson(parsed.owner, parsed.repo, sha, 'package.json'));
        if (pkg?.version) latestVersion = String(pkg.version);
        latestUrl = `${parsed.repoUrl}/releases`;
      }
    } else if (adapter === 'single-skill' || adapter === 'skill-pack') {
      const skillPath = subpath ? `${subpath}/SKILL.md` : 'SKILL.md';
      const skillText = await fetchRawText(parsed.owner, parsed.repo, sha, skillPath);
      const pkg = await fetchRawJson(parsed.owner, parsed.repo, sha, 'package.json');
      if (pkg?.version) {
        latestVersion = String(pkg.version);
      } else if (skillText) {
        const fm = parseFrontmatter(skillText);
        if (fm.version) latestVersion = fm.version;
      }
    }

    // Best-effort commit metadata via gh (optional, never causes check failure)
    if (!latestDate || !latestSummary) {
      const commitInfo = await tryGhApiJson(`repos/${parsed.owner}/${parsed.repo}/commits/${sha}`);
      if (commitInfo?.commit) {
        if (!latestDate) {
          latestDate = commitInfo.commit.committer?.date || commitInfo.commit.author?.date || null;
        }
        if (!latestSummary && commitInfo.commit.message) {
          latestSummary = commitInfo.commit.message.split(/\r?\n/)[0].slice(0, 120);
        }
      }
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

    return {
      sourceType: 'github',
      repoUrl: parsed.repoUrl,
      branch: resolvedBranch,
      subpath,
      adapter,
      lastCheckedAt: checkedAt,
      latestVersion,
      latestSha: shortSha,
      latestFullSha: sha,
      latestDate,
      latestSummary,
      latestUrl,
      status,
      lastError: null
    };
  } catch (err) {
    return {
      sourceType: 'github',
      lastCheckedAt: checkedAt,
      status: 'error',
      lastError: err?.message || String(err)
    };
  }
}
