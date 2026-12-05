#!/usr/bin/env node
// Daily (24h) batched Star count synchronization for Track 1 (`state/versions-lock.json`)
// and Track 2 (`state/unverified-cache.json`).
// Uses GitHub GraphQL API in 50-repo batches (~15 requests for ~750 repos) with databaseId
// verification and REST `/repositories/:id` fallback for renamed repositories.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const GRAPHQL_BATCH_SIZE = 50;
const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseGithubOwnerRepo(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!trimmed) return null;
  if (OWNER_REPO_RE.test(trimmed)) {
    const [owner, name] = trimmed.split('/');
    return { owner, name, fullName: `${owner}/${name}` };
  }
  const m = trimmed.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/.*)?$/i);
  if (!m) return null;
  const owner = m[1];
  const name = m[2].replace(/\.git$/i, '');
  if (!owner || !name) return null;
  return { owner, name, fullName: `${owner}/${name}` };
}

function escapeGqlString(val) {
  return JSON.stringify(String(val || ''));
}

export async function fetchStarsGraphQL(repos, { token = '', fetchImpl = globalThis.fetch } = {}) {
  const starsByKey = new Map();
  const missing = [];
  if (!token || typeof fetchImpl !== 'function' || repos.length === 0) {
    return { starsByKey, missing: [...repos], batches: 0 };
  }

  let batches = 0;
  for (let i = 0; i < repos.length; i += GRAPHQL_BATCH_SIZE) {
    const chunk = repos.slice(i, i + GRAPHQL_BATCH_SIZE);
    const fields = chunk
      .map(
        (r, idx) =>
          `r${idx}: repository(owner: ${escapeGqlString(r.owner)}, name: ${escapeGqlString(r.name)}) { databaseId stargazerCount }`,
      )
      .join('\n');
    const query = `query {\n${fields}\n}`;
    batches += 1;

    try {
      const res = await fetchImpl('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'agy-market-catalog-sync-stars',
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        console.warn(`[sync-stars] GraphQL batch ${batches} HTTP ${res.status}; queuing ${chunk.length} repos for REST fallback`);
        missing.push(...chunk);
        continue;
      }
      const payload = await res.json().catch(() => null);
      const data = payload?.data || {};
      for (let idx = 0; idx < chunk.length; idx += 1) {
        const target = chunk[idx];
        const node = data[`r${idx}`];
        if (!node || typeof node.stargazerCount !== 'number') {
          missing.push(target);
          continue;
        }
        // Guard against renamed/recreated repos: if repositoryId is known, databaseId must match.
        if (target.repositoryId > 0 && Number(node.databaseId || 0) !== target.repositoryId) {
          missing.push(target);
          continue;
        }
        starsByKey.set(target.key, Math.max(0, Math.trunc(node.stargazerCount)));
      }
    } catch (err) {
      console.warn(`[sync-stars] GraphQL batch ${batches} failed: ${err?.message || err}`);
      missing.push(...chunk);
    }
  }

  return { starsByKey, missing, batches };
}

async function fetchStarsRestFallback(missingRepos, { token = '', fetchImpl = globalThis.fetch, maxRequests = 80 } = {}) {
  const resolved = new Map();
  if (typeof fetchImpl !== 'function' || missingRepos.length === 0) return resolved;

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'agy-market-catalog-sync-stars',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const capped = missingRepos.slice(0, maxRequests);
  for (const r of capped) {
    const url =
      r.repositoryId > 0
        ? `https://api.github.com/repositories/${r.repositoryId}`
        : `https://api.github.com/repos/${r.owner}/${r.name}`;
    try {
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
      if (res.status === 403 || res.status === 429) {
        console.warn(`[sync-stars] REST rate-limited (HTTP ${res.status}); stopping REST fallback early`);
        break;
      }
      if (!res.ok) continue;
      const body = await res.json().catch(() => null);
      if (body && typeof body.stargazers_count === 'number') {
        if (r.repositoryId > 0 && Number(body.id || 0) !== r.repositoryId) continue;
        resolved.set(r.key, Math.max(0, Math.trunc(body.stargazers_count)));
      }
    } catch {
      /* non-fatal per-repo failure */
    }
  }
  return resolved;
}

