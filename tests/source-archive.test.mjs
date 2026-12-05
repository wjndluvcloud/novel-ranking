import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildManifest, publishSourceSnapshot, SourceArchiveError, validateSnapshot } from '../src/source-archive.mjs';
import { parseQidianRanking } from '../src/sources/qidian/parser.mjs';
import { QIDIAN_SOURCES } from '../src/sources/qidian/sources.mjs';
import { addVietnameseTranslations } from '../src/translation/gemini.mjs';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const fixtureDirectory = path.join(testDirectory, 'fixtures', 'qidian');
const chartKeys = QIDIAN_SOURCES.map(source => source.key);

async function snapshotFor(period = '2026-09') {
  const rankings = {};
  for (const source of QIDIAN_SOURCES) {
    const html = await readFile(path.join(fixtureDirectory, `${source.slug}.html`), 'utf8');
    const parsed = parseQidianRanking(html, source);
    rankings[source.key] = { ...parsed, capturedAt: '2026-09-30T15:40:00.000Z' };
  }
  return {
    schemaVersion: 1,
    source: 'qidian',
    period,
    generatedAt: '2026-09-30T15:55:00.000Z',
    rankings
  };
}

test('publishes a complete immutable monthly snapshot and deterministic manifest', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'novel-ranking-archive-'));
  try {
    const snapshot = await snapshotFor();
    const first = await publishSourceSnapshot(snapshot, 'qidian', chartKeys, dataDirectory);
    const written = JSON.parse(await readFile(first.monthlyPath, 'utf8'));
    const manifest = JSON.parse(await readFile(first.manifestPath, 'utf8'));

    assert.deepEqual(written, snapshot);
    assert.deepEqual(manifest, await buildManifest('qidian', chartKeys, dataDirectory));
    assert.equal(manifest.periods.length, 1);
    assert.equal(manifest.periods[0].file, 'monthly/2026-09.json');

    const second = await publishSourceSnapshot(snapshot, 'qidian', chartKeys, dataDirectory);
    assert.deepEqual(second.manifest, manifest);

    snapshot.rankings.monthlyTickets.entries[0].title = 'Changed title';
    await assert.rejects(
      publishSourceSnapshot(snapshot, 'qidian', chartKeys, dataDirectory),
      error => error instanceof SourceArchiveError && error.code === 'IMMUTABLE_PERIOD_EXISTS'
    );
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('rejects snapshots that omit a configured chart', async () => {
  const snapshot = await snapshotFor();
  delete snapshot.rankings.mostFollowed;
  assert.throws(
    () => validateSnapshot(snapshot, 'qidian', chartKeys),
    error => error instanceof SourceArchiveError && error.code === 'RANKING_KEYS_INVALID'
  );
});

test('publishes validated rankings when the Gemini budget expires during a retry wait', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'novel-ranking-translation-'));
  try {
    const snapshot = await snapshotFor();
    const entries = snapshot.rankings.monthlyTickets.entries;
    const archived = new Map([[entries[0].bookId, { titleVi: 'Saved title', authorVi: 'Saved author' }]]);
    let calls = 0;
    await addVietnameseTranslations(snapshot.rankings, archived, {
      apiKey: 'test-key',
      budgetMs: 30,
      fetchImpl: async () => {
        calls += 1;
        return new Response('quota exceeded', { status: 429, headers: { 'Retry-After': '3600' } });
      }
    });
    const result = await publishSourceSnapshot(snapshot, 'qidian', chartKeys, dataDirectory);
    const written = JSON.parse(await readFile(result.monthlyPath, 'utf8'));
    assert.equal(calls, 1);
    assert.equal(written.rankings.monthlyTickets.entries[0].titleVi, 'Saved title');
    assert.equal(written.rankings.monthlyTickets.entries[1].titleVi, null);
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('archive pipeline accepts an arbitrary new source with no core changes', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'novel-ranking-example-'));
  try {
    const entries = Array.from({ length: 20 }, (_, index) => ({
      rank: index + 1,
      bookId: `example-${index + 1}`,
      title: `Title ${index + 1}`,
      author: `Author ${index + 1}`,
      category: null,
      subcategory: null,
      metric: null,
      metricLabel: 'points',
      metricProtected: false,
      bookUrl: null,
      coverUrl: null
    }));
    const capturedAt = '2026-08-31T15:40:00.000Z';
    const snapshot = {
      schemaVersion: 1,
      source: 'example',
      period: '2026-08',
      generatedAt: '2026-08-31T15:55:00.000Z',
      rankings: { main: { key: 'main', label: 'Main', chineseLabel: '主榜', sourceUrl: 'https://example.com/', snapshotPolicy: 'month-end', capturedAt, entries } }
    };
    const result = await publishSourceSnapshot(snapshot, 'example', ['main'], dataDirectory);
    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.source, 'example');
    assert.equal(manifest.periods[0].rankings.main.label, 'Main');
    assert.equal(manifest.periods[0].file, 'monthly/2026-08.json');
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
