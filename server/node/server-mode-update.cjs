'use strict';

// Updates for server mode. The version is the PocketRisu base (package.json
// "version") plus the server mode build ("serverMode.build"), e.g. 1.19.0.8, and
// the newest one is the latest *published* release of the configured fork. A
// pushed commit or a draft release is not offered yet, and upstream PocketRisu
// never is: installing it would replace server mode with the original.

const fs = require('fs');
const path = require('path');

const CHECK_TTL_MS = 60 * 60 * 1000;
const PLATFORM_NAMES = { win32: 'win', linux: 'linux', darwin: 'macos' };

function compareVersions(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

function createServerModeUpdate({
    root,
    deploymentType,
    disabled = false,
    logger = console,
    fetchImpl = (...args) => fetch(...args),
    platform = process.platform,
    arch = process.arch,
    now = Date.now,
}) {
    let cache = null; // { at, release }

    // Re-read on each call: a docker or git update can change it under a running server.
    function readPackage() {
        let pkg = null;
        try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')); } catch {}
        const base = typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
        const build = Number.isInteger(pkg?.serverMode?.build) && pkg.serverMode.build >= 0 ? pkg.serverMode.build : 0;
        const repo = typeof pkg?.serverMode?.repo === 'string' ? pkg.serverMode.repo.trim() : '';
        return { version: `${base}.${build}`, repo: /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : '' };
    }

    // The published package for this machine, or null. A release can lack one
    // platform, so the file must really be there.
    function findAsset(version, assets, repo) {
        const platformName = PLATFORM_NAMES[platform];
        if (!platformName || !Array.isArray(assets)) return null;
        const filename = `PocketRisu-server-mode-v${version}-${platformName}-${arch}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
        if (!assets.some(a => a?.name === filename && a.state !== 'starter')) return null;
        return { filename, url: `https://github.com/${repo}/releases/download/v${version}/${filename}` };
    }

    async function fetchRelease(repo) {
        try {
            const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
                headers: { accept: 'application/vnd.github+json', 'user-agent': 'PocketRisu-server-mode' },
                signal: AbortSignal.timeout(10_000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const version = /^v(\d+\.\d+\.\d+\.\d+)$/.exec(data?.tag_name ?? '')?.[1];
            if (!version) throw new Error('unexpected release tag');
            return {
                version,
                url: `https://github.com/${repo}/releases/tag/v${version}`,
                publishedAt: typeof data.published_at === 'string' ? data.published_at : '',
                asset: findAsset(version, data.assets, repo),
            };
        } catch (e) {
            logger.error('[Update] Failed to check for updates:', e.message);
            return null;
        }
    }

    async function check({ fresh = false } = {}) {
        const { version: currentVersion, repo } = readPackage();
        const none = { currentVersion, latestVersion: currentVersion, hasUpdate: false, severity: 'none', deploymentType, canSelfUpdate: false };
        if (disabled || !repo) return { ...none, disabled: true };
        // A failed check is kept too, so a home visit never waits on GitHub again within the hour.
        if (fresh || !cache || now() - cache.at >= CHECK_TTL_MS) {
            cache = { at: now(), release: await fetchRelease(repo) };
        }
        const { release } = cache;
        if (!release || compareVersions(release.version, currentVersion) <= 0) return none;
        return {
            currentVersion,
            latestVersion: release.version,
            hasUpdate: true,
            severity: 'optional',
            releaseUrl: release.url,
            releaseName: '',
            publishedAt: release.publishedAt,
            deploymentType,
            canSelfUpdate: deploymentType === 'portable' && !!release.asset,
        };
    }

    return { check, getAsset: () => cache?.release?.asset ?? null };
}

module.exports = { createServerModeUpdate, compareVersions };
