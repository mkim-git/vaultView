const PREVIEW_PREFIX = '__preview__/';
const PREVIEW_CACHE = 'gitvault_preview_v1';
const SW_DB_NAME = 'gitvault_sw_v1';
const SW_STORE = 'config';
const SW_KEY = 'ghConfig';
const SHA_RE = /^[a-f0-9]{40}$/i;
const STATIC_ASSET_EXTS = new Set([
  'css', 'js', 'mjs', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'woff', 'woff2', 'ico',
]);

const MIME_MAP = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

let ghConfig = null; // { owner, repo, branch, token }
let swDbPromise = null;

function openSwDb() {
  return new Promise((resolve) => {
    if (swDbPromise) return swDbPromise;
    swDbPromise = new Promise((resolve) => {
      const req = indexedDB.open(SW_DB_NAME, 1);
      req.onupgradeneeded = (e) => e.target.result.createObjectStore(SW_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => { swDbPromise = null; };
        resolve(db);
      };
      req.onerror = () => {
        swDbPromise = null;
        resolve(null);
      };
    });
    return swDbPromise;
  }

function isSameRepo(a, b) {
      return (
        a?.owner === b?.owner &&
        a?.repo === b?.repo &&
        (a?.branch || 'main') === (b?.branch || 'main')
      );
    }

function isSameConfig(a, b) {
      return isSameRepo(a, b) && a?.token === b?.token;
    }

async function saveGhConfig(config) {
      const prev = ghConfig || await loadGhConfig();
      if (isSameConfig(prev, config)) return;
      ghConfig = config;
      if (prev && !isSameRepo(prev, config)) {
        await caches.delete(PREVIEW_CACHE).catch(() => { });
      }
      const db = await openSwDb();
      if (!db) return;
      return new Promise((resolve) => {
        const tx = db.transaction(SW_STORE, 'readwrite');
        tx.objectStore(SW_STORE).put(config, SW_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    }

async function loadGhConfig() {
      if (ghConfig?.token) return ghConfig;
      const db = await openSwDb();
      if (!db) return null;
      return new Promise((resolve) => {
        const req = db.transaction(SW_STORE, 'readonly').objectStore(SW_STORE).get(SW_KEY);
        req.onsuccess = () => {
          ghConfig = req.result || null;
          resolve(ghConfig);
        };
        req.onerror = () => resolve(null);
      });
    }

function encodePath(path) {
      return path.split('/').map(encodeURIComponent).join('/');
    }

function arrayBufferToBase64(buffer) {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      return btoa(binary);
    }

self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

  self.addEventListener('message', (e) => {
    if (e.data?.type === 'SET_GH_CONFIG') {
      e.waitUntil(saveGhConfig(e.data.config));
    }
  });

  self.addEventListener('fetch', (e) => {
    const scopeUrl = new URL(self.registration.scope);
    const reqUrl = new URL(e.request.url);

    if (!reqUrl.pathname.startsWith(scopeUrl.pathname + PREVIEW_PREFIX)) return;

    if (e.request.method === 'PUT') {
      e.respondWith(handlePreviewSave(reqUrl, scopeUrl, e.request));
    } else if (e.request.method === 'GET') {
      e.respondWith(handlePreviewRead(reqUrl, scopeUrl));
      e.respondWith(handlePreviewRead(reqUrl, scopeUrl, e));
    }
  });

  function getPreviewPath(reqUrl, scopeUrl) {
    return decodeURIComponent(reqUrl.pathname.slice((scopeUrl.pathname + PREVIEW_PREFIX).length));
  }

  async function handlePreviewRead(reqUrl, scopeUrl) {
    function getFileExt(filePath) {
      const dot = filePath.lastIndexOf('.');
      return dot >= 0 ? filePath.slice(dot + 1).toLowerCase() : '';
    }

    function buildCacheKey(scopeUrl, cfg, filePath, version = '') {
      const branch = cfg.branch || 'main';
      const base = `${scopeUrl.origin}${scopeUrl.pathname}__preview_cache__/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/${encodeURIComponent(branch)}/${encodePath(filePath)}`;
      return version ? `${base}?v=${encodeURIComponent(version)}` : base;
    }

    function buildApiUrl(cfg, filePath) {
      return (
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}` +
        `/contents/${encodePath(filePath)}?ref=${encodeURIComponent(cfg.branch || 'main')}`
      );
    }

    function buildPreviewHeaders(filePath, upstreamHeaders, { immutable = false } = {}) {
      const ext = getFileExt(filePath);
      const contentType = MIME_MAP[ext] || upstreamHeaders.get('content-type') || 'application/octet-stream';
      const headers = {
        'Content-Type': contentType,
        'Cache-Control': immutable ? 'private, max-age=31536000, immutable' : 'no-cache',
      };
      const etag = upstreamHeaders.get('etag');
      if (etag) headers.ETag = etag;
      return headers;
    }

    async function fetchFromGitHub(cfg, filePath, { ifNoneMatch = '', immutable = false } = {}) {
      const reqHeaders = {
        Authorization: `Bearer ${cfg.token}`,
        Accept: 'application/vnd.github.raw',
      };
      if (ifNoneMatch) reqHeaders['If-None-Match'] = ifNoneMatch;

      const res = await fetch(buildApiUrl(cfg, filePath), {
        headers: reqHeaders,
        cache: immutable ? 'default' : 'no-cache',
      });
      return res;
    }

    async function storeInCache(cache, cacheKey, res, headers) {
      if (!res || res.status !== 200 || !cache) return;
      try {
        const cacheRes = new Response(res.body, { status: 200, headers });
        await cache.put(cacheKey, cacheRes);
      } catch {
        // 캐시 저장 실패는 무시하고 원본 응답 반환에 영향 주지 않음
      }
    }

    async function invalidatePreviewCache(scopeUrl, cfg, filePath) {
      try {
        const cache = await caches.open(PREVIEW_CACHE);
        const targetPath = new URL(buildCacheKey(scopeUrl, cfg, filePath)).pathname;
        const keys = await cache.keys();
        await Promise.all(
          keys
            .filter((req) => new URL(req.url).pathname === targetPath)
            .map((req) => cache.delete(req))
        );
      } catch {
        // 캐시 삭제 실패는 무시
      }
    }

    async function revalidateResource(cfg, filePath, cache, cacheKey, cached) {
      try {
        const etag = cached?.headers.get('etag') || '';
        const res = await fetchFromGitHub(cfg, filePath, { ifNoneMatch: etag });
        if (res.status === 200) {
          const headers = buildPreviewHeaders(filePath, res.headers);
          await storeInCache(cache, cacheKey, res, headers);
        }
      } catch {
        // 백그라운드 재검증 실패는 무시
      }
    }

    async function handlePreviewRead(reqUrl, scopeUrl, event) {
      const cfg = await loadGhConfig();
      if (!cfg?.token) {
        return new Response('GitHub 인증 정보가 없습니다. QooVault에서 다시 열어주세요.', {
          status: 401,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }

      const filePath = getPreviewPath(reqUrl, scopeUrl);
      const bust = reqUrl.searchParams.get('v') || Date.now();
      const apiUrl =
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}` +
        `/contents/${encodePath(filePath)}?ref=${encodeURIComponent(cfg.branch || 'main')}&_=${encodeURIComponent(bust)}`;
      const rawVersion = reqUrl.searchParams.get('v') || '';
      const isImmutable = SHA_RE.test(rawVersion);
      const isStaticAsset = STATIC_ASSET_EXTS.has(getFileExt(filePath));
      const cacheKey = buildCacheKey(scopeUrl, cfg, filePath, isImmutable ? rawVersion : '');

      const res = await fetch(apiUrl, {
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: 'application/vnd.github.raw',
        },
        cache: 'no-store',
      });
      let cache = null;
      let cached = null;
      try {
        cache = await caches.open(PREVIEW_CACHE);
        cached = await cache.match(cacheKey);
      } catch {
        cache = null;
        cached = null;
      }

      // 1) SHA 버전(immutable) 요청: 캐시 히트 시 즉시 반환
      if (isImmutable && cached) {
        return cached;
      }

      // 2) 정적 하위 리소스(CSS/JS/이미지/폰트): 즉시 반환 + 백그라운드 조건부 갱신(SWR)
      if (!isImmutable && isStaticAsset && cached) {
        event?.waitUntil(revalidateResource(cfg, filePath, cache, cacheKey, cached));
        return cached;
      }

      // 3) 캐시 미스 또는 데이터/비버전 HTML 요청: If-None-Match 조건부 재검증
      const etag = !isImmutable ? (cached?.headers.get('etag') || '') : '';
      const res = await fetchFromGitHub(cfg, filePath, { ifNoneMatch: etag, immutable: isImmutable });

      if (res.status === 304 && cached) {
        return cached;
      }

      if (!res.ok) {
        if (res.status === 304) {
          const retryRes = await fetchFromGitHub(cfg, filePath, { immutable: isImmutable });
          if (retryRes.ok) {
            const headers = buildPreviewHeaders(filePath, retryRes.headers, { immutable: isImmutable });
            const cacheCopy = cache ? retryRes.clone() : null;
            if (cache && cacheCopy) {
              event?.waitUntil(storeInCache(cache, cacheKey, cacheCopy, headers));
            }
            return new Response(retryRes.body, { status: 200, headers });
          }
        }
        return new Response(`파일을 불러오지 못했습니다 (${res.status}): ${filePath}`, {
          status: res.status,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }

      const ext = filePath.split('.').pop().toLowerCase();
      const contentType = MIME_MAP[ext] || res.headers.get('content-type') || 'application/octet-stream';
      const headers = buildPreviewHeaders(filePath, res.headers, { immutable: isImmutable });
      const cacheCopy = cache ? res.clone() : null;
      if (cache && cacheCopy) {
        event?.waitUntil(storeInCache(cache, cacheKey, cacheCopy, headers));
      }

      return new Response(res.body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
        },
        headers,
      });
    }

    async function handlePreviewSave(reqUrl, scopeUrl, request) {
      const cfg = await loadGhConfig();
      if (!cfg?.token) {
        return new Response(JSON.stringify({ message: 'GitHub 인증 정보가 없습니다.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      const filePath = getPreviewPath(reqUrl, scopeUrl);
      const apiUrl =
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}` +
        `/contents/${encodePath(filePath)}`;
      const headers = {
        Authorization: `Bearer ${cfg.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      };

      // 1) 기존 파일 sha 조회
      const metaRes = await fetch(`${apiUrl}?ref=${encodeURIComponent(cfg.branch || 'main')}`, {
        headers,
        cache: 'no-store',
      });
      const sha = metaRes.ok ? (await metaRes.json()).sha : undefined;

      // 2) 본문을 UTF-8 안전한 Base64로 인코딩
      const content = arrayBufferToBase64(await request.arrayBuffer());

      // 3) GitHub Contents API로 커밋
      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          message: `Update ${filePath} from preview`,
          content,
          branch: cfg.branch || 'main',
          ...(sha ? { sha } : {}),
        }),
      });

      if (putRes.ok) {
        await invalidatePreviewCache(scopeUrl, cfg, filePath);
      }

      return new Response(await putRes.text(), {
        status: putRes.status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }