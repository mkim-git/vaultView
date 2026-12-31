const PREVIEW_PREFIX = '__preview__/';
const SW_DB_NAME = 'gitvault_sw_v1';
const SW_STORE = 'config';
const SW_KEY = 'ghConfig';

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

function openSwDb() {
  return new Promise((resolve) => {
    const req = indexedDB.open(SW_DB_NAME, 1);
    req.onupgradeneeded = (e) => e.target.result.createObjectStore(SW_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

async function saveGhConfig(config) {
  ghConfig = config;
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
  }
});

function getPreviewPath(reqUrl, scopeUrl) {
  return decodeURIComponent(reqUrl.pathname.slice((scopeUrl.pathname + PREVIEW_PREFIX).length));
}

async function handlePreviewRead(reqUrl, scopeUrl) {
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

  const res = await fetch(apiUrl, {
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: 'application/vnd.github.raw',
    },
    cache: 'no-store',
  });

  if (!res.ok) {
    return new Response(`파일을 불러오지 못했습니다 (${res.status}): ${filePath}`, {
      status: res.status,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const ext = filePath.split('.').pop().toLowerCase();
  const contentType = MIME_MAP[ext] || res.headers.get('content-type') || 'application/octet-stream';

  return new Response(res.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    },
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

  return new Response(await putRes.text(), {
    status: putRes.status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}