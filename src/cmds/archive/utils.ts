import { createHash } from 'node:crypto';
import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import ky, { HTTPError } from 'ky';
import { DateTime } from 'luxon';
import argvUtils from '../../utils/argv.js';
import appConfig from '../../utils/config.js';
import logger from '../../utils/logger.js';
import type { StoredData } from './types.js';

export function getObjectDiff(
  obj1: any,
  obj2: any,
  ignoreRules: { path: string[]; pattern?: RegExp }[] = [],
  currentPath: string[] = [],
) {
  const diff: any = {};
  const keys = new Set([...Object.keys(obj1 || {}), ...Object.keys(obj2 || {})]);

  for (const key of keys) {
    const val1 = obj1?.[key];
    const val2 = obj2?.[key];
    const fullPath = [...currentPath, key];
    if (JSON.stringify(val1) === JSON.stringify(val2)) continue;

    const rule = ignoreRules.find(
      (r) => r.path.length === fullPath.length && r.path.every((p, i) => p === '*' || p === fullPath[i]),
    );

    if (rule && rule.pattern === undefined) continue;

    if (rule && rule.pattern && typeof val1 === 'string' && typeof val2 === 'string') {
      const normalized1 = val1.replace(rule.pattern, '');
      const normalized2 = val2.replace(rule.pattern, '');
      if (normalized1 === normalized2) continue;
    }

    if (typeof val1 === 'object' && val1 !== null && typeof val2 === 'object' && val2 !== null) {
      const nestedDiff = getObjectDiff(val1, val2, ignoreRules, fullPath);
      if (Object.keys(nestedDiff).length > 0) diff[key] = nestedDiff;
    } else {
      diff[key] = { old: val1, new: val2 };
    }
  }
  return diff;
}

type IgnoreRule = { path: string[]; pattern?: RegExp };

export interface HistoryIndexEntry {
  id: string;
  updatedAt: string;
  file: string;
  hash: string;
}

function normalizeForHash(value: any, ignoreRules: IgnoreRule[], currentPath: string[] = []): any {
  if (Array.isArray(value)) return value.map((v, i) => normalizeForHash(v, ignoreRules, [...currentPath, String(i)]));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      const p = [...currentPath, key];
      const rule = ignoreRules.find(
        (r) => r.path.length === p.length && r.path.every((seg, i) => seg === '*' || seg === p[i]),
      );
      if (rule && rule.pattern === undefined) continue;
      out[key] =
        rule && rule.pattern && typeof val === 'string'
          ? val.replace(rule.pattern, '')
          : normalizeForHash(val, ignoreRules, p);
    }
    return out;
  }
  return value;
}

function canonicalJson(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function rspHash(rsp: unknown, ignoreRules: IgnoreRule[] = []): string {
  return createHash('sha256')
    .update(canonicalJson(normalizeForHash({ rsp }, ignoreRules)))
    .digest('hex');
}

function historyId(updatedAt: string, hash: string): string {
  return `${new Date(updatedAt).toISOString().replace(/[:.]/g, '-')}-${hash.slice(0, 8)}`;
}

async function loadHistoryIndex(dir: string): Promise<HistoryIndexEntry[] | null> {
  const f = Bun.file(path.join(dir, 'history', 'index.json'));
  if (!(await f.exists())) return null;
  return (await f.json()) as HistoryIndexEntry[];
}

async function writeHistoryIndex(dir: string, index: HistoryIndexEntry[]) {
  index.sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0));
  await Bun.write(path.join(dir, 'history', 'index.json'), JSON.stringify(index, null, 2));
}

export async function readHistoryEntries<T>(dir: string, legacyFileName = 'all.json'): Promise<StoredData<T>[]> {
  const index = await loadHistoryIndex(dir);
  if (index !== null) {
    const out: StoredData<T>[] = [];
    for (const e of index) {
      const f = await Bun.file(path.join(dir, e.file)).json();
      out.push({ updatedAt: e.updatedAt, req: f.req, rsp: f.rsp });
    }
    return out;
  }
  const legacy = Bun.file(path.join(dir, legacyFileName));
  if (await legacy.exists()) return (await legacy.json()) as StoredData<T>[];
  return [];
}