export function collectSyncTargets({ ledger, versionsLock, unverifiedCache }) {
  const uniqueByKey = new Map();

  const register = (parsed, repositoryId = 0) => {
    if (!parsed) return '';
    const idNum = Number(repositoryId || 0);
    const key = idNum > 0 ? `id:${idNum}` : `slug:${parsed.fullName.toLowerCase()}`;
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, {
        key,
        owner: parsed.owner,
        name: parsed.name,
        fullName: parsed.fullName,
        repositoryId: idNum,
      });
    }
    return key;
  };

  const track1Refs = [];
  for (const rec of Object.values(ledger?.entries || {})) {
    if (!rec || rec.status !== 'active') continue;
    const lock = versionsLock?.locks?.[rec.entrySlug];
    if (!lock?.latest || !lock.versions?.[lock.latest]) continue;
    const parsed = parseGithubOwnerRepo(rec.repoFullName);
    const key = register(parsed, rec.repositoryId);
    if (key) track1Refs.push({ entrySlug: rec.entrySlug, latest: lock.latest, key });
  }

  const track2Refs = [];
  for (const entry of unverifiedCache?.plugins || []) {
    const parsed = parseGithubOwnerRepo(entry?.repository?.url);
    const key = register(parsed, entry?.repository?.repositoryId);
    if (key) track2Refs.push({ entry, key });
  }

  return {
    uniqueRepos: [...uniqueByKey.values()],
    track1Refs,
    track2Refs,
  };
}

export function applyStarUpdates({ versionsLock, unverifiedCache, track1Refs, track2Refs, starsByKey }) {
  let track1Updated = 0;
  let track2Updated = 0;

  for (const ref of track1Refs) {
    if (!starsByKey.has(ref.key)) continue;
    const nextStars = starsByKey.get(ref.key);
    const verObj = versionsLock?.locks?.[ref.entrySlug]?.versions?.[ref.latest];
    if (!verObj) continue;
    if (Number(verObj.stars || 0) !== nextStars) {
      verObj.stars = nextStars;
      track1Updated += 1;
    }
  }

  for (const ref of track2Refs) {
    if (!starsByKey.has(ref.key)) continue;
    const nextStars = starsByKey.get(ref.key);
    if (!ref.entry?.repository) continue;
    if (Number(ref.entry.repository.stars || 0) !== nextStars) {
      ref.entry.repository.stars = nextStars;
      track2Updated += 1;
    }
  }

  return { track1Updated, track2Updated };
}

export async function syncAllCatalogStars({
  repoRoot = REPO_ROOT,
  token = process.env.GITHUB_TOKEN || '',
  fetchImpl = globalThis.fetch,
  dryRun = false,
} = {}) {
  const ledgerPath = join(repoRoot, 'state', 'ledger.json');
  const lockPath = join(repoRoot, 'state', 'versions-lock.json');
  const unverifiedPath = join(repoRoot, 'state', 'unverified-cache.json');

  const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : { entries: {} };
  const versionsLock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : { locks: {} };
  const unverifiedCache = existsSync(unverifiedPath)
    ? JSON.parse(readFileSync(unverifiedPath, 'utf8'))
    : { schemaVersion: 2, plugins: [] };

  const { uniqueRepos, track1Refs, track2Refs } = collectSyncTargets({ ledger, versionsLock, unverifiedCache });
  const { starsByKey, missing, batches } = await fetchStarsGraphQL(uniqueRepos, { token, fetchImpl });

  if (missing.length > 0) {
    const restMap = await fetchStarsRestFallback(missing, { token, fetchImpl });
    for (const [k, v] of restMap.entries()) {
      starsByKey.set(k, v);
    }
  }

  const { track1Updated, track2Updated } = applyStarUpdates({
    versionsLock,
    unverifiedCache,
    track1Refs,
    track2Refs,
    starsByKey,
  });

  if (!dryRun) {
    if (track1Updated > 0 && existsSync(lockPath)) {
      writeFileSync(lockPath, `${JSON.stringify(versionsLock, null, 2)}\n`, 'utf8');
    }
    if (track2Updated > 0 && existsSync(unverifiedPath)) {
      writeFileSync(unverifiedPath, `${JSON.stringify(unverifiedCache, null, 2)}\n`, 'utf8');
    }
  }

  return {
    uniqueReposCount: uniqueRepos.length,
    resolvedCount: starsByKey.size,
    graphqlBatches: batches,
    track1Updated,
    track2Updated,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  const res = await syncAllCatalogStars({ dryRun });
  console.log(
    `[sync-stars] Done (repos=${res.uniqueReposCount}, resolved=${res.resolvedCount}, graphqlBatches=${res.graphqlBatches}, track1Updated=${res.track1Updated}, track2Updated=${res.track2Updated}, dryRun=${dryRun})`,
  );
}
