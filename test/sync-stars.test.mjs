import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyStarUpdates,
  collectSyncTargets,
  fetchStarsGraphQL,
  parseGithubOwnerRepo,
  syncAllCatalogStars,
} from '../scripts/sync-stars.mjs';

test('parseGithubOwnerRepo handles owner/repo and full GitHub URLs', () => {
  assert.deepEqual(parseGithubOwnerRepo('azwosile/agy-market'), {
    owner: 'azwosile',
    name: 'agy-market',
    fullName: 'azwosile/agy-market',
  });
  assert.deepEqual(parseGithubOwnerRepo('https://github.com/zou172866/Antigravity-agy-dart.git'), {
    owner: 'zou172866',
    name: 'Antigravity-agy-dart',
    fullName: 'zou172866/Antigravity-agy-dart',
  });
  assert.equal(parseGithubOwnerRepo('https://gitlab.com/foo/bar'), null);
});

test('syncAllCatalogStars updates Track 1 + Track 2 via GraphQL and verifies databaseId with REST fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-catalog-stars-'));
  try {
    mkdirSync(join(dir, 'state'), { recursive: true });
    writeFileSync(
      join(dir, 'state', 'ledger.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: {
          'agy-market': {
            entrySlug: 'azwosile__agy-market',
            canonicalName: 'agy-market',
            repositoryId: 101,
            repoFullName: 'azwosile/agy-market',
            status: 'active',
          },
          'renamed-plug': {
            entrySlug: 'alice__renamed-plug',
            canonicalName: 'renamed-plug',
            repositoryId: 202,
            repoFullName: 'alice/old-name',
            status: 'active',
          },
        },
      }),
    );
    writeFileSync(
      join(dir, 'state', 'versions-lock.json'),
      JSON.stringify({
        schemaVersion: 1,
        locks: {
          'azwosile__agy-market': {
            latest: '2.0.2',
            versions: { '2.0.2': { stars: 82 } },
          },
          'alice__renamed-plug': {
            latest: '1.0.0',
            versions: { '1.0.0': { stars: 10 } },
          },
        },
      }),
    );
    writeFileSync(
      join(dir, 'state', 'unverified-cache.json'),
      JSON.stringify({
        schemaVersion: 2,
        plugins: [
          {
            id: 'bob__cool-plugin',
            repository: {
              url: 'https://github.com/bob/cool-plugin',
              repositoryId: 303,
              stars: 5,
            },
          },
        ],
      }),
    );

    const restUrls = [];
    const mockFetch = async (url) => {
      if (url === 'https://api.github.com/graphql') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              r0: { databaseId: 101, stargazerCount: 150 },
              r1: null, // renamed repo -> triggers REST /repositories/202 fallback
              r2: { databaseId: 303, stargazerCount: 42 },
            },
          }),
        };
      }
      restUrls.push(url);
      if (url === 'https://api.github.com/repositories/202') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: 202, stargazers_count: 77 }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const res = await syncAllCatalogStars({ repoRoot: dir, token: 'ghp_test', fetchImpl: mockFetch });
    assert.equal(res.uniqueReposCount, 3);
    assert.equal(res.resolvedCount, 3);
    assert.equal(res.graphqlBatches, 1);
    assert.equal(res.track1Updated, 2);
    assert.equal(res.track2Updated, 1);
    assert.deepEqual(restUrls, ['https://api.github.com/repositories/202']);

    const nextLock = JSON.parse(readFileSync(join(dir, 'state', 'versions-lock.json'), 'utf8'));
    assert.equal(nextLock.locks['azwosile__agy-market'].versions['2.0.2'].stars, 150);
    assert.equal(nextLock.locks['alice__renamed-plug'].versions['1.0.0'].stars, 77);

    const nextUnv = JSON.parse(readFileSync(join(dir, 'state', 'unverified-cache.json'), 'utf8'));
    assert.equal(nextUnv.plugins[0].repository.stars, 42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchStarsGraphQL rejects databaseId mismatch to guard against repo takeover', async () => {
  const { starsByKey, missing } = await fetchStarsGraphQL(
    [{ key: 'id:101', owner: 'alice', name: 'plug', repositoryId: 101 }],
    {
      token: 'ghp_test',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: { r0: { databaseId: 999, stargazerCount: 9999 } } }),
      }),
    },
  );
  assert.equal(starsByKey.size, 0);
  assert.equal(missing.length, 1);
});

test('applyStarUpdates reports 0 updates when stars are unchanged', () => {
  const ledger = {
    entries: {
      a: { entrySlug: 'o__a', repoFullName: 'o/a', repositoryId: 1, status: 'active' },
    },
  };
  const versionsLock = { locks: { o__a: { latest: '1.0.0', versions: { '1.0.0': { stars: 12 } } } } };
  const unverifiedCache = { plugins: [] };
  const { track1Refs, track2Refs } = collectSyncTargets({ ledger, versionsLock, unverifiedCache });
  const out = applyStarUpdates({
    versionsLock,
    unverifiedCache,
    track1Refs,
    track2Refs,
    starsByKey: new Map([['id:1', 12]]),
  });
  assert.deepEqual(out, { track1Updated: 0, track2Updated: 0 });
});