export async function convertLegacyDir(
  dir: string,
  ignoreRules: IgnoreRule[] = [],
  legacyFileName = 'all.json',
): Promise<boolean> {
  if ((await loadHistoryIndex(dir)) !== null) return false;
  const legacyPath = path.join(dir, legacyFileName);
  const legacyFile = Bun.file(legacyPath);
  if (!(await legacyFile.exists())) return false;
  const entries = (await legacyFile.json()) as StoredData<unknown>[];
  const seen = new Set<string>();
  const index: HistoryIndexEntry[] = [];
  for (const entry of entries) {
    const hash = rspHash(entry.rsp, ignoreRules);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const id = historyId(entry.updatedAt, hash);
    await Bun.write(
      path.join(dir, 'history', `${id}.json`),
      JSON.stringify({ req: entry.req, rsp: entry.rsp }, null, 2),
    );
    index.push({ id, updatedAt: entry.updatedAt, file: `history/${id}.json`, hash });
  }
  await writeHistoryIndex(dir, index);
  const written = await readHistoryEntries(dir);
  const writtenHashes = written.map((e) => rspHash(e.rsp, ignoreRules)).sort();
  const expectedHashes = [...seen].sort();
  if (writtenHashes.length !== expectedHashes.length || writtenHashes.some((h, i) => h !== expectedHashes[i])) {
    throw new Error(`Legacy conversion verification failed for ${dir}`);
  }
  await unlink(legacyPath);
  for (const name of await readdir(dir)) {
    if (/^v.+\.json$/.test(name)) await unlink(path.join(dir, name));
  }
  return true;
}

export async function saveResultWithHistory<T>(
  subPaths: string[],
  version: string | null,
  data: { req: any; rsp: T },
  options: {
    saveLatest?: boolean;
    ignoreRules?: IgnoreRule[];
    allFileName?: string;
  } = {},
) {
  void version;
  const { saveLatest = true, ignoreRules = [], allFileName = 'all.json' } = options;
  const outputDir = argvUtils.getArgv()['outputDir'];
  const dir = path.join(outputDir, ...subPaths);
  const dataStr = JSON.stringify(data, null, 2);

  await convertLegacyDir(dir, ignoreRules, allFileName);

  if (saveLatest) {
    const latestPath = path.join(dir, 'latest.json');
    const latestFile = Bun.file(latestPath);
    if (!(await latestFile.exists())) {
      await Bun.write(latestPath, dataStr);
    } else {
      const currentData = await latestFile.json();
      const diff = getObjectDiff({ rsp: currentData.rsp }, { rsp: data.rsp }, ignoreRules);
      if (Object.keys(diff).length > 0) {
        logger.trace(`Diff detected in ${latestPath}:`, JSON.stringify(diff, null, 2));
        await Bun.write(latestPath, dataStr);
      }
    }
  }

  const index = (await loadHistoryIndex(dir)) ?? [];
  const hash = rspHash(data.rsp, ignoreRules);
  if (index.some((e) => e.hash === hash)) return false;
  const now = DateTime.now().toISO();
  const id = historyId(now, hash);
  await Bun.write(path.join(dir, 'history', `${id}.json`), JSON.stringify({ req: data.req, rsp: data.rsp }, null, 2));
  index.push({ id, updatedAt: now, file: `history/${id}.json`, hash });
  await writeHistoryIndex(dir, index);
  return true;
}

export async function downloadRawFile(url: string): Promise<{ isWrote: boolean; localPath: string }> {
  const urlObj = new URL(url);
  urlObj.search = '';
  const localPath = path.join(
    argvUtils.getArgv()['outputDir'],
    'raw',
    urlObj.hostname,
    ...urlObj.pathname.split('/').filter(Boolean),
  );

  if (await Bun.file(localPath).exists()) return { isWrote: false, localPath: localPath };

  try {
    const data = await ky
      .get(url, {
        headers: { 'User-Agent': appConfig.network.userAgent.minimum },
        timeout: appConfig.network.timeout,
        retry: { limit: appConfig.network.retryCount },
      })
      .bytes();
    await Bun.write(localPath, data);
    return { isWrote: true, localPath: localPath };
  } catch (err) {
    if (err instanceof HTTPError && (err.response.status === 404 || err.response.status === 403))
      return { isWrote: false, localPath: localPath };
    throw err;
  }
}
