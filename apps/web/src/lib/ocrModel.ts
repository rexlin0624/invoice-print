/**
 * 中文模型（`chi_sim.traineddata.gz`，约 20 MB）的下载与缓存。
 *
 * 为什么要自己做这件事：
 * tesseract.js 用**单个** `fetch` 拉模型。GitHub Pages 对同一连接限速得很死
 * （2026-12 实测本仓库约 20–30 KB/s），20 MB 要十几分钟 —— 直接撞上导入的超时，
 * 表现成「线上扫描件全空、本地却 3 秒就好」。
 * 而限速是**按连接**的：同样 25 秒，单连接下 0.5 MB，8 路 Range 并行下 6.5 MB。
 * 所以这里把模型切成分片并行拉，再拼起来。
 *
 * 缓存走 IndexedDB，且**刻意与 tesseract.js 内部的 key 对齐**：
 * 它用 `idb-keyval`（db `keyval-store` / store `keyval`）存**解压后**的模型，
 * key 是 `./<lang>.traineddata`（`cachePath` 未设置时前缀就是 `.`）。
 * 我们先写进去，tesseract 的 `readCache` 就会命中，**连自己的下载都省了** ——
 * 这也是它唯一一条「不下载也能拿到模型」的路（v7 传 `{code,data}` 会被
 * `initialize` 里的 `l.data` 拼进语言名，反而失败）。
 *
 * 任何一步失败都只是抛错，由调用方退回 tesseract 自己的下载（慢，但仍可用）。
 */

/** 与 idb-keyval 的默认库/表名一致，不能改 —— 改了 tesseract 就读不到 */
const DB_NAME = 'keyval-store';
const STORE_NAME = 'keyval';
/** 与 tesseract.js 的 cachePath 默认值（`.`）拼出来的 key 一致 */
const CACHE_KEY = './chi_sim.traineddata';

/** 分片数。8 路实测能跑满链路，再多对 Pages 也没收益。 */
const PARTS = 8;

/** 用自己的库名会跟 tesseract 的读写错位，所以这两个名字是契约，不是偏好 */

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    // 库里没有表就建一个（正常情况 idb-keyval 已经建过，这里是首次使用的兜底）
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('打不开缓存库'));
  });
}

/** 本会话内已知缓存就绪，避免每次重建 worker 都去查一次 */
let cacheKnown = false;

/**
 * 缓存里有没有模型。
 *
 * 只 `count(key)` 不取值：模型解压后约 45 MB，读出来只是为了判断「在不在」
 * 太浪费，而 tesseract 自己会去读。
 */
export async function hasModelCache(): Promise<boolean> {
  if (cacheKnown) return true;
  if (typeof indexedDB === 'undefined') return false;
  const db = await openDb();
  try {
    const count = await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).count(CACHE_KEY);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    cacheKnown = count > 0;
    return cacheKnown;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** 写缓存（已解压的模型）。失败不影响本次识别，下次重下而已。 */
export async function writeModelCache(data: Uint8Array): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(data, CACHE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    cacheKnown = true;
  } finally {
    db.close();
  }
}

/** 取一个闭区间分片；服务器不回 206 说明不支持 Range */
async function fetchRange(url: string, start: number, end: number): Promise<Uint8Array> {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
  if (res.status !== 206) throw new Error(`Range 未生效（${res.status}）`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // 长度必须严丝合缝：服务器忽略 Range 时这里能立刻发现，而不是拼出一个坏模型
  if (bytes.length !== end - start + 1) throw new Error(`分片长度不对（${bytes.length}）`);
  return bytes;
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('这个浏览器没有 DecompressionStream');
  }
  const stream = new Blob([bytes as unknown as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export interface ModelDownloadProgress {
  /** 0–1（按字节） */
  progress: number;
}

/**
 * 分片并行下载模型并解压。
 *
 * 先发一个 1 字节的 Range 探测：不支持 Range（或没有 content-length）的服务器
 * 直接抛错，让调用方走 tesseract 的原生下载 —— 否则 8 个分片会各自把整份文件拖下来，
 * 比单连接还糟。
 */
export async function downloadModel(
  url: string,
  onProgress?: (p: ModelDownloadProgress) => void,
): Promise<Uint8Array> {
  // 用 1 字节的 Range 同时确认「支持分片」与「总长度」。
  // 必须核对 `content-range`：有的静态服务器（本地 dev 的 sirv 就是）会对
  // `bytes=0-0` 回 206 却把整份文件塞过来，那样 8 个分片就变成 8 份完整下载。
  const probe = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  const match = /^bytes 0-0\/(\d+)$/.exec(probe.headers.get('content-range') ?? '');
  if (probe.status !== 206 || !match) {
    probe.body?.cancel().catch(() => undefined);
    throw new Error(`服务器不支持可靠的分片下载（${probe.status}）`);
  }
  const total = Number(match[1]);
  probe.body?.cancel().catch(() => undefined);

  const size = Math.ceil(total / PARTS);
  let done = 0;
  const pieces = await Promise.all(
    Array.from({ length: PARTS }, async (_, index) => {
      const start = index * size;
      if (start >= total) return new Uint8Array(0);
      const end = Math.min(total, start + size) - 1;
      const piece = await fetchRange(url, start, end);
      done += piece.length;
      onProgress?.({ progress: Math.min(1, done / total) });
      return piece;
    }),
  );

  // 分片按 index 顺序拼回原文件
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    merged.set(piece, offset);
    offset += piece.length;
  }
  if (offset !== total) throw new Error(`分片长度对不上（${offset} / ${total}）`);

  return gunzip(merged);
}
