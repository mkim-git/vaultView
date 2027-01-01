(() => {
  // ============================================================
  // 1. 유틸리티: UTF-8 <-> Base64 안전 변환 & HTML 이스케이프
  // ============================================================
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder('utf-8');
  const koCollator = new Intl.Collator('ko');
  const pendingMetaCache = new WeakMap();

  function utf8ToBase64(str) {
    const bytes = textEncoder.encode(str);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }

  const base64ToBytes = (base64) =>
    Uint8Array.from(atob(String(base64 || '').replace(/\s/g, '')), c => c.charCodeAt(0));

  const base64ToUtf8 = (base64) => textDecoder.decode(base64ToBytes(base64));

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const getBaseName = (path) => path.split('/').pop();
  const getNoteTitleFromPath = (path) => getBaseName(path).replace(/\.md$/i, '');
  const isMdFile = (path) => path.toLowerCase().endsWith('.md');
  const isBaseFile = (path) => /\.base\.json$/i.test(path);
  const isHtmlFile = (path) => /\.html?$/i.test(path);
  const cssEscape = (str) => (window.CSS && CSS.escape) ? CSS.escape(str) : String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const normalizeRepoInput = (repo) => String(repo || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  const normKey = (s) => String(s ?? '').normalize('NFC').toLowerCase();
  const getDisplayTitle = (p) => isBaseFile(p) ? getBaseDisplayName(p) : getNoteTitleFromPath(p);
  const getFileExt = (p) => isBaseFile(p) ? 'base.json' : (getBaseName(p).match(/\.([^.]+)$/)?.[1]?.toLowerCase() || '');
  const buildFileMeta = (p) => ({
    name: p ? getBaseName(p) : '',
    basename: p ? getDisplayTitle(p) : '',
    path: p || '',
    folder: p ? getFolderFromPath(p) : '',
    ext: p ? getFileExt(p) : ''
  });

  async function runWithConcurrency(items, limit, workerFn) {
    let cursor = 0;
    const worker = async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        if (await workerFn(items[idx], idx) === false) break;
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  }

  const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

  const getBaseDisplayName = (path) => getBaseName(path).replace(/\.base\.json$/i, '');
  const isHiddenExplorerFile = (path) => ['.gitkeep', '.gitignore'].includes(getBaseName(path).toLowerCase());
  const encodeGitHubPath = (path) => path.split('/').map(encodeURIComponent).join('/');
  const SVG_PATHS = {
    expandAll: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
    collapseAll: '<path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/>',
    split: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M12 3v18"/>',
    eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
    pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>'
  };
  const svgIcon = (inner, sw = '2') =>
    `<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;

  // ============================================================
  // 1-2. IndexedDB 캐시 헬퍼 (파일 트리 & 노트 본문)
  // ============================================================
  const IDB_NAME = 'qoovault_cache_v1';
  const IDB_VERSION = 1;
  let idbPromise = null;

  function openCacheDB() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null);
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return idbPromise;
  }

  function getVaultScope() {
    return `${state.config.repo}::${state.config.branch}`;
  }

  async function idbRun(storeName, mode, op, fallback = null) {
    const db = await openCacheDB();
    if (!db) return fallback;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, mode);
        const req = op(tx.objectStore(storeName));
        if (mode === 'readonly') {
          req.onsuccess = () => resolve(req.result ?? fallback);
          req.onerror = () => resolve(fallback);
        } else {
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        }
      } catch { resolve(fallback); }
    });
  }

  const idbGet = (store, key) => idbRun(store, 'readonly', s => s.get(key), null);
  const idbPut = (store, value) => idbRun(store, 'readwrite', s => s.put(value));
  const idbDelete = (store, key) => idbRun(store, 'readwrite', s => s.delete(key));
  const idbGetAllNotesForVault = async (scope) =>
    (await idbRun('notes', 'readonly', s => s.getAll(), [])).filter(item => item.scope === scope);

  // ============================================================
  // 1-3. 템플릿 기본값 & 변수 치환
  // ============================================================
  const BUILTIN_TEMPLATES = [
    {
      id: 'builtin:default',
      name: '기본 노트',
      body: '---\ntags: []\n---\n\n'
    }
  ];

  function applyTemplateVars(template, { title, folder }) {
    const now = new Date();
    const dateStr = formatTemplaterDate('YYYY-MM-DD', now);
    const timeStr = formatTemplaterDate('HH:mm', now);
    return String(template || '')
      .replace(/\{\{\s*title\s*\}\}/gi, title)
      .replace(/\{\{\s*date\s*\}\}/gi, dateStr)
      .replace(/\{\{\s*time\s*\}\}/gi, timeStr)
      .replace(/\{\{\s*datetime\s*\}\}/gi, `${dateStr} ${timeStr}`)
      .replace(/\{\{\s*folder\s*\}\}/gi, folder || '');
  }

  // ============================================================
  // 1-4. 경량 Templater 실행기 (<%* ... -%>, <% ... %>)
  // ============================================================
  function formatTemplaterDate(fmt = 'YYYY-MM-DD', d = new Date()) {
    const map = {
      YYYY: String(d.getFullYear()),
      MM: String(d.getMonth() + 1).padStart(2, '0'),
      DD: String(d.getDate()).padStart(2, '0'),
      HH: String(d.getHours()).padStart(2, '0'),
      mm: String(d.getMinutes()).padStart(2, '0'),
      ss: String(d.getSeconds()).padStart(2, '0')
    };
    return String(fmt).replace(/YYYY|MM|DD|HH|mm|ss/g, m => map[m]);
  }

  function findVaultFileForTemplater(target) {
    const clean = normKey(String(target || '').trim().replace(/^\/+|\/+$/g, ''));
    if (!clean) return null;
    const { exactMap, baseNameMap } = getFileLookup();
    return exactMap.get(clean)
      || exactMap.get(`${clean}.md`)
      || exactMap.get(`${clean}.json`)
      || baseNameMap.get(clean)
      || baseNameMap.get(`${clean}.md`)
      || baseNameMap.get(`${clean}.json`)
      || null;
  }

  async function readVaultFileForTemplater(path) {
    if (!path) throw new Error('템플릿에서 참조한 파일을 찾을 수 없습니다.');
    const pending = state.pendingChanges[path];
    if (pending && (pending.type === 'create' || pending.type === 'update') && !pending.isBase64) {
      return pending.content;
    }
    const blob = getFileLookup().blobMap.get(path);
    const cached = state.noteCache[path];
    if (cached && (!blob || cached.sha === blob.sha) && cached.content !== undefined) {
      return state.noteCache[path].content;
    }
    const res = await readNote(path);
    indexNoteContent(path, res.content, res.sha, true); // 메모리 반영은 즉시, IDB 쓰기는 비블로킹
    return res.content;
  }

  function ensureTpModalStyle() {
    if (document.getElementById('tp-modal-perf-style')) return;
    const style = document.createElement('style');
    style.id = 'tp-modal-perf-style';
    style.textContent =
      '.tp-suggester-list{contain:layout paint;overscroll-behavior:contain}' +
      '.tp-suggester-item{display:block;content-visibility:auto;contain-intrinsic-size:auto 32px}';
    document.head.appendChild(style);
  }

  function bindTpOverlayEvents(overlay, { onCancel, enterTarget = null, onEnter = null }) {
    let downOnOverlay = false;
    const onKeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      } else if (onEnter && e.key === 'Enter' && e.target === enterTarget) {
        e.preventDefault();
        e.stopPropagation();
        onEnter();
      }
    };
    overlay.addEventListener('pointerdown', (e) => {
      downOnOverlay = e.target === overlay;
    });
    overlay.addEventListener('click', (e) => {
      if ((e.target === overlay && downOnOverlay) || e.target.closest('[data-tp-cancel]')) {
        onCancel();
      }
    });
    document.addEventListener('keydown', onKeydown, true);
    return () => document.removeEventListener('keydown', onKeydown, true);
  }

  function templaterPrompt(text, defaultVal = '') {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4';
      overlay.innerHTML = `
        <div class="w-full max-w-sm flex flex-col rounded-2xl bg-white dark:bg-obsidian-surface border border-gray-200 dark:border-obsidian-border shadow-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-gray-200 dark:border-obsidian-border flex items-center justify-between shrink-0">
            <span class="text-xs font-bold whitespace-pre-wrap break-words">${escapeHtml(String(text || '입력'))}</span>
            <button type="button" data-tp-cancel class="p-1 text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10 rounded-lg shrink-0">✕</button>
          </div>
          <div class="p-4 space-y-3">
            <input type="text" data-tp-input value="${escapeHtml(String(defaultVal ?? ''))}" class="w-full px-3 py-2 text-xs rounded-lg bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500 text-gray-900 dark:text-gray-100" />
            <div class="flex justify-end gap-1.5">
              <button type="button" data-tp-cancel class="px-3 py-1.5 text-xs rounded-lg hover:bg-gray-100 dark:hover:bg-white/10">취소</button>
              <button type="button" data-tp-ok class="px-3 py-1.5 text-xs font-medium rounded-lg bg-violet-600 hover:bg-violet-700 text-white">확인</button>
            </div>
          </div>
        </div>
      `;
      const input = overlay.querySelector('[data-tp-input]');
      let settled = false;
      let unbind = () => { };
      const cleanup = (val) => {
        if (settled) return;
        settled = true;
        unbind();
        overlay.remove();
        requestAnimationFrame(() => resolve(val));
      };
      unbind = bindTpOverlayEvents(overlay, {
        onCancel: () => cleanup(''),
        enterTarget: input,
        onEnter: () => cleanup(input.value)
      });
      overlay.addEventListener('click', (e) => {
        if (e.target.closest('[data-tp-ok]')) {
          return cleanup(input.value);
        }
      });
      document.body.appendChild(overlay);
      input.focus();
      if (input.value) input.select();
    });
  }

  function templaterSuggester(displayItems, values, placeholder = '항목 선택') {
    ensureTpModalStyle();
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4';
      overlay.innerHTML = `
        <div class="w-full max-w-sm max-h-[90vh] max-h-[90dvh] flex flex-col rounded-2xl bg-white dark:bg-obsidian-surface border border-gray-200 dark:border-obsidian-border shadow-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-gray-200 dark:border-obsidian-border flex items-center justify-between shrink-0">
            <span class="text-xs font-bold truncate">${escapeHtml(placeholder || '항목 선택')}</span>
            <button type="button" data-tp-cancel class="p-1 text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10 rounded-lg">✕</button>
          </div>
          <div class="tp-suggester-list flex-1 min-h-0 max-h-72 overflow-y-auto p-2 space-y-1">
            ${displayItems.map((label, i) => `
              <button type="button" data-tp-idx="${i}" class="tp-suggester-item w-full text-left px-3 py-2 text-xs rounded-lg hover:bg-violet-50 hover:text-violet-700 dark:hover:bg-violet-600/20 dark:hover:text-violet-200">${escapeHtml(label)}</button>
            `).join('')}
          </div>
        </div>
      `;
      let settled = false;
      let unbind = () => { };
      const cleanup = (val) => {
        if (settled) return;
        settled = true;
        unbind();
        overlay.remove();
        requestAnimationFrame(() => resolve(val));
      };
      unbind = bindTpOverlayEvents(overlay, { onCancel: () => cleanup(null) });
      overlay.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-tp-idx]');
        if (btn) cleanup(values[Number(btn.dataset.tpIdx)]);
      });
      document.body.appendChild(overlay);
    });
  }

  async function runTemplaterTemplate(raw, { title, folder }) {
    const src = String(raw || '');
    if (!/<%[\s\S]*?%>/.test(src)) {
      return { content: src, title, folder, cancelled: false };
    }

    let targetTitle = title;
    let targetFolder = folder;
    const tp = {
      date: {
        now: (fmt = 'YYYY-MM-DD') => formatTemplaterDate(fmt)
      },
      file: {
        title,
        folder,
        find_tfile: (p) => findVaultFileForTemplater(p),
        move: async (newPath) => {
          const cleaned = String(newPath || '').trim().replace(/\.md$/i, '').replace(/^\/+|\/+$/g, '');
          if (!cleaned) return;
          const idx = cleaned.lastIndexOf('/');
          if (idx === -1) {
            targetFolder = '';
            targetTitle = cleaned;
          } else {
            targetFolder = cleaned.slice(0, idx);
            targetTitle = cleaned.slice(idx + 1);
          }
        }
      },
      system: {
        prompt: async (text, defaultVal = '') => {
          return await templaterPrompt(text, defaultVal);
        },
        suggester: async (items, values, _throwOnCancel = false, placeholder = '항목 선택') => {
          const display = Array.isArray(items) ? items : [];
          const vals = Array.isArray(values) ? values : display;
          return await templaterSuggester(display, vals, placeholder);
        }
      }
    };
    const app = {
      vault: {
        read: async (filePath) => await readVaultFileForTemplater(filePath)
      }
    };

    const tagRe = /<%(\*|=|-)?([\s\S]*?)(-)?%>/g;
    let code = 'const __out = [];\n';
    let last = 0;
    let m;
    while ((m = tagRe.exec(src)) !== null) {
      const flag = m[1] || '';
      const body = m[2] || '';
      const trimRight = m[3] === '-';
      let textChunk = src.slice(last, m.index);
      if (flag === '-') textChunk = textChunk.replace(/[\r\n][ \t]*$/, '');
      if (textChunk) code += `__out.push(${JSON.stringify(textChunk)});\n`;
      if (flag === '*') {
        code += `${body}\n`;
      } else {
        const expr = body.trim();
        if (expr) code += `__out.push(String((${expr}) ?? ''));\n`;
      }
      last = tagRe.lastIndex;
      if (trimRight && src[last] === '\r' && src[last + 1] === '\n') last += 2;
      else if (trimRight && src[last] === '\n') last += 1;
    }
    const tail = src.slice(last);
    if (tail) code += `__out.push(${JSON.stringify(tail)});\n`;
    code += 'return __out.join("");';

    const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor;
    const fn = new AsyncFunction('tp', 'app', code);
    const result = await fn(tp, app);
    if (result === undefined) {
      return { content: '', title: targetTitle, folder: targetFolder, cancelled: true };
    }
    return { content: result, title: targetTitle, folder: targetFolder, cancelled: false };
  }

  // ============================================================
  // 2. 앱 상태 관리
  // ============================================================
  const STORAGE_KEY = 'qoovault_config_v1';
  const APP_SETTINGS_KEY = 'qoovault_settings_v1';
  const LAST_SCREEN_KEY = 'qoovault_last_screen_v1';
  const DEFAULT_REPO = 'mkim-git/vaultData';
  const DEFAULT_TEMPLATE_FOLDER = '3. Resource/09. Templete';
  const mobileReadOnlyQuery = window.matchMedia('(max-width: 767px), (hover: none) and (pointer: coarse)');
  const isReadOnlyMobile = () => mobileReadOnlyQuery.matches;

  const state = {
    mode: 'none', // 'none' | 'github'
    config: { token: '', repo: DEFAULT_REPO, branch: 'main' },
    settings: {
      templateFolder: DEFAULT_TEMPLATE_FOLDER,
      theme: 'dark',
      viewMode: window.innerWidth < 1024 ? 'preview' : 'split'
    },
    files: [],          // [{ path, sha, type }] (모든 파일)
    mdFiles: [],        // .md 파일 경로 배열
    baseFiles: [],      // .base.json 파일 경로 배열
    otherFiles: [],     // .md, .base.json 외 일반 파일 경로 배열
    assetMap: {},       // 파일명(소문자) -> 전체 경로 (이미지 등)
    blobCache: {},      // path -> blobUrl (GitHub 이미지 메모리 캐시)
    expandedFolders: new Set(['0_Inbox', '1_Projects', '2_Areas', '3_Resources', '4_Archives']),
    activePath: null,
    activeSha: null,
    originalContent: '',
    originalContents: {}, // path -> 서버 원본 내용 (되돌리기 감지용)
    pendingChanges: {},   // path -> { type: 'create'|'update'|'delete', content?, sha?, isBase64? }
    isDirty: false,
    viewMode: (isReadOnlyMobile() || window.innerWidth < 1024) ? 'preview' : 'split',
    searchQuery: '',
    propPanelOpen: false,
    frontmatterCollapsed: true,
    confirmCallback: null,
    explorerModalCallback: null,
    contextMenuTargetEl: null,
    currentContextMenu: null,
    pendingUploadTarget: null,
    noteCache: {},        // path -> { sha, content, frontmatter, tags, links, body }
    cacheScope: null,     // 현재 메모리 noteCache가 속한 repo::branch
    isIndexing: false,
    fileLookup: null,     // O(1) 위키링크 해석 및 blob 메타 조회 캐시
    backlinksCache: null, // targetPath -> [{ path, matchedLink }] 인메모리 캐시
    vaultPropCache: null, // { version, keys, valueSetsByNormKey, sortedSuggestions } 캐시
    fmRenderState: {      // 속성 패널 중복 렌더링 방지 상태
      path: null,
      raw: null,
      title: null,
      readOnly: null,
      count: 0,
      editingKey: null,
      adding: false,
      summarySig: null,
      bodySig: null,
      addBarSig: null,
      hasLinks: false,
      fileLookupRef: null
    },
    openSeq: 0,           // 빠른 파일 전환 시 오래된 비동기 응답 무시용
    renderSeq: 0,         // 미리보기 비동기 이미지 역전 방지용
    conflictInfo: null,   // { path, localContent, remoteContent, remoteSha }
    baseViewState: {},    // path -> { viewIndex, showYaml, showSettings, filterText, userSort, collapsedGroups, guiDraft }
    frontmatterEditingKey: null,
    frontmatterAdding: false,
    baseEditingCell: null, // { path, col }
    kanbanDragState: null, // { path, fromGroup }
    explorerDragState: null, // { type: 'file'|'folder', path }
    explorerModalFolders: [],
    explorerFolderPicker: { active: false, items: [], selectedIndex: 0 },
    navHistory: [],       // [{ type: 'home' } | { type: 'note', path, subpath?, viewIndex? }]
    navIndex: -1,
    navEpoch: Date.now(),
    useBrowserHistory: true,
    ignoreNextPopstate: false,
    tabs: [],             // [{ id, path, history: [], historyIndex: -1, scrollTop: 0, editorScrollTop: 0, viewMode: null, lastActiveAt: 0 }]
    activeTabId: null,
    tabSeq: 0,
    editorAC: { active: false, type: null, start: 0, end: 0, hasClosing: false, items: [], selectedIndex: 0 },
    quickOpen: { items: [], selectedIndex: 0 }
  };

  // ============================================================
  // 3. DOM 참조
  // ============================================================
  const els = new Proxy(
    { html: document.documentElement },
    { get: (t, k) => (typeof k === 'string' && !(k in t) ? (t[k] = document.getElementById(k)) : t[k]) }
  );

  // ============================================================
  // 4. 토스트 & 확인 모달 & 드로어 UI 헬퍼
  // ============================================================
  function showToast(message, type = 'info') {
    const colors = {
      info: 'bg-gray-900 text-white dark:bg-gray-800 border-gray-700',
      success: 'bg-emerald-600 text-white border-emerald-500',
      error: 'bg-red-600 text-white border-red-500',
      warning: 'bg-amber-600 text-white border-amber-500'
    };
    const el = document.createElement('div');
    el.className = `toast-item pointer-events-auto px-4 py-2.5 rounded-xl text-xs font-medium shadow-lg border ${colors[type] || colors.info}`;
    el.textContent = message;
    els.toastContainer.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 3200);
  }

  function setModalOpen(modalEl, open) {
    modalEl.classList.toggle('hidden', !open);
    modalEl.classList.toggle('flex', open);
  }

  function setTextWithDetail(el, text, detail) {
    el.textContent = text;
    if (!detail) return;
    const detailEl = document.createElement('div');
    detailEl.className = 'confirm-path';
    detailEl.textContent = detail;
    el.appendChild(detailEl);
  }

  function openConfirm({ title, message, detail = '', okText = '확인', isDanger = false, onConfirm }) {
    els.confirmTitle.textContent = title;
    setTextWithDetail(els.confirmMessage, message, detail);
    els.btnConfirmOk.textContent = okText;
    els.btnConfirmOk.dataset.danger = String(Boolean(isDanger));
    state.confirmCallback = onConfirm;
    setModalOpen(els.confirmModal, true);
  }

  function closeConfirm() {
    setModalOpen(els.confirmModal, false);
    state.confirmCallback = null;
  }

  function openDrawer() {
    closePropDrawer();
    els.sidebar.classList.remove('-translate-x-full');
    els.drawerBackdrop.classList.remove('hidden');
  }

  function closeDrawer() {
    els.sidebar.classList.add('-translate-x-full');
    els.drawerBackdrop.classList.add('hidden');
  }

  function openPropDrawer() {
    if (!state.activePath || !isMdFile(state.activePath)) return;
    closeDrawer();
    const readOnly = isReadOnlyMobile();
    const rc = state.fmRenderState;
    const raw = els.markdownEditor.value;
    const isUpToDate =
      rc.path === state.activePath &&
      rc.raw === raw &&
      rc.readOnly === readOnly &&
      rc.editingKey === state.frontmatterEditingKey &&
      rc.adding === state.frontmatterAdding &&
      (!rc.hasLinks || (state.fileLookup && rc.fileLookupRef === state.fileLookup));
    if (isUpToDate && readOnly && rc.count === 0) return;
    state.propPanelOpen = true;
    els.propertiesPanel.inert = false;
    els.propertiesPanel.classList.remove('translate-x-full');
    els.propDrawerBackdrop.classList.remove('hidden');
    if (!isUpToDate) {
      refreshActiveFrontmatter();
    }
  }

  function closePropDrawer() {
    clearTimeout(fmAddSuggestTimer);
    state.propPanelOpen = false;
    state.frontmatterEditingKey = null;
    state.frontmatterAdding = false;
    els.propertiesPanel.inert = true;
    els.propertiesPanel.classList.add('translate-x-full');
    els.propDrawerBackdrop.classList.add('hidden');
  }

  function setSyncSpinning(spinning) {
    if (spinning) els.syncIcon.classList.add('animate-spin');
    else els.syncIcon.classList.remove('animate-spin');
  }

  const resetInlineEditState = () => Object.assign(state, {
    frontmatterEditingKey: null, frontmatterAdding: false, baseEditingCell: null, kanbanDragState: null
  });

  function updateNavButtons() {
    if (els.btnNavBack) els.btnNavBack.disabled = state.navIndex <= 0;
    if (els.btnNavForward) els.btnNavForward.disabled = state.navIndex >= state.navHistory.length - 1;
  }

  const getActiveTab = () => state.tabs.find(t => t.id === state.activeTabId) || null;
  const findTabByPath = (path) => {
    const active = getActiveTab();
    if (active && active.path === path) return active;
    const matches = state.tabs.filter(t => t.path === path);
    if (matches.length === 0) return null;
    return matches.reduce((latest, t) => ((t.lastActiveAt || 0) > (latest.lastActiveAt || 0) ? t : latest));
  };
  const isNewTabClick = (e) => Boolean(e.ctrlKey || e.button === 1);

  const getTabDisplayTitle = (path) => path ? getDisplayTitle(path) : '새 탭';

  function getTabIcon(path) {
    if (!path) return svgIcon('<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>', '1.75');
    if (isBaseFile(path)) return svgIcon('<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>', '1.75');
    if (isMdFile(path)) return svgIcon('<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>', '1.75');
    return svgIcon('<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>', '1.75');
  }

  function createTabObject(path) {
    const defaultMode = (isReadOnlyMobile() || window.innerWidth < 1024)
      ? 'preview'
      : (state.settings.viewMode || 'split');
    return {
      id: `tab_${Date.now()}_${++state.tabSeq}`,
      path,
      history: [],
      historyIndex: -1,
      scrollTop: 0,
      editorScrollTop: 0,
      viewMode: (path && (isMdFile(path) || isBaseFile(path))) ? defaultMode : 'preview',
      lastActiveAt: Date.now()
    };
  }

  function syncNavPointersFromTab(tab) {
    if (tab) {
      state.navHistory = tab.history;
      state.navIndex = tab.historyIndex;
    } else {
      state.navHistory = [];
      state.navIndex = -1;
    }
    updateNavButtons();
  }

  function syncActiveTabState() {
    const tab = getActiveTab();
    if (!tab) return;
    if (!isReadOnlyMobile() && state.activePath && state.activePath === tab.path && (isMdFile(state.activePath) || isBaseFile(state.activePath))) {
      const currentVal = els.markdownEditor.value;
      const pending = state.pendingChanges[state.activePath];
      if (pending?.type === 'create' || pending?.type === 'update' || currentVal !== state.originalContent) {
        stageBaseTextUpdate(state.activePath, currentVal, false);
      }
    }
    tab.path = state.activePath;
    tab.history = state.navHistory;
    tab.historyIndex = state.navIndex;
    tab.viewMode = state.viewMode;
    if (els.previewPane && !els.previewPane.classList.contains('hidden')) {
      tab.scrollTop = els.previewPane.scrollTop;
    }
    if (els.editorPane && !els.editorPane.classList.contains('hidden')) {
      tab.editorScrollTop = els.markdownEditor.scrollTop;
    }
  }

  function bindActiveTabForOpen(path, options = {}) {
    if (options.fromTabSwitch) {
      const tab = getActiveTab();
      if (tab) {
        tab.path = path;
        tab.lastActiveAt = Date.now();
        syncNavPointersFromTab(tab);
      }
      return;
    }
    if (options.fromHistory) {
      const tab = getActiveTab();
      if (tab) {
        tab.path = path;
        tab.lastActiveAt = Date.now();
      }
      return;
    }
    const existing = findTabByPath(path);
    if (existing) {
      state.activeTabId = existing.id;
      existing.lastActiveAt = Date.now();
      syncNavPointersFromTab(existing);
      return;
    }
    if (options.newTab) {
      const newTab = createTabObject(path);
      state.tabs.push(newTab);
      state.activeTabId = newTab.id;
      syncNavPointersFromTab(newTab);
      return;
    }
    let cur = getActiveTab();
    if (!cur) {
      cur = createTabObject(path);
      state.tabs.push(cur);
      state.activeTabId = cur.id;
    } else {
      cur.path = path;
      cur.lastActiveAt = Date.now();
    }
    syncNavPointersFromTab(cur);
  }

  function resetTabs() {
    state.tabs = [];
    state.activeTabId = null;
    syncNavPointersFromTab(null);
    openNewEmptyTab({ replaceHistory: true });
  }

  function clearActiveEditorState() {
    clearTimeout(fmAddSuggestTimer);
    state.activePath = null;
    state.activeSha = null;
    state.originalContent = '';
    resetInlineEditState();
    els.markdownEditor.value = '';
    els.currentFileTitle.textContent = '새 탭';
    els.currentFilePath.textContent = '';
    renderFrontmatter(null);
    saveLastScreen();
  }

  function showEmptyTabView() {
    const prevPath = state.activePath;
    closeContextMenu();
    els.conflictBanner.classList.add('hidden');
    clearActiveEditorState();
    updateDirtyState();
    applyViewMode();
    updateActiveFileTreeHighlight(prevPath);
    closeDrawer();
  }

  function openNewEmptyTab({ replaceHistory = false } = {}) {
    syncActiveTabState();
    const tab = createTabObject(null);
    tab.history = [{ type: 'home' }];
    tab.historyIndex = 0;
    state.tabs.push(tab);
    state.activeTabId = tab.id;
    syncNavPointersFromTab(tab);
    if (state.useBrowserHistory) {
      const payload = { gvEpoch: state.navEpoch, gvTabId: tab.id, gvNavIndex: 0 };
      if (replaceHistory) history.replaceState(payload, '');
      else history.pushState(payload, '');
    }
    showEmptyTabView();
    return tab;
  }

  function renderTabBar() {
    if (!els.tabBarWrap || !els.tabBar) return;
    els.tabBarWrap.classList.remove('hidden');
    if (state.tabs.length === 0) {
      els.tabBar.innerHTML = '';
      return;
    }
    els.tabBar.innerHTML = state.tabs.map((tab) => {
      const isActive = tab.id === state.activeTabId;
      const isDirty = Boolean(tab.path && state.pendingChanges[tab.path]);
      const title = getTabDisplayTitle(tab.path);
      const icon = getTabIcon(tab.path);
      return `<div role="tab" aria-selected="${isActive}" data-tab-id="${escapeHtml(tab.id)}" title="${escapeHtml(tab.path || title)}"
        class="tab-item group flex-[0_1_auto] min-w-0 max-w-[200px] overflow-hidden h-[calc(100%-3px)] px-2.5 flex items-center gap-1.5 rounded-t-lg border border-b-0 border-t-2 text-xs cursor-pointer select-none transition ${isActive
          ? 'bg-white dark:bg-obsidian-sidebar border-gray-200 dark:border-obsidian-border border-t-violet-500 dark:border-t-violet-500 text-gray-900 dark:text-gray-100 font-semibold'
          : 'bg-transparent border-transparent border-t-transparent text-gray-500 dark:text-obsidian-muted hover:bg-gray-200/60 dark:hover:bg-white/5 hover:text-gray-800 dark:hover:text-gray-200'
        }">
        <span class="shrink-0 text-[11px] opacity-80">${icon}</span>
        <span class="truncate flex-1 min-w-0">${escapeHtml(title)}</span>
        ${isDirty ? '<span class="shrink-0 w-1.5 h-1.5 rounded-full bg-amber-400" title="저장되지 않은 변경사항"></span>' : ''}
        <button type="button" data-tab-close="${escapeHtml(tab.id)}" title="탭 닫기 (Alt+W)" aria-label="${escapeHtml(title)} 탭 닫기"
          class="shrink-0 w-4 h-4 -mr-1 flex items-center justify-center rounded hover:bg-gray-300/70 dark:hover:bg-white/15 text-[10px] leading-none transition ${isActive ? 'opacity-70 hover:opacity-100' : 'opacity-60 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100'}">✕</button>
      </div>`;
    }).join('');
  }

  async function activateTab(tabId) {
    const tab = state.tabs.find(t => t.id === tabId);
    if (!tab) return;
    if (tab.id === state.activeTabId && state.activePath === tab.path) {
      renderTabBar();
      return;
    }
    syncActiveTabState();
    state.activeTabId = tab.id;
    tab.lastActiveAt = Date.now();
    if (!tab.path && tab.history.length === 0) {
      tab.history = [{ type: 'home' }];
      tab.historyIndex = 0;
    }
    syncNavPointersFromTab(tab);
    if (!tab.path) {
      showEmptyTabView();
      return;
    }
    const needsInitialHistory = tab.history.length === 0;
    await openNote(tab.path, false, {
      fromTabSwitch: true,
      fromHistory: !needsInitialHistory,
      restoreScrollTop: tab.scrollTop || 0,
      restoreEditorScrollTop: tab.editorScrollTop || 0,
      restoreViewMode: tab.viewMode || null
    });
  }

  function cycleTab(delta) {
    if (state.tabs.length <= 1) return;
    const curIdx = state.tabs.findIndex(t => t.id === state.activeTabId);
    const baseIdx = curIdx === -1 ? 0 : curIdx;
    const nextIdx = (baseIdx + delta + state.tabs.length) % state.tabs.length;
    activateTab(state.tabs[nextIdx].id);
  }

  function evictFileCacheAndHistory(path) {
    removeFileFromIndex(path);
    delete state.noteCache[path];
    clearBlobCache(path);
    for (const t of state.tabs) {
      t.history = t.history.filter(h => !(h.type === 'note' && h.path === path));
      if (t.historyIndex >= t.history.length) t.historyIndex = t.history.length - 1;
    }
  }

  function discardPendingChange(path) {
    const pending = state.pendingChanges[path];
    if (!pending) return false;
    delete state.pendingChanges[path];
    if (pending.isBase64) clearBlobCache(path);
    if (state.conflictInfo?.path === path) {
      state.conflictInfo = null;
      els.conflictBanner.classList.add('hidden');
    }
    if (pending.type === 'create') {
      evictFileCacheAndHistory(path);
      delete state.originalContents[path];
      delete state.baseViewState[path];
    }
    invalidateBacklinksCache();
    invalidateVaultPropCache();
    return true;
  }

  function closeTab(tabId, { force = false, discard = false } = {}) {
    const idx = state.tabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;
    const tab = state.tabs[idx];
    const wasActive = tab.id === state.activeTabId;
    const hasSamePathTab = Boolean(tab.path && state.tabs.some(t => t.id !== tabId && t.path === tab.path));
    if (state.tabs.length === 1 && !tab.path && tab.history.length <= 1) return;
    if (wasActive && !discard) syncActiveTabState();

    if (!force && !hasSamePathTab && tab.path && state.pendingChanges[tab.path]) {
      const title = getTabDisplayTitle(tab.path);
      openConfirm({
        title: '저장되지 않은 탭 닫기',
        message: `"${title}" 탭에 아직 커밋되지 않은 변경사항이 있습니다. 탭을 닫을까요?\n(저장 대기 목록에서 제거되며 변경사항이 취소됩니다.)`,
        okText: '닫기',
        isDanger: true,
        onConfirm: () => closeTab(tabId, { force: true, discard: true })
      });
      return;
    }

    const discarded = discard && !hasSamePathTab && tab.path ? discardPendingChange(tab.path) : false;
    state.tabs.splice(idx, 1);
    if (wasActive) {
      if (state.tabs.length > 0) {
        const nextTab = [...state.tabs].sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))[0];
        state.activeTabId = null;
        activateTab(nextTab.id);
      } else {
        openNewEmptyTab({ replaceHistory: true });
      }
      if (discarded) {
        updateDirtyState();
        renderFileTree();
        updateIndexStatusUI();
      }
    } else {
      saveLastScreen();
      if (discarded) {
        updateDirtyState();
        renderFileTree();
        updateIndexStatusUI();
        if (state.activePath === tab.path && (state.mdFiles.includes(tab.path) || state.baseFiles.includes(tab.path))) {
          openNote(tab.path, false, { fromTabSwitch: true, fromHistory: true });
        } else {
          renderBacklinks();
          if (state.activePath && isBaseFile(state.activePath) && (state.viewMode === 'preview' || state.viewMode === 'split')) {
            refreshActiveBaseTable();
          }
        }
      } else {
        renderTabBar();
      }
    }
  }

  function resetNavHistory() {
    const tab = getActiveTab();
    if (tab) {
      tab.history = [];
      tab.historyIndex = -1;
    }
    syncNavPointersFromTab(tab);
    state.navEpoch = Date.now();
  }

  function pushNavHistory(entry, options = {}) {
    const tab = getActiveTab();
    if (!tab) return;
    const cur = tab.history[tab.historyIndex];
    if (
      cur &&
      cur.type === entry.type &&
      cur.path === entry.path &&
      (cur.subpath || '') === (entry.subpath || '') &&
      cur.viewIndex === entry.viewIndex
    ) {
      return;
    }
    tab.history = tab.history.slice(0, tab.historyIndex + 1);
    tab.history.push(entry);
    tab.historyIndex = tab.history.length - 1;
    syncNavPointersFromTab(tab);

    if (!state.useBrowserHistory) return;
    const payload = { gvEpoch: state.navEpoch, gvTabId: tab.id, gvNavIndex: tab.historyIndex };
    if (options.replace) history.replaceState(payload, '');
    else history.pushState(payload, '');
  }

  async function openHistoryEntry(entry) {
    if (!entry) return;
    if (entry.type === 'home') {
      goHome({ fromHistory: true });
      return;
    }
    if (entry.type === 'note' && entry.path) {
      const exists = getAllFilePaths().includes(entry.path);
      if (!exists) {
        showToast('삭제되었거나 존재하지 않는 파일입니다.', 'warning');
        return;
      }
      await openNote(entry.path, false, {
        fromHistory: true,
        subpath: entry.subpath || '',
        ...(Number.isInteger(entry.viewIndex) ? { viewIndex: entry.viewIndex } : {})
      });
    }
  }

  function navigateHistory(delta) {
    const tab = getActiveTab();
    if (!tab) return;
    const targetIndex = tab.historyIndex + delta;
    if (targetIndex < 0 || targetIndex >= tab.history.length) return;
    tab.historyIndex = targetIndex;
    syncNavPointersFromTab(tab);

    if (state.useBrowserHistory) {
      history.replaceState(
        { gvEpoch: state.navEpoch, gvTabId: tab.id, gvNavIndex: tab.historyIndex },
        ''
      );
    }

    openHistoryEntry(tab.history[targetIndex]);
  }

  // ============================================================
  // 5. GitHub REST API 래퍼
  // ============================================================
  async function githubFetch(endpoint, options = {}) {
    const { token } = state.config;
    const url = `https://api.github.com${endpoint}`;
    const headers = {
      'Accept': 'application/vnd.github+json',
      ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
      ...(options.headers || {})
    };
    return fetch(url, { ...options, headers });
  }

  async function testGitHubConnection(token, repo, branch) {
    const cleanRepo = normalizeRepoInput(repo);
    if (!cleanRepo || !cleanRepo.includes('/')) {
      throw new Error('저장소는 "owner/repo" 형식으로 입력해 주세요.');
    }
    const headers = { 'Accept': 'application/vnd.github+json' };
    if (token.trim()) headers['Authorization'] = `Bearer ${token.trim()}`;

    const repoRes = await fetch(`https://api.github.com/repos/${cleanRepo}`, { headers });
    if (!repoRes.ok) {
      if (repoRes.status === 401) throw new Error('토큰 인증에 실패했습니다 (401).');
      if (repoRes.status === 404) throw new Error('저장소를 찾을 수 없거나 접근 권한이 없습니다 (404).');
      throw new Error(`저장소 조회 실패 (${repoRes.status})`);
    }
    const repoData = await repoRes.json();

    const branchRes = await fetch(`https://api.github.com/repos/${cleanRepo}/branches/${encodeURIComponent(branch || 'main')}`, { headers });
    if (!branchRes.ok) {
      throw new Error(`브랜치 "${branch}"를 찾을 수 없습니다 (${branchRes.status}).`);
    }
    return { fullName: repoData.full_name, isPrivate: repoData.private };
  }

  async function loadVaultTree(options = {}) {
    if (state.mode !== 'github') return;
    const { repo, branch } = state.config;
    const scope = getVaultScope();
    await hydrateFromCache(scope);
    if (options.restoreLast && !state.activePath) {
      await restoreLastScreen();
    }
    setSyncSpinning(true);
    try {
      const res = await githubFetch(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`트리 조회 실패 (${res.status})`);
      }
      const data = await res.json();
      const blobs = (data.tree || []).filter(item => item.type === 'blob');
      rebuildFileIndex(blobs);
      await idbPut('meta', { key: scope, blobs, updatedAt: Date.now() });
      if (!data.truncated) {
        await pruneStaleCache(scope, blobs);
      } else {
        showToast('저장소 트리가 커서 일부 파일이 누락될 수 있습니다(truncated).', 'warning');
      }
      els.vaultTitle.textContent = document.title;
      els.vaultSubtitle.textContent = `GitHub · ${repo.split('/')[1] || repo} · ${branch}`;
      renderFileTree();
      showToast(`볼트 동기화 완료 (노트 ${state.mdFiles.length}개)`, 'success');
      if (options.restoreLast && !state.activePath) {
        await restoreLastScreen();
      }
      await indexAllNotes(false);
    } catch (err) {
      showToast(`동기화 오류: ${err.message}`, 'error');
    } finally {
      if (options.restoreLast && state.tabs.length === 0) {
        openNewEmptyTab({ replaceHistory: true });
      }
      setSyncSpinning(false);
    }
  }

  function getFileCountHtml() {
    const notePart = `<span class="inline-flex items-center gap-0.5">${getTabIcon('.md')}<span>${state.mdFiles.length}</span></span>`;
    const basePart = state.baseFiles.length > 0
      ? `<span class="mx-1">·</span><span class="inline-flex items-center gap-0.5">${getTabIcon('.base.json')}<span>${state.baseFiles.length}</span></span>`
      : '';
    return `${notePart}${basePart}`;
  }

  let vaultPropSeq = 0;

  function invalidateVaultPropCache() {
    state.vaultPropCache = null;
  }

  function invalidateBacklinksCache() {
    state.backlinksCache = null;
  }

  function invalidateFileLookup() {
    state.fileLookup = null;
    state.backlinksCache = null;
    state.vaultPropCache = null;
  }

  function getFileLookup() {
    if (state.fileLookup) return state.fileLookup;
    const allFiles = getAllFilePaths();
    const exactMap = new Map();
    const nameMap = new Map();
    const baseNameMap = new Map();
    const looseMap = new Map();
    const blobMap = new Map();
    for (const f of state.files) blobMap.set(f.path, f);
    for (const p of allFiles) {
      const np = normKey(p);
      if (!exactMap.has(np)) exactMap.set(np, p);
      const titleLower = normKey(getNoteTitleFromPath(p));
      const baseLower = normKey(getBaseName(p));
      if (!baseNameMap.has(baseLower)) baseNameMap.set(baseLower, p);
      if (!nameMap.has(titleLower)) nameMap.set(titleLower, p);
      if (!nameMap.has(baseLower)) nameMap.set(baseLower, p);
      if (isBaseFile(p)) {
        const dispLower = normKey(getBaseDisplayName(p));
        if (!nameMap.has(dispLower)) nameMap.set(dispLower, p);
      }
      const lp = normalizeMatchKey(p);
      const lt = normalizeMatchKey(getNoteTitleFromPath(p));
      if (!looseMap.has(lp)) looseMap.set(lp, p);
      if (!looseMap.has(lt)) looseMap.set(lt, p);
    }
    state.fileLookup = { exactMap, nameMap, baseNameMap, looseMap, blobMap };
    return state.fileLookup;
  }

  function rebuildFileIndex(blobs) {
    state.files = blobs;
    state.mdFiles = blobs
      .filter(b => isMdFile(b.path))
      .map(b => b.path)
      .sort((a, b) => koCollator.compare(a, b));
    state.baseFiles = blobs
      .filter(b => isBaseFile(b.path))
      .map(b => b.path)
      .sort((a, b) => koCollator.compare(a, b));
    state.otherFiles = blobs
      .filter(b => !isMdFile(b.path) && !isBaseFile(b.path))
      .map(b => b.path)
      .sort((a, b) => koCollator.compare(a, b));
    state.assetMap = {};
    for (const p of state.otherFiles) {
      state.assetMap[normKey(getBaseName(p))] = p;
      state.assetMap[normKey(p)] = p;
    }
    invalidateFileLookup();
    updateIndexStatusUI();
  }

  async function hydrateFromCache(scope) {
    if (state.cacheScope !== scope) {
      state.noteCache = {};
      state.cacheScope = scope;
      invalidateBacklinksCache();
      invalidateVaultPropCache();
    }
    const meta = await idbGet('meta', scope);
    const notes = await idbGetAllNotesForVault(scope);
    for (const item of notes) {
      await indexNoteContent(item.path, item.content, item.sha, false);
    }
    if (meta && Array.isArray(meta.blobs) && meta.blobs.length > 0) {
      rebuildFileIndex(meta.blobs);
      els.vaultTitle.textContent = document.title;
      els.vaultSubtitle.textContent = `캐시됨 · ${state.config.repo.split('/')[1] || state.config.repo} · ${state.config.branch}`;
      renderFileTree();
    }
    updateIndexStatusUI();
  }

  async function pruneStaleCache(scope, blobs) {
    const validPaths = new Set(blobs.map(b => b.path));
    let removed = false;
    for (const path of Object.keys(state.noteCache)) {
      if (!validPaths.has(path) && state.pendingChanges[path]?.type !== 'create') {
        delete state.noteCache[path];
        await idbDelete('notes', `${scope}::${path}`);
        removed = true;
      }
    }
    if (removed) {
      invalidateBacklinksCache();
      invalidateVaultPropCache();
    }
  }

  function updateIndexStatusUI() {
    const total = state.mdFiles.length;
    const uncachedCount = getUncachedNoteCount();
    const isFullyIndexed = total > 0 && uncachedCount === 0;
    const btn = els.btnIndexVault;
    if (!btn) return;
    const needsIndex = total > 0 && uncachedCount > 0;
    if (needsIndex) btn.textContent = '전체 인덱싱';
    else btn.innerHTML = getFileCountHtml();
    btn.title = needsIndex
      ? `미캐싱 노트 ${uncachedCount}개 — 클릭하여 전체 인덱싱`
      : (isFullyIndexed ? '인덱싱 완료 (클릭하여 다시 확인)' : '클릭하여 전체 인덱싱');
    btn.dataset.indexState = needsIndex ? 'needs-index' : 'idle';
  }

  async function indexAllNotes(forceAll = false) {
    if (state.isIndexing) return;
    if (state.mode !== 'github') return;

    const blobShaMap = {};
    for (const f of state.files) blobShaMap[f.path] = f.sha;
    const targets = state.mdFiles.filter(p => {
      const pendingType = state.pendingChanges[p]?.type;
      if (pendingType === 'create' || pendingType === 'delete') return false;
      const cached = state.noteCache[p];
      return !cached || (blobShaMap[p] && cached.sha !== blobShaMap[p]);
    });
    if (targets.length === 0) {
      updateIndexStatusUI();
      return;
    }

    const AUTO_LIMIT = 150;
    const queue = forceAll ? targets : targets.slice(0, AUTO_LIMIT);
    const remaining = targets.length - queue.length;
    state.isIndexing = true;
    let done = 0;
    let rateLimited = false;
    const CONCURRENCY = 5;

    const setProgress = () => {
      els.btnIndexVault.textContent = `인덱싱 중... (${done}/${queue.length})`;
      els.btnIndexVault.dataset.indexState = 'indexing';
    };
    setProgress();

    try {
      await runWithConcurrency(queue, CONCURRENCY, async (path) => {
        if (rateLimited) return false;
        try {
          const { content, sha } = await readNote(path);
          await indexNoteContent(path, content, sha, true);
        } catch (err) {
          if (/\((403|429)\)/.test(err?.message || '')) {
            rateLimited = true;
            showToast('GitHub API 요청 제한(403/429)으로 인덱싱을 잠시 중단했습니다.', 'warning');
          }
        } finally {
          done++;
          setProgress();
        }
      });
      renderBacklinks();
      if (state.searchQuery) renderFileTree();
      if (state.activePath && isBaseFile(state.activePath) && (state.viewMode === 'preview' || state.viewMode === 'split')) {
        refreshActiveBaseTable();
      }
      if (!rateLimited && remaining > 0) {
        showToast(`미캐싱 노트 ${remaining}개 남음 — '전체 인덱싱'으로 이어서 불러오세요.`, 'info');
      }
    } finally {
      state.isIndexing = false;
      updateIndexStatusUI();
    }
  }

  async function readRepoFile(path, { bypassCache = false, rawBase64 = false } = {}) {
    const { repo, branch } = state.config;
    const res = await githubFetch(
      `/repos/${repo}/contents/${encodeGitHubPath(path)}?ref=${encodeURIComponent(branch)}`,
      bypassCache ? { cache: 'no-store' } : {}
    );
    if (!res.ok) throw new Error(`파일 읽기 실패 (${res.status})`);
    const data = await res.json();
    if (rawBase64) {
      if (!data.content) throw new Error('대용량 첨부파일(>1MB)은 브라우저에서 이동/복제할 수 없습니다.');
      return { content: data.content.replace(/\s/g, ''), sha: data.sha, isBase64: true };
    }
    if (!data.content && data.size > 0) throw new Error('대용량 파일(>1MB)은 Contents API로 직접 읽을 수 없습니다.');
    return { content: base64ToUtf8(data.content || ''), sha: data.sha };
  }
  const readNote = (path, bypassCache = false) => readRepoFile(path, { bypassCache });

  async function saveNoteToRemote(path, content, sha, isNew = false, isBase64 = false) {
    const commitMessage = `${isNew ? 'Create' : 'Update'} ${getBaseName(path)}`;
    const { repo, branch } = state.config;
    const body = {
      message: commitMessage,
      content: isBase64 ? content : utf8ToBase64(content),
      branch
    };
    if (sha && !isNew) body.sha = sha;

    const res = await githubFetch(`/repos/${repo}/contents/${encodeGitHubPath(path)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    if (res.status === 409) {
      return { conflict: true };
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`저장 실패 (${res.status}): ${errText.slice(0, 100)}`);
    }
    const data = await res.json();
    return { sha: data.content.sha, conflict: false };
  }

  function clearBlobCache(path = null) {
    if (path) {
      if (state.blobCache[path]) { URL.revokeObjectURL(state.blobCache[path]); delete state.blobCache[path]; }
      return;
    }
    Object.values(state.blobCache).forEach(url => URL.revokeObjectURL(url));
    state.blobCache = {};
  }

  async function getAssetBlobUrl(assetPath) {
    if (state.blobCache[assetPath]) return state.blobCache[assetPath];
    const pending = state.pendingChanges[assetPath];
    let cleanBase64 = '';
    if (pending?.isBase64 && pending.content) {
      cleanBase64 = pending.content;
    } else {
      const res = await readRepoFile(assetPath, { rawBase64: true }).catch(() => null);
      if (!res) return null;
      cleanBase64 = res.content;
    }
    const bytes = base64ToBytes(cleanBase64);
    const ext = getFileExt(assetPath);
    const mimeMap = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
      pdf: 'application/pdf', mp3: 'audio/mpeg', mp4: 'video/mp4'
    };
    const blob = new Blob([bytes], { type: mimeMap[ext] || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    state.blobCache[assetPath] = url;
    return url;
  }

  // ============================================================
  // 6. Frontmatter 파싱 & 마크다운 + 위키링크 + 이미지 렌더링
  // ============================================================
  function parseFrontmatter(raw) {
    const text = String(raw || '');
    const match = text.match(FRONTMATTER_RE);
    if (!match) return { data: null, body: text };
    const yamlStr = match[1];
    const body = match[2];
    const data = {};
    let currentListKey = null;
    const unquoteFmScalar = (rawVal) => {
      const t = stripYamlComment(String(rawVal ?? '')).trim();
      if (t === '' || t === 'null' || t === '~') return '';
      if (t === 'true' || t === 'false' || isWrappedByMatchingQuote(t, '"') || isWrappedByMatchingQuote(t, "'")) {
        return parseYamlScalar(t);
      }
      return t;
    };
    for (const line of yamlStr.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const listItem = line.match(/^\s*-\s+(.*)$/);
      if (listItem && currentListKey) {
        if (!Array.isArray(data[currentListKey])) data[currentListKey] = [];
        const item = unquoteFmScalar(listItem[1]);
        if (item !== '') data[currentListKey].push(String(item));
        continue;
      }
      const kv = splitYamlKeyValue(line);
      if (!kv) { currentListKey = null; continue; }
      const key = kv.key;
      const val = stripYamlComment(kv.val).trim();
      if (val === '') {
        data[key] = '';
        currentListKey = key;
      } else if (!val.startsWith('[[') && val.startsWith('[') && val.endsWith(']')) {
        const inner = val.slice(1, -1).trim();
        data[key] = inner ? splitTopLevelArgs(inner, ',').map(unquoteFmScalar).filter(v => v !== '').map(String) : [];
        currentListKey = null;
      } else {
        data[key] = unquoteFmScalar(val);
        currentListKey = null;
      }
    }
    return { data: Object.keys(data).length ? data : null, body };
  }

  function formatYamlKey(key) {
    const k = String(key ?? '');
    if (!k || k !== k.trim() || /[\s:\[\]{},&*#?|\-<>=!%@`'"\r\n\t]/.test(k) || /^(true|false|null|~)$/i.test(k)) {
      return `"${k.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return k;
  }

  function formatYamlScalar(val) {
    if (val === null || val === undefined || val === '') return '';
    if (typeof val === 'boolean') return val ? 'true' : 'false';
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    const s = String(val);
    const needsQuote =
      s !== s.trim() ||
      /[\r\n\t]/.test(s) ||
      /^[\[\]{},&*#?|\-<>=!%@`'"\s]/.test(s) ||
      /:\s|:$|\s#/.test(s) ||
      /^(true|false|null|~|yes|no|on|off)$/i.test(s);
    if (!needsQuote) return s;
    const escaped = s
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t');
    return `"${escaped}"`;
  }

  function serializeFrontmatter(data, body = '', eol = '\n') {
    const entries = Object.entries(data || {});
    if (entries.length === 0) return String(body ?? '');
    const lines = [];
    for (const [key, val] of entries) {
      const fk = formatYamlKey(key);
      if (Array.isArray(val)) {
        const items = val.map(v => String(v ?? '').trim()).filter(Boolean);
        if (items.length === 0) {
          lines.push(`${fk}: []`);
        } else {
          lines.push(`${fk}:`);
          for (const item of items) lines.push(`  - ${formatYamlScalar(item)}`);
        }
      } else {
        const fv = formatYamlScalar(val);
        lines.push(fv === '' ? `${fk}:` : `${fk}: ${fv}`);
      }
    }
    return `---${eol}${lines.join(eol)}${eol}---${eol}${body}`;
  }

  const NOTE_BRACKET_PREFIX_RE = /^note\[(?:"(?:\\.|[^"\\])+"|'(?:\\'|''|[^'])+')\]/;
  const NOTE_BRACKET_EXACT_RE = /^note\[(?:"(?:\\.|[^"\\])+"|'(?:\\'|''|[^'])+')\]$/;

  function unwrapNotePropKey(rawProp) {
    const s = String(rawProp || '').trim();
    const bracket = s.match(/^note\[(?:"((?:\\.|[^"\\])*)"|'((?:\\'|''|[^'])*)')\]$/);
    if (bracket) {
      if (bracket[1] !== undefined) {
        try { return JSON.parse(`"${bracket[1]}"`); } catch { return bracket[1]; }
      }
      return bracket[2].replace(/''/g, "'").replace(/\\'/g, "'");
    }
    return s.replace(/^note\./, '');
  }

  function resolveFmKey(fm, rawKey) {
    const clean = unwrapNotePropKey(rawKey);
    if (fm && Object.prototype.hasOwnProperty.call(fm, clean)) return clean;
    const norm = clean.normalize('NFC');
    const hit = fm ? Object.keys(fm).find(k => k.normalize('NFC') === norm) : null;
    return hit || clean;
  }

  function parseFmListInput(str) {
    const items = [];
    let cur = '';
    let wikiDepth = 0;
    const s = String(str ?? '');
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '[' && s[i + 1] === '[') { wikiDepth++; cur += '[['; i++; continue; }
      if (s[i] === ']' && s[i + 1] === ']' && wikiDepth > 0) { wikiDepth--; cur += ']]'; i++; continue; }
      if (s[i] === ',' && wikiDepth === 0) {
        const t = cur.trim();
        if (t) items.push(t);
        cur = '';
        continue;
      }
      cur += s[i];
    }
    const tail = cur.trim();
    if (tail) items.push(tail);
    return items;
  }

  function parseFmValueByType(rawVal, type) {
    if (type === 'bool') return Boolean(rawVal);
    const trimmed = String(rawVal ?? '').trim();
    if (type === 'list') return parseFmListInput(trimmed);
    return trimmed;
  }

  function stageTextMutation(path, nextContent, sha, orig) {
    const pending = state.pendingChanges[path];
    if (pending?.type === 'create') pending.content = nextContent;
    else if (orig !== undefined && nextContent === orig) delete state.pendingChanges[path];
    else state.pendingChanges[path] = { type: 'update', content: nextContent, sha };
  }

  function runWithDirtyCheck(path, mutateFn) {
    const prevCount = Object.keys(state.pendingChanges).length;
    const prevDirty = Boolean(state.pendingChanges[path]);
    mutateFn();
    if (prevCount !== Object.keys(state.pendingChanges).length || prevDirty !== Boolean(state.pendingChanges[path])) {
      updateDirtyState();
    }
  }

  function collectFmLinkPatternValues(fm) {
    if (!fm) return [];
    const out = [];
    for (const v of Object.values(fm)) {
      const list = Array.isArray(v) ? v : [v];
      for (const item of list) {
        const s = String(item ?? '');
        if (s.includes('[[') || s.includes(']]')) out.push(s);
      }
    }
    return out.length > 1 ? out.sort() : out;
  }

  function hasFrontmatterLinkChange(beforeFm, afterFm) {
    const before = collectFmLinkPatternValues(beforeFm);
    const after = collectFmLinkPatternValues(afterFm);
    if (before.length !== after.length) return true;
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== after[i]) return true;
    }
    return false;
  }

  function applyFrontmatterUpdate(path, updaterFn) {
    if (isReadOnlyMobile()) return { ok: false, reason: 'readonly' };
    if (!path || !isMdFile(path)) return { ok: false, reason: 'invalid' };
    const pending = state.pendingChanges[path];
    if (pending?.type === 'delete') return { ok: false, reason: 'deleted' };

    let raw = '';
    let sha = null;
    let orig;
    if (path === state.activePath) {
      raw = els.markdownEditor.value;
      sha = state.activeSha;
      orig = state.originalContent;
    } else if (pending && (pending.type === 'create' || pending.type === 'update')) {
      raw = pending.content;
      sha = pending.sha;
      orig = state.originalContents[path];
    } else if (state.noteCache[path]) {
      const cached = state.noteCache[path];
      raw = cached.content;
      sha = cached.sha;
      if (!Object.prototype.hasOwnProperty.call(state.originalContents, path)) {
        state.originalContents[path] = cached.content;
      }
      orig = state.originalContents[path];
    } else {
      showToast("아직 캐싱되지 않은 노트입니다. '미캐싱 불러오기' 후 다시 편집해 주세요.", 'warning');
      return { ok: false, reason: 'uncached' };
    }

    const hadFrontmatter = FRONTMATTER_RE.test(raw);
    const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
    const { data, body } = parseFrontmatter(raw);
    const nextData = {};
    if (data) {
      for (const [k, v] of Object.entries(data)) {
        nextData[k] = Array.isArray(v) ? [...v] : v;
      }
    }
    updaterFn(nextData);

    const hasKeys = Object.keys(nextData).length > 0;
    const sepBody = (!hadFrontmatter && hasKeys && body && !/^\r?\n/.test(body)) ? (eol + body) : body;
    const nextContent = hasKeys ? serializeFrontmatter(nextData, sepBody, eol) : body;
    if (nextContent === raw) return { ok: true, changed: false, data: hasKeys ? nextData : null };

    const afterData = hasKeys ? nextData : null;
    const linksChanged = hasFrontmatterLinkChange(data, afterData);
    runWithDirtyCheck(path, () => {
      stageTextMutation(path, nextContent, sha, orig);
      invalidateVaultPropCache();
      if (linksChanged) invalidateBacklinksCache();
      if (path === state.activePath) {
        els.markdownEditor.value = nextContent;
        renderFrontmatter(afterData);
      }
    });
    if (linksChanged) {
      renderBacklinks();
    }
    if (state.activePath && isBaseFile(state.activePath) && (state.viewMode === 'preview' || state.viewMode === 'split')) {
      refreshActiveBaseTable();
    }
    return { ok: true, changed: true, data: afterData };
  }

  function extractNoteMeta(raw) {
    const { data, body } = parseFrontmatter(raw);
    const tagSet = new Set();
    const pushTag = (t) => {
      const clean = String(t || '').trim().replace(/^#+/, '').toLowerCase();
      if (clean) tagSet.add(clean);
    };
    if (data) {
      for (const key of ['tags', 'tag']) {
        const v = data[key];
        if (Array.isArray(v)) v.forEach(pushTag);
        else if (typeof v === 'string') v.split(/[,\s]+/).forEach(pushTag);
      }
    }
    const links = [];
    const pushLink = (inner) => {
      const target = String(inner || '').split('|')[0].split('#')[0].replace(/\\+$/, '').trim();
      if (target) links.push(target);
    };
    const linkRe = /(!?)\[\[([^\r\n]*?)\]\](?!\])/g;
    // Frontmatter 속성 안의 [[위키링크]]도 백링크로 수집
    if (data) {
      const fmValues = Object.values(data).flatMap(v => Array.isArray(v) ? v : [v]);
      for (const v of fmValues) {
        linkRe.lastIndex = 0;
        let fm;
        while ((fm = linkRe.exec(String(v || ''))) !== null) {
          if (fm[1] !== '!') pushLink(fm[2]);
        }
      }
    }
    const stripped = body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
    const tagRe = /(?:^|[\s,(])#([가-힣a-zA-Z0-9_][가-힣a-zA-Z0-9_/-]*)/g;
    let tm;
    while ((tm = tagRe.exec(stripped)) !== null) {
      if (!/^\d+$/.test(tm[1])) pushTag(tm[1]);
    }
    linkRe.lastIndex = 0;
    let lm;
    while ((lm = linkRe.exec(stripped)) !== null) {
      if (lm[1] !== '!') pushLink(lm[2]);
    }
    return { data, body, tags: [...tagSet], links };
  }

  async function indexNoteContent(path, content, sha, persist = true) {
    if (!isMdFile(path)) {
      state.noteCache[path] = { sha, content, frontmatter: {}, tags: [], links: [], body: content };
    } else {
      const meta = extractNoteMeta(content);
      state.noteCache[path] = {
        sha,
        content,
        frontmatter: meta.data || {},
        tags: meta.tags,
        links: meta.links,
        body: meta.body
      };
      invalidateBacklinksCache();
      invalidateVaultPropCache();
    }
    if (persist && state.mode === 'github') {
      const scope = getVaultScope();
      await idbPut('notes', { key: `${scope}::${path}`, scope, path, sha, content, updatedAt: Date.now() });
    }
  }

  function getEffectiveNoteRecord(path) {
    const pending = state.pendingChanges[path];
    if (pending?.type === 'delete') return null;
    if (pending && (pending.type === 'create' || pending.type === 'update')) {
      if (isBaseFile(path)) {
        return { content: pending.content, frontmatter: {}, tags: [], links: [], body: pending.content };
      }
      const cached = pendingMetaCache.get(pending);
      if (cached && cached.content === pending.content) return cached.rec;
      const meta = extractNoteMeta(pending.content);
      const rec = { content: pending.content, frontmatter: meta.data || {}, tags: meta.tags, links: meta.links, body: meta.body };
      pendingMetaCache.set(pending, { content: pending.content, rec });
      return rec;
    }
    return state.noteCache[path] || null;
  }

  function getBacklinksForPath(targetPath) {
    const hits = getBacklinksIndex().entriesMap.get(targetPath);
    if (!hits || hits.length === 0) return [];
    const results = [];
    for (const { path, matchedLink } of hits) {
      const rec = getEffectiveNoteRecord(path);
      if (!rec) continue;
      const lines = rec.content.split(/\r?\n/);
      const needle = normKey(matchedLink);
      const hitLine = lines.find(ln => normKey(ln).includes(`[[${needle}`)) || '';
      results.push({ path, title: getNoteTitleFromPath(path), snippet: hitLine.trim().slice(0, 120) });
    }
    return results.sort((a, b) => koCollator.compare(a.title, b.title));
  }

  function renderBacklinks() {
    if (!state.activePath) {
      els.backlinksCount.textContent = '0';
      els.backlinksList.innerHTML = '';
      return;
    }
    const items = getBacklinksForPath(state.activePath);
    els.backlinksCount.textContent = String(items.length);
    if (items.length === 0) {
      els.backlinksList.innerHTML = '<p class="text-gray-400 dark:text-obsidian-muted py-1">이 문서를 참조하는 백링크가 없습니다.</p>';
      return;
    }
    els.backlinksList.innerHTML = items.map(item => `
      <button type="button" data-backlink-path="${escapeHtml(item.path)}" class="w-full text-left p-2.5 rounded-lg bg-white dark:bg-obsidian-surface border border-gray-200 dark:border-obsidian-border hover:border-violet-500 transition cursor-pointer">
        <div class="font-semibold text-violet-700 dark:text-violet-300 flex items-center gap-1.5 min-w-0"><span class="shrink-0 opacity-80">${getTabIcon(item.path)}</span><span class="truncate">${escapeHtml(item.title)}</span></div>
        ${item.snippet ? `<div class="mt-0.5 text-[11px] text-gray-500 dark:text-obsidian-muted truncate">${escapeHtml(item.snippet)}</div>` : ''}
      </button>
    `).join('');
  }

  function splitWikiTarget(rawTarget) {
    const s = String(rawTarget || '').trim();
    const hashIdx = s.indexOf('#');
    const notePart = (hashIdx === -1 ? s : s.slice(0, hashIdx)).replace(/\\+$/, '').trim();
    const subpath = hashIdx === -1 ? '' : s.slice(hashIdx + 1).replace(/\\+$/, '').trim();
    return { notePart, subpath };
  }

  function normalizeMatchKey(str) {
    return String(str ?? '')
      .normalize('NFKC')
      .replace(/\uFE0F/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s*([\[\]])\s*/g, '$1')
      .trim()
      .toLowerCase();
  }

  function findBaseViewIndex(views, rawSubpath) {
    const target = String(rawSubpath || '').trim();
    if (!target || target.startsWith('^') || !Array.isArray(views) || views.length === 0) return -1;
    const targetExact = normKey(target);
    const exactIdx = views.findIndex(v => normKey(String(v.name || '').trim()) === targetExact);
    if (exactIdx !== -1) return exactIdx;
    const targetLoose = normalizeMatchKey(target);
    return views.findIndex(v => normalizeMatchKey(v.name) === targetLoose);
  }

  function resolveNotePath(linkName, filesOverride = null) {
    const clean = splitWikiTarget(linkName).notePart
      .replace(/^\.?\//, '')
      .replace(/\.md$/i, '')
      .normalize('NFC');
    if (!clean) return null;
    const lower = clean.toLowerCase();
    const loose = normalizeMatchKey(clean);
    if (!Array.isArray(filesOverride)) {
      const { exactMap, nameMap, looseMap } = getFileLookup();
      return exactMap.get(`${lower}.md`)
        || exactMap.get(`${lower}.base.json`)
        || exactMap.get(lower)
        || nameMap.get(lower)
        || looseMap.get(`${loose}.md`)
        || looseMap.get(loose)
        || null;
    }
    const allFiles = filesOverride;
    // 1) 정확히 경로가 일치
    const exact = allFiles.find(p => {
      const np = normKey(p);
      return np === `${lower}.md` || np === `${lower}.base.json` || np === lower;
    });
    if (exact) return exact;
    // 2) 파일명 기준 일치
    const byName = allFiles.find(p =>
      normKey(getNoteTitleFromPath(p)) === lower ||
      normKey(getBaseName(p)) === lower ||
      (isBaseFile(p) && normKey(getBaseDisplayName(p)) === lower)
    );
    if (byName) return byName;
    // 3) 이모지 변형 선택자(VS16)/공백 차이 허용 일치
    return allFiles.find(p => {
      const np = normalizeMatchKey(p);
      return np === `${loose}.md` || np === loose || normalizeMatchKey(getNoteTitleFromPath(p)) === loose;
    }) || null;
  }

  function getVaultPropCache() {
    if (state.vaultPropCache) return state.vaultPropCache;
    const keySet = new Set();
    const valueSetsByNormKey = new Map();
    for (const path of state.mdFiles) {
      if (state.pendingChanges[path]?.type === 'delete') continue;
      const rec = getEffectiveNoteRecord(path);
      const fm = rec?.frontmatter;
      if (!fm) continue;
      const seenNormInNote = new Set();
      for (const k of Object.keys(fm)) {
        keySet.add(k);
        const normK = normBasePropKey(k);
        if (!normK || seenNormInNote.has(normK)) continue;
        seenNormInNote.add(normK);
        const val = fm[k];
        const items = Array.isArray(val)
          ? val
          : (typeof val !== 'boolean' && !isBaseValueEmpty(val) ? [val] : []);
        if (!items.length) continue;
        let valSet = valueSetsByNormKey.get(normK);
        if (!valSet) {
          valSet = new Set();
          valueSetsByNormKey.set(normK, valSet);
        }
        for (const item of items) {
          const s = String(item ?? '').trim();
          if (s) valSet.add(s);
        }
      }
    }
    const keys = [...keySet].sort((a, b) => koCollator.compare(a, b));
    state.vaultPropCache = {
      version: ++vaultPropSeq,
      keys,
      valueSetsByNormKey,
      sortedSuggestions: new Map()
    };
    return state.vaultPropCache;
  }

  function collectVaultPropSuggestions(targetKey) {
    const normTarget = normBasePropKey(targetKey);
    if (!normTarget) return [];
    const cache = getVaultPropCache();
    const cached = cache.sortedSuggestions.get(normTarget);
    if (cached) return cached;
    const valSet = cache.valueSetsByNormKey.get(normTarget);
    if (!valSet || valSet.size === 0) {
      cache.sortedSuggestions.set(normTarget, []);
      return [];
    }
    const sorted = [...valSet].sort((a, b) => koCollator.compare(a, b));
    cache.sortedSuggestions.set(normTarget, sorted);
    return sorted;
  }

  function buildDatalistHtml(id, items) {
    if (!items || items.length === 0) return '';
    return `<datalist id="${escapeHtml(id)}">${items.map(v => `<option value="${escapeHtml(v)}"></option>`).join('')}</datalist>`;
  }

  function applyFrontmatterCollapse() {
    const collapsed = Boolean(state.frontmatterCollapsed);
    els.frontmatterSummary?.classList.toggle('hidden', collapsed);
    els.frontmatterCollapsedLabel?.classList.toggle('hidden', !collapsed);
    if (els.btnToggleFrontmatter) {
      const label = collapsed ? '속성창 펼치기' : '속성창 접기';
      els.btnToggleFrontmatter.title = label;
      els.btnToggleFrontmatter.setAttribute('aria-label', label);
      els.btnToggleFrontmatter.setAttribute('aria-expanded', String(!collapsed));
    }
  }

  function renderFrontmatter(data) {
    const hasNote = Boolean(state.activePath && isMdFile(state.activePath));
    const readOnly = isReadOnlyMobile();
    const canEdit = hasNote && !readOnly;
    const entries = data ? Object.entries(data) : [];
    const count = entries.length;
    const rc = state.fmRenderState;
    const nextRaw = hasNote ? els.markdownEditor.value : '';
    const nextTitle = hasNote ? getNoteTitleFromPath(state.activePath) : '문서를 선택하세요';
    const hasLinks = hasNote && entries.some(([, v]) =>
      (Array.isArray(v) ? v : [v]).some(item => String(item ?? '').includes('[['))
    );

    if (state.propPanelOpen) {
      const shouldShow = hasNote && count > 0;
      els.propertiesPanel.inert = !shouldShow;
      els.propertiesPanel.classList.toggle('hidden', !shouldShow);
      els.propDrawerBackdrop.classList.toggle('hidden', !shouldShow);
    }
    if (rc.title !== nextTitle) {
      els.propPanelTitle.textContent = nextTitle;
      rc.title = nextTitle;
    }

    // 본문 상단 읽기 전용 1줄 요약
    const summarySig = (!hasNote || count === 0) ? '' : JSON.stringify(entries);
    if (!hasNote || count === 0) {
      els.frontmatterContainer.classList.add('hidden');
      rc.summarySig = '';
    } else {
      els.frontmatterContainer.classList.remove('hidden');
      if (rc.summarySig !== summarySig) {
        els.frontmatterSummary.innerHTML = entries.map(([k, v]) => {
          const valText = Array.isArray(v) ? v.join(', ') : (v === true ? 'true' : v === false ? 'false' : String(v ?? ''));
          return `<div class="flex items-start gap-1.5 px-1.5 py-0.5 rounded bg-gray-100 dark:bg-obsidian-bg text-gray-700 dark:text-gray-300 min-w-0">
            <span class="text-gray-400 dark:text-obsidian-muted shrink-0">${escapeHtml(k)}:</span>
            <span class="min-w-0 break-words">${escapeHtml(valText || '—')}</span>
          </div>`;
        }).join('');
        rc.summarySig = summarySig;
      }
    }

    if (!hasNote) {
      if (rc.bodySig !== 'empty') {
        els.frontmatterBody.innerHTML = '';
        rc.bodySig = 'empty';
      }
      if (rc.addBarSig !== 'none') {
        els.frontmatterAddBar.innerHTML = '';
        rc.addBarSig = 'none';
      }
      Object.assign(rc, {
        path: null,
        raw: '',
        readOnly,
        count: 0,
        editingKey: null,
        adding: false,
        hasLinks: false,
        fileLookupRef: null
      });
      return;
    }

    // 우측 패널 중단: 속성 목록
    const bodySig = JSON.stringify([summarySig, canEdit, state.frontmatterEditingKey]);
    const bodyLookupChanged = hasLinks && (!state.fileLookup || rc.fileLookupRef !== state.fileLookup);
    const shouldRenderBody = rc.bodySig !== bodySig || bodyLookupChanged;
    if (shouldRenderBody) {
      const rowsHtml = entries.length > 0 ? entries.map(([k, v]) => {
        const isEditing = state.frontmatterEditingKey === k;
        const isArr = Array.isArray(v);
        let valHtml = '';
        if (typeof v === 'boolean') {
          valHtml = `<label class="inline-flex items-center gap-1.5 ${canEdit ? 'cursor-pointer' : 'cursor-default opacity-80'} select-none">
          <input type="checkbox" data-fm-bool-key="${escapeHtml(k)}" ${v ? 'checked' : ''} ${canEdit ? '' : 'disabled'} class="accent-violet-600 rounded ${canEdit ? 'cursor-pointer' : 'cursor-default'}" />
          <span class="text-gray-600 dark:text-gray-300">${v ? 'true' : 'false'}</span>
        </label>`;
        } else if (isEditing && canEdit) {
          const editText = isArr ? v.join(', ') : String(v ?? '');
          const suggestVals = collectVaultPropSuggestions(k);
          const listAttr = suggestVals.length ? ' list="gv-fm-edit-datalist"' : '';
          valHtml = `<input type="text" data-fm-edit-input="${escapeHtml(k)}" data-fm-edit-type="${isArr ? 'list' : 'text'}" value="${escapeHtml(editText)}" placeholder="${isArr ? '쉼표(,)로 구분' : ''}"${listAttr} class="w-full px-2 py-0.5 text-xs rounded-md bg-gray-50 dark:bg-obsidian-bg border border-violet-500 focus:outline-none text-gray-900 dark:text-gray-100" />${buildDatalistHtml('gv-fm-edit-datalist', suggestVals)}`;
        } else if (isArr) {
          const chips = v.length > 0 ? v.map(tag =>
            `<span class="px-2 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300 font-medium">${formatBaseInlineText(tag)}</span>`
          ).join('') : '<span class="text-gray-400 italic">(비어 있음)</span>';
          valHtml = canEdit
            ? `<div data-fm-edit-key="${escapeHtml(k)}" title="클릭하여 편집 (쉼표 구분)" class="flex flex-wrap gap-1 cursor-text rounded px-1 -mx-1 py-0.5 hover:bg-gray-100 dark:hover:bg-white/5 transition">${chips}</div>`
            : `<div class="flex flex-wrap gap-1 py-0.5">${chips}</div>`;
        } else {
          const text = String(v ?? '');
          valHtml = canEdit
            ? `<div data-fm-edit-key="${escapeHtml(k)}" title="클릭하여 편집" class="cursor-text rounded px-1 -mx-1 py-0.5 hover:bg-gray-100 dark:hover:bg-white/5 transition ${text ? 'text-gray-800 dark:text-gray-200' : 'text-gray-400 italic'}">${text ? formatBaseInlineText(text) : '(비어 있음)'}</div>`
            : `<div class="py-0.5 ${text ? 'text-gray-800 dark:text-gray-200' : 'text-gray-400 italic'}">${text ? formatBaseInlineText(text) : '(비어 있음)'}</div>`;
        }
        return `<div class="group grid grid-cols-[minmax(88px,120px)_1fr] gap-2.5 items-start pb-2 border-b border-gray-100 dark:border-obsidian-border/60 last:border-b-0">
        <span class="text-gray-500 dark:text-obsidian-muted font-medium truncate">${escapeHtml(k)}</span>
        <div class="flex items-start gap-1.5 min-w-0">
          <div class="flex-1 min-w-0 break-words">${valHtml}</div>
          ${canEdit ? `<button type="button" data-fm-delete-key="${escapeHtml(k)}" title="속성 삭제" class="shrink-0 opacity-60 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 px-1 text-[11px] text-gray-400 hover:text-red-500 transition">✕</button>` : ''}
        </div>
      </div>`;
      }).join('') : '<p class="text-gray-400 dark:text-obsidian-muted text-center py-6">등록된 속성이 없습니다.</p>';
      els.frontmatterBody.innerHTML = rowsHtml;
      rc.bodySig = bodySig;
      rc.hasLinks = hasLinks;
      rc.fileLookupRef = hasLinks ? state.fileLookup : null;
    }

    // 우측 패널 하단: + 속성 추가 폼
    const addBarSig = !canEdit ? 'none' : (state.frontmatterAdding ? 'form' : 'btn');
    if (rc.addBarSig !== addBarSig) {
      if (!canEdit) {
        els.frontmatterAddBar.innerHTML = '';
      } else {
        const addHtml = state.frontmatterAdding
          ? `<div class="space-y-1.5">
              <div class="flex gap-1.5">
                <input type="text" data-fm-add-key list="gv-fm-add-key-datalist" placeholder="속성 이름" class="flex-1 min-w-0 px-2 py-1 text-xs rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500 text-gray-900 dark:text-gray-100" />
                <select data-fm-add-type class="px-1.5 py-1 text-xs rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500 text-gray-900 dark:text-gray-100">
                  <option value="text">텍스트</option>
                  <option value="list">목록</option>
                  <option value="bool">체크박스</option>
                </select>
              </div>
              ${buildDatalistHtml('gv-fm-add-key-datalist', getVaultPropCache().keys)}
              <input type="text" data-fm-add-val list="gv-fm-add-val-datalist" placeholder="값 (목록은 쉼표로 구분)" class="w-full px-2 py-1 text-xs rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500 text-gray-900 dark:text-gray-100" />
              <datalist id="gv-fm-add-val-datalist"></datalist>
              <label data-fm-add-bool-wrap class="hidden inline-flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300 cursor-pointer select-none">
                <input type="checkbox" data-fm-add-bool class="accent-violet-600 rounded cursor-pointer" />
                <span>체크됨 (true)</span>
              </label>
              <div class="flex justify-end gap-1.5">
                <button type="button" data-fm-add-cancel class="px-2.5 py-1 text-xs rounded-md hover:bg-gray-200 dark:hover:bg-white/10 transition">취소</button>
                <button type="button" data-fm-add-submit class="px-3 py-1 text-xs font-medium rounded-md bg-violet-600 hover:bg-violet-700 text-white transition">추가</button>
              </div>
            </div>`
          : `<button type="button" data-fm-add-open class="w-full py-1.5 text-xs font-medium rounded-lg border border-dashed border-gray-300 dark:border-obsidian-border text-violet-600 dark:text-violet-400 hover:border-violet-500 hover:bg-violet-50/60 dark:hover:bg-violet-950/30 transition">+ 속성 추가</button>`;
        els.frontmatterAddBar.innerHTML = addHtml;
      }
      rc.addBarSig = addBarSig;
    }
    if (shouldRenderBody && state.frontmatterEditingKey) {
      const inputEl = els.frontmatterBody.querySelector('input[data-fm-edit-input]');
      if (inputEl) { inputEl.focus(); inputEl.select(); }
    }

    Object.assign(rc, {
      path: state.activePath,
      raw: nextRaw,
      readOnly,
      count,
      editingKey: state.frontmatterEditingKey,
      adding: state.frontmatterAdding
    });
  }

  const refreshActiveFrontmatter = () => renderFrontmatter(parseFrontmatter(els.markdownEditor.value).data);

  function commitFrontmatterEdit(inputEl) {
    if (!inputEl || inputEl.dataset.handled === '1') return;
    inputEl.dataset.handled = '1';
    const key = inputEl.dataset.fmEditInput;
    const type = inputEl.dataset.fmEditType || 'text';
    const rawVal = inputEl.value;
    state.frontmatterEditingKey = null;
    if (!state.activePath || !isMdFile(state.activePath)) return;
    const res = applyFrontmatterUpdate(state.activePath, (fm) => {
      fm[key] = parseFmValueByType(rawVal, type);
    });
    if (!res?.changed) {
      renderFrontmatter(res?.data ?? null);
    }
  }

  let fmAddSuggestTimer = null;

  function submitNewFrontmatterProp() {
    if (!state.activePath || !isMdFile(state.activePath)) return;
    const keyInput = els.frontmatterAddBar.querySelector('[data-fm-add-key]');
    const typeSelect = els.frontmatterAddBar.querySelector('[data-fm-add-type]');
    const valInput = els.frontmatterAddBar.querySelector('[data-fm-add-val]');
    const boolInput = els.frontmatterAddBar.querySelector('[data-fm-add-bool]');
    const key = (keyInput?.value || '').trim();
    if (!key) {
      showToast('속성 이름을 입력해 주세요.', 'warning');
      keyInput?.focus();
      return;
    }
    const type = typeSelect?.value || 'text';
    const val = type === 'bool'
      ? Boolean(boolInput?.checked)
      : parseFmValueByType(valInput?.value || '', type);
    clearTimeout(fmAddSuggestTimer);
    state.frontmatterAdding = false;
    applyFrontmatterUpdate(state.activePath, (fm) => { fm[key] = val; });
  }

  function simpleMarkdownFallback(md) {
    return escapeHtml(md)
      .replace(/^### (.*)$/gm, '<h3>$1</h3>')
      .replace(/^## (.*)$/gm, '<h2>$1</h2>')
      .replace(/^# (.*)$/gm, '<h1>$1</h1>')
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.*?)\*/g, '<em>$1</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\n/g, '<br/>');
  }

  // ============================================================
  // 6-2. .base.json 파서, 필터 평가 엔진 & 내장 뷰 렌더러
  // ============================================================
  const BASE_IMAGE_FIT_CLASSES = {
    contain: 'object-contain',
    cover: 'object-cover',
    fill: 'object-fill',
    'scale-down': 'object-scale-down',
    none: 'object-none'
  };
  const BASE_IMAGE_FIT_CLASS_LIST = Object.values(BASE_IMAGE_FIT_CLASSES);

  function normalizeImageFit(raw) {
    const fit = String(raw || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(BASE_IMAGE_FIT_CLASSES, fit) ? fit : 'cover';
  }

  function clampPositiveInt(raw, min, max, fallback = null) {
    const s = String(raw ?? '').trim();
    const n = Number(s);
    if (s === '' || !Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }

  function getUncachedNoteCount() {
    if (state.mode !== 'github') return 0;
    return state.mdFiles.filter(p => !state.noteCache[p] && !state.pendingChanges[p]?.content).length;
  }

  function hasBacklinksFormula(baseConfig) {
    return Boolean(baseConfig?.formulas
      && Object.values(baseConfig.formulas).some(v => typeof v === 'string' && v.includes('backlinks')));
  }

  function getBaseCardVisuals(view) {
    const cardFields = Array.isArray(view.order) ? view.order : [];
    const cssRatio = view.imageAspectRatio ? `1 / ${view.imageAspectRatio}` : '1 / 1';
    return {
      showTitle: cardFields.includes('file.name') || cardFields.includes('file.basename'),
      extraFields: cardFields.filter(c => c !== 'file.name' && c !== 'file.basename'),
      imgBoxStyle: view.imageHeight ? `height: ${view.imageHeight}px;` : `aspect-ratio: ${cssRatio};`,
      fitClass: BASE_IMAGE_FIT_CLASSES[normalizeImageFit(view.imageFit)]
    };
  }

  function scanOutsideQuotes(str, onChar, trackDepth = true) {
    let quote = null, escaped = false, paren = 0, bracket = 0, brace = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (escaped) { escaped = false; continue; }
      if (quote === '"' && ch === '\\') { escaped = true; continue; }
      if (quote) {
        if (ch === quote) {
          if (quote === "'" && str[i + 1] === "'") { i++; continue; }
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (trackDepth) {
        if (ch === '(') { paren++; continue; }
        if (ch === ')') { paren = Math.max(0, paren - 1); continue; }
        if (ch === '[') { bracket++; continue; }
        if (ch === ']') { bracket = Math.max(0, bracket - 1); continue; }
        if (ch === '{') { brace++; continue; }
        if (ch === '}') { brace = Math.max(0, brace - 1); continue; }
      }
      if ((!trackDepth || (paren === 0 && bracket === 0 && brace === 0)) && onChar(ch, i) === false) return i;
    }
    return -1;
  }

  function stripYamlComment(line) {
    const idx = scanOutsideQuotes(line, (ch, i) => !(ch === '#' && (i === 0 || /\s/.test(line[i - 1]))), false);
    return idx === -1 ? line : line.slice(0, idx);
  }

  function isWrappedByMatchingQuote(str, q) {
    if (str.length < 2 || str[0] !== q || str[str.length - 1] !== q) return false;
    let escaped = false;
    for (let i = 1; i < str.length - 1; i++) {
      const ch = str[i];
      if (escaped) { escaped = false; continue; }
      if (q === '"' && ch === '\\') { escaped = true; continue; }
      if (q === "'" && ch === "'") {
        if (str[i + 1] === "'") { i++; continue; }
        return false;
      }
      if (ch === q) return false;
    }
    return !escaped;
  }

  function splitYamlKeyValue(str) {
    const idx = scanOutsideQuotes(str, (ch, i) => !(ch === ':' && (i + 1 === str.length || /\s/.test(str[i + 1]))));
    if (idx === -1) return null;
    const rawKey = str.slice(0, idx).trim();
    if (!rawKey) return null;
    const isQuoted = isWrappedByMatchingQuote(rawKey, '"') || isWrappedByMatchingQuote(rawKey, "'");
    return { key: String(isQuoted ? parseYamlScalar(rawKey) : rawKey), val: str.slice(idx + 1).trim() };
  }

  function parseYamlScalar(raw) {
    const t = String(raw ?? '').trim();
    if (t === '' || t === 'null' || t === '~') return null;
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (isWrappedByMatchingQuote(t, '"')) {
      return t.slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    if (isWrappedByMatchingQuote(t, "'")) {
      return t.slice(1, -1).replace(/''/g, "'");
    }
    return t;
  }

  function parseBaseConfig(raw) {
    const text = String(raw || '').trim();
    if (!text) return { data: { schemaVersion: 1, views: [] }, error: null };
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { data: {}, error: 'JSON 루트는 객체({ ... })여야 합니다.' };
      }
      return { data: parsed, error: null };
    } catch (err) {
      return { data: {}, error: `JSON 구문 오류: ${err.message}` };
    }
  }

  function isBaseValueEmpty(v) {
    return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
  }

  function isBaseTruthy(v) {
    if (isBaseValueEmpty(v)) return false;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
    if (typeof v === 'string') return v.toLowerCase() !== 'false';
    return true;
  }

  function tryParseBaseNumber(v) {
    if (typeof v === 'number') return Number.isNaN(v) ? null : v;
    if (typeof v === 'string') {
      const t = v.trim();
      if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
      if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) return Number(t.replace(/,/g, ''));
    }
    return null;
  }

  function compareBaseValues(a, b, op) {
    if (op === '==' || op === '===') {
      if (isBaseValueEmpty(a) && isBaseValueEmpty(b)) return true;
      if (typeof a === 'boolean' || typeof b === 'boolean') {
        return String(a).toLowerCase() === String(b).toLowerCase();
      }
      const na = tryParseBaseNumber(a), nb = tryParseBaseNumber(b);
      if (na !== null && nb !== null) return na === nb;
      return String(a ?? '').normalize('NFC') === String(b ?? '').normalize('NFC');
    }
    if (op === '!=' || op === '!==') return !compareBaseValues(a, b, '==');
    if (isBaseValueEmpty(a) || isBaseValueEmpty(b)) return false;
    const na = tryParseBaseNumber(a), nb = tryParseBaseNumber(b);
    if (na !== null && nb !== null) {
      if (op === '>') return na > nb;
      if (op === '>=') return na >= nb;
      if (op === '<') return na < nb;
      if (op === '<=') return na <= nb;
    }
    const sa = String(a).normalize('NFC');
    const sb = String(b).normalize('NFC');
    if (op === '>') return sa > sb;
    if (op === '>=') return sa >= sb;
    if (op === '<') return sa < sb;
    if (op === '<=') return sa <= sb;
    return false;
  }

  function parseSimpleLiteral(raw) {
    const t = String(raw ?? '').trim();
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (t === 'null' || t === 'undefined') return null;
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      if (t.startsWith('"')) {
        try { return JSON.parse(t); } catch { }
      }
      return t.slice(1, -1);
    }
    const n = tryParseBaseNumber(t);
    return n !== null ? n : t;
  }

  function evalBaseSimpleFilter(expr, ctx) {
    const raw = String(expr || '').trim();
    if (!raw) return true;
    const isNeg = raw.startsWith('!') && !/^!\s*(?:empty|isEmpty)\(/.test(raw);
    const s = isNeg ? raw.slice(1).trim() : raw;
    if (!s) return true;
    const finish = (v) => (isNeg ? !isBaseTruthy(v) : v);
    let m;
    if ((m = s.match(/^file\.inFolder\(\s*(.+?)\s*\)$/))) {
      return finish(ctx.file.inFolder(parseSimpleLiteral(m[1])));
    }
    if ((m = s.match(/^file\.hasTag\(\s*(.+?)\s*\)$/))) {
      return finish(ctx.file.hasTag(parseSimpleLiteral(m[1])));
    }
    if ((m = s.match(/^file\.hasProperty\(\s*(.+?)\s*\)$/))) {
      return finish(ctx.file.hasProperty(parseSimpleLiteral(m[1])));
    }
    if ((m = s.match(/^(!?)\s*(?:empty|isEmpty)\(\s*(.+?)\s*\)$/))) {
      const val = getBasePropValue(ctx, m[2]);
      return m[1] === '!' ? !isBaseValueEmpty(val) : isBaseValueEmpty(val);
    }
    if ((m = s.match(/^(.+?)\.contains\(\s*(.+?)\s*\)$/))) {
      const target = getBasePropValue(ctx, m[1].trim());
      const rawNeedle = resolveBaseFilterOperand(m[2], ctx);
      const needles = (rawNeedle && typeof rawNeedle === 'object' && ('basename' in rawNeedle || 'path' in rawNeedle))
        ? [rawNeedle.basename, rawNeedle.name, rawNeedle.path].map(normKey).filter(Boolean)
        : [normKey(rawNeedle)].filter(Boolean);
      if (!needles.length) return finish(false);
      const matches = (val) => {
        const str = normKey(val);
        return needles.some(n => str.includes(n));
      };
      return finish(Array.isArray(target) ? target.some(matches) : matches(target));
    }
    if ((m = s.match(/^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/))) {
      const left = getBasePropValue(ctx, m[1].trim());
      const right = resolveBaseFilterOperand(m[3], ctx);
      return finish(compareBaseValues(left, right, m[2]));
    }
    return finish(isBaseTruthy(getBasePropValue(ctx, s)));
  }

  function evalBaseFilterNode(node, ctx) {
    if (node === null || node === undefined || node === '') return true;
    if (typeof node === 'string') return isBaseTruthy(evalBaseSimpleFilter(node, ctx));
    if (typeof node === 'boolean') return node;
    if (Array.isArray(node)) return node.every(item => evalBaseFilterNode(item, ctx));
    if (typeof node === 'object') {
      let ok = true;
      if (Object.prototype.hasOwnProperty.call(node, 'and')) {
        const list = Array.isArray(node.and) ? node.and : [node.and];
        ok = ok && list.every(item => evalBaseFilterNode(item, ctx));
      }
      if (Object.prototype.hasOwnProperty.call(node, 'or')) {
        const list = Array.isArray(node.or) ? node.or : [node.or];
        ok = ok && (list.length === 0 ? true : list.some(item => evalBaseFilterNode(item, ctx)));
      }
      if (Object.prototype.hasOwnProperty.call(node, 'not')) {
        const list = Array.isArray(node.not) ? node.not : [node.not];
        ok = ok && list.every(item => !evalBaseFilterNode(item, ctx));
      }
      for (const [k, v] of Object.entries(node)) {
        if (k === 'and' || k === 'or' || k === 'not') continue;
        if (k === 'folder') ok = ok && ctx.file.inFolder(v);
        else if (k === 'tag') ok = ok && ctx.file.hasTag(v);
        else if (k === 'hasProperty') ok = ok && ctx.file.hasProperty(v);
        else {
          const actual = getBasePropValue(ctx, k);
          ok = ok && (Array.isArray(actual)
            ? actual.some(item => compareBaseValues(item, v, '=='))
            : compareBaseValues(actual, v, '=='));
        }
      }
      return ok;
    }
    return true;
  }

  function getBacklinksIndex() {
    if (state.backlinksCache) return state.backlinksCache;
    const fastResolve = (linkName) =>
      resolveNotePath(String(linkName || '').trim().replace(/^["']|["']$/g, '').replace(/^\[\[|\]\]$/g, ''));
    const entriesMap = new Map();
    const pathsMap = new Map();
    for (const srcPath of state.mdFiles) {
      if (state.pendingChanges[srcPath]?.type === 'delete') continue;
      const rec = getEffectiveNoteRecord(srcPath);
      if (!rec || !rec.links.length) continue;
      const seen = new Set();
      for (const l of rec.links) {
        const target = fastResolve(l);
        if (!target || target === srcPath || seen.has(target)) continue;
        seen.add(target);
        if (!entriesMap.has(target)) {
          entriesMap.set(target, []);
          pathsMap.set(target, []);
        }
        entriesMap.get(target).push({ path: srcPath, matchedLink: l });
        pathsMap.get(target).push(srcPath);
      }
    }
    state.backlinksCache = { entriesMap, pathsMap };
    return state.backlinksCache;
  }

  function buildBaseNoteContext(path, basePath, baseConfig, backlinksMap = null, hostPath = null) {
    const rec = getEffectiveNoteRecord(path);
    const fm = rec?.frontmatter || {};
    const fileMeta = buildFileMeta(path);
    const { folder } = fileMeta;
    const tags = rec?.tags || [];
    const links = rec?.links || [];
    const blob = getFileLookup().blobMap.get(path);
    const norm = (s) => String(s ?? '').normalize('NFC');
    const cleanDir = (s) => norm(s).trim().replace(/^\/+|\/+$/g, '');
    const matchTag = (rawTag) => {
      const target = norm(rawTag).trim().replace(/^#+/, '').toLowerCase();
      if (!target) return false;
      return tags.some(t => {
        const nt = norm(t).replace(/^#+/, '').toLowerCase();
        return nt === target || nt.startsWith(`${target}/`);
      });
    };
    const ctx = {
      file: {
        ...fileMeta,
        size: blob?.size ?? null,
        mtime: null,
        ctime: null,
        tags: [...tags],
        links,
        get backlinks() {
          return (backlinksMap || getBacklinksIndex().pathsMap).get(path) || [];
        },
        inFolder: (targetFolder) => {
          const tf = cleanDir(targetFolder).toLowerCase();
          const nf = cleanDir(folder).toLowerCase();
          if (!tf) return true;
          return nf === tf || nf.startsWith(`${tf}/`);
        },
        hasTag: (...args) => args.flat().some(matchTag),
        hasProperty: (propName) => {
          const key = norm(propName).replace(/^note\./, '');
          return Object.keys(fm).some(k => norm(k) === key);
        }
      },
      note: fm,
      this: { file: buildFileMeta(hostPath || basePath || '') },
      formula: {},
      __fm: fm
    };
    if (baseConfig?.formulas && typeof baseConfig.formulas === 'object') {
      for (const [fk, fExpr] of Object.entries(baseConfig.formulas)) {
        ctx.formula[fk] = typeof fExpr === 'string' ? evalBaseFormulaExpr(fExpr, ctx) : fExpr;
      }
    }
    return ctx;
  }

  function lookupBaseFmValue(fm, key) {
    if (!fm) return undefined;
    if (Object.prototype.hasOwnProperty.call(fm, key)) return fm[key];
    const nk = String(key).normalize('NFC');
    const hit = Object.keys(fm).find(k => k.normalize('NFC') === nk);
    return hit !== undefined ? fm[hit] : undefined;
  }

  function resolveBaseFilterOperand(raw, ctx) {
    const t = String(raw ?? '').trim();
    if (
      t === 'this.file' ||
      t.startsWith('this.file.') ||
      t.startsWith('file.') ||
      t.startsWith('formula.') ||
      t.startsWith('note.') ||
      NOTE_BRACKET_PREFIX_RE.test(t)
    ) {
      return getBasePropValue(ctx, t);
    }
    return parseSimpleLiteral(t);
  }

  function splitTopLevelArgs(str, delimiter) {
    const parts = [];
    let start = 0;
    scanOutsideQuotes(str, (ch, i) => {
      if (ch === delimiter) {
        parts.push(str.slice(start, i).trim());
        start = i + 1;
      }
    });
    const tail = str.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
  }

  function isWrappedIfCall(expr) {
    if (!expr.startsWith('if(') || !expr.endsWith(')')) return false;
    let depth = 0, quote = null, escaped = false;
    for (let i = 2; i < expr.length; i++) {
      const ch = expr[i];
      if (escaped) { escaped = false; continue; }
      if (quote === '"' && ch === '\\') { escaped = true; continue; }
      if (quote) {
        if (ch === quote) {
          if (quote === "'" && expr[i + 1] === "'") i++;
          else quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) return i === expr.length - 1;
    }
    return false;
  }

  function evalBaseFormulaExpr(expr, ctx) {
    const s = String(expr ?? '').trim();
    if (!s) return '';
    if (isWrappedIfCall(s)) {
      const args = splitTopLevelArgs(s.slice(3, -1), ',');
      if (args.length >= 2) {
        const cond = evalBaseFormulaExpr(args[0], ctx);
        return isBaseTruthy(cond)
          ? evalBaseFormulaExpr(args[1], ctx)
          : (args[2] !== undefined ? evalBaseFormulaExpr(args[2], ctx) : '');
      }
    }
    const addParts = splitTopLevelArgs(s, '+');
    if (addParts.length > 1) {
      const vals = addParts.map(p => evalBaseFormulaExpr(p, ctx));
      if (vals.some(v => typeof v === 'string')) {
        return vals.map(v => v ?? '').join('');
      }
      return vals.reduce((acc, v) => acc + (Number(v) || 0), 0);
    }
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      /^-?\d+(?:\.\d+)?$/.test(s) ||
      s === 'true' || s === 'false' || s === 'null'
    ) {
      return parseSimpleLiteral(s);
    }
    if (/[=!<>]|\.contains\(|\.inFolder\(|\.hasTag\(|\.hasProperty\(|^!?empty\(/.test(s)) {
      return evalBaseSimpleFilter(s, ctx);
    }
    const val = getBasePropValue(ctx, s);
    if (val !== undefined) {
      return s.endsWith('.toString()') ? String(val) : val;
    }
    return evalBaseSimpleFilter(s, ctx);
  }

  function getBasePropValue(ctx, rawProp) {
    const key = String(rawProp || '').trim().replace(/\.toString\(\)$/, '').trim();
    if (!key) return undefined;
    if (key === 'this.file') return ctx.this?.file;
    if (key.startsWith('this.file.')) return ctx.this?.file?.[key.slice(10)];
    if (key.startsWith('file.')) {
      const fileKey = key.slice(5);
      if (fileKey === 'backlinks.length') return ctx.file.backlinks.length;
      if (fileKey === 'links.length') return ctx.file.links.length;
      if (fileKey === 'tags.length') return ctx.file.tags.length;
      return ctx.file[fileKey];
    }
    if (key.startsWith('formula.')) return lookupBaseFmValue(ctx.formula, key.slice(8));
    if (NOTE_BRACKET_EXACT_RE.test(key)) return lookupBaseFmValue(ctx.__fm, unwrapNotePropKey(key));
    if (key.startsWith('note.')) return lookupBaseFmValue(ctx.__fm, key.slice(5));
    return lookupBaseFmValue(ctx.__fm, key);
  }

  function getBaseSortValue(ctx, rawProp) {
    if (rawProp === 'file.name') return ctx.file.basename;
    return getBasePropValue(ctx, rawProp);
  }

  function getBasePropLabel(rawProp, baseConfig) {
    const key = String(rawProp || '').trim();
    const props = baseConfig?.properties;
    if (props && typeof props === 'object') {
      const stripped = unwrapNotePropKey(key);
      const meta = props[key] || props[stripped] || props[`note.${stripped}`];
      if (meta && typeof meta === 'object' && meta.displayName) return String(meta.displayName);
    }
    const defaults = {
      'file.name': '노트명', 'file.basename': '노트명', 'file.folder': '폴더',
      'file.path': '경로', 'file.tags': '태그', 'file.ext': '확장자',
      'file.size': '크기', 'file.mtime': '수정일', 'file.ctime': '생성일'
    };
    if (defaults[key]) return defaults[key];
    return unwrapNotePropKey(key).replace(/^formula\./, '');
  }

  function compareBaseSortValues(av, bv, dir = 'ASC') {
    const aEmpty = isBaseValueEmpty(av), bEmpty = isBaseValueEmpty(bv);
    if (aEmpty && bEmpty) return 0;
    if (aEmpty) return 1;
    if (bEmpty) return -1;
    const mul = String(dir).toUpperCase() === 'DESC' ? -1 : 1;
    const aNorm = Array.isArray(av) ? av.join(', ') : av;
    const bNorm = Array.isArray(bv) ? bv.join(', ') : bv;
    const na = tryParseBaseNumber(aNorm), nb = tryParseBaseNumber(bNorm);
    if (na !== null && nb !== null) return (na - nb) * mul;
    return koCollator.compare(String(aNorm).normalize('NFC'), String(bNorm).normalize('NFC')) * mul;
  }

  function normalizeBaseSortList(rawSort) {
    if (!rawSort) return [];
    const arr = Array.isArray(rawSort) ? rawSort : [rawSort];
    return arr.map(item => {
      if (typeof item === 'string') {
        const m = item.trim().match(/^(.+?)\s+(ASC|DESC)$/i);
        return m ? { property: m[1].trim(), direction: m[2].toUpperCase() } : { property: item.trim(), direction: 'ASC' };
      }
      if (item && typeof item === 'object' && item.property) {
        const dir = String(item.direction || item.order || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
        return { property: String(item.property).trim(), direction: dir };
      }
      return null;
    }).filter(s => s && s.property);
  }

  function normalizeBaseGroupBy(rawGroupBy) {
    if (!rawGroupBy) return null;
    if (typeof rawGroupBy === 'string' && rawGroupBy.trim()) {
      return { property: rawGroupBy.trim(), direction: 'ASC' };
    }
    if (typeof rawGroupBy === 'object' && rawGroupBy.property) {
      const dir = String(rawGroupBy.direction || rawGroupBy.order || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      return { property: String(rawGroupBy.property).trim(), direction: dir };
    }
    return null;
  }

  const isCardViewType = (t) => /^cards?$/i.test(String(t || ''));

  function normalizeBaseLayoutProps(src) {
    const ratioNum = Number(src.imageAspectRatio);
    return {
      image: typeof src.image === 'string' && src.image.trim() ? src.image.trim() : null,
      imageFit: normalizeImageFit(src.imageFit),
      imageAspectRatio: Number.isFinite(ratioNum) && ratioNum > 0 ? ratioNum : null,
      imageHeight: clampPositiveInt(src.imageHeight, 40, 800, null),
      columnWidth: clampPositiveInt(src.columnWidth, 120, 600, 260),
      cardSize: clampPositiveInt(src.cardSize, 80, 600, 200)
    };
  }

  function getNormalizedBaseViews(baseConfig) {
    const rawViews = Array.isArray(baseConfig?.views) && baseConfig.views.length > 0
      ? baseConfig.views
      : [{ type: 'table', name: '기본 뷰' }];
    return rawViews.map((v, idx) => {
      const vo = (v && typeof v === 'object') ? v : {};
      const rawOrder = vo.order ?? vo.columns ?? baseConfig?.order ?? baseConfig?.columns ?? null;
      const rawLimit = vo.limit ?? baseConfig?.limit ?? null;
      const limNum = Number(rawLimit);
      return {
        name: vo.name || `뷰 ${idx + 1}`,
        type: vo.type || 'table',
        filters: vo.filters ?? vo.filter ?? null,
        order: Array.isArray(rawOrder) ? rawOrder.map(String).filter(Boolean) : null,
        sort: normalizeBaseSortList(vo.sort ?? baseConfig?.sort),
        groupBy: normalizeBaseGroupBy(vo.groupBy ?? vo.group_by ?? vo.groupby ?? baseConfig?.groupBy ?? baseConfig?.group_by ?? baseConfig?.groupby),
        groupOrder: Array.isArray(vo.groupOrder) ? vo.groupOrder.map(x => String(x).trim()).filter(Boolean) : [],
        ...normalizeBaseLayoutProps(vo),
        limit: Number.isInteger(limNum) && limNum > 0 ? limNum : null,
        summaries: (vo.summaries && typeof vo.summaries === 'object') ? vo.summaries : null
      };
    });
  }

  function getBaseViewState(path) {
    if (!state.baseViewState[path]) {
      state.baseViewState[path] = { viewIndex: 0, showYaml: false, showSettings: false, filterText: '', userSort: null, collapsedGroups: new Set(), guiDraft: null };
    }
    return state.baseViewState[path];
  }

  function buildWikilinkHtml(inner) {
    const parts = inner.split('|');
    const target = parts[0].replace(/\\+$/, '').trim();
    const label = (parts[1] || target).replace(/^\\+|\\+$/g, '').trim();
    const { notePart, subpath } = splitWikiTarget(target);
    const resolved = resolveNotePath(notePart);
    if (resolved) {
      const subpathAttr = subpath ? ` data-wikilink-subpath="${escapeHtml(subpath)}"` : '';
      return `<a class="wikilink" data-wikilink-path="${escapeHtml(resolved)}"${subpathAttr}>${escapeHtml(label)}</a>`;
    }
    return `<a class="wikilink wikilink-missing" data-wikilink-missing="${escapeHtml(target)}">${escapeHtml(label)}</a>`;
  }

  function formatBaseInlineText(str) {
    const text = String(str ?? '');
    const linkRe = /\[\[([^\]]+)\]\]|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let out = '', last = 0, m;
    while ((m = linkRe.exec(text)) !== null) {
      if (m.index > last) out += escapeHtml(text.slice(last, m.index));
      if (m[1] !== undefined) {
        out += buildWikilinkHtml(m[1]);
      } else {
        const label = m[2];
        const url = m[3];
        out += `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="underline text-violet-600 dark:text-violet-400 hover:text-violet-500">${escapeHtml(label)}</a>`;
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) out += escapeHtml(text.slice(last));
    return out;
  }

  function formatBaseCellHtml(val, propKey, ctx, forceBadge = false) {
    if (propKey === 'file.name' || propKey === 'file.basename') {
      return `<span class="font-semibold text-violet-700 dark:text-violet-300 whitespace-nowrap">${escapeHtml(ctx.file.basename)}</span>`;
    }
    if (propKey === 'file.folder') {
      return `<span class="text-gray-500 dark:text-obsidian-muted whitespace-nowrap">${escapeHtml(ctx.file.folder || '/')}</span>`;
    }
    if (isBaseValueEmpty(val)) return '';
    if (Array.isArray(val)) {
      return `<div class="flex flex-wrap gap-1">${val.map(item =>
        `<span class="px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300 text-[10px] whitespace-nowrap">${formatBaseInlineText(item)}</span>`
      ).join('')}</div>`;
    }
    if (typeof val === 'boolean') {
      return val
        ? '<span class="text-emerald-600 dark:text-emerald-400 font-semibold">✓</span>'
        : '<span class="text-gray-400">—</span>';
    }
    if (typeof val === 'number') {
      return `<span class="text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">${escapeHtml(val)}</span>`;
    }
    const s = String(val);
    if (/^https?:\/\/\S+$/i.test(s.trim())) {
      const u = s.trim();
      return `<a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer" class="underline text-violet-600 dark:text-violet-400 whitespace-nowrap max-w-[220px] truncate inline-block align-bottom">${escapeHtml(u)}</a>`;
    }
    if (forceBadge) {
      return `<div class="flex flex-wrap gap-1"><span class="px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300 text-[10px] whitespace-nowrap">${formatBaseInlineText(s)}</span></div>`;
    }
    return `<span class="text-gray-700 dark:text-gray-300 whitespace-nowrap max-w-[240px] truncate inline-block align-bottom">${formatBaseInlineText(s)}</span>`;
  }

  function getBaseGroupKey(val) {
    if (isBaseValueEmpty(val)) return '(없음)';
    const stripWiki = (s) => String(s ?? '').normalize('NFC').replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, t, l) => l || t);
    return Array.isArray(val) ? val.map(stripWiki).join(', ') : stripWiki(val);
  }

  function sortBaseGroups(groups, view) {
    const orderList = Array.isArray(view.groupOrder) ? view.groupOrder : [];
    const orderMap = new Map(orderList.map((name, i) => [String(name).normalize('NFC').trim().toLowerCase(), i]));
    const dir = view.groupBy?.direction || 'ASC';
    return groups.sort((a, b) => {
      if (orderMap.size > 0) {
        const ai = orderMap.get(a.key.normalize('NFC').trim().toLowerCase());
        const bi = orderMap.get(b.key.normalize('NFC').trim().toLowerCase());
        if (ai !== undefined && bi !== undefined) return ai - bi;
        if (ai !== undefined) return -1;
        if (bi !== undefined) return 1;
      }
      return compareBaseSortValues(a.rawVal, b.rawVal, dir);
    });
  }

  function parseBaseImageRef(val) {
    const first = Array.isArray(val) ? val.find(v => !isBaseValueEmpty(v)) : val;
    if (isBaseValueEmpty(first)) return null;
    let s = String(first).trim();
    const wiki = s.match(/^!?\[\[([^\]]+)\]\]$/);
    if (wiki) s = wiki[1].split('|')[0].split('#')[0].trim();
    else {
      const mdImg = s.match(/^!\[[^\]]*\]\(([^)]+)\)$/);
      if (mdImg) s = mdImg[1].trim();
    }
    if (!s) return null;
    if (/^https?:\/\//i.test(s)) return { type: 'url', src: s };
    return { type: 'asset', name: s };
  }

  function findAssetPath(rawName) {
    const norm = normKey(String(rawName || '').replace(/^\.?\//, ''));
    const base = getBaseName(norm);
    return state.assetMap[norm] || state.assetMap[base] || null;
  }

  async function hydrateBaseImages(container) {
    if (!container) return;
    const imgs = container.querySelectorAll('img[data-base-asset]');
    await Promise.all([...imgs].map(async (img) => {
      try {
        const assetPath = findAssetPath(img.dataset.baseAsset);
        if (!assetPath) {
          if (img.parentElement) img.parentElement.innerHTML = '<span class="text-[10px] text-gray-400 dark:text-obsidian-muted">이미지 없음</span>';
          return;
        }
        const url = await getAssetBlobUrl(assetPath);
        if (!img.isConnected) return;
        if (url) {
          img.src = url;
          img.classList.remove('opacity-0');
        } else if (img.parentElement) {
          img.parentElement.innerHTML = '<span class="text-[10px] text-gray-400 dark:text-obsidian-muted">이미지 로드 실패</span>';
        }
      } catch {
        if (img.isConnected && img.parentElement) {
          img.parentElement.innerHTML = '<span class="text-[10px] text-gray-400 dark:text-obsidian-muted">이미지 로드 실패</span>';
        }
      }
    }));
  }

  function wrapImplicitLambda(src, method, params) {
    const re = new RegExp(`\\.${method}\\s*\\(`, 'g');
    let out = '';
    let cursor = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      const openIdx = re.lastIndex - 1;
      let depth = 1;
      let i = openIdx + 1;
      let quote = null;
      let inRegex = false;
      let inCharClass = false;
      while (i < src.length && depth > 0) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === quote) quote = null;
        } else if (inRegex) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === '[') inCharClass = true;
          else if (ch === ']') inCharClass = false;
          else if (ch === '/' && !inCharClass) inRegex = false;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '/') {
          const prev = src.slice(0, i).trimEnd().slice(-1);
          if (!prev || '([,=!:&|?+-*%~^'.includes(prev)) {
            inRegex = true;
            inCharClass = false;
          }
        } else if (ch === '(') depth++;
        else if (ch === ')') depth--;
        i++;
      }
      if (depth !== 0) break;
      const inner = src.slice(openIdx + 1, i - 1).trim();
      out += src.slice(cursor, openIdx + 1);
      if (/^(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(inner)) {
        out += inner;
      } else if (method === 'reduce') {
        const args = splitTopLevelArgs(inner, ',');
        if (args.length >= 2) {
          out += `(${params}) => (${args[0]}), ${args.slice(1).join(', ')}`;
        } else {
          out += `(${params}) => (${inner})`;
        }
      } else {
        out += `(${params}) => (${inner})`;
      }
      cursor = i - 1;
    }
    return out + src.slice(cursor);
  }

  function evalBaseSummary(summarySpec, values, baseConfig) {
    if (!summarySpec) return '';
    const name = String(summarySpec).trim();
    const customMap = (baseConfig?.summaries && typeof baseConfig.summaries === 'object')
      ? baseConfig.summaries
      : {};
    const hasCustom = Object.prototype.hasOwnProperty.call(customMap, name);
    const nums = values.map(v => tryParseBaseNumber(v)).filter(v => v !== null);
    const fmtNum = (n) => Number.isFinite(n) ? n.toLocaleString('ko-KR') : '';
    const lower = name.toLowerCase();

    if (!hasCustom) {
      if (lower === 'sum' || name === '합계') return fmtNum(nums.reduce((a, b) => a + b, 0));
      if (lower === 'average' || lower === 'avg' || name === '평균') return nums.length ? fmtNum(nums.reduce((a, b) => a + b, 0) / nums.length) : '';
      if (lower === 'min') return nums.length ? fmtNum(Math.min(...nums)) : '';
      if (lower === 'max') return nums.length ? fmtNum(Math.max(...nums)) : '';
      if (lower === 'count') return String(values.length);
      if (lower === 'filled') return String(values.filter(v => !isBaseValueEmpty(v)).length);
      if (lower === 'empty') return String(values.filter(v => isBaseValueEmpty(v)).length);
      if (lower === 'unique') return String(new Set(values.map(v => String(v ?? ''))).size);
      return '';
    }

    const expr = String(customMap[name] ?? '').trim();
    if (!expr) return '';
    const toNum = (v) => {
      const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
      return Number.isFinite(n) ? n : 0;
    };
    try {
      let jsExpr = wrapImplicitLambda(expr, 'map', 'value');
      jsExpr = wrapImplicitLambda(jsExpr, 'filter', 'value');
      jsExpr = wrapImplicitLambda(jsExpr, 'reduce', 'acc, value');
      const fn = new Function('values', 'number', `return (${jsExpr});`);
      const res = fn(values.map(v => v ?? ''), toNum);
      return (res === null || res === undefined) ? '' : String(res);
    } catch (err) {
      console.warn('[Base Summary Error]', name, err);
      return '';
    }
  }

  function buildBaseTableHtml(baseConfig, view, viewState, basePath, options = {}) {
    const readOnly = isReadOnlyMobile() || Boolean(options.readOnly);
    const hostPath = options.hostPath || null;
    const globalFilters = baseConfig?.filters ?? baseConfig?.filter ?? null;
    const q = viewState.filterText.trim().toLowerCase();
    const rows = [];
    const discoveredKeys = new Set();
    const backlinksMap = hasBacklinksFormula(baseConfig) ? getBacklinksIndex().pathsMap : null;

    for (const path of state.mdFiles) {
      if (state.pendingChanges[path]?.type === 'delete') continue;
      const ctx = buildBaseNoteContext(path, basePath, baseConfig, backlinksMap, hostPath);
      if (!evalBaseFilterNode(globalFilters, ctx)) continue;
      if (!evalBaseFilterNode(view.filters, ctx)) continue;
      if (q) {
        const hay = `${ctx.file.basename} ${ctx.file.folder} ${ctx.file.tags.join(' ')} ${JSON.stringify(ctx.__fm)}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      Object.keys(ctx.__fm).forEach(k => discoveredKeys.add(k));
      rows.push({ path, ctx });
    }

    const priorityCols = ['status', 'priority', 'tags', 'category', 'created', 'updated', 'date'];
    const cols = (view.order && view.order.length > 0)
      ? view.order
      : [
        'file.name',
        'file.folder',
        ...priorityCols.filter(k => discoveredKeys.has(k)),
        ...[...discoveredKeys].filter(k => !priorityCols.includes(k)).sort(koCollator.compare)
      ];

    const activeSorts = viewState.userSort
      ? [{ property: viewState.userSort.col, direction: viewState.userSort.dir }]
      : (view.sort.length > 0 ? view.sort : [{ property: 'file.name', direction: 'ASC' }]);

    rows.sort((a, b) => {
      for (const rule of activeSorts) {
        const cmp = compareBaseSortValues(
          getBaseSortValue(a.ctx, rule.property),
          getBaseSortValue(b.ctx, rule.property),
          rule.direction
        );
        if (cmp !== 0) return cmp;
      }
      return koCollator.compare(a.ctx.file.basename, b.ctx.file.basename);
    });

    const totalRows = rows.length;
    const displayRows = view.limit ? rows.slice(0, view.limit) : rows;
    const arrayCols = new Set();
    for (const col of cols) {
      if (col === 'file.name' || col === 'file.basename' || col === 'file.folder') continue;
      if (displayRows.some(r => Array.isArray(getBasePropValue(r.ctx, col)))) {
        arrayCols.add(col);
      }
    }

    const uncachedCount = getUncachedNoteCount();

    const countLabel = view.limit && totalRows > displayRows.length
      ? `표시 ${displayRows.length} / 전체 ${totalRows}건`
      : `${totalRows}건`;
    const noticeHtml = uncachedCount > 0
      ? `<div class="mb-2.5 px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-800 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span>아직 캐싱되지 않은 노트가 ${uncachedCount}개 있어 필터/속성 결과가 일부 누락될 수 있습니다.</span>
          <button type="button" data-base-index-all class="px-2 py-1 rounded-md bg-amber-600 hover:bg-amber-700 text-white font-medium transition">미캐싱 불러오기</button>
        </div>`
      : '';
    const headerHtml = `${noticeHtml}
      <div class="mb-1.5 text-[11px] text-gray-500 dark:text-obsidian-muted">${countLabel}</div>`;

    const viewType = String(view.type).toLowerCase();
    if (viewType === 'kanban') {
      const orderCanonical = new Map();
      const groups = groupBaseRows(displayRows, view, orderCanonical);
      const canMoveKanban = !readOnly && Boolean(view.groupBy && !view.groupBy.property.startsWith('file.') && !view.groupBy.property.startsWith('formula.'));
      const { showTitle, extraFields, imgBoxStyle, fitClass } = getBaseCardVisuals(view);

      const colsHtml = groups.length === 0
        ? `<div class="w-full py-8 text-center text-xs text-gray-400 dark:text-obsidian-muted">조건에 맞는 노트가 없습니다.</div>`
        : groups.map(g => {
          const cardsHtml = g.items.length === 0
            ? `<div class="py-4 text-center text-[11px] text-gray-400 dark:text-obsidian-muted">항목 없음</div>`
            : g.items.map(r => {
              const imgRef = view.image ? parseBaseImageRef(getBasePropValue(r.ctx, view.image)) : null;
              const titleHtml = showTitle
                ? `<div class="text-xs font-semibold text-violet-700 dark:text-violet-300 truncate">${state.pendingChanges[r.path] ? '<span class="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 mr-1 align-middle" title="저장 대기 중"></span>' : ''}${escapeHtml(r.ctx.file.basename)}</div>`
                : '';
              const isGroupPropField = (f) => Boolean(
                canMoveKanban &&
                groups.length > 1 &&
                normBasePropKey(f) === normBasePropKey(view.groupBy.property)
              );
              const fieldsHtml = extraFields.map(f => {
                if (isGroupPropField(f)) {
                  return `<div class="flex items-center justify-between gap-2 text-[11px]">
                        <span class="text-gray-400 dark:text-obsidian-muted shrink-0">${escapeHtml(getBasePropLabel(f, baseConfig))}</span>
                        <select data-base-kanban-move-select="${escapeHtml(r.path)}" data-base-kanban-prop="${escapeHtml(view.groupBy.property)}" class="min-w-0 max-w-[65%] px-1.5 py-0.5 text-[10px] rounded bg-gray-50 dark:bg-obsidian-bg border border-gray-200 dark:border-obsidian-border text-gray-600 dark:text-gray-300 focus:outline-none focus:border-violet-500">
                          ${groups.map(opt => {
                    const optVal = opt.key === '(없음)' ? '' : (typeof opt.rawVal === 'string' ? opt.rawVal : opt.key);
                    return `<option value="${escapeHtml(optVal)}" data-empty="${opt.key === '(없음)' ? '1' : '0'}" ${opt.key === g.key ? 'selected' : ''}>${escapeHtml(opt.key)}</option>`;
                  }).join('')}
                        </select>
                      </div>`;
                }
                const val = getBasePropValue(r.ctx, f);
                if (isBaseValueEmpty(val)) return '';
                return `<div class="flex items-start justify-between gap-2 text-[11px]">
                      <span class="text-gray-400 dark:text-obsidian-muted shrink-0">${escapeHtml(getBasePropLabel(f, baseConfig))}</span>
                      <span class="min-w-0 text-right">${formatBaseCellHtml(val, f, r.ctx, arrayCols.has(f))}</span>
                    </div>`;
              }).filter(Boolean).join('');
              const hasCardBody = Boolean(titleHtml || fieldsHtml);
              const imgHtml = renderBaseCardImage(imgRef, r.ctx.file.basename, imgBoxStyle, fitClass, 'base-kanban-img', { hasBorder: hasCardBody, extraAttrs: 'draggable="false" ' });
              return `<div data-base-note-path="${escapeHtml(r.path)}" ${canMoveKanban ? `draggable="true" data-base-kanban-card="${escapeHtml(r.path)}" data-base-kanban-from="${escapeHtml(g.key)}"` : ''} class="rounded-lg bg-white dark:bg-obsidian-surface border border-gray-200 dark:border-obsidian-border hover:border-violet-500 overflow-hidden ${canMoveKanban ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'} transition shadow-sm">
                    ${imgHtml}
                    ${hasCardBody
                  ? `<div class="p-2.5 space-y-1">${titleHtml}${fieldsHtml}</div>`
                  : (!imgHtml ? `<div class="p-2.5 text-[11px] text-gray-400 dark:text-obsidian-muted">(표시할 속성 없음)</div>` : '')}
                  </div>`;
            }).join('');
          const colTargetVal = g.key === '(없음)' ? '' : (typeof g.rawVal === 'string' ? g.rawVal : g.key);
          return `<div data-base-kanban-col-box ${canMoveKanban ? `data-base-kanban-col="${escapeHtml(g.key)}" data-base-kanban-prop="${escapeHtml(view.groupBy.property)}" data-base-kanban-value="${escapeHtml(colTargetVal)}" data-base-kanban-empty="${g.key === '(없음)' ? '1' : '0'}"` : ''} class="shrink-0 flex flex-col rounded-xl bg-gray-100/80 dark:bg-obsidian-sidebar/80 border border-gray-200 dark:border-obsidian-border p-2 space-y-2 transition-shadow" style="width: min(${view.columnWidth}px, 84vw);">
              <div class="px-1 flex items-center justify-between text-xs font-semibold text-gray-700 dark:text-gray-200">
                <span class="truncate">${escapeHtml(g.key)}</span>
                <span class="ml-1.5 px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300 text-[10px]">${g.items.length}</span>
              </div>
              <div class="space-y-2">${cardsHtml}</div>
            </div>`;
        }).join('');

      return `${headerHtml}
        <div class="flex items-start gap-3 overflow-x-auto pb-2">${colsHtml}</div>`;
    }

    if (isCardViewType(viewType)) {
      const { showTitle, extraFields, imgBoxStyle, fitClass } = getBaseCardVisuals(view);
      const compact = view.cardSize < 130;

      const renderCard = (r) => {
        const imgRef = view.image ? parseBaseImageRef(getBasePropValue(r.ctx, view.image)) : null;
        const imgHtml = view.image
          ? renderBaseCardImage(imgRef, r.ctx.file.basename, imgBoxStyle, fitClass, 'base-card-img', { showEmpty: true })
          : '';
        const titleHtml = showTitle
          ? `<div class="${compact ? 'text-[11px]' : 'text-xs'} font-semibold text-violet-700 dark:text-violet-300 leading-snug line-clamp-2" title="${escapeHtml(r.ctx.file.basename)}">${escapeHtml(r.ctx.file.basename)}</div>`
          : '';
        const fieldsHtml = extraFields.map(f => {
          const val = getBasePropValue(r.ctx, f);
          if (isBaseValueEmpty(val)) return '';
          return `<div class="flex items-start justify-between gap-1.5 text-[10px]">
            <span class="text-gray-400 dark:text-obsidian-muted shrink-0">${escapeHtml(getBasePropLabel(f, baseConfig))}</span>
            <span class="min-w-0 text-right">${formatBaseCellHtml(val, f, r.ctx, arrayCols.has(f))}</span>
          </div>`;
        }).filter(Boolean).join('');
        return `<div data-base-note-path="${escapeHtml(r.path)}" class="flex flex-col rounded-lg bg-white dark:bg-obsidian-surface border border-gray-200 dark:border-obsidian-border hover:border-violet-500 overflow-hidden cursor-pointer transition shadow-sm">
          ${imgHtml}
          ${(titleHtml || fieldsHtml)
            ? `<div class="${compact ? 'p-1.5' : 'p-2'} space-y-1">${titleHtml}${fieldsHtml}</div>`
            : (!imgHtml ? `<div class="${compact ? 'p-1.5' : 'p-2'} text-[10px] text-gray-400 dark:text-obsidian-muted">(표시할 속성 없음)</div>` : '')}
        </div>`;
      };

      const gridStyle = `grid-template-columns: repeat(auto-fill, minmax(min(${view.cardSize}px, 100%), 1fr));`;
      let cardsBodyHtml = '';
      if (displayRows.length === 0) {
        cardsBodyHtml = `<div class="py-8 text-center text-xs text-gray-400 dark:text-obsidian-muted">조건에 맞는 노트가 없습니다.</div>`;
      } else if (view.groupBy) {
        const groups = groupBaseRows(displayRows, view);
        cardsBodyHtml = `<div class="space-y-4">${groups.map(g => {
          const collapsed = viewState.collapsedGroups.has(g.key);
          const headerHtml = `<button type="button" data-base-group-toggle="${escapeHtml(g.key)}" class="w-full px-2.5 py-1.5 rounded-lg bg-gray-100/80 dark:bg-obsidian-sidebar/90 border border-gray-200 dark:border-obsidian-border flex items-center gap-1.5 text-left text-xs font-semibold text-gray-700 dark:text-gray-200 hover:border-violet-400 transition cursor-pointer select-none">
            <span class="inline-block w-3.5 text-[10px] opacity-70">${collapsed ? '▶' : '▼'}</span>
            <span class="truncate">${escapeHtml(getBasePropLabel(view.groupBy.property, baseConfig))}: ${escapeHtml(g.key)}</span>
            <span class="ml-auto px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300 text-[10px]">${g.items.length}</span>
          </button>`;
          if (collapsed) return `<div class="space-y-2">${headerHtml}</div>`;
          return `<div class="space-y-2">
            ${headerHtml}
            <div data-base-cards-grid class="grid gap-3" style="${gridStyle}">${g.items.map(renderCard).join('')}</div>
          </div>`;
        }).join('')}</div>`;
      } else {
        cardsBodyHtml = `<div data-base-cards-grid class="grid gap-3" style="${gridStyle}">${displayRows.map(renderCard).join('')}</div>`;
      }

      return `${headerHtml}
        ${cardsBodyHtml}`;
    }

    const theadHtml = `<tr>${cols.map(col => {
      const sortIdx = activeSorts.findIndex(s => s.property === col);
      const arrow = sortIdx >= 0 ? (activeSorts[sortIdx].direction === 'DESC' ? ' ▼' : ' ▲') : '';
      const badge = (!viewState.userSort && activeSorts.length > 1 && sortIdx >= 0) ? `<sup class="text-[9px] opacity-60 ml-0.5">${sortIdx + 1}</sup>` : '';
      return `<th data-base-sort-col="${escapeHtml(col)}" class="font-semibold whitespace-nowrap cursor-pointer select-none hover:bg-gray-200/70 dark:hover:bg-white/5 transition text-gray-600 dark:text-gray-300">${escapeHtml(getBasePropLabel(col, baseConfig))}${arrow}${badge}</th>`;
    }).join('')}</tr>`;

    const renderBaseTableRowHtml = (r) => `<tr data-base-note-path="${escapeHtml(r.path)}" class="hover:bg-violet-50/70 dark:hover:bg-violet-950/25 transition">
      ${cols.map(c => {
      const val = getBasePropValue(r.ctx, c);
      const isEditable = !readOnly && !c.startsWith('file.') && !c.startsWith('formula.');
      if (!isEditable) {
        const pendingDot = ((c === 'file.name' || c === 'file.basename') && state.pendingChanges[r.path])
          ? '<span class="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 mr-1.5 align-middle" title="저장 대기 중"></span>'
          : '';
        return `<td class="cursor-pointer">${pendingDot}${formatBaseCellHtml(val, c, r.ctx, arrayCols.has(c))}</td>`;
      }
      if (typeof val === 'boolean') {
        return `<td data-base-bool-cell="1" class="text-center"><input type="checkbox" data-base-bool-path="${escapeHtml(r.path)}" data-base-bool-col="${escapeHtml(c)}" ${val ? 'checked' : ''} class="accent-violet-600 rounded cursor-pointer" /></td>`;
      }
      const isEditing = state.baseEditingCell?.path === r.path && state.baseEditingCell?.col === c;
      if (isEditing) {
        const isArr = Array.isArray(val);
        const editVal = isArr ? val.join(', ') : String(val ?? '');
        const suggestVals = collectVaultPropSuggestions(c);
        const listAttr = suggestVals.length ? ' list="gv-base-edit-datalist"' : '';
        return `<td class="min-w-[120px]"><input type="text" data-base-edit-input data-base-edit-path="${escapeHtml(r.path)}" data-base-edit-col="${escapeHtml(c)}" data-base-edit-type="${isArr ? 'list' : 'text'}" value="${escapeHtml(editVal)}"${listAttr} class="w-full min-w-[100px] px-1.5 py-0.5 text-xs rounded bg-white dark:bg-obsidian-bg border border-violet-500 focus:outline-none text-gray-900 dark:text-gray-100" />${buildDatalistHtml('gv-base-edit-datalist', suggestVals)}</td>`;
      }
      return `<td data-base-edit-path="${escapeHtml(r.path)}" data-base-edit-col="${escapeHtml(c)}" title="클릭하여 편집" class="min-w-[64px] cursor-text hover:bg-violet-100/50 dark:hover:bg-violet-900/20 transition">${formatBaseCellHtml(val, c, r.ctx, arrayCols.has(c))}</td>`;
    }).join('')}
    </tr>`;

    let tbodyHtml = '';
    if (displayRows.length === 0) {
      tbodyHtml = `<tr><td colspan="${cols.length}" class="px-4 py-8 text-center text-gray-400 dark:text-obsidian-muted">조건에 맞는 노트가 없습니다.</td></tr>`;
    } else if (view.groupBy) {
      const groups = groupBaseRows(displayRows, view);
      tbodyHtml = groups.map(g => {
        const collapsed = viewState.collapsedGroups.has(g.key);
        const headerRow = `<tr data-base-group-toggle="${escapeHtml(g.key)}" class="bg-gray-100/80 dark:bg-obsidian-sidebar/90 cursor-pointer select-none">
          <td colspan="${cols.length}" class="font-semibold text-gray-700 dark:text-gray-200">
            <span class="inline-block w-3.5 text-[10px] opacity-70">${collapsed ? '▶' : '▼'}</span>
            <span>${escapeHtml(getBasePropLabel(view.groupBy.property, baseConfig))}: ${escapeHtml(g.key)}</span>
            <span class="ml-1.5 px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300 text-[10px]">${g.items.length}</span>
          </td>
        </tr>`;
        if (collapsed) return headerRow;
        const itemRows = g.items.map(renderBaseTableRowHtml).join('');
        return headerRow + itemRows;
      }).join('');
    } else {
      tbodyHtml = displayRows.map(renderBaseTableRowHtml).join('');
    }

    let tfootHtml = '';
    if (view.summaries && displayRows.length > 0) {
      const hasAnySummary = cols.some(c => view.summaries[c] || view.summaries[c.replace(/^note\./, '')]);
      if (hasAnySummary) {
        tfootHtml = `<tfoot class="bg-gray-50 dark:bg-obsidian-sidebar/70 border-t border-gray-200 dark:border-obsidian-border font-semibold">
          <tr>${cols.map(c => {
          const rawKey = c.replace(/^note\./, '');
          const summaryName = view.summaries[c] ?? view.summaries[rawKey];
          if (!summaryName) return `<td></td>`;
          const colValues = displayRows.map(r => getBasePropValue(r.ctx, c));
          const result = evalBaseSummary(summaryName, colValues, baseConfig);
          return `<td class="text-violet-700 dark:text-violet-300 tabular-nums whitespace-nowrap" title="${escapeHtml(summaryName)}">
              <span class="text-[10px] font-normal text-gray-400 dark:text-obsidian-muted mr-1">${escapeHtml(summaryName)}</span>${escapeHtml(result)}
            </td>`;
        }).join('')}</tr>
        </tfoot>`;
      }
    }

    return `${headerHtml}
      <div class="rounded-xl border border-gray-200 dark:border-obsidian-border bg-white dark:bg-obsidian-surface overflow-x-auto shadow-sm">
        <table class="base-view-table w-full text-left border-collapse min-w-[520px]">
          <thead class="bg-gray-100 dark:bg-obsidian-sidebar border-b border-gray-200 dark:border-obsidian-border">${theadHtml}</thead>
          <tbody class="divide-y divide-gray-100 dark:divide-obsidian-border">${tbodyHtml}</tbody>
          ${tfootHtml}
        </table>
      </div>`;
  }

  function groupBaseRows(displayRows, view, orderCanonical = null) {
    const groupMap = new Map();
    if (orderCanonical) {
      for (const gName of view.groupOrder) {
        const gKey = getBaseGroupKey(gName);
        orderCanonical.set(normBaseGroupKey(gKey), gKey);
        if (!groupMap.has(gKey)) groupMap.set(gKey, { key: gKey, rawVal: gKey, items: [] });
      }
    }
    for (const row of displayRows) {
      const rawVal = view.groupBy ? getBaseSortValue(row.ctx, view.groupBy.property) : null;
      const rawKey = view.groupBy ? getBaseGroupKey(rawVal) : '전체';
      const gKey = orderCanonical?.get(normBaseGroupKey(rawKey)) || rawKey;
      let group = groupMap.get(gKey);
      if (!group) {
        group = { key: gKey, rawVal: gKey === '(없음)' ? null : rawVal, items: [] };
        groupMap.set(gKey, group);
      } else if (group.items.length === 0 && gKey !== '(없음)' && typeof rawVal === 'string') {
        group.rawVal = rawVal;
      }
      group.items.push(row);
    }
    return sortBaseGroups([...groupMap.values()], view);
  }

  function renderBaseCardImage(imgRef, alt, boxStyle, fitClass, imgClass, { hasBorder = true, showEmpty = false, extraAttrs = '' } = {}) {
    if (!imgRef && !showEmpty) return '';
    const inner = imgRef
      ? (imgRef.type === 'url'
        ? `<img src="${escapeHtml(imgRef.src)}" alt="${escapeHtml(alt)}" class="${imgClass} ${fitClass}" ${extraAttrs}loading="lazy" />`
        : `<img data-base-asset="${escapeHtml(imgRef.name)}" alt="${escapeHtml(alt)}" class="${imgClass} ${fitClass} opacity-0 transition-opacity duration-200" ${extraAttrs}/>`)
      : '<span class="text-[10px] text-gray-400 dark:text-obsidian-muted">이미지 없음</span>';
    return `<div data-base-img-box class="w-full bg-gray-100 dark:bg-obsidian-bg flex items-center justify-center overflow-hidden${hasBorder ? ' border-b border-gray-200 dark:border-obsidian-border' : ''}" style="${boxStyle}">${inner}</div>`;
  }

  function getEffectiveBaseView(view, viewState) {
    const draft = viewState?.showSettings ? viewState.guiDraft : null;
    return draft ? { ...view, type: draft.type || view.type, ...normalizeBaseLayoutProps(draft) } : view;
  }

  function refreshActiveBaseTable() {
    if (!state.activePath || !isBaseFile(state.activePath)) return;
    const host = els.markdownPreview.querySelector('#basePreviewTableHost');
    if (!host) { renderPreview(); return; }
    const { data: baseConfig } = parseBaseConfig(els.markdownEditor.value);
    const views = getNormalizedBaseViews(baseConfig);
    const viewState = getBaseViewState(state.activePath);
    const idx = Math.min(viewState.viewIndex, views.length - 1);
    viewState.viewIndex = Math.max(0, idx);
    host.innerHTML = buildBaseTableHtml(baseConfig, getEffectiveBaseView(views[viewState.viewIndex], viewState), viewState, state.activePath);
    hydrateBaseImages(host);
    if (state.baseEditingCell) {
      const inputEl = host.querySelector('input[data-base-edit-input]');
      if (inputEl) { inputEl.focus(); inputEl.select(); }
    }
  }

  function commitBaseCellEdit(inputEl) {
    if (isReadOnlyMobile()) return;
    if (!inputEl || inputEl.dataset.handled === '1') return;
    inputEl.dataset.handled = '1';
    const path = inputEl.dataset.baseEditPath;
    const col = inputEl.dataset.baseEditCol;
    const type = inputEl.dataset.baseEditType || 'text';
    const rawVal = inputEl.value;
    state.baseEditingCell = null;
    if (!path || !col) return;
    const res = applyFrontmatterUpdate(path, (fm) => {
      const fmKey = resolveFmKey(fm, col);
      fm[fmKey] = parseFmValueByType(rawVal, type);
    });
    if (!res?.changed) {
      refreshActiveBaseTable();
    }
  }

  function moveKanbanCard(path, prop, targetVal, isEmpty) {
    if (isReadOnlyMobile()) return;
    if (!path || !prop || prop.startsWith('file.') || prop.startsWith('formula.')) return;
    applyFrontmatterUpdate(path, (fm) => {
      const fmKey = resolveFmKey(fm, prop);
      const prevVal = fm[fmKey];
      if (isEmpty) {
        fm[fmKey] = Array.isArray(prevVal) ? [] : '';
      } else if (Array.isArray(prevVal)) {
        fm[fmKey] = [targetVal];
      } else if (typeof prevVal === 'boolean') {
        fm[fmKey] = String(targetVal).toLowerCase() === 'true';
      } else {
        fm[fmKey] = parseFmValueByType(targetVal, 'text');
      }
    });
  }

  function normBasePropKey(rawProp) {
    return unwrapNotePropKey(rawProp).normalize('NFC');
  }

  const normBaseGroupKey = (val) => normKey(String(val ?? '').trim());

  function formatBasePropExpr(prop) {
    const k = String(prop || '').trim();
    if (!k) return '';
    if (k.startsWith('file.') || k.startsWith('formula.')) return k;
    const raw = k.replace(/^note\./, '');
    if (/^[A-Za-z_$\u00C0-\u024F\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF][A-Za-z0-9_$\u00C0-\u024F\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]*$/.test(raw)) {
      return raw;
    }
    return `note[${JSON.stringify(raw)}]`;
  }

  function parseBaseFilterToState(node) {
    const toRule = (item) => typeof item === 'string'
      ? { kind: 'expr', value: item }
      : { kind: 'raw', value: JSON.parse(JSON.stringify(item)) };
    if (node === null || node === undefined || node === '') {
      return { mode: 'and', rules: [] };
    }
    if (typeof node === 'string') {
      return { mode: 'and', rules: node.trim() ? [{ kind: 'expr', value: node }] : [] };
    }
    if (Array.isArray(node)) {
      return { mode: 'and', rules: node.filter(x => x !== null && x !== undefined && x !== '').map(toRule) };
    }
    if (typeof node === 'object') {
      const presentKeys = ['and', 'or', 'not'].filter(k => Object.prototype.hasOwnProperty.call(node, k));
      if (presentKeys.length === 0) return { mode: 'and', rules: [] };
      const mode = presentKeys.includes('and') ? 'and' : presentKeys[0];
      const rules = [];
      const mainList = Array.isArray(node[mode]) ? node[mode] : [node[mode]];
      mainList.filter(x => x !== null && x !== undefined && x !== '').forEach(item => rules.push(toRule(item)));
      for (const otherKey of presentKeys) {
        if (otherKey === mode) continue;
        rules.push({ kind: 'raw', value: JSON.parse(JSON.stringify({ [otherKey]: node[otherKey] })) });
      }
      return { mode, rules };
    }
    return { mode: 'and', rules: [{ kind: 'raw', value: node }] };
  }

  function serializeBaseFilterState(filterState) {
    if (!filterState || !Array.isArray(filterState.rules)) return null;
    const items = [];
    for (const r of filterState.rules) {
      if (r.kind === 'raw') {
        items.push(JSON.parse(JSON.stringify(r.value)));
      } else {
        const v = String(r.value ?? '').trim();
        if (v) items.push(v);
      }
    }
    if (items.length === 0) return null;
    const mode = ['and', 'or', 'not'].includes(filterState.mode) ? filterState.mode : 'and';
    return { [mode]: items };
  }

  function createDefaultQuickFilter() {
    return { kind: 'folder', prop: '', folder: undefined, tag: undefined, val: '' };
  }

  function createBaseGuiDraft(baseConfig, activeView) {
    return {
      name: activeView.name,
      type: String(activeView.type || 'table').toLowerCase(),
      limit: activeView.limit ?? '',
      columnWidth: activeView.columnWidth ?? 260,
      cardSize: activeView.cardSize ?? 200,
      image: activeView.image || '',
      imageFit: activeView.imageFit || 'cover',
      imageAspectRatio: activeView.imageAspectRatio ?? '',
      imageHeight: activeView.imageHeight ?? '',
      globalFilter: parseBaseFilterToState(baseConfig?.filters ?? baseConfig?.filter ?? null),
      viewFilter: parseBaseFilterToState(activeView.filters ?? null),
      order: [...(activeView.order || [])],
      groupProp: activeView.groupBy?.property || '',
      groupDir: activeView.groupBy?.direction || 'ASC',
      groupOrder: [...(activeView.groupOrder || [])],
      qf: {
        global: createDefaultQuickFilter(),
        view: createDefaultQuickFilter()
      }
    };
  }

  function collectFilteredBaseMeta(baseConfig, basePath, draft) {
    const globalFilterNode = serializeBaseFilterState(draft.globalFilter);
    const viewFilterNode = serializeBaseFilterState(draft.viewFilter);
    const backlinksMap = hasBacklinksFormula(baseConfig) ? getBacklinksIndex().pathsMap : null;

    const matchedCtxs = [];
    const fmKeySet = new Set();
    const allFmKeySet = new Set();
    const allFmValMap = new Map();
    const folderSet = new Set();
    const tagSet = new Set();

    const pushVal = (map, k, v) => {
      if (!map.has(k)) map.set(k, new Set());
      if (Array.isArray(v)) {
        v.forEach(item => { if (!isBaseValueEmpty(item)) map.get(k).add(String(item).trim()); });
      } else if (!isBaseValueEmpty(v)) {
        map.get(k).add(String(v).trim());
      }
    };

    for (const path of state.mdFiles) {
      if (state.pendingChanges[path]?.type === 'delete') continue;
      const f = getFolderFromPath(path);
      if (f) {
        const parts = f.split('/');
        let cur = '';
        for (const part of parts) {
          cur = cur ? `${cur}/${part}` : part;
          folderSet.add(cur);
        }
      }
      const rec = getEffectiveNoteRecord(path);
      if (rec) {
        (rec.tags || []).forEach(t => tagSet.add(t));
        for (const [k, v] of Object.entries(rec.frontmatter || {})) {
          allFmKeySet.add(k);
          pushVal(allFmValMap, k, v);
        }
      }

      const ctx = buildBaseNoteContext(path, basePath, baseConfig, backlinksMap);
      if (!evalBaseFilterNode(globalFilterNode, ctx)) continue;
      if (!evalBaseFilterNode(viewFilterNode, ctx)) continue;
      matchedCtxs.push(ctx);
      Object.keys(ctx.__fm || {}).forEach(k => fmKeySet.add(k));
    }

    const builtInProps = ['file.name', 'file.folder', 'file.tags', 'file.path', 'file.ext'];
    const formulaProps = (baseConfig?.formulas && typeof baseConfig.formulas === 'object')
      ? Object.keys(baseConfig.formulas).map(k => `formula.${k}`)
      : [];
    const fmProps = [...fmKeySet].sort(koCollator.compare);
    const availableProps = [...builtInProps, ...formulaProps, ...fmProps];

    const groupValues = [];
    if (draft.groupProp) {
      const seen = new Map();
      for (const ctx of matchedCtxs) {
        const rawVal = getBaseSortValue(ctx, draft.groupProp);
        const gKey = getBaseGroupKey(rawVal);
        const norm = normBaseGroupKey(gKey);
        if (!seen.has(norm)) seen.set(norm, gKey);
      }
      groupValues.push(...seen.values());
      groupValues.sort(koCollator.compare);
    }

    const uncachedCount = getUncachedNoteCount();

    return {
      matchedCount: matchedCtxs.length,
      uncachedCount,
      builtInProps,
      formulaProps,
      fmProps,
      availableProps,
      groupValues,
      folders: [...folderSet].sort(koCollator.compare),
      tags: [...tagSet].sort(koCollator.compare),
      allFmKeys: [...allFmKeySet].sort(koCollator.compare),
      allFmValMap
    };
  }

  function resolveQuickFilterProp(qf, meta) {
    const kind = qf.kind || 'folder';
    const propPool = kind === 'hasProp'
      ? meta.allFmKeys
      : [...meta.allFmKeys, ...meta.builtInProps, ...meta.formulaProps];
    const prop = qf.prop && propPool.includes(qf.prop) ? qf.prop : (propPool[0] || '');
    return { kind, propPool, prop };
  }

  function buildQuickFilterExpr(qf, meta) {
    const { kind, prop } = resolveQuickFilterProp(qf, meta);
    if (kind === 'folder') {
      const folder = qf.folder !== undefined ? qf.folder : (meta.folders[0] ?? '__ROOT__');
      if (folder === '__ROOT__') return 'file.folder == ""';
      return folder ? `file.inFolder(${JSON.stringify(folder)})` : '';
    }
    if (kind === 'tag') {
      const tag = qf.tag !== undefined ? qf.tag : (meta.tags[0] || '');
      return tag ? `file.hasTag(${JSON.stringify(String(tag).replace(/^#+/, ''))})` : '';
    }
    if (!prop) return '';
    if (kind === 'hasProp') {
      return `file.hasProperty(${JSON.stringify(prop.replace(/^note\./, ''))})`;
    }
    const propExpr = formatBasePropExpr(prop);
    if (kind === 'empty') return `empty(${propExpr})`;
    if (kind === 'notEmpty') return `!empty(${propExpr})`;
    const rawVal = String(qf.val || '').trim();
    if (!rawVal) return '';
    if (kind === 'eq') return `${propExpr} == ${JSON.stringify(rawVal)}`;
    if (kind === 'neq') return `${propExpr} != ${JSON.stringify(rawVal)}`;
    if (kind === 'contains') return `${propExpr}.contains(${JSON.stringify(rawVal)})`;
    return '';
  }

  function formatBasePropOptionLabel(prop, baseConfig) {
    const label = getBasePropLabel(prop, baseConfig);
    return label !== prop ? `${label} (${prop})` : prop;
  }

  function renderBaseFilterEditorHtml(scope, title, filterState, meta, qfState, baseConfig) {
    const mode = filterState.mode || 'and';
    const rulesHtml = filterState.rules.length === 0
      ? `<div class="text-[11px] text-gray-400 dark:text-obsidian-muted py-0.5">조건 없음 (전체 통과)</div>`
      : filterState.rules.map((r, i) => {
        if (r.kind === 'raw') {
          return `<div class="flex items-center gap-1.5">
              <code class="flex-1 min-w-0 px-2 py-1 rounded-md bg-gray-100 dark:bg-obsidian-bg border border-gray-200 dark:border-obsidian-border text-[10px] truncate" title="${escapeHtml(JSON.stringify(r.value))}">중첩 조건: ${escapeHtml(JSON.stringify(r.value))}</code>
              <button type="button" data-base-flt-del data-base-flt-scope="${scope}" data-base-flt-idx="${i}" class="px-1.5 py-1 text-[11px] text-gray-400 hover:text-red-500 transition" title="조건 삭제">✕</button>
            </div>`;
        }
        return `<div class="flex items-center gap-1.5">
            <input type="text" data-base-flt-expr data-base-flt-scope="${scope}" data-base-flt-idx="${i}" value="${escapeHtml(r.value)}" placeholder="예: status == &quot;진행중&quot;" class="flex-1 min-w-0 px-2 py-1 text-[11px] font-mono rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />
            <button type="button" data-base-flt-del data-base-flt-scope="${scope}" data-base-flt-idx="${i}" class="px-1.5 py-1 text-[11px] text-gray-400 hover:text-red-500 transition" title="조건 삭제">✕</button>
          </div>`;
      }).join('');

    const { kind: qfKind, propPool, prop: selectedProp } = resolveQuickFilterProp(qfState, meta);
    const selectedFolder = qfState.folder !== undefined ? qfState.folder : (meta.folders[0] ?? '__ROOT__');
    const selectedTag = qfState.tag !== undefined ? qfState.tag : (meta.tags[0] || '');
    const suggestedVals = selectedProp === 'file.folder'
      ? meta.folders
      : selectedProp === 'file.tags'
        ? meta.tags
        : [...(meta.allFmValMap.get(selectedProp) || [])].sort(koCollator.compare);

    let qfInputsHtml = '';
    if (qfKind === 'folder') {
      qfInputsHtml = `<select data-base-qf-folder data-base-flt-scope="${scope}" class="flex-1 min-w-[130px] px-2 py-1 text-[11px] rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
        <option value="__ROOT__" ${selectedFolder === '__ROOT__' ? 'selected' : ''}>(루트 폴더만)</option>
        ${meta.folders.map(f => `<option value="${escapeHtml(f)}" ${selectedFolder === f ? 'selected' : ''}>${escapeHtml(f)}</option>`).join('')}
      </select>`;
    } else if (qfKind === 'tag') {
      qfInputsHtml = `<select data-base-qf-tag data-base-flt-scope="${scope}" class="flex-1 min-w-[130px] px-2 py-1 text-[11px] rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
        ${meta.tags.length === 0 ? '<option value="">(태그 없음)</option>' : meta.tags.map(t => `<option value="${escapeHtml(t)}" ${selectedTag === t ? 'selected' : ''}>#${escapeHtml(t)}</option>`).join('')}
      </select>`;
    } else {
      const propSelect = `<select data-base-qf-prop data-base-flt-scope="${scope}" class="flex-1 min-w-[110px] max-w-full sm:max-w-[180px] px-2 py-1 text-[11px] rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
        ${propPool.length === 0 ? '<option value="">(속성 없음)</option>' : propPool.map(p => `<option value="${escapeHtml(p)}" ${selectedProp === p ? 'selected' : ''}>${escapeHtml(formatBasePropOptionLabel(p, baseConfig))}</option>`).join('')}
      </select>`;
      const needsVal = ['eq', 'neq', 'contains'].includes(qfKind);
      const valInput = needsVal
        ? `<input type="text" data-base-qf-val data-base-flt-scope="${scope}" list="gv-qf-vals-${scope}" value="${escapeHtml(qfState.val || '')}" placeholder="값 선택 또는 입력" class="flex-1 min-w-[110px] px-2 py-1 text-[11px] rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />
           <datalist id="gv-qf-vals-${scope}">${suggestedVals.map(v => `<option value="${escapeHtml(v)}"></option>`).join('')}</datalist>`
        : '';
      qfInputsHtml = propSelect + valInput;
    }

    return `<div class="p-2 rounded-lg bg-gray-50/90 dark:bg-obsidian-bg/60 border border-gray-200 dark:border-obsidian-border space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-1.5">
        <span class="text-[11px] font-semibold text-gray-700 dark:text-gray-200">${escapeHtml(title)}</span>
        <div class="flex items-center gap-1.5">
          <select data-base-flt-mode data-base-flt-scope="${scope}" class="px-1.5 py-0.5 text-[10px] rounded bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
            <option value="and" ${mode === 'and' ? 'selected' : ''}>AND (모두 만족)</option>
            <option value="or" ${mode === 'or' ? 'selected' : ''}>OR (하나라도)</option>
            <option value="not" ${mode === 'not' ? 'selected' : ''}>NOT (모두 제외)</option>
          </select>
        </div>
      </div>
      <div class="space-y-1.5">${rulesHtml}</div>
      <div class="pt-1.5 border-t border-gray-200/80 dark:border-obsidian-border/70 flex flex-wrap items-center gap-1.5">
        <select data-base-qf-kind data-base-flt-scope="${scope}" class="px-1.5 py-1 text-[11px] rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
          <option value="folder" ${qfKind === 'folder' ? 'selected' : ''}>폴더</option>
          <option value="tag" ${qfKind === 'tag' ? 'selected' : ''}>태그</option>
          <option value="eq" ${qfKind === 'eq' ? 'selected' : ''}>속성 == 값</option>
          <option value="neq" ${qfKind === 'neq' ? 'selected' : ''}>속성 != 값</option>
          <option value="contains" ${qfKind === 'contains' ? 'selected' : ''}>속성 포함</option>
          <option value="hasProp" ${qfKind === 'hasProp' ? 'selected' : ''}>속성 존재</option>
          <option value="empty" ${qfKind === 'empty' ? 'selected' : ''}>속성 비어있음</option>
          <option value="notEmpty" ${qfKind === 'notEmpty' ? 'selected' : ''}>속성 값 있음</option>
        </select>
        ${qfInputsHtml}
        <button type="button" data-base-qf-add data-base-flt-scope="${scope}" class="px-2 py-1 text-[11px] font-medium rounded-md bg-violet-600 hover:bg-violet-700 text-white transition shrink-0">+ 조건 추가</button>
      </div>
    </div>`;
  }

  function renderSortableChips(items, { prefix, labelFn, isMissingFn, emptySuffix }) {
    return items.map((item, i) => {
      const missing = isMissingFn(item);
      return `<span class="inline-flex items-center gap-0.5 pl-2 pr-1 py-0.5 rounded-full text-[11px] border ${missing
        ? 'bg-amber-50/70 text-amber-700 border-amber-300 dark:bg-amber-950/30 dark:text-amber-300 dark:border-amber-800'
        : 'bg-violet-100 text-violet-800 border-violet-300 dark:bg-violet-950/70 dark:text-violet-200 dark:border-violet-800'
        }">
        <span class="mr-0.5">${escapeHtml(labelFn(item))}${missing ? ` (${emptySuffix})` : ''}</span>
        <button type="button" data-base-${prefix}-move="-1" data-base-${prefix}-idx="${i}" ${i === 0 ? 'disabled' : ''} class="px-0.5 disabled:opacity-25 hover:text-violet-500" title="앞으로">↑</button>
        <button type="button" data-base-${prefix}-move="1" data-base-${prefix}-idx="${i}" ${i === items.length - 1 ? 'disabled' : ''} class="px-0.5 disabled:opacity-25 hover:text-violet-500" title="뒤로">↓</button>
        <button type="button" data-base-${prefix}-del="${i}" class="px-0.5 hover:text-red-500" title="제거">✕</button>
      </span>`;
    }).join('');
  }

  function renderBaseOrderSectionHtml(draft, meta, baseConfig) {
    const dt = String(draft.type || '').toLowerCase();
    const isCardLike = dt === 'kanban' || isCardViewType(dt);
    const availSet = new Set(meta.availableProps.map(normBasePropKey));
    const selectedSet = new Set(draft.order.map(normBasePropKey));
    const unselected = meta.availableProps.filter(p => !selectedSet.has(normBasePropKey(p)));

    const selectedHtml = draft.order.length === 0
      ? `<span class="text-[11px] text-gray-400 dark:text-obsidian-muted">${isCardLike ? '선택된 컬럼 없음 — 아래 속성을 클릭해 표시할 속성을 추가하세요.' : '자동 (필터된 파일의 전체 속성 표시) — 아래 속성을 클릭하면 순서가 지정됩니다.'}</span>`
      : renderSortableChips(draft.order, {
        prefix: 'order',
        labelFn: (p) => formatBasePropOptionLabel(p, baseConfig),
        isMissingFn: (p) => !availSet.has(normBasePropKey(p)),
        emptySuffix: '결과 없음'
      });

    const availHtml = unselected.length === 0
      ? `<span class="text-[11px] text-gray-400 dark:text-obsidian-muted">필터된 파일의 모든 속성이 선택되었습니다.</span>`
      : unselected.map(p =>
        `<button type="button" data-base-order-add="${escapeHtml(p)}" class="px-2 py-0.5 rounded-full text-[11px] bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border hover:border-violet-500 hover:text-violet-600 dark:hover:text-violet-300 transition">+ ${escapeHtml(formatBasePropOptionLabel(p, baseConfig))}</button>`
      ).join('');

    return `<div class="p-2 rounded-lg bg-gray-50/90 dark:bg-obsidian-bg/60 border border-gray-200 dark:border-obsidian-border space-y-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-[11px] font-semibold text-gray-700 dark:text-gray-200">컬럼 순서</span>
        ${draft.order.length > 0 ? `<button type="button" data-base-order-reset class="text-[10px] text-gray-500 hover:text-violet-600 dark:hover:text-violet-300 underline">자동으로 초기화</button>` : ''}
      </div>
      <div class="flex flex-wrap gap-1.5">${selectedHtml}</div>
      <div class="pt-1.5 border-t border-gray-200/80 dark:border-obsidian-border/70 space-y-1">
        <div class="text-[10px] text-gray-500 dark:text-obsidian-muted">필터된 파일의 속성 (클릭해서 추가)</div>
        <div class="flex flex-wrap gap-1.5">${availHtml}</div>
      </div>
    </div>`;
  }

  function renderBaseGroupPropSectionHtml(draft, meta, baseConfig) {
    const normSel = normBasePropKey(draft.groupProp);
    const isSelected = (p) => Boolean(normSel) && normBasePropKey(p) === normSel;
    const existsInPool = !normSel || meta.availableProps.some(isSelected);
    const renderOpt = (p) => `<option value="${escapeHtml(p)}" ${isSelected(p) ? 'selected' : ''}>${escapeHtml(formatBasePropOptionLabel(p, baseConfig))}</option>`;
    return `<label class="space-y-1 block">
      <span class="text-[10px] text-gray-500 dark:text-obsidian-muted">그룹 기준 속성 (groupBy)</span>
      <select data-base-gui-group-prop class="w-full px-2 py-1 rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
        <option value="" ${!normSel ? 'selected' : ''}>사용 안 함</option>
        ${!existsInPool ? `<option value="${escapeHtml(draft.groupProp)}" selected>${escapeHtml(formatBasePropOptionLabel(draft.groupProp, baseConfig))} (현재 결과 없음)</option>` : ''}
        ${meta.fmProps.length > 0 ? `<optgroup label="필터된 파일 속성">${meta.fmProps.map(renderOpt).join('')}</optgroup>` : ''}
        <optgroup label="기본 속성">${meta.builtInProps.map(renderOpt).join('')}</optgroup>
        ${meta.formulaProps.length > 0 ? `<optgroup label="수식 속성">${meta.formulaProps.map(renderOpt).join('')}</optgroup>` : ''}
      </select>
    </label>`;
  }

  function renderBaseGroupOrderSectionHtml(draft, meta, baseConfig) {
    if (!draft.groupProp) {
      return `<div class="p-2 rounded-lg bg-gray-50/90 dark:bg-obsidian-bg/60 border border-gray-200 dark:border-obsidian-border space-y-1">
        <span class="text-[11px] font-semibold text-gray-700 dark:text-gray-200">칸반/그룹 지정 순서</span>
        <div class="text-[11px] text-gray-400 dark:text-obsidian-muted">먼저 '그룹 기준 속성'을 선택하면 필터된 파일들이 가진 속성 값이 여기에 표시됩니다.</div>
      </div>`;
    }
    const availSet = new Set(meta.groupValues.map(normBaseGroupKey));
    const selectedSet = new Set(draft.groupOrder.map(normBaseGroupKey));
    const unselected = meta.groupValues.filter(v => !selectedSet.has(normBaseGroupKey(v)));

    const selectedHtml = draft.groupOrder.length === 0
      ? `<span class="text-[11px] text-gray-400 dark:text-obsidian-muted">자동 (그룹 정렬 방향 기준) — 아래 값을 클릭하거나 전체 값을 불러와 순서를 정하세요.</span>`
      : renderSortableChips(draft.groupOrder, {
        prefix: 'gorder',
        labelFn: (v) => v,
        isMissingFn: (v) => !availSet.has(normBaseGroupKey(v)),
        emptySuffix: '0건'
      });

    const availHtml = meta.groupValues.length === 0
      ? `<span class="text-[11px] text-gray-400 dark:text-obsidian-muted">현재 필터된 파일에서 이 속성의 값이 발견되지 않았습니다.</span>`
      : unselected.length === 0
        ? `<span class="text-[11px] text-gray-400 dark:text-obsidian-muted">필터된 파일의 모든 값이 순서에 포함되었습니다.</span>`
        : unselected.map(v =>
          `<button type="button" data-base-gorder-add="${escapeHtml(v)}" class="px-2 py-0.5 rounded-full text-[11px] bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border hover:border-violet-500 hover:text-violet-600 dark:hover:text-violet-300 transition">+ ${escapeHtml(v)}</button>`
        ).join('');

    return `<div class="p-2 rounded-lg bg-gray-50/90 dark:bg-obsidian-bg/60 border border-gray-200 dark:border-obsidian-border space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[11px] font-semibold text-gray-700 dark:text-gray-200">칸반/그룹 지정 순서 (${escapeHtml(getBasePropLabel(draft.groupProp, baseConfig))})</span>
        <div class="flex items-center gap-2">
          ${unselected.length > 0 ? `<button type="button" data-base-gorder-add-all class="text-[10px] text-violet-600 dark:text-violet-400 hover:underline">전체 값 불러오기</button>` : ''}
          ${draft.groupOrder.length > 0 ? `<button type="button" data-base-gorder-reset class="text-[10px] text-gray-500 hover:text-violet-600 dark:hover:text-violet-300 underline">순서 초기화</button>` : ''}
        </div>
      </div>
      <div class="flex flex-wrap gap-1.5">${selectedHtml}</div>
      <div class="pt-1.5 border-t border-gray-200/80 dark:border-obsidian-border/70 space-y-1">
        <div class="text-[10px] text-gray-500 dark:text-obsidian-muted">필터된 파일의 "${escapeHtml(getBasePropLabel(draft.groupProp, baseConfig))}" 값 (클릭해서 추가)</div>
        <div class="flex flex-wrap gap-1.5">${availHtml}</div>
      </div>
    </div>`;
  }

  function renderBaseLayoutSectionHtml(draft, meta, baseConfig) {
    const dt = String(draft.type || 'table').toLowerCase();
    const isKanban = dt === 'kanban';
    const isCards = isCardViewType(dt);
    if (!isKanban && !isCards) return '';

    const normImg = normBasePropKey(draft.image);
    const isImgSelected = (p) => Boolean(normImg) && normBasePropKey(p) === normImg;
    const imgExistsInPool = !normImg || meta.fmProps.some(isImgSelected) || meta.formulaProps.some(isImgSelected);
    const renderOpt = (p) => `<option value="${escapeHtml(p)}" ${isImgSelected(p) ? 'selected' : ''}>${escapeHtml(formatBasePropOptionLabel(p, baseConfig))}</option>`;

    const sizeKey = isKanban ? 'columnWidth' : 'cardSize';
    const sizeLabel = isKanban ? '칸반 컬럼 너비 (columnWidth)' : '카드 최소 크기 (cardSize)';
    const sizeMin = isKanban ? 120 : 80;
    const sizeMax = 600;
    const sizeVal = Math.max(sizeMin, Math.min(sizeMax, Number(draft[sizeKey]) || (isKanban ? 260 : 200)));

    const hasImgProp = Boolean(String(draft.image || '').trim());
    const ratioDisplayVal = draft.imageAspectRatio !== '' && Number(draft.imageAspectRatio) > 0
      ? Number(draft.imageAspectRatio)
      : 1;
    const sliderRatioVal = Math.max(0.25, Math.min(2.5, ratioDisplayVal));
    const hasFixedHeight = draft.imageHeight !== '' && Number(draft.imageHeight) > 0;
    const sliderHeightVal = hasFixedHeight ? Math.max(40, Math.min(600, Number(draft.imageHeight))) : 180;
    const presets = [
      { label: '16:9', val: '0.5625' },
      { label: '4:3', val: '0.75' },
      { label: '1:1', val: '1' },
      { label: '3:4', val: '1.33' },
      { label: '2:3', val: '1.5' }
    ];

    return `<div class="p-2 rounded-lg bg-gray-50/90 dark:bg-obsidian-bg/60 border border-gray-200 dark:border-obsidian-border space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-1.5">
        <span class="text-[11px] font-semibold text-gray-700 dark:text-gray-200">크기 및 이미지 설정</span>
        <span class="text-[10px] text-gray-400 dark:text-obsidian-muted">조절 시 미리보기 즉시 반영 · 적용 시 JSON 저장</span>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div class="space-y-1">
          <div class="flex items-center justify-between text-[10px] text-gray-500 dark:text-obsidian-muted">
            <span>${sizeLabel}</span>
            <span class="tabular-nums">${sizeMin}~${sizeMax}px</span>
          </div>
          <div class="flex items-center gap-2">
            <input type="range" data-base-gui-size-range data-size-key="${sizeKey}" min="${sizeMin}" max="${sizeMax}" step="10" value="${sizeVal}" class="flex-1 min-w-0 accent-violet-600 cursor-pointer" />
            <input type="number" data-base-gui-size-num data-size-key="${sizeKey}" min="${sizeMin}" max="${sizeMax}" step="10" value="${sizeVal}" class="w-20 sm:w-16 px-1.5 py-0.5 text-[11px] text-right tabular-nums rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />
          </div>
        </div>

        <label class="space-y-1 block">
          <span class="text-[10px] text-gray-500 dark:text-obsidian-muted">이미지 속성 (image)</span>
          <select data-base-gui-image class="w-full px-2 py-1 rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
            <option value="" ${!normImg ? 'selected' : ''}>사용 안 함</option>
            ${!imgExistsInPool ? `<option value="${escapeHtml(draft.image)}" selected>${escapeHtml(formatBasePropOptionLabel(draft.image, baseConfig))} (현재 결과 없음)</option>` : ''}
            ${meta.fmProps.length > 0 ? `<optgroup label="필터된 파일 속성">${meta.fmProps.map(renderOpt).join('')}</optgroup>` : ''}
            ${meta.formulaProps.length > 0 ? `<optgroup label="수식 속성">${meta.formulaProps.map(renderOpt).join('')}</optgroup>` : ''}
          </select>
        </label>
      </div>

      ${hasImgProp ? `
        <div class="pt-2 border-t border-gray-200/80 dark:border-obsidian-border/70 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div class="space-y-1">
            <div class="flex items-center justify-between text-[10px] text-gray-500 dark:text-obsidian-muted">
              <span>이미지 비율 (세로÷가로)</span>
              <span data-base-gui-ratio-label class="tabular-nums">${hasFixedHeight ? '고정 높이 사용 중' : ratioDisplayVal}</span>
            </div>
            <div class="flex items-center gap-2">
              <input type="range" data-base-gui-ratio-range min="0.25" max="2.5" step="0.05" value="${sliderRatioVal}" class="flex-1 min-w-0 accent-violet-600 cursor-pointer" />
              <input type="number" data-base-gui-ratio-num min="0.1" max="5" step="0.05" value="${escapeHtml(draft.imageAspectRatio)}" placeholder="1" class="w-20 sm:w-16 px-1.5 py-0.5 text-[11px] text-right tabular-nums rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />
            </div>
            <div class="flex flex-wrap gap-1">
              ${presets.map(p => `<button type="button" data-base-gui-ratio-preset="${p.val}" class="px-1.5 py-0.5 text-[10px] rounded border border-gray-300 dark:border-obsidian-border hover:border-violet-500 hover:text-violet-600 dark:hover:text-violet-300 transition">${p.label}</button>`).join('')}
            </div>
          </div>

          <div class="space-y-1">
            <div class="flex items-center justify-between text-[10px] text-gray-500 dark:text-obsidian-muted">
              <span>이미지 고정 높이 (선택, px)</span>
              <button type="button" data-base-gui-img-h-reset class="${hasFixedHeight ? '' : 'hidden '}text-[10px] text-violet-600 dark:text-violet-400 hover:underline">비율로 복귀</button>
              <span data-base-gui-img-h-hint class="${hasFixedHeight ? 'hidden' : ''}">비우면 비율 적용</span>
            </div>
            <div class="flex items-center gap-2">
              <input type="range" data-base-gui-img-h-range min="40" max="800" step="10" value="${sliderHeightVal}" class="flex-1 min-w-0 accent-violet-600 cursor-pointer" />
              <input type="number" data-base-gui-img-h-num min="40" max="800" step="10" value="${escapeHtml(draft.imageHeight)}" placeholder="자동" class="w-20 sm:w-16 px-1.5 py-0.5 text-[11px] text-right tabular-nums rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />
            </div>
          </div>

          <label class="space-y-1 block">
            <span class="text-[10px] text-gray-500 dark:text-obsidian-muted">이미지 맞춤 (imageFit)</span>
            <select data-base-gui-image-fit class="w-full px-2 py-1 rounded-md bg-white dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
              <option value="cover" ${draft.imageFit === 'cover' ? 'selected' : ''}>채우기 자르기 (cover)</option>
              <option value="contain" ${draft.imageFit === 'contain' ? 'selected' : ''}>전체 보이기 (contain)</option>
              <option value="fill" ${draft.imageFit === 'fill' ? 'selected' : ''}>늘려서 채우기 (fill)</option>
              <option value="scale-down" ${draft.imageFit === 'scale-down' ? 'selected' : ''}>축소 맞춤 (scale-down)</option>
              <option value="none" ${draft.imageFit === 'none' ? 'selected' : ''}>원본 크기 (none)</option>
            </select>
          </label>
        </div>
      ` : ''}
    </div>`;
  }

  function applyLiveBaseLayoutStyles(draft) {
    const host = els.markdownPreview.querySelector('#basePreviewTableHost');
    if (!host || !draft) return;
    const dt = String(draft.type || 'table').toLowerCase();
    if (dt === 'kanban') {
      const colW = clampPositiveInt(draft.columnWidth, 120, 600, 260);
      host.querySelectorAll('[data-base-kanban-col-box]').forEach(el => {
        el.style.width = `min(${colW}px, 84vw)`;
      });
    } else if (isCardViewType(dt)) {
      const cardSize = clampPositiveInt(draft.cardSize, 80, 600, 200);
      host.querySelectorAll('[data-base-cards-grid]').forEach(el => {
        el.style.gridTemplateColumns = `repeat(auto-fill, minmax(min(${cardSize}px, 100%), 1fr))`;
      });
    }
    const fixedH = clampPositiveInt(draft.imageHeight, 40, 800, null);
    const ratio = Number(draft.imageAspectRatio);
    const cssRatio = (draft.imageAspectRatio !== '' && Number.isFinite(ratio) && ratio > 0) ? `1 / ${ratio}` : '1 / 1';
    host.querySelectorAll('[data-base-img-box]').forEach(el => {
      if (fixedH !== null) {
        el.style.aspectRatio = '';
        el.style.height = `${fixedH}px`;
      } else {
        el.style.height = '';
        el.style.aspectRatio = cssRatio;
      }
    });
    const nextFit = BASE_IMAGE_FIT_CLASSES[normalizeImageFit(draft.imageFit)];
    host.querySelectorAll('img.base-kanban-img, img.base-card-img').forEach(img => {
      img.classList.remove(...BASE_IMAGE_FIT_CLASS_LIST);
      img.classList.add(nextFit);
    });
  }

  function renderBaseSettingsPanelHtml(baseConfig, draft, basePath) {
    const meta = collectFilteredBaseMeta(baseConfig, basePath, draft);
    const dt = String(draft.type || 'table').toLowerCase();
    return `
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
        <label class="space-y-1">
          <span class="text-[10px] text-gray-500 dark:text-obsidian-muted">뷰 이름</span>
          <input type="text" data-base-gui-name value="${escapeHtml(draft.name)}" class="w-full px-2 py-1 rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />
        </label>
        <label class="space-y-1">
          <span class="text-[10px] text-gray-500 dark:text-obsidian-muted">뷰 타입</span>
          <select data-base-gui-type class="w-full px-2 py-1 rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
            <option value="table" ${dt === 'table' ? 'selected' : ''}>테이블 (table)</option>
            <option value="cards" ${isCardViewType(dt) ? 'selected' : ''}>카드 (cards)</option>
            <option value="kanban" ${dt === 'kanban' ? 'selected' : ''}>칸반 (kanban)</option>
          </select>
        </label>
        <label class="space-y-1">
          <span class="text-[10px] text-gray-500 dark:text-obsidian-muted">표시 제한 (limit)</span>
          <input type="number" min="1" data-base-gui-limit value="${escapeHtml(draft.limit ?? '')}" placeholder="제한 없음" class="w-full px-2 py-1 rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />
        </label>
      </div>

      <div data-base-gui-layout-section>${renderBaseLayoutSectionHtml(draft, meta, baseConfig)}</div>

      <div class="space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-[11px] font-bold text-gray-700 dark:text-gray-200">필터 설정 (Filters)</span>
          <span data-base-gui-match-count class="px-2 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300 text-[10px] font-medium">필터 결과: ${meta.matchedCount}개 노트${meta.uncachedCount > 0 ? ` (미캐싱 ${meta.uncachedCount}개 제외)` : ''}</span>
        </div>
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-2">
          ${renderBaseFilterEditorHtml('global', '공통 필터 (모든 뷰에 적용)', draft.globalFilter, meta, draft.qf.global, baseConfig)}
          ${renderBaseFilterEditorHtml('view', '이 뷰 필터 (현재 뷰만 적용)', draft.viewFilter, meta, draft.qf.view, baseConfig)}
        </div>
      </div>

      <div data-base-gui-order-section>${renderBaseOrderSectionHtml(draft, meta, baseConfig)}</div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div data-base-gui-group-section>${renderBaseGroupPropSectionHtml(draft, meta, baseConfig)}</div>
        <label class="space-y-1">
          <span class="text-[10px] text-gray-500 dark:text-obsidian-muted">그룹 정렬</span>
          <select data-base-gui-group-dir class="w-full px-2 py-1 rounded-md bg-gray-50 dark:bg-obsidian-bg border border-gray-300 dark:border-obsidian-border focus:outline-none focus:border-violet-500">
            <option value="ASC" ${draft.groupDir === 'ASC' ? 'selected' : ''}>오름차순 (ASC)</option>
            <option value="DESC" ${draft.groupDir === 'DESC' ? 'selected' : ''}>내림차순 (DESC)</option>
          </select>
        </label>
      </div>

      <div data-base-gui-group-order-section>${renderBaseGroupOrderSectionHtml(draft, meta, baseConfig)}</div>

      <div class="flex justify-end gap-1.5 pt-1">
        <button type="button" data-base-gui-cancel class="px-2.5 py-1 text-xs rounded-md hover:bg-gray-200 dark:hover:bg-white/10 transition">취소</button>
        <button type="button" data-base-gui-apply class="px-3 py-1 text-xs font-medium rounded-md bg-violet-600 hover:bg-violet-700 text-white transition">적용</button>
      </div>
    `;
  }

  function syncBaseGuiBasicInputs(draft) {
    if (!draft) return;
    const root = els.markdownPreview;
    for (const [sel, key] of [
      ['name', 'name'], ['type', 'type'], ['limit', 'limit'],
      ['image', 'image'], ['image-fit', 'imageFit'],
      ['ratio-num', 'imageAspectRatio'], ['img-h-num', 'imageHeight']
    ]) {
      const el = root.querySelector(`[data-base-gui-${sel}]`);
      if (el) draft[key] = el.value;
    }
    const dirEl = root.querySelector('[data-base-gui-group-dir]');
    if (dirEl) draft.groupDir = dirEl.value === 'DESC' ? 'DESC' : 'ASC';
    const sizeEl = root.querySelector('[data-base-gui-size-num]');
    if (sizeEl) draft[sizeEl.dataset.sizeKey] = sizeEl.value;
  }

  function refreshBaseSettingsPanel(basePath) {
    const panel = els.markdownPreview.querySelector('[data-base-settings-panel]');
    if (!panel) return;
    const viewState = getBaseViewState(basePath);
    if (!viewState.guiDraft) return;
    const { data: baseConfig } = parseBaseConfig(els.markdownEditor.value);
    panel.innerHTML = renderBaseSettingsPanelHtml(baseConfig, viewState.guiDraft, basePath);
  }

  function refreshBaseSettingsDerived(basePath) {
    const panel = els.markdownPreview.querySelector('[data-base-settings-panel]');
    if (!panel) return;
    const viewState = getBaseViewState(basePath);
    if (!viewState.guiDraft) return;
    const { data: baseConfig } = parseBaseConfig(els.markdownEditor.value);
    const meta = collectFilteredBaseMeta(baseConfig, basePath, viewState.guiDraft);
    const countEl = panel.querySelector('[data-base-gui-match-count]');
    if (countEl) {
      countEl.textContent = `필터 결과: ${meta.matchedCount}개 노트${meta.uncachedCount > 0 ? ` (미캐싱 ${meta.uncachedCount}개 제외)` : ''}`;
    }
    const setSec = (sel, html) => { const el = panel.querySelector(sel); if (el) el.innerHTML = html; };
    setSec('[data-base-gui-layout-section]', renderBaseLayoutSectionHtml(viewState.guiDraft, meta, baseConfig));
    setSec('[data-base-gui-order-section]', renderBaseOrderSectionHtml(viewState.guiDraft, meta, baseConfig));
    setSec('[data-base-gui-group-section]', renderBaseGroupPropSectionHtml(viewState.guiDraft, meta, baseConfig));
    setSec('[data-base-gui-group-order-section]', renderBaseGroupOrderSectionHtml(viewState.guiDraft, meta, baseConfig));
  }

  function renderBasePreview(raw, basePath, options = {}) {
    renderFrontmatter(null);
    els.backlinksContainer.classList.remove('hidden');
    if (els.previewInner) {
      els.previewInner.classList.remove('max-w-3xl', 'xl:max-w-4xl');
      els.previewInner.classList.add('max-w-6xl', '2xl:max-w-7xl');
    }
    const viewState = getBaseViewState(basePath);
    const readOnly = isReadOnlyMobile();
    if (readOnly) {
      viewState.showSettings = false;
      viewState.showYaml = false;
      viewState.guiDraft = null;
    }
    const { data: baseConfig, error } = parseBaseConfig(raw);
    const views = getNormalizedBaseViews(baseConfig);
    if (viewState.viewIndex >= views.length) viewState.viewIndex = 0;
    const activeView = views[viewState.viewIndex];
    if (viewState.showSettings && !viewState.guiDraft) {
      viewState.guiDraft = createBaseGuiDraft(baseConfig, activeView);
    }

    const hasFilter = Boolean(baseConfig?.filters || baseConfig?.filter || activeView.filters);
    const viewType = String(activeView.type).toLowerCase();
    const isKanban = viewType === 'kanban';
    const isCards = isCardViewType(viewType);
    const chips = [];
    if (isKanban) chips.push('칸반 뷰');
    else if (isCards) chips.push('카드 뷰');
    if (hasFilter) chips.push('필터 적용');
    if (activeView.groupBy) chips.push(`그룹: ${getBasePropLabel(activeView.groupBy.property, baseConfig)} (${activeView.groupOrder.length > 0 ? '지정 순서' : activeView.groupBy.direction})`);
    if (activeView.sort.length > 0) chips.push(`정렬: ${activeView.sort.map(s => `${getBasePropLabel(s.property, baseConfig)} ${s.direction}`).join(', ')}`);
    if (activeView.limit) chips.push(`제한: ${activeView.limit}건`);

    const tabsHtml = views.length > 1
      ? `<div class="flex flex-wrap items-center gap-1">${views.map((v, i) => `
          <button type="button" data-base-view-idx="${i}" class="px-2.5 py-1 text-xs font-medium rounded-lg border transition ${i === viewState.viewIndex
          ? 'bg-violet-600 text-white border-violet-600'
          : 'bg-gray-100 dark:bg-obsidian-bg text-gray-600 dark:text-gray-300 border-gray-200 dark:border-obsidian-border hover:border-violet-400'
        }">${escapeHtml(v.name)}</button>`).join('')}</div>`
      : `<span class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-600 dark:text-violet-400"><span class="shrink-0">${getTabIcon(basePath)}</span><span>${escapeHtml(activeView.name)}</span></span>`;

    const errHtml = error
      ? `<div class="mb-3 p-2.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300">⚠️ ${escapeHtml(error)}</div>`
      : '';

    els.markdownPreview.innerHTML = `
      <div class="mb-3 p-2 sm:p-3 rounded-xl bg-white dark:bg-obsidian-surface border border-gray-200 dark:border-obsidian-border space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">${tabsHtml}</div>
          <div class="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
            ${!viewState.showYaml ? `<input type="text" data-base-filter-input value="${escapeHtml(viewState.filterText)}" placeholder="결과 내 검색..." class="flex-1 min-w-[140px] sm:flex-none sm:w-44 px-2.5 py-1 text-[13px] sm:text-xs rounded-lg bg-gray-100 dark:bg-obsidian-bg border border-gray-200 dark:border-obsidian-border focus:outline-none focus:border-violet-500" />` : ''}
            ${!readOnly && viewState.showYaml ? `<button type="button" data-base-format-json class="shrink-0 whitespace-nowrap px-2.5 py-1 text-xs font-medium rounded-lg border border-gray-300 dark:border-obsidian-border hover:bg-gray-100 dark:hover:bg-white/10 transition">JSON 정리</button>` : ''}
            ${!readOnly ? `<button type="button" data-base-toggle-settings class="shrink-0 whitespace-nowrap px-2.5 py-1 text-xs font-medium rounded-lg border ${viewState.showSettings ? 'border-violet-500 text-violet-600 dark:text-violet-300' : 'border-gray-300 dark:border-obsidian-border'} hover:bg-gray-100 dark:hover:bg-white/10 transition">뷰 설정</button>` : ''}
            ${!readOnly ? `<button type="button" data-base-toggle-yaml class="shrink-0 whitespace-nowrap px-2.5 py-1 text-xs font-medium rounded-lg border border-gray-300 dark:border-obsidian-border hover:bg-gray-100 dark:hover:bg-white/10 transition">${viewState.showYaml ? (isKanban ? '칸반 보기' : isCards ? '카드 보기' : '테이블 보기') : 'JSON 보기'}</button>` : ''}
          </div>
        </div>
        ${!readOnly && chips.length > 0 ? `<div class="flex flex-wrap gap-1">${chips.map(c => `<span class="px-2 py-0.5 rounded-full bg-violet-100/80 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300 text-[10px]">${escapeHtml(c)}</span>`).join('')}</div>` : ''}
        ${!readOnly && viewState.showSettings ? `
          <div data-base-settings-panel class="pt-2.5 mt-1 border-t border-gray-200 dark:border-obsidian-border space-y-3 text-xs">
            ${renderBaseSettingsPanelHtml(baseConfig, viewState.guiDraft, basePath)}
          </div>
        ` : ''}
      </div>
      ${errHtml}
      ${viewState.showYaml
        ? `<pre><code>${escapeHtml(raw)}</code></pre>`
        : `<div id="basePreviewTableHost">${buildBaseTableHtml(baseConfig, getEffectiveBaseView(activeView, viewState), viewState, basePath)}</div>`
      }
    `;
    if (!viewState.showYaml) {
      hydrateBaseImages(els.markdownPreview.querySelector('#basePreviewTableHost'));
    }
    if (!options.skipBacklinks) renderBacklinks();
  }

  function stageBaseTextUpdate(path, nextRaw, syncEditor = true) {
    if (isReadOnlyMobile()) return;
    const prevContent = state.pendingChanges[path]?.content ?? state.originalContent;
    runWithDirtyCheck(path, () => {
      stageTextMutation(path, nextRaw, state.activeSha, state.originalContent);
      if (prevContent !== nextRaw && isMdFile(path)) {
        invalidateBacklinksCache();
        invalidateVaultPropCache();
      }
      if (syncEditor) els.markdownEditor.value = nextRaw;
    });
  }

  function applyBaseGuiSettings(basePath) {
    if (isReadOnlyMobile()) return;
    const { data, error } = parseBaseConfig(els.markdownEditor.value);
    if (error) {
      showToast(`저장 전 JSON 오류를 먼저 수정해 주세요: ${error}`, 'error');
      return;
    }
    const viewState = getBaseViewState(basePath);
    const draft = viewState.guiDraft;
    if (!draft) return;
    syncBaseGuiBasicInputs(draft);
    if (!Array.isArray(data.views) || data.views.length === 0) {
      data.views = [{ type: 'table', name: '기본 뷰' }];
    }
    const idx = Math.min(viewState.viewIndex, data.views.length - 1);
    const target = (data.views[idx] && typeof data.views[idx] === 'object') ? data.views[idx] : {};
    data.views[idx] = target;

    const globalFilters = serializeBaseFilterState(draft.globalFilter);
    delete data.filter;
    if (globalFilters) data.filters = globalFilters;
    else delete data.filters;

    const viewFilters = serializeBaseFilterState(draft.viewFilter);
    delete target.filter;
    if (viewFilters) target.filters = viewFilters;
    else delete target.filters;

    const nameVal = String(draft.name || '').trim();
    const typeVal = draft.type || 'table';
    const dt = String(typeVal).toLowerCase();
    const groupProp = String(draft.groupProp || '').trim();
    const groupDir = draft.groupDir === 'DESC' ? 'DESC' : 'ASC';
    const limitRaw = String(draft.limit ?? '').trim();

    target.name = nameVal || target.name || `뷰 ${idx + 1}`;
    target.type = typeVal;
    delete target.columns;
    delete target.group_by;
    delete target.groupby;

    const orderList = draft.order.map(s => String(s).trim()).filter(Boolean);
    if (orderList.length > 0) target.order = orderList;
    else if (dt === 'kanban' || isCardViewType(dt)) target.order = [];
    else delete target.order;

    if (groupProp) target.groupBy = { property: groupProp, direction: groupDir };
    else delete target.groupBy;

    const groupOrderList = draft.groupOrder.map(s => String(s).trim()).filter(Boolean);
    if (groupOrderList.length > 0) target.groupOrder = groupOrderList;
    else delete target.groupOrder;

    const limitNum = Number(limitRaw);
    if (limitRaw !== '' && Number.isInteger(limitNum) && limitNum > 0) target.limit = limitNum;
    else delete target.limit;

    const setClamped = (key, raw, min, max) => {
      const val = clampPositiveInt(raw, min, max, null);
      if (val !== null) target[key] = val;
      else delete target[key];
    };
    if (dt === 'kanban') {
      setClamped('columnWidth', draft.columnWidth, 120, 600);
    } else if (isCardViewType(dt)) {
      setClamped('cardSize', draft.cardSize, 80, 600);
    }
    if (dt === 'kanban' || isCardViewType(dt)) {
      const imgProp = String(draft.image || '').trim();
      if (imgProp) {
        target.image = imgProp;
        target.imageFit = normalizeImageFit(draft.imageFit);
        const ratioRaw = String(draft.imageAspectRatio ?? '').trim();
        const ratioNum = Number(ratioRaw);
        if (ratioRaw !== '' && Number.isFinite(ratioNum) && ratioNum > 0) {
          target.imageAspectRatio = ratioNum;
        } else {
          delete target.imageAspectRatio;
        }
        setClamped('imageHeight', draft.imageHeight, 40, 800);
      } else {
        delete target.image;
        delete target.imageFit;
        delete target.imageAspectRatio;
        delete target.imageHeight;
      }
    }

    data.schemaVersion = data.schemaVersion || 1;
    stageBaseTextUpdate(basePath, JSON.stringify(data, null, 2) + '\n');
    viewState.showSettings = false;
    viewState.guiDraft = null;
    renderPreview();
    showToast('뷰 설정이 JSON에 반영되었습니다. 저장 시 커밋됩니다.', 'success');
  }

  function preserveExtraBlankLines(md) {
    const lines = String(md || '').split(/\r?\n/);
    const out = [];
    let fence = null;
    let blankCount = 0;

    for (const line of lines) {
      const fs = updateFenceState(line, fence);
      if (fs.matched) {
        if (!fence && fs.fence) blankCount = 0;
        fence = fs.fence;
        out.push(line);
        continue;
      }
      if (fence) {
        out.push(line);
        continue;
      }

      if (/^[ \t]*$/.test(line)) {
        blankCount++;
        if (blankCount === 1) {
          out.push('');
        } else {
          out.push('<div class="md-blank-line" aria-hidden="true"></div>');
          out.push('');
        }
      } else {
        blankCount = 0;
        out.push(line);
      }
    }
    return out.join('\n');
  }

  const CALLOUT_HEADER_RE = /^\s*\[!([a-zA-Z0-9_-]+)\]([+-]?)(?:[ \t]+((?:(?!<br\s*\/?>)[^\r\n])+?))?(?:<br\s*\/?>\s*|\r?\n|$)/i;

  const CALLOUT_META = {
    note: { color: 'blue', icon: '📝' },
    abstract: { color: 'cyan', icon: '📋' },
    summary: { color: 'cyan', icon: '📋' },
    tldr: { color: 'cyan', icon: '📋' },
    info: { color: 'blue', icon: 'ℹ️' },
    todo: { color: 'blue', icon: '☑️' },
    tip: { color: 'cyan', icon: '💡' },
    hint: { color: 'cyan', icon: '💡' },
    important: { color: 'cyan', icon: '💡' },
    success: { color: 'green', icon: '✅' },
    check: { color: 'green', icon: '✅' },
    done: { color: 'green', icon: '✅' },
    question: { color: 'amber', icon: '❓' },
    help: { color: 'amber', icon: '❓' },
    faq: { color: 'amber', icon: '❓' },
    warning: { color: 'amber', icon: '⚠️' },
    caution: { color: 'amber', icon: '⚠️' },
    attention: { color: 'amber', icon: '⚠️' },
    failure: { color: 'red', icon: '❌' },
    fail: { color: 'red', icon: '❌' },
    missing: { color: 'red', icon: '❌' },
    danger: { color: 'red', icon: '⚡' },
    error: { color: 'red', icon: '⚡' },
    bug: { color: 'red', icon: '🐛' },
    example: { color: 'violet', icon: '📌' },
    quote: { color: 'gray', icon: '💬' },
    cite: { color: 'gray', icon: '💬' }
  };

  function transformCallouts(container) {
    if (!container) return;
    const blocks = [...container.querySelectorAll('blockquote')].reverse();
    for (const bq of blocks) {
      const firstP = bq.firstElementChild;
      if (!firstP || firstP.tagName !== 'P') continue;
      const m = firstP.innerHTML.match(CALLOUT_HEADER_RE);
      if (!m) continue;

      const type = m[1].toLowerCase();
      const fold = m[2]; // '+', '-', ''
      const meta = CALLOUT_META[type] || { color: 'violet', icon: '📌' };
      const defaultTitle = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
      const titleHtml = (m[3] || '').trim() || escapeHtml(defaultTitle);

      const restHtml = firstP.innerHTML.slice(m[0].length).trim();
      if (restHtml) firstP.innerHTML = restHtml;
      else firstP.remove();

      const isFoldable = fold === '+' || fold === '-';
      const el = document.createElement(isFoldable ? 'details' : 'div');
      el.className = 'callout';
      el.dataset.callout = type;
      el.dataset.calloutColor = meta.color;
      if (fold === '+') el.open = true;

      const header = document.createElement(isFoldable ? 'summary' : 'div');
      header.className = 'callout-title';
      header.innerHTML =
        `<span class="callout-icon" aria-hidden="true">${meta.icon}</span>` +
        `<span class="callout-title-inner">${titleHtml}</span>` +
        (isFoldable ? '<span class="callout-fold" aria-hidden="true">›</span>' : '');
      el.appendChild(header);

      if (bq.childNodes.length > 0) {
        const content = document.createElement('div');
        content.className = 'callout-content';
        while (bq.firstChild) content.appendChild(bq.firstChild);
        el.appendChild(content);
      }
      bq.replaceWith(el);
    }
  }

  async function renderPreview(options = {}) {
    const myRenderSeq = ++state.renderSeq;
    if (state.activePath && !isMdFile(state.activePath) && !isBaseFile(state.activePath)) {
      return;
    }
    const raw = els.markdownEditor.value;
    if (state.activePath && isBaseFile(state.activePath)) {
      renderBasePreview(raw, state.activePath, options);
      return;
    }
    if (els.previewInner) {
      els.previewInner.classList.remove('max-w-6xl', '2xl:max-w-7xl');
      els.previewInner.classList.add('max-w-3xl', 'xl:max-w-4xl');
    }
    els.backlinksContainer.classList.remove('hidden');
    const { data, body } = parseFrontmatter(raw);
    renderFrontmatter(data);

    const codePlaceholders = [];
    const stash = (m) => `\u0000CODE${codePlaceholders.push(m) - 1}\u0000`;
    let processed = body
      .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`/g, stash);

    // 1) 임베드 ![[...]] -> .base.json(읽기 전용 뷰), 비이미지 첨부(링크), 이미지(플레이스홀더) 치환
    const pendingAssets = [];
    const pendingBaseEmbeds = [];
    processed = processed.replace(/!\[\[([^\]]+)\]\]/g, (_, target) => {
      const cleanName = target.split('|')[0].trim();
      const { notePart, subpath } = splitWikiTarget(cleanName);
      const resolved = resolveNotePath(notePart);
      if (resolved && isBaseFile(resolved)) {
        const id = `embed-base-${pendingBaseEmbeds.length}`;
        pendingBaseEmbeds.push({ id, path: resolved, subpath, raw: cleanName });
        return `<div id="${id}" data-base-embed="1" class="my-3 px-3 py-2 rounded-lg border border-gray-200 dark:border-obsidian-border bg-white/60 dark:bg-obsidian-surface/60 text-xs text-gray-500 dark:text-obsidian-muted flex items-center gap-1.5"><span class="shrink-0">${getTabIcon(resolved)}</span><span>${escapeHtml(cleanName)} 불러오는 중...</span></div>`;
      }
      const assetExt = getFileExt(resolved || cleanName);
      if (assetExt && !['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico'].includes(assetExt)) {
        if (resolved) {
          return `<a class="wikilink" data-wikilink-path="${escapeHtml(resolved)}">📎 ${escapeHtml(cleanName)}</a>`;
        }
        return `<span class="inline-block px-2 py-1 text-xs rounded-md bg-gray-200 dark:bg-obsidian-surface text-gray-500">📎 첨부파일을 찾을 수 없음: ${escapeHtml(cleanName)}</span>`;
      }
      const id = `asset-img-${pendingAssets.length}`;
      pendingAssets.push({ id, name: cleanName });
      return `<img id="${id}" alt="${escapeHtml(cleanName)}" class="opacity-60" />`;
    });

    // 2) 위키링크 [[문서명]] / [[문서명|표시텍스트]]
    processed = processed.replace(/\[\[([^\]]+)\]\]/g, (_, inner) => buildWikilinkHtml(inner));
    processed = processed.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codePlaceholders[Number(i)]);

    // 3) 마크다운 -> HTML 변환
    let html = '';
    if (window.marked && typeof window.marked.parse === 'function') {
      html = window.marked.parse(preserveExtraBlankLines(processed), { breaks: true, gfm: true });
    } else {
      html = simpleMarkdownFallback(processed);
    }
    els.markdownPreview.innerHTML = window.DOMPurify ? window.DOMPurify.sanitize(html) : html;
    transformCallouts(els.markdownPreview);

    // 마크다운 표를 가로 스크롤 래퍼로 감싸기 (모바일·1024px 분할 뷰 대응)
    els.markdownPreview.querySelectorAll('table:not(.base-view-table)').forEach((tbl) => {
      if (tbl.parentElement?.classList.contains('md-table-wrap')) return;
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      tbl.parentNode.insertBefore(wrap, tbl);
      wrap.appendChild(tbl);
    });

    renderBacklinks();
    // 4) 볼트 내 이미지 병렬 비동기 로드 (Private 저장소 대응)
    if (pendingAssets.length > 0) {
      await Promise.all(pendingAssets.map(async (item) => {
        const imgEl = els.markdownPreview.querySelector(`#${item.id}`);
        if (!imgEl) return;
        const assetPath = findAssetPath(item.name);
        if (!assetPath) {
          imgEl.replaceWith(createMissingAssetBadge(item.name));
          return;
        }
        try {
          const url = await getAssetBlobUrl(assetPath);
          if (myRenderSeq !== state.renderSeq || !imgEl.isConnected) return;
          if (url) {
            imgEl.src = url;
            imgEl.classList.remove('opacity-60');
          } else {
            imgEl.replaceWith(createMissingAssetBadge(item.name));
          }
        } catch {
          if (myRenderSeq === state.renderSeq && imgEl.isConnected) {
            imgEl.replaceWith(createMissingAssetBadge(item.name));
          }
        }
      }));
    }

    // 5) .base.json 읽기 전용 임베드 비동기 렌더링
    if (pendingBaseEmbeds.length > 0) {
      await Promise.all(pendingBaseEmbeds.map(async (item) => {
        const hostEl = els.markdownPreview.querySelector(`#${item.id}`);
        if (!hostEl) return;
        try {
          const rawBase = await readVaultFileForTemplater(item.path);
          if (myRenderSeq !== state.renderSeq || !hostEl.isConnected) return;
          const { data: baseConfig, error } = parseBaseConfig(rawBase);
          if (error) {
            hostEl.innerHTML = `<span class="text-red-500">⚠️ ${escapeHtml(item.raw)}: ${escapeHtml(error)}</span>`;
            return;
          }
          const views = getNormalizedBaseViews(baseConfig);
          let viewIdx = 0;
          if (item.subpath) {
            const found = findBaseViewIndex(views, item.subpath);
            if (found !== -1) viewIdx = found;
            else if (!item.subpath.startsWith('^')) {
              hostEl.innerHTML = `<span class="text-amber-600 dark:text-amber-400">⚠️ "${escapeHtml(item.subpath)}" 뷰를 찾을 수 없습니다 (${escapeHtml(getBaseDisplayName(item.path))})</span>`;
              return;
            }
          }
          const view = views[viewIdx];
          const embedState = { filterText: '', userSort: null, collapsedGroups: new Set() };
          const subpathAttr = view?.name ? ` data-wikilink-subpath="${escapeHtml(view.name)}"` : '';
          const headerHtml = `<div class="mb-2 flex items-center justify-between gap-2 text-[11px]">
            <a class="wikilink font-semibold inline-flex items-center gap-1.5" data-wikilink-path="${escapeHtml(item.path)}"${subpathAttr}><span class="shrink-0">${getTabIcon(item.path)}</span><span>${escapeHtml(getBaseDisplayName(item.path))}${view?.name ? ` · ${escapeHtml(view.name)}` : ''}</span></a>
          </div>`;
          hostEl.className = 'my-4 p-2.5 sm:p-3 rounded-xl border border-gray-200 dark:border-obsidian-border bg-gray-50/70 dark:bg-obsidian-surface/40';
          hostEl.innerHTML = headerHtml + buildBaseTableHtml(baseConfig, view, embedState, item.path, { readOnly: true, hostPath: state.activePath });
          hydrateBaseImages(hostEl);
        } catch (err) {
          if (myRenderSeq === state.renderSeq && hostEl.isConnected) {
            hostEl.innerHTML = `<span class="text-red-500">⚠️ 임베드 로드 실패 (${escapeHtml(item.raw)}): ${escapeHtml(err.message)}</span>`;
          }
        }
      }));
    }
  }

  function createMissingAssetBadge(name) {
    const span = document.createElement('span');
    span.className = 'inline-block px-2 py-1 text-xs rounded-md bg-gray-200 dark:bg-obsidian-surface text-gray-500';
    span.textContent = `📎 첨부파일을 찾을 수 없음: ${name}`;
    return span;
  }

  // ============================================================
  // 7. 계층형 파일 트리 렌더링 & 검색
  // ============================================================
  function buildTreeStructure(paths) {
    const root = { folders: {}, files: [] };
    for (const path of paths) {
      const parts = path.split('/');
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const folder = parts[i];
        if (!cur.folders[folder]) cur.folders[folder] = { folders: {}, files: [] };
        cur = cur.folders[folder];
      }
      cur.files.push(path);
    }
    return root;
  }

  function renderFileTree() {
    const q = state.searchQuery.trim().toLowerCase();
    const isTagQuery = q.startsWith('#') && q.length > 1;
    const tagKeyword = isTagQuery ? q.slice(1) : '';
    const explorerFiles = getAllFilePaths().sort((a, b) => koCollator.compare(a, b));
    const filtered = explorerFiles.filter(path => {
      if (isHiddenExplorerFile(path)) return false;
      if (!q) return true;
      const rec = getEffectiveNoteRecord(path);
      if (isTagQuery) {
        return isMdFile(path) && Boolean(rec && rec.tags.some(t => t.includes(tagKeyword)));
      }
      if (path.toLowerCase().includes(q)) return true;
      if (rec) {
        if (rec.tags.some(t => t.includes(q))) return true;
        if (JSON.stringify(rec.frontmatter).toLowerCase().includes(q)) return true;
        if (rec.content.toLowerCase().includes(q)) return true;
      }
      return false;
    });

    if (filtered.length === 0) {
      els.fileTree.innerHTML = `<div class="px-3 py-6 text-center text-xs text-gray-400 dark:text-obsidian-muted">${q ? '조건에 맞는 노트가 없습니다.' : '표시할 노트가 없습니다.'}</div>`;
      updateToggleAllFoldersBtn();
      return;
    }

    const tree = buildTreeStructure(filtered);
    const fragment = document.createDocumentFragment();
    const canDragExplorer = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    function renderNode(node, parentPath, depth) {
      const folderNames = Object.keys(node.folders).sort((a, b) => koCollator.compare(a, b));
      for (const name of folderNames) {
        const fullPath = parentPath ? `${parentPath}/${name}` : name;
        const isOpen = q ? true : state.expandedFolders.has(fullPath);

        const row = document.createElement('button');
        row.dataset.folderPath = fullPath;
        if (canDragExplorer) row.draggable = true;
        row.className = 'w-full flex items-center gap-1.5 py-2 md:py-1.5 pr-2 rounded-lg text-left text-[13px] tabular-nums font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-obsidian-surface transition';
        row.style.paddingLeft = `${depth * 12 + 8}px`;
        row.innerHTML = `
          <span class="text-[10px] w-3 text-center text-gray-400">${isOpen ? '▼' : '▶'}</span>
          <span class="text-amber-500/90">📁</span>
          <span class="truncate">${escapeHtml(name)}</span>
        `;
        fragment.appendChild(row);

        if (isOpen) {
          renderNode(node.folders[name], fullPath, depth + 1);
        }
      }

      for (const filePath of node.files) {
        if (isHiddenExplorerFile(filePath)) continue;
        const isActive = filePath === state.activePath;
        const isBase = isBaseFile(filePath);
        const title = isBase ? getBaseDisplayName(filePath) : getNoteTitleFromPath(filePath);
        const pending = state.pendingChanges[filePath];
        const pendingBadge = pending?.type === 'create'
          ? '<span class="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300" title="업로드/생성 대기 (저장 시 커밋)">추가</span>'
          : pending?.type === 'update'
            ? '<span class="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300" title="수정/덮어쓰기 대기 (저장 시 커밋)">수정</span>'
            : '';
        const btn = document.createElement('div');
        btn.setAttribute('role', 'button');
        btn.tabIndex = 0;
        btn.dataset.filePath = filePath;
        if (canDragExplorer) btn.draggable = true;
        btn.className = `group w-full flex items-center gap-1.5 py-2 md:py-1.5 pr-2 rounded-lg text-left text-[13px] tabular-nums transition ${isActive
          ? 'bg-violet-100 text-violet-800 dark:bg-violet-600/25 dark:text-violet-200 font-semibold'
          : 'text-gray-700 dark:text-obsidian-text hover:bg-gray-100 dark:hover:bg-obsidian-surface'
          }`;
        btn.style.paddingLeft = `${depth * 12 + 20}px`;
        btn.innerHTML = `
          <span class="opacity-80 shrink-0">${getTabIcon(filePath)}</span>
          <span class="truncate flex-1 min-w-0">${escapeHtml(title)}</span>
          ${pendingBadge}
          ${!isHtmlFile(filePath) ? `<span role="button" tabindex="0" data-file-new-tab="${escapeHtml(filePath)}" title="새 탭에서 열기" aria-label="${escapeHtml(title)} 새 탭에서 열기" class="shrink-0 w-6 h-6 md:w-5 md:h-5 flex items-center justify-center rounded-md text-gray-400 hover:text-violet-600 dark:hover:text-violet-300 hover:bg-gray-200/80 dark:hover:bg-white/10 text-sm leading-none transition [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100">＋</span>` : ''}
        `;
        fragment.appendChild(btn);
      }
    }

    renderNode(tree, '', 0);
    els.fileTree.innerHTML = '';
    els.fileTree.appendChild(fragment);
    updateToggleAllFoldersBtn();
  }

  function updateToggleAllFoldersBtn() {
    if (!els.btnToggleAllFolders) return;
    const knownFolders = getAllKnownFolders();
    const hasExpanded = knownFolders.some(f => state.expandedFolders.has(f));
    const label = hasExpanded ? '모두 접기' : '모두 펼치기';
    els.btnToggleAllFolders.title = label;
    els.btnToggleAllFolders.setAttribute('aria-label', label);
    els.btnToggleAllFolders.innerHTML = svgIcon(hasExpanded ? SVG_PATHS.collapseAll : SVG_PATHS.expandAll);
  }

  function updateActiveFileTreeHighlight(prevPath = null) {
    if (!els.fileTree.children.length) return renderFileTree();
    const ACTIVE_CLS = ['bg-violet-100', 'text-violet-800', 'dark:bg-violet-600/25', 'dark:text-violet-200', 'font-semibold'];
    const INACTIVE_CLS = ['text-gray-700', 'dark:text-obsidian-text', 'hover:bg-gray-100', 'dark:hover:bg-obsidian-surface'];
    const olds = prevPath
      ? [els.fileTree.querySelector(`[data-file-path="${cssEscape(prevPath)}"]`)].filter(Boolean)
      : els.fileTree.querySelectorAll('[data-file-path].font-semibold');
    olds.forEach(el => { el.classList.remove(...ACTIVE_CLS); el.classList.add(...INACTIVE_CLS); });
    const next = state.activePath && els.fileTree.querySelector(`[data-file-path="${cssEscape(state.activePath)}"]`);
    if (next) { next.classList.remove(...INACTIVE_CLS); next.classList.add(...ACTIVE_CLS); }
  }

  function getFolderFromPath(path) {
    const idx = path.lastIndexOf('/');
    return idx === -1 ? '' : path.slice(0, idx);
  }

  // ============================================================
  // 8. 노트 열기, 저장, 생성, 삭제 & 뷰 모드 전환
  // ============================================================
  function updateDirtyState() {
    const count = Object.keys(state.pendingChanges).length;
    const hasChanges = count > 0;
    state.isDirty = hasChanges;
    const isActiveDirty = Boolean(state.activePath && state.pendingChanges[state.activePath]);
    els.dirtyDot.classList.toggle('hidden', !isActiveDirty);
    els.btnSave.disabled = !hasChanges;
    const labelEl = els.btnSave.querySelector('span');
    if (labelEl) labelEl.textContent = hasChanges ? `저장 (${count})` : '저장';
    renderTabBar();
  }

  function applyMobileReadOnlyState() {
    const readOnly = isReadOnlyMobile();
    els.markdownEditor.readOnly = readOnly;
    if (els.btnOpenPropDrawer) {
      els.btnOpenPropDrawer.title = readOnly ? '클릭하여 속성 보기' : '클릭하여 속성 패널에서 편집';
      els.btnOpenPropDrawer.textContent = readOnly ? '보기 ›' : '편집 ›';
    }
    if (readOnly) {
      closeContextMenu();
      closeExplorerModal();
      state.viewMode = 'preview';
      resetInlineEditState();
      if (state.activePath && isBaseFile(state.activePath)) {
        const vs = getBaseViewState(state.activePath);
        vs.showSettings = false;
        vs.showYaml = false;
        vs.guiDraft = null;
      }
    }
    applyViewMode();
  }

  function applyViewMode() {
    if (isReadOnlyMobile() && state.viewMode !== 'preview') {
      state.viewMode = 'preview';
    }
    if (els.btnFileMenu) els.btnFileMenu.disabled = !state.activePath;
    const isSplit = state.viewMode === 'split';
    const isEdit = state.viewMode === 'edit';
    if (els.btnSplitView) {
      const splitTitle = isSplit ? '보기 모드로 전환' : '분할 모드로 전환';
      els.btnSplitView.innerHTML = svgIcon(SVG_PATHS.split);
      els.btnSplitView.title = splitTitle;
      els.btnSplitView.setAttribute('aria-label', splitTitle);
      els.btnSplitView.setAttribute('aria-pressed', String(isSplit));
    }
    if (els.btnToggleViewMode) {
      const isToggleActive = !isSplit;
      const title = state.viewMode === 'preview' ? '편집 모드로 전환' : '보기 모드로 전환';
      els.btnToggleViewMode.innerHTML = svgIcon(isEdit ? SVG_PATHS.pencil : SVG_PATHS.eye);
      els.btnToggleViewMode.setAttribute('aria-pressed', String(isToggleActive));
      els.btnToggleViewMode.title = title;
      els.btnToggleViewMode.setAttribute('aria-label', title);
    }

    if (!state.activePath) {
      const isConnected = state.mode === 'github';
      els.emptyStateTitle.textContent = isConnected
        ? ''
        : 'QooVault에 오신 것을 환영합니다';
      els.emptyStateTitle.classList.toggle('hidden', isConnected);
      els.emptyStateDesc.textContent = isConnected
        ? (isReadOnlyMobile()
          ? '좌측 메뉴에서 열람할 노트를 선택하세요.'
          : '좌측 탐색기에서 노트를 선택하거나 새 노트를 작성해 보세요.')
        : '로컬 파일 없이 GitHub 저장소와 직접 연동하여 PC와 모바일 어디서나 마크다운 노트를 관리하세요.';
      setModalOpen(els.emptyStateGuestActions, !isConnected);
      setModalOpen(els.emptyStateConnectedActions, isConnected);
      els.emptyState.classList.remove('hidden');
      els.editorPane.classList.add('hidden');
      els.previewPane.classList.add('hidden');
      return;
    }
    els.emptyState.classList.add('hidden');

    if (state.viewMode === 'edit') {
      els.editorPane.classList.remove('hidden');
      els.previewPane.classList.add('hidden');
      if (isMdFile(state.activePath)) refreshActiveFrontmatter();
      else renderFrontmatter(null);
    } else if (state.viewMode === 'preview') {
      els.editorPane.classList.add('hidden');
      els.previewPane.classList.remove('hidden');
      renderPreview();
    } else {
      els.editorPane.classList.remove('hidden');
      els.previewPane.classList.remove('hidden');
      renderPreview();
    }
  }

  function getSwGhConfig() {
    const [owner, repo] = String(state.config.repo || '').split('/');
    if (!owner || !repo || !state.config.token) return null;
    return { owner, repo, branch: state.config.branch || 'main', token: state.config.token };
  }

  async function syncServiceWorkerConfig() {
    let cachedSwReg = null;
    let lastSwConfigKey = '';
    let htmlPreviewSeq = 0;

    function getSwConfigKey(cfg) {
      return `${cfg.owner}/${cfg.repo}@${cfg.branch}#${cfg.token}`;
    }

    async function syncServiceWorkerConfig({ checkUpdate = true } = {}) {
      if (!('serviceWorker' in navigator)) return null;
      const cfg = getSwGhConfig();
      if (!cfg) return null;
      const reg = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
      await navigator.serviceWorker.ready;
      const cfgKey = getSwConfigKey(cfg);

      // 빠른 경로: 이미 활성화된 SW가 페이지를 제어 중이면 네트워크 재검증 없이 즉시 반환
      if (!checkUpdate && cachedSwReg?.active && navigator.serviceWorker.controller) {
        if (cfgKey !== lastSwConfigKey) {
          navigator.serviceWorker.controller.postMessage({ type: 'SET_GH_CONFIG', config: cfg });
          lastSwConfigKey = cfgKey;
        }
        return cachedSwReg;
      }

      let reg = cachedSwReg;
      if (!reg || checkUpdate) {
        reg = await navigator.serviceWorker.register('./sw.js', {
          updateViaCache: checkUpdate ? 'none' : 'imports',
        });
      }
      if (!reg.active) {
        reg = await navigator.serviceWorker.ready;
      }
      cachedSwReg = reg;
      const sw = reg.active || reg.waiting || reg.installing;
      sw?.postMessage({ type: 'SET_GH_CONFIG', config: cfg });
      if (sw && (checkUpdate || cfgKey !== lastSwConfigKey)) {
        sw.postMessage({ type: 'SET_GH_CONFIG', config: cfg });
        lastSwConfigKey = cfgKey;
      }
      return reg;
    }

    function setHtmlPreviewLoading(loading) {
      if (els.htmlPreviewLoading) {
        els.htmlPreviewLoading.classList.toggle('hidden', !loading);
      }
    }

    function closeHtmlPreview() {
      htmlPreviewSeq++;
      setHtmlPreviewLoading(false);
      setModalOpen(els.htmlPreviewModal, false);
      if (els.htmlPreviewFrame) els.htmlPreviewFrame.src = 'about:blank';
      if (els.htmlPreviewFrame) {
        delete els.htmlPreviewFrame.dataset.previewActive;
        els.htmlPreviewFrame.src = 'about:blank';
      }
    }

    function isMobileOrPwa() {
      const isStandalonePwa = window.matchMedia('(display-mode: standalone)').matches;
      return isReadOnlyMobile() || isStandalonePwa;
    }

    async function renderPdfWithPdfJs(url, container, fileName, expectedOpenSeq) {
      if (!window.pdfjsLib) {
        throw new Error('PDF.js 라이브러리를 불러오지 못했습니다.');
      }

      container.innerHTML = `
      <div class="rounded-xl border border-gray-200 dark:border-obsidian-border bg-white dark:bg-obsidian-surface overflow-hidden">
        <div class="px-3 py-2 border-b border-gray-200 dark:border-obsidian-border flex items-center justify-between gap-2 text-xs">
          <span data-pdf-status class="text-gray-500 dark:text-obsidian-muted truncate">PDF 불러오는 중...</span>
          <a href="${escapeHtml(url)}" download="${escapeHtml(fileName)}"
            class="shrink-0 px-2.5 py-1 rounded-md border border-gray-300 dark:border-obsidian-border hover:bg-gray-100 dark:hover:bg-white/10 transition">다운로드</a>
        </div>
        <div data-pdf-pages class="p-3 sm:p-4 max-h-[72dvh] overflow-y-auto bg-gray-100 dark:bg-obsidian-bg flex flex-col items-center gap-3"></div>
      </div>
    `;

      const statusEl = container.querySelector('[data-pdf-status]');
      const pagesEl = container.querySelector('[data-pdf-pages]');

      const pdf = await window.pdfjsLib.getDocument(url).promise;
      if (expectedOpenSeq !== state.openSeq || !pagesEl.isConnected) return;

      statusEl.textContent = `${fileName} · 총 ${pdf.numPages}페이지`;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetWidth = Math.max(240, pagesEl.clientWidth - 24);

      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
        if (expectedOpenSeq !== state.openSeq || !pagesEl.isConnected) return;
        const page = await pdf.getPage(pageNum);
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = targetWidth / baseViewport.width;
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = 'auto';
        canvas.className = 'max-w-full rounded-lg shadow-sm bg-white';

        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        pagesEl.appendChild(canvas);

        await page.render({ canvasContext: ctx, viewport }).promise;
      }
    }

    async function openHtmlPreview(filePath) {
      if (!('serviceWorker' in navigator)) {
        showToast('이 브라우저는 Service Worker를 지원하지 않습니다.', 'error');
        return;
      }
      if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        showToast('HTML 미리보기는 https:// 환경에서만 동작합니다.', 'warning');
        return;
      }
      if (state.pendingChanges[filePath]) {
        showToast('저장(커밋)되지 않은 HTML 변경사항은 미리보기에 반영되지 않을 수 있습니다.', 'warning');
      }
      const mySeq = ++htmlPreviewSeq;
      const openInNewTab = !isMobileOrPwa();
      const popup = openInNewTab ? window.open('about:blank', '_blank') : null;
      if (!openInNewTab) {
        els.htmlPreviewTitle.textContent = getBaseName(filePath);
        els.htmlPreviewPath.textContent = filePath;
        if (els.btnOpenHtmlExternal) els.btnOpenHtmlExternal.href = '#';
        setHtmlPreviewLoading(true);
        setModalOpen(els.htmlPreviewModal, true);
        closeDrawer();
      }
      try {
        const reg = await syncServiceWorkerConfig();
        const reg = await syncServiceWorkerConfig({ checkUpdate: false });
        if (mySeq !== htmlPreviewSeq) return;
        if (!reg) throw new Error('GitHub 연동 정보가 없습니다.');
        const version = getFileLookup().blobMap.get(filePath)?.sha || Date.now();
        const previewUrl = `${reg.scope}__preview__/${encodeGitHubPath(filePath)}?v=${encodeURIComponent(version)}`;
        if (openInNewTab) {
          if (popup) {
            popup.opener = null;
            popup.location.href = previewUrl;
            closeDrawer();
            return;
          }
          showToast('팝업이 차단되어 모달로 엽니다.', 'warning');
          els.htmlPreviewTitle.textContent = getBaseName(filePath);
          els.htmlPreviewPath.textContent = filePath;
          setHtmlPreviewLoading(true);
          setModalOpen(els.htmlPreviewModal, true);
          closeDrawer();
        }
        els.htmlPreviewTitle.textContent = getBaseName(filePath);
        els.htmlPreviewPath.textContent = filePath;
        if (els.btnOpenHtmlExternal) els.btnOpenHtmlExternal.href = previewUrl;
        els.htmlPreviewFrame.dataset.previewActive = 'true';
        els.htmlPreviewFrame.src = previewUrl;
        setModalOpen(els.htmlPreviewModal, true);
        closeDrawer();
      } catch (err) {
        if (mySeq !== htmlPreviewSeq) return;
        popup?.close();
        closeHtmlPreview();
        showToast(`HTML 열기 실패: ${err.message}`, 'error');
      }
    }

    function renderFileDownloadCard(path, url, message, { iconPath = path, isError = false } = {}) {
      const name = escapeHtml(getBaseName(path));
      return `<div class="p-8 text-center rounded-xl border border-gray-200 dark:border-obsidian-border bg-white dark:bg-obsidian-surface space-y-3">
      <div class="flex justify-center text-gray-400 dark:text-obsidian-muted">${getTabIcon(iconPath).replace('w-3.5 h-3.5', 'w-10 h-10')}</div>
      <div class="text-sm font-semibold">${name}</div>
      <p class="text-xs ${isError ? 'text-red-500' : 'text-gray-500 dark:text-obsidian-muted'}">${escapeHtml(message)}</p>
      <a href="${escapeHtml(url)}" download="${name}" class="inline-block px-4 py-2 text-xs font-medium rounded-lg bg-violet-600 hover:bg-violet-700 text-white transition">다운로드</a>
    </div>`;
    }

    async function openNote(path, forceRemote = false, options = {}) {
      if (isHtmlFile(path)) {
        openHtmlPreview(path);
        return;
      }
      if (!forceRemote && !options.fromHistory && !options.fromTabSwitch && !options.restore) {
        const existingTab = findTabByPath(path);
        if (existingTab && !options.subpath) {
          return activateTab(existingTab.id);
        }
      }
      if (!options.fromTabSwitch) {
        syncActiveTabState();
      }
      clearTimeout(previewTimer);
      const myOpenSeq = ++state.openSeq;
      const prevPath = state.activePath;
      try {
        els.conflictBanner.classList.add('hidden');
        const isMd = isMdFile(path);
        const isBase = isBaseFile(path);
        if (!isMd && !isBase) {
          const url = await getAssetBlobUrl(path);
          if (myOpenSeq !== state.openSeq) return;
          if (!url) throw new Error('파일을 불러올 수 없습니다.');
          const ext = getFileExt(path);
          bindActiveTabForOpen(path, options);
          state.activePath = path;
          state.activeSha = null;
          state.originalContent = '';
          state.viewMode = 'preview';
          els.currentFileTitle.textContent = getBaseName(path);
          els.currentFilePath.textContent = path;
          clearTimeout(fmAddSuggestTimer);
          renderFrontmatter(null);
          els.backlinksContainer.classList.remove('hidden');
          if (ext === 'pdf') {
            if (isMobileOrPwa()) {
              renderPdfWithPdfJs(url, els.markdownPreview, getBaseName(path), myOpenSeq).catch((err) => {
                if (myOpenSeq !== state.openSeq) return;
                els.markdownPreview.innerHTML = renderFileDownloadCard(path, url, `PDF 미리보기 실패: ${err.message}`, { iconPath: '.md', isError: true });
              });
            } else {
              els.markdownPreview.innerHTML = `<iframe src="${escapeHtml(url)}" class="w-full h-[72dvh] min-h-[260px] rounded-xl border border-gray-200 dark:border-obsidian-border bg-white"></iframe>`;
            }
          } else if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) {
            els.markdownPreview.innerHTML = `<div class="flex justify-center"><img src="${escapeHtml(url)}" alt="${escapeHtml(getBaseName(path))}" class="max-w-full max-h-[72dvh] h-auto object-contain rounded-xl shadow-sm" /></div>`;
          } else {
            els.markdownPreview.innerHTML = renderFileDownloadCard(path, url, '브라우저에서 직접 미리보기를 지원하지 않는 형식입니다.');
          }
          if (!options.fromHistory) pushNavHistory({ type: 'note', path }, { replace: Boolean(options.restore) });
          saveLastScreen();
          updateDirtyState();
          applyViewMode();
          requestAnimationFrame(() => {
            els.previewPane.scrollTop = options.fromTabSwitch ? (options.restoreScrollTop || 0) : 0;
          });
          renderBacklinks();
          updateActiveFileTreeHighlight(prevPath);
          closeDrawer();
          return;
        }
        const pending = !forceRemote ? state.pendingChanges[path] : null;
        const blob = getFileLookup().blobMap.get(path);
        const cached = !forceRemote ? state.noteCache[path] : null;
        const cacheValid = cached && Boolean(blob && cached.sha === blob.sha);
        let content, sha;
        if (pending && (pending.type === 'create' || pending.type === 'update')) {
          content = pending.content;
          sha = pending.sha;
        } else if (cacheValid) {
          content = cached.content;
          sha = cached.sha;
          state.originalContents[path] = content;
        } else {
          const res = await readNote(path, forceRemote);
          if (myOpenSeq !== state.openSeq) return;
          content = res.content;
          sha = res.sha;
          state.originalContents[path] = content;
          indexNoteContent(path, content, sha, true); // 메모리 반영은 즉시, IDB 쓰기는 비블로킹
          updateIndexStatusUI();
        }
        state.activePath = path;
        state.activeSha = sha;
        state.originalContent = state.originalContents[path] ?? '';
        bindActiveTabForOpen(path, options);
        resetInlineEditState();
        if (isBase) clearTimeout(fmAddSuggestTimer);
        els.markdownEditor.value = content;
        els.currentFileTitle.textContent = isBase ? getBaseDisplayName(path) : getNoteTitleFromPath(path);
        els.currentFilePath.textContent = path;
        const requestedSubpath = String(options.subpath || '').trim();
        const restoreViewIdx = (options.fromHistory || options.restore) && Number.isInteger(options.viewIndex);
        if (isBase && (restoreViewIdx || requestedSubpath)) {
          const viewState = getBaseViewState(path);
          const views = getNormalizedBaseViews(parseBaseConfig(content).data);
          if (restoreViewIdx) {
            if (options.viewIndex >= 0 && options.viewIndex < views.length) {
              viewState.viewIndex = options.viewIndex;
              viewState.showYaml = false;
            }
          } else {
            const targetIdx = findBaseViewIndex(views, requestedSubpath);
            if (targetIdx !== -1) {
              Object.assign(viewState, { viewIndex: targetIdx, showYaml: false, userSort: null, filterText: '' });
            } else if (!requestedSubpath.startsWith('^')) {
              showToast(`"${requestedSubpath}" 뷰를 찾을 수 없어 현재 뷰를 표시합니다.`, 'warning');
            }
          }
        }
        if (!options.fromHistory) {
          pushNavHistory({
            type: 'note',
            path,
            ...(requestedSubpath ? { subpath: requestedSubpath } : {}),
            ...(isBase ? { viewIndex: getBaseViewState(path).viewIndex } : {})
          }, { replace: Boolean(options.restore) });
        }
        if (options.fromTabSwitch && options.restoreViewMode && !isReadOnlyMobile()) {
          state.viewMode = (window.innerWidth < 1024 && options.restoreViewMode === 'split')
            ? 'preview'
            : options.restoreViewMode;
        }
        saveLastScreen();
        updateDirtyState();
        applyViewMode();
        if (options.fromTabSwitch) {
          const sTop = options.restoreScrollTop || 0;
          const eTop = options.restoreEditorScrollTop || 0;
          requestAnimationFrame(() => {
            els.previewPane.scrollTop = sTop;
            els.markdownEditor.scrollTop = eTop;
          });
        } else {
          els.previewPane.scrollTop = 0;
          els.markdownEditor.scrollTop = 0;
        }
        updateActiveFileTreeHighlight(prevPath);
        closeDrawer();
      } catch (err) {
        if (myOpenSeq !== state.openSeq) return;
        showToast(`노트 열기 실패: ${err.message}`, 'error');
      }
    }

    async function commitChangesAtomically(entries) {
      const { repo, branch } = state.config;
      const encodedBranch = encodeGitHubPath(branch);
      const assertOk = async (res, label) => {
        if (res.ok) return res.json();
        throw new Error(`${label} (${res.status}): ${(await res.text()).slice(0, 100)}`);
      };

      // 1) HEAD 커밋 SHA 조회 (단수: /git/ref/)
      const refData = await assertOk(await githubFetch(`/repos/${repo}/git/ref/heads/${encodedBranch}`, { cache: 'no-store' }), '브랜치 ref 조회 실패');
      const baseCommitSha = refData.object.sha;

      // 2) 기준 커밋의 트리 SHA 조회
      const commitData = await assertOk(await githubFetch(`/repos/${repo}/git/commits/${baseCommitSha}`, { cache: 'no-store' }), '기준 커밋 조회 실패');
      const baseTreeSha = commitData.tree.sha;

      // 3) 사전 충돌 감지 (원격 최신 트리 SHA와 비교)
      const treeData = await assertOk(await githubFetch(`/repos/${repo}/git/trees/${baseTreeSha}?recursive=1`, { cache: 'no-store' }), '원격 트리 조회 실패');
      const treeTruncated = Boolean(treeData.truncated);
      const remoteShaMap = new Map();
      for (const item of (treeData.tree || [])) {
        if (item.type === 'blob') remoteShaMap.set(item.path, item.sha);
      }

      if (!treeTruncated) {
        for (const [path, change] of entries) {
          const remoteSha = remoteShaMap.get(path) || null;
          const isUpdateConflict = change.type === 'update' && change.sha && remoteSha !== change.sha;
          const isCreateConflict = change.type === 'create' && remoteSha !== null;
          if (isUpdateConflict || isCreateConflict) {
            let remoteContent = '';
            let remoteContentFailed = false;
            if (change.isBase64) {
              remoteContent = remoteSha ? '(바이너리 파일은 텍스트 비교를 지원하지 않습니다.)' : '(원격 저장소에서 이 파일이 삭제되었습니다.)';
              remoteContentFailed = true;
            } else if (remoteSha) {
              try {
                const remote = await readNote(path, true);
                remoteContent = remote.content;
              } catch (e) {
                remoteContent = `(원격 최신본을 불러오지 못했습니다: ${e.message})`;
                remoteContentFailed = true;
              }
            } else {
              remoteContent = '(원격 저장소에서 이 파일이 삭제되었습니다.)';
              remoteContentFailed = true;
            }
            return {
              conflict: true,
              path,
              localContent: change.content,
              remoteContent,
              remoteSha,
              deletedRemotely: !remoteSha,
              isBase64: Boolean(change.isBase64),
              remoteContentFailed
            };
          }
        }
      }

      // 4) create/update Blob 병렬 생성 (동시성 5)
      const blobResults = new Map();
      const writeEntries = entries.filter(([, c]) => c.type === 'create' || c.type === 'update');
      await runWithConcurrency(writeEntries, 5, async ([path, change]) => {
        const blobRes = await githubFetch(`/repos/${repo}/git/blobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: change.content,
            encoding: change.isBase64 ? 'base64' : 'utf-8'
          })
        });
        const blobData = await assertOk(blobRes, `Blob 생성 실패 (${path})`);
        blobResults.set(path, blobData.sha);
      });

      // 5) Tree 항목 구성 (delete는 sha: null)
      const treeItems = [];
      let created = 0, updated = 0, deleted = 0;
      for (const [path, change] of entries) {
        if (change.type === 'create' || change.type === 'update') {
          treeItems.push({ path, mode: '100644', type: 'blob', sha: blobResults.get(path) });
          if (change.type === 'create') created++;
          else updated++;
        } else if (change.type === 'delete') {
          if (treeTruncated || remoteShaMap.has(path)) {
            treeItems.push({ path, mode: '100644', type: 'blob', sha: null });
            deleted++;
          }
        }
      }
      if (treeItems.length === 0) {
        return { conflict: false, blobResults };
      }

      // 6) 새 Tree 생성
      const newTreeRes = await githubFetch(`/repos/${repo}/git/trees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base_tree: baseTreeSha, tree: treeItems })
      });
      const newTreeData = await assertOk(newTreeRes, 'Tree 생성 실패');

      // 7) Commit 생성
      let commitMessage;
      if (entries.length === 1) {
        const [onlyPath, onlyChange] = entries[0];
        const verb = onlyChange.type === 'create' ? 'Create' : onlyChange.type === 'delete' ? 'Delete' : 'Update';
        commitMessage = `${verb} ${getBaseName(onlyPath)}`;
      } else {
        const parts = [];
        if (created) parts.push(`+${created}`);
        if (updated) parts.push(`~${updated}`);
        if (deleted) parts.push(`-${deleted}`);
        commitMessage = `Vault update (${parts.join(' ') || `${treeItems.length} files`})`;
      }
      const newCommitRes = await githubFetch(`/repos/${repo}/git/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: commitMessage,
          tree: newTreeData.sha,
          parents: [baseCommitSha]
        })
      });
      const newCommitData = await assertOk(newCommitRes, 'Commit 생성 실패');

      // 8) 브랜치 Ref 원자적 업데이트 (복수: /git/refs/, force: false)
      const updateRefRes = await githubFetch(`/repos/${repo}/git/refs/heads/${encodedBranch}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha: newCommitData.sha, force: false })
      });
      if (updateRefRes.status === 422) {
        throw new Error('커밋 중 원격 브랜치가 변경되었습니다 (fast-forward 불가). 동기화 후 다시 시도해 주세요.');
      }
      await assertOk(updateRefRes, 'Ref 업데이트 실패');

      return { conflict: false, blobResults };
    }

    async function applySavedFile(path, content, newSha, isBase64 = false) {
      const isText = !isBase64 && (isMdFile(path) || isBaseFile(path));
      if (isText) state.originalContents[path] = content;
      const fIdx = state.files.findIndex(f => f.path === path);
      if (fIdx >= 0) state.files[fIdx].sha = newSha;
      else state.files.push({ path, sha: newSha, type: 'blob' });
      if (isText) await indexNoteContent(path, content, newSha, true);
      if (path === state.activePath) {
        state.activeSha = newSha;
        state.originalContent = isText ? content : '';
      }
    }

    async function syncAfterCommit(refreshBase = false) {
      invalidateFileLookup();
      await idbPut('meta', { key: getVaultScope(), blobs: state.files, updatedAt: Date.now() });
      state.conflictInfo = null;
      closeConflictModal();
      els.conflictBanner.classList.add('hidden');
      updateDirtyState();
      renderFileTree();
      renderBacklinks();
      updateIndexStatusUI();
      if (refreshBase && state.activePath && isBaseFile(state.activePath) && (state.viewMode === 'preview' || state.viewMode === 'split')) {
        refreshActiveBaseTable();
      }
    }

    function flushPendingInlineEdits() {
      const activeEl = document.activeElement;
      if (activeEl?.matches?.('input[data-fm-edit-input]')) {
        commitFrontmatterEdit(activeEl);
        return;
      }
      if (activeEl?.matches?.('input[data-base-edit-input]')) {
        commitBaseCellEdit(activeEl);
        return;
      }
      if (state.propPanelOpen && state.frontmatterAdding && els.frontmatterAddBar) {
        const keyInput = els.frontmatterAddBar.querySelector('[data-fm-add-key]');
        if ((keyInput?.value || '').trim()) {
          submitNewFrontmatterProp();
        }
      }
    }

    async function saveCurrentNote() {
      if (isReadOnlyMobile()) return;
      flushPendingInlineEdits();
      const entries = Object.entries(state.pendingChanges)
        .sort((a, b) => (a[1].type === 'delete' ? 1 : 0) - (b[1].type === 'delete' ? 1 : 0));
      if (entries.length === 0) return;
      els.btnSave.disabled = true;
      try {
        let committed = 0;
        const scope = getVaultScope();
        const applyDelete = async (path) => {
          delete state.originalContents[path];
          state.files = state.files.filter(f => f.path !== path);
          delete state.noteCache[path];
          clearBlobCache(path);
          await idbDelete('notes', `${scope}::${path}`);
        };
        const result = await commitChangesAtomically(entries);
        if (result.conflict) {
          const { conflict: _, ...info } = result;
          state.conflictInfo = info;
          els.conflictBanner.classList.remove('hidden');
          openConflictModal();
          showToast(`충돌(409): ${getBaseName(result.path)} — 비교 창에서 해결 방법을 선택하세요.`, 'warning');
          updateDirtyState();
          return;
        }
        for (const [path, change] of entries) {
          if (change.type === 'delete') await applyDelete(path);
          else await applySavedFile(path, change.content, result.blobResults.get(path), change.isBase64);
          delete state.pendingChanges[path];
          committed++;
        }
        await syncAfterCommit(true);
        showToast(`커밋 완료: ${committed}건 반영됨`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
        updateDirtyState();
      }
    }

    function openConflictModal() {
      const info = state.conflictInfo;
      if (!info) return;
      const latestPending = state.pendingChanges[info.path];
      if (latestPending && (latestPending.type === 'create' || latestPending.type === 'update')) {
        info.localContent = latestPending.content;
      }
      els.conflictFilePath.textContent = info.path;
      els.conflictDiffSummary.textContent = '내 수정본과 원격 최신본을 비교하세요. "내 수정본으로 덮어쓰기"는 최신 원격 sha를 기준으로 강제 커밋합니다.';
      const renderPlain = (text) => String(text || '').split(/\r?\n/).map((line, i) =>
        `<div class="flex gap-2 px-1.5 py-0.5 text-gray-700 dark:text-gray-300"><span class="w-7 text-right shrink-0 select-none opacity-50">${i + 1}</span><span class="whitespace-pre-wrap break-all flex-1">${escapeHtml(line)}</span></div>`
      ).join('');
      els.conflictLocalView.innerHTML = renderPlain(info.localContent);
      els.conflictRemoteView.innerHTML = renderPlain(info.remoteContent);
      setModalOpen(els.conflictModal, true);
    }

    function closeConflictModal() {
      setModalOpen(els.conflictModal, false);
    }

    async function resolveConflictUseRemote(targetPath) {
      const info = state.conflictInfo?.path === targetPath ? state.conflictInfo : null;
      try {
        if (info?.isBase64) {
          if (info.remoteSha) {
            const fIdx = state.files.findIndex(f => f.path === targetPath);
            if (fIdx >= 0) state.files[fIdx].sha = info.remoteSha;
            else state.files.push({ path: targetPath, sha: info.remoteSha, type: 'blob' });
            invalidateFileLookup();
            await idbPut('meta', { key: getVaultScope(), blobs: state.files, updatedAt: Date.now() });
          }
          clearBlobCache(targetPath);
          delete state.pendingChanges[targetPath];
          state.conflictInfo = null;
          closeConflictModal();
          els.conflictBanner.classList.add('hidden');
          if (targetPath === state.activePath && info.remoteSha) {
            await openNote(targetPath, false, {
              fromTabSwitch: true,
              fromHistory: true,
              restoreScrollTop: els.previewPane.scrollTop,
              restoreEditorScrollTop: els.markdownEditor.scrollTop
            });
          } else {
            updateDirtyState();
            renderFileTree();
          }
          showToast(
            info.remoteSha ? `원격 최신본으로 교체 완료: ${getBaseName(targetPath)}` : `원격에서 삭제된 파일의 로컬 변경을 취소했습니다: ${getBaseName(targetPath)}`,
            'success'
          );
          return;
        }
        const remote = (info?.remoteSha && !info.remoteContentFailed)
          ? { content: info.remoteContent, sha: info.remoteSha }
          : await readNote(targetPath, true);
        state.originalContents[targetPath] = remote.content;
        const fIdx = state.files.findIndex(f => f.path === targetPath);
        if (fIdx >= 0) state.files[fIdx].sha = remote.sha;
        else state.files.push({ path: targetPath, sha: remote.sha, type: 'blob' });
        invalidateFileLookup();
        await indexNoteContent(targetPath, remote.content, remote.sha, true);
        delete state.pendingChanges[targetPath];
        state.conflictInfo = null;
        closeConflictModal();
        els.conflictBanner.classList.add('hidden');
        const isSameActive = targetPath === state.activePath;
        await openNote(
          targetPath,
          false,
          isSameActive
            ? {
              fromTabSwitch: true,
              fromHistory: true,
              restoreScrollTop: els.previewPane.scrollTop,
              restoreEditorScrollTop: els.markdownEditor.scrollTop
            }
            : {}
        );
        updateIndexStatusUI();
        showToast(`원격 최신본으로 교체 완료: ${getBaseName(targetPath)}`, 'success');
      } catch (err) {
        showToast(`최신본 불러오기 실패: ${err.message}`, 'error');
      }
    }

    async function resolveConflictOverwrite() {
      const info = state.conflictInfo;
      if (!info || (!info.remoteSha && !info.deletedRemotely)) {
        showToast('원격 sha 정보를 찾지 못했습니다. 다시 시도해 주세요.', 'error');
        return;
      }
      els.btnConflictOverwrite.disabled = true;
      try {
        const latestPending = state.pendingChanges[info.path];
        const localContent = (latestPending && (latestPending.type === 'create' || latestPending.type === 'update'))
          ? latestPending.content
          : info.localContent;
        const isBase64 = Boolean(latestPending?.isBase64 ?? info.isBase64);
        const res = await saveNoteToRemote(
          info.path,
          localContent,
          info.remoteSha,
          Boolean(info.deletedRemotely),
          isBase64
        );
        if (res.conflict) {
          const latest = await readNote(info.path, true);
          state.conflictInfo = { ...info, localContent, remoteContent: latest.content, remoteSha: latest.sha, deletedRemotely: false, isBase64 };
          openConflictModal();
          showToast('원격 파일이 다시 변경되었습니다. 최신 비교 내용을 확인해 주세요.', 'warning');
          return;
        }
        await applySavedFile(info.path, localContent, res.sha, isBase64);
        delete state.pendingChanges[info.path];
        await syncAfterCommit(false);
        const rest = Object.keys(state.pendingChanges).length;
        showToast(rest > 0 ? `덮어쓰기 완료 (남은 변경 ${rest}건 — 저장 버튼을 다시 눌러주세요)` : `내 수정본으로 덮어쓰기 완료`, 'success');
      } catch (err) {
        showToast(`덮어쓰기 실패: ${err.message}`, 'error');
      } finally {
        els.btnConflictOverwrite.disabled = false;
      }
    }

    function openCreatedFile(path, content, folder, title = getDisplayTitle(path)) {
      state.pendingChanges[path] = { type: 'create', content, sha: null };
      addFileToIndex(path);
      if (folder) expandAncestors(folder);
      syncActiveTabState();
      bindActiveTabForOpen(path, { newTab: Boolean(getActiveTab()?.path) });
      state.activePath = path;
      state.activeSha = null;
      state.originalContent = '';
      resetInlineEditState();
      closePropDrawer();
      els.markdownEditor.value = content;
      els.currentFileTitle.textContent = title;
      els.currentFilePath.textContent = path;
      pushNavHistory({ type: 'note', path });
      refreshExplorerViews();
    }

    async function createNewNote(folder, rawName, templateBody = null) {
      if (isReadOnlyMobile()) return;
      const cleanName = String(rawName ?? '').trim().replace(/\.md$/i, '').trim() || '무제';
      const cleanFolder = folder.trim().replace(/^\/+|\/+$/g, '');
      const rawTpl = templateBody !== null ? templateBody : BUILTIN_TEMPLATES[0].body;
      let finalName = cleanName;
      let finalFolder = cleanFolder;
      let template = applyTemplateVars(rawTpl, { title: cleanName, folder: cleanFolder });
      if (/<%[\s\S]*?%>/.test(template)) {
        try {
          const tpRes = await runTemplaterTemplate(template, { title: cleanName, folder: cleanFolder });
          if (tpRes.cancelled) {
            showToast('템플릿 실행이 취소되었습니다.', 'info');
            return;
          }
          template = tpRes.content;
          finalName = (tpRes.title || cleanName).trim().replace(/\.md$/i, '');
          finalFolder = (tpRes.folder || '').trim().replace(/^\/+|\/+$/g, '');
        } catch (err) {
          showToast(`템플릿 스크립트 오류: ${err.message}`, 'error');
          return;
        }
      }
      const path = finalFolder ? `${finalFolder}/${finalName}.md` : `${finalName}.md`;
      if (getAllFilePaths().includes(path)) {
        showToast('이미 같은 이름의 노트가 존재합니다.', 'warning');
        return;
      }
      openCreatedFile(path, template, finalFolder, finalName);
      showToast(`새 노트 임시 생성: 저장 버튼을 눌러 커밋하세요`, 'info');
    }

    function getAvailableTemplates() {
      const vaultTemplates = [];
      const targetFolder = normKey(normalizeTargetFolder(state.settings.templateFolder || '').value);
      for (const path of state.mdFiles) {
        const folder = normKey(getFolderFromPath(path));
        const isMatched = targetFolder
          ? (folder === targetFolder || folder.startsWith(`${targetFolder}/`))
          : (folder.includes('template') || folder.includes('템플릿'));
        if (!isMatched) continue;
        const rec = getEffectiveNoteRecord(path);
        if (rec) {
          vaultTemplates.push({
            id: `vault:${path}`,
            name: getNoteTitleFromPath(path),
            body: rec.content
          });
        }
      }
      return [
        ...BUILTIN_TEMPLATES,
        ...vaultTemplates
      ];
    }

    // ============================================================
    // 8-2. 탐색기 파일/폴더 조작 및 우클릭 컨텍스트 메뉴
    // ============================================================
    function getAllFilePaths() {
      return [...state.mdFiles, ...state.baseFiles, ...state.otherFiles];
    }

    const addSorted = (arr, path) => {
      if (!arr.includes(path)) { arr.push(path); arr.sort((a, b) => koCollator.compare(a, b)); }
    };

    function addFileToIndex(path) {
      if (isMdFile(path)) addSorted(state.mdFiles, path);
      else if (isBaseFile(path)) addSorted(state.baseFiles, path);
      else {
        addSorted(state.otherFiles, path);
        state.assetMap[normKey(getBaseName(path))] = path;
        state.assetMap[normKey(path)] = path;
      }
      updateIndexStatusUI();
      invalidateFileLookup();
    }

    function removeFileFromIndex(path) {
      if (isMdFile(path)) state.mdFiles = state.mdFiles.filter(p => p !== path);
      else if (isBaseFile(path)) state.baseFiles = state.baseFiles.filter(p => p !== path);
      else {
        state.otherFiles = state.otherFiles.filter(p => p !== path);
        delete state.assetMap[normKey(path)];
        const baseKey = normKey(getBaseName(path));
        if (state.assetMap[baseKey] === path) {
          const alt = state.otherFiles.find(p => normKey(getBaseName(p)) === baseKey);
          if (alt) state.assetMap[baseKey] = alt;
          else delete state.assetMap[baseKey];
        }
      }
      updateIndexStatusUI();
      invalidateFileLookup();
    }

    function getAllKnownFolders() {
      const set = new Set();
      for (const p of getAllFilePaths()) {
        const parts = p.split('/');
        let cur = '';
        for (let i = 0; i < parts.length - 1; i++) {
          cur = cur ? `${cur}/${parts[i]}` : parts[i];
          set.add(cur);
        }
      }
      return [...set].sort(koCollator.compare);
    }

    function getFilesUnderFolder(folderPath) {
      const prefix = `${folderPath}/`;
      return getAllFilePaths().filter(p => p.startsWith(prefix));
    }

    function expandAncestors(folderPath) {
      const parts = String(folderPath || '').split('/').filter(Boolean);
      let cur = '';
      for (const part of parts) {
        cur = cur ? `${cur}/${part}` : part;
        state.expandedFolders.add(cur);
      }
    }

    function validateSingleName(rawName) {
      const s = String(rawName || '').trim();
      if (!s || s === '.' || s === '..' || /[\\/\0]/.test(s)) return null;
      return s;
    }

    function normalizeTargetFolder(raw) {
      const cleaned = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
      if (!cleaned) return { ok: true, value: '' };
      const segs = cleaned.split('/');
      if (segs.some(seg => !seg || seg === '.' || seg === '..')) return { ok: false, value: '' };
      return { ok: true, value: segs.join('/') };
    }

    function getUniquePath(desiredPath) {
      const existing = new Set(getAllFilePaths());
      const folder = getFolderFromPath(desiredPath);
      const baseName = getBaseName(desiredPath);
      const isBase = isBaseFile(desiredPath);
      const lastDot = isBase ? -1 : baseName.lastIndexOf('.');
      const stem = isBase ? baseName.replace(/\.base\.json$/i, '') : (lastDot > 0 ? baseName.slice(0, lastDot) : baseName);
      const ext = isBase ? '.base.json' : (lastDot > 0 ? baseName.slice(lastDot) : '');
      let idx = 1;
      while (true) {
        const suffix = idx === 1 ? ' - 복사본' : ` - 복사본 ${idx}`;
        const candidate = folder ? `${folder}/${stem}${suffix}${ext}` : `${stem}${suffix}${ext}`;
        if (!existing.has(candidate)) return candidate;
        idx++;
      }
    }

    function getUniqueFolderPath(folderPath) {
      const folders = new Set(getAllKnownFolders());
      const files = new Set(getAllFilePaths());
      let idx = 1;
      while (true) {
        const suffix = idx === 1 ? ' - 복사본' : ` - 복사본 ${idx}`;
        const candidate = `${folderPath}${suffix}`;
        if (!folders.has(candidate) && !files.has(candidate)) return candidate;
        idx++;
      }
    }

    async function copyTextToClipboard(text, label = '복사 완료') {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        showToast(`${label}: ${text}`, 'success');
      } catch {
        showToast('클립보드 복사에 실패했습니다.', 'error');
      }
    }

    async function getFilePayload(path) {
      const pending = state.pendingChanges[path];
      const blob = getFileLookup().blobMap.get(path);
      if (pending && (pending.type === 'create' || pending.type === 'update')) {
        return { content: pending.content, sha: pending.sha ?? blob?.sha ?? null, isBase64: Boolean(pending.isBase64) };
      }
      const isText = isMdFile(path) || isBaseFile(path) || getBaseName(path) === '.gitkeep';
      if (isText) {
        const cached = state.noteCache[path];
        const cacheValid = cached && Boolean(blob && cached.sha === blob.sha);
        if (cacheValid) {
          if (!Object.prototype.hasOwnProperty.call(state.originalContents, path)) {
            state.originalContents[path] = cached.content;
          }
          return { content: cached.content, sha: cached.sha, isBase64: false };
        }
        const res = await readNote(path);
        if (!Object.prototype.hasOwnProperty.call(state.originalContents, path)) {
          state.originalContents[path] = res.content;
        }
        if (getBaseName(path) !== '.gitkeep') {
          await indexNoteContent(path, res.content, res.sha, true);
        }
        return { content: res.content, sha: res.sha, isBase64: false };
      }
      return await readRepoFile(path, { bypassCache: true, rawBase64: true });
    }

    function refreshExplorerViews() {
      updateDirtyState();
      renderFileTree();
      updateIndexStatusUI();
      applyViewMode();
      if (!state.activePath || state.viewMode === 'edit' || (!isMdFile(state.activePath) && !isBaseFile(state.activePath))) {
        renderBacklinks();
      }
    }

    function stageFileDelete(path, knownSha = null) {
      const pending = state.pendingChanges[path];
      if (pending?.type === 'create') {
        delete state.pendingChanges[path];
      } else {
        const sha = pending?.sha ?? knownSha ?? getFileLookup().blobMap.get(path)?.sha ?? null;
        state.pendingChanges[path] = { type: 'delete', sha };
      }
      evictFileCacheAndHistory(path);
      state.tabs = state.tabs.filter(t => t.path !== path);
      if (state.activePath === path) {
        if (state.tabs.length === 0) {
          openNewEmptyTab({ replaceHistory: true });
          return;
        }
        state.activeTabId = null;
        syncNavPointersFromTab(null);
        clearActiveEditorState();
      }
    }

    function rewriteWikilinksInText(raw, renameMap, oldAllFiles, newAllFiles) {
      const text = String(raw || '');
      if (!text.includes('[[')) return { content: text, count: 0 };
      const eol = /\r\n/.test(text) ? '\r\n' : '\n';
      const lines = text.split(/\r?\n/);

      let fmEndLine = -1;
      if (lines[0] === '---') {
        for (let i = 1; i < lines.length; i++) {
          if (lines[i] === '---') { fmEndLine = i; break; }
        }
      }

      let replacedCount = 0;
      const replaceMatch = (full, bang, inner) => {
        const pipeIdx = inner.indexOf('|');
        const rawLeft = pipeIdx === -1 ? inner : inner.slice(0, pipeIdx);
        const rawRight = pipeIdx === -1 ? '' : inner.slice(pipeIdx + 1);
        const leadMatch = rawLeft.match(/^(\s*)/);
        const tailMatch = rawLeft.match(/(\s*\\*\s*)$/);
        const lead = leadMatch ? leadMatch[1] : '';
        let tail = tailMatch ? tailMatch[1] : '';
        if (lead.length + tail.length > rawLeft.length) tail = '';
        const target = rawLeft.slice(lead.length, rawLeft.length - tail.length);

        const hashIdx = target.indexOf('#');
        const rawNote = hashIdx === -1 ? target : target.slice(0, hashIdx);
        const hashRest = hashIdx === -1 ? '' : target.slice(hashIdx);
        const notePart = rawNote.trimEnd();
        const noteTrail = rawNote.slice(notePart.length);
        if (!notePart) return full; // [[#헤딩]] 같은 현재 문서 내 링크 유지

        const resolvedOld = resolveNotePath(notePart, oldAllFiles);
        if (!resolvedOld || !renameMap.has(resolvedOld)) return full;

        const newPath = renameMap.get(resolvedOld);
        const hasDotSlash = /^\.\//.test(notePart);
        const bodyWithoutDot = hasDotSlash ? notePart.slice(2) : notePart;
        const hadFolder = bodyWithoutDot.includes('/');
        const hasMdExt = /\.md$/i.test(bodyWithoutDot);
        const isMd = isMdFile(newPath);
        const sameBaseName = getBaseName(resolvedOld).normalize('NFC') === getBaseName(newPath).normalize('NFC');
        const newBaseLower = normKey(getBaseName(newPath));
        const hasDuplicateName = newAllFiles.some(p =>
          p !== newPath && normKey(getBaseName(p)) === newBaseLower
        );

        // 파일명이 같고 폴더 미지정 단축 링크이며 동명 충돌도 없으면 기존 링크 유지
        if (!hadFolder && sameBaseName && !hasDuplicateName) return full;

        let newBody;
        if (hadFolder || hasDuplicateName) {
          newBody = (hasMdExt && isMd) ? newPath : (isMd ? newPath.replace(/\.md$/i, '') : newPath);
        } else {
          newBody = (hasMdExt && isMd) ? getBaseName(newPath) : (isMd ? getNoteTitleFromPath(newPath) : getBaseName(newPath));
        }
        const newNoteRef = `${hasDotSlash ? './' : ''}${newBody}`;
        if (newNoteRef === notePart) return full;

        replacedCount++;
        const rebuiltLeft = `${lead}${newNoteRef}${noteTrail}${hashRest}${tail}`;
        return pipeIdx === -1
          ? `${bang}[[${rebuiltLeft}]]`
          : `${bang}[[${rebuiltLeft}|${rawRight}]]`;
      };

      const replaceInLine = (line) => {
        if (!line.includes('[[')) return line;
        let out = '';
        let i = 0;
        while (i < line.length) {
          if (line[i] === '`') {
            let tickLen = 1;
            while (line[i + tickLen] === '`') tickLen++;
            const fence = '`'.repeat(tickLen);
            const closeIdx = line.indexOf(fence, i + tickLen);
            if (closeIdx !== -1) {
              out += line.slice(i, closeIdx + tickLen);
              i = closeIdx + tickLen;
            } else {
              out += fence;
              i += tickLen;
            }
            continue;
          }
          const nextTick = line.indexOf('`', i);
          const chunk = nextTick === -1 ? line.slice(i) : line.slice(i, nextTick);
          out += chunk.replace(/(!?)\[\[([^\]]+)\]\]/g, replaceMatch);
          i = nextTick === -1 ? line.length : nextTick;
        }
        return out;
      };

      let fence = null;
      const outLines = lines.map((line, idx) => {
        if (idx <= fmEndLine) {
          if (idx === 0 || idx === fmEndLine || line.trimStart().startsWith('#')) return line;
          return replaceInLine(line);
        }
        const fs = updateFenceState(line, fence);
        if (fs.matched) {
          fence = fs.fence;
          return line;
        }
        if (fence) return line;
        return replaceInLine(line);
      });

      return {
        content: replacedCount > 0 ? outLines.join(eol) : text,
        count: replacedCount
      };
    }

    function updateFenceState(line, fence) {
      const m = line.match(/^\s*(`{3,}|~{3,})/);
      if (!m) return { matched: false, fence };
      const marker = m[1];
      const rest = line.slice(m[0].length);
      if (!fence) return { matched: true, fence: { ch: marker[0], len: marker.length } };
      if (marker[0] === fence.ch && marker.length >= fence.len && /^\s*$/.test(rest)) {
        return { matched: true, fence: null };
      }
      return { matched: true, fence };
    }

    function updateWikilinksForMoves(renameMap, oldAllFiles, newAllFiles) {
      if (!renameMap || renameMap.size === 0) return { updatedFiles: 0, totalLinks: 0, uncachedCount: 0 };
      let updatedFiles = 0;
      let totalLinks = 0;
      let uncachedCount = 0;
      const { blobMap } = getFileLookup();

      for (const path of state.mdFiles) {
        const pending = state.pendingChanges[path];
        if (pending?.type === 'delete') continue;

        let raw = null;
        let sha = null;
        let orig;
        if (pending && (pending.type === 'create' || pending.type === 'update')) {
          raw = pending.content;
          sha = pending.sha ?? blobMap.get(path)?.sha ?? null;
          orig = state.originalContents[path];
        } else if (path === state.activePath) {
          raw = els.markdownEditor.value;
          sha = state.activeSha;
          orig = state.originalContent;
          if (!Object.prototype.hasOwnProperty.call(state.originalContents, path)) {
            state.originalContents[path] = raw;
          }
        } else {
          const cached = state.noteCache[path];
          const blob = blobMap.get(path);
          const cacheValid = cached && Boolean(blob && cached.sha === blob.sha);
          if (!cacheValid) {
            uncachedCount++;
            continue;
          }
          raw = cached.content;
          sha = cached.sha;
          if (!Object.prototype.hasOwnProperty.call(state.originalContents, path)) {
            state.originalContents[path] = cached.content;
          }
          orig = state.originalContents[path];
        }

        if (!raw || !raw.includes('[[')) continue;
        const { content: nextContent, count } = rewriteWikilinksInText(raw, renameMap, oldAllFiles, newAllFiles);
        if (count === 0 || nextContent === raw) continue;

        stageTextMutation(path, nextContent, sha, orig);

        if (path === state.activePath) {
          els.markdownEditor.value = nextContent;
        }
        updatedFiles++;
        totalLinks += count;
      }
      if (updatedFiles > 0) {
        invalidateBacklinksCache();
        invalidateVaultPropCache();
      }
      return { updatedFiles, totalLinks, uncachedCount };
    }

    function formatLinkUpdateToast(result) {
      const parts = [];
      if (result.totalLinks > 0) parts.push(`링크 ${result.totalLinks}건(${result.updatedFiles}개 노트) 치환`);
      if (result.uncachedCount > 0) parts.push(`미캐싱 ${result.uncachedCount}개 제외`);
      return parts.length ? ` · ${parts.join(', ')}` : '';
    }

    function stageFileCreate(path, payload) {
      state.pendingChanges[path] = {
        type: 'create',
        content: payload.content,
        sha: null,
        ...(payload.isBase64 ? { isBase64: true } : {})
      };
    }

    function stageFileMove(oldPath, newPath, payload) {
      const oldPending = state.pendingChanges[oldPath];
      if (oldPending?.type === 'create') {
        delete state.pendingChanges[oldPath];
      } else {
        state.pendingChanges[oldPath] = { type: 'delete', sha: oldPending?.sha ?? payload.sha };
      }

      const newPending = state.pendingChanges[newPath];
      if (newPending?.type === 'delete') {
        if (!payload.isBase64 && state.originalContents[newPath] !== undefined && payload.content === state.originalContents[newPath]) {
          delete state.pendingChanges[newPath];
        } else {
          state.pendingChanges[newPath] = {
            type: 'update',
            content: payload.content,
            sha: newPending.sha,
            ...(payload.isBase64 ? { isBase64: true } : {})
          };
        }
      } else {
        stageFileCreate(newPath, payload);
      }

      removeFileFromIndex(oldPath);
      addFileToIndex(newPath);
      delete state.noteCache[oldPath];
      delete state.noteCache[newPath];
      clearBlobCache(oldPath);
      clearBlobCache(newPath);
      if (state.baseViewState[oldPath]) {
        state.baseViewState[newPath] = state.baseViewState[oldPath];
        delete state.baseViewState[oldPath];
      }
      for (const tab of state.tabs) {
        if (tab.path === oldPath) tab.path = newPath;
        for (const h of tab.history) {
          if (h.type === 'note' && h.path === oldPath) h.path = newPath;
        }
      }
      if (state.activePath === oldPath) {
        state.activePath = newPath;
        const np = state.pendingChanges[newPath];
        state.activeSha = np?.type === 'update' ? np.sha : (np ? null : (getFileLookup().blobMap.get(newPath)?.sha ?? null));
        state.originalContent = state.originalContents[newPath] ?? '';
        els.currentFileTitle.textContent = getDisplayTitle(newPath);
        els.currentFilePath.textContent = newPath;
        saveLastScreen();
      }
    }

    function openTemplatePickerModal() {
      if (isReadOnlyMobile()) return;
      if (state.mode === 'none') return openSettingsModal();
      const list = getAvailableTemplates();
      els.templatePickerList.innerHTML = list.map(t => `
      <button type="button" data-pick-template-id="${escapeHtml(t.id)}"
        class="w-full text-left px-3 py-2 rounded-lg hover:bg-violet-50 hover:text-violet-700 dark:hover:bg-violet-600/20 dark:hover:text-violet-200 transition flex items-center gap-2">
        <span class="opacity-70 shrink-0">${getTabIcon('.md')}</span>
        <span class="truncate">${escapeHtml(t.name)}</span>
      </button>
    `).join('');
      setModalOpen(els.templatePickerModal, true);
    }

    function closeTemplatePickerModal() {
      setModalOpen(els.templatePickerModal, false);
    }

    function getQuickOpenCandidates(query) {
      const tokens = normKey(String(query || '').trim()).split(/\s+/).filter(Boolean);
      const q = tokens.join(' ');
      const ranked = [];
      for (const p of getAllFilePaths()) {
        if (isHiddenExplorerFile(p) || state.pendingChanges[p]?.type === 'delete') continue;
        const label = getDisplayTitle(p);
        const normLabel = label.normalize('NFC').toLowerCase();
        const normPath = p.normalize('NFC').toLowerCase();
        let score = 1;
        if (tokens.length > 0) {
          if (!tokens.every(t => normPath.includes(t) || normLabel.includes(t))) continue;
          if (normLabel === q) score = 4;
          else if (normLabel.startsWith(q)) score = 3;
          else if (normLabel.includes(q)) score = 2;
        }
        ranked.push({
          path: p,
          label,
          folder: getFolderFromPath(p),
          icon: getTabIcon(p),
          score
        });
      }
      return ranked
        .sort((a, b) => b.score - a.score || koCollator.compare(a.label, b.label))
        .slice(0, 50);
    }

    function renderQuickOpenList() {
      const listEl = els.quickOpenList;
      if (!listEl) return;
      const items = state.quickOpen.items;
      if (items.length === 0) {
        listEl.innerHTML = '<div class="px-3 py-6 text-center text-gray-400 dark:text-obsidian-muted">일치하는 파일이 없습니다.</div>';
        return;
      }
      listEl.innerHTML = items.map((item, idx) => {
        const selected = idx === state.quickOpen.selectedIndex;
        return `<button type="button" role="option" aria-selected="${selected}" data-quick-open-idx="${idx}"
        class="w-full px-3 py-2.5 sm:py-2 rounded-lg flex items-center gap-2.5 text-left transition ${selected
            ? 'bg-violet-100 text-violet-800 dark:bg-violet-600/30 dark:text-violet-100'
            : 'text-gray-700 dark:text-obsidian-text hover:bg-gray-100 dark:hover:bg-white/10'
          }">
        <span class="w-4 flex items-center justify-center shrink-0 opacity-80">${item.icon}</span>
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium">${escapeHtml(item.label)}</span>
          ${item.folder ? `<span class="block truncate text-[10px] text-gray-500 dark:text-obsidian-muted">${escapeHtml(item.folder)}</span>` : ''}
        </span>
      </button>`;
      }).join('');
      listEl.querySelector(`[data-quick-open-idx="${state.quickOpen.selectedIndex}"]`)?.scrollIntoView({ block: 'nearest' });
    }

    function openQuickOpenModal() {
      if (state.mode === 'none') return openSettingsModal();
      if (!els.quickOpenModal || !els.quickOpenInput) return;
      els.quickOpenInput.value = '';
      state.quickOpen.items = getQuickOpenCandidates('');
      state.quickOpen.selectedIndex = 0;
      renderQuickOpenList();
      setModalOpen(els.quickOpenModal, true);
      requestAnimationFrame(() => els.quickOpenInput.focus());
    }

    function closeQuickOpenModal() {
      if (!els.quickOpenModal) return;
      setModalOpen(els.quickOpenModal, false);
      state.quickOpen.items = [];
      state.quickOpen.selectedIndex = 0;
    }

    function selectQuickOpenItem(index) {
      const item = state.quickOpen.items[index];
      if (!item) return;
      closeQuickOpenModal();
      openNote(item.path, false, { newTab: Boolean(getActiveTab()?.path) });
    }

    function getExplorerFolderCandidates(query = '', showAll = false) {
      const normalizedQuery = normKey(String(query || '').replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, ''));
      const list = [];
      for (const folder of state.explorerModalFolders) {
        const isRoot = folder === '';
        const label = isRoot ? '/' : folder;
        if (!showAll && normalizedQuery) {
          const target = normKey(label);
          if (!target.includes(normalizedQuery)) continue;
        }
        list.push({ value: folder, label, isRoot });
      }
      list.sort((a, b) => {
        const depthA = a.isRoot ? 0 : a.value.split('/').length;
        const depthB = b.isRoot ? 0 : b.value.split('/').length;
        if (depthA !== depthB) return depthA - depthB;
        return koCollator.compare(a.label, b.label);
      });
      return list;
    }

    function updateExplorerFolderHighlight() {
      const listEl = els.explorerFolderList;
      if (!listEl) return;
      const activeCls = ['bg-violet-100', 'text-violet-800', 'dark:bg-violet-600/30', 'dark:text-violet-100'];
      const idleCls = ['text-gray-700', 'dark:text-obsidian-text', 'hover:bg-gray-100', 'dark:hover:bg-white/10'];
      listEl.querySelectorAll('[data-folder-pick-idx]').forEach((btn) => {
        const selected = Number(btn.dataset.folderPickIdx) === state.explorerFolderPicker.selectedIndex;
        btn.setAttribute('aria-selected', String(selected));
        btn.classList.remove(...(selected ? idleCls : activeCls));
        btn.classList.add(...(selected ? activeCls : idleCls));
      });
    }

    function renderExplorerFolderList({ scroll = false } = {}) {
      const listEl = els.explorerFolderList;
      if (!listEl) return;
      const { active, items, selectedIndex } = state.explorerFolderPicker;
      if (!active) {
        listEl.classList.add('hidden');
        listEl.innerHTML = '';
        return;
      }
      listEl.classList.remove('hidden');
      if (items.length === 0) {
        listEl.innerHTML = '<div class="px-3 py-3 text-center text-[11px] text-gray-400 dark:text-obsidian-muted">일치하는 폴더가 없습니다. (Enter / Shift+Enter로 새 경로 이동)</div>';
        return;
      }
      listEl.innerHTML = items.map((item, idx) => {
        const selected = idx === selectedIndex;
        return `<button type="button" role="option" aria-selected="${selected}" data-folder-pick-idx="${idx}"
        class="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left transition ${selected
            ? 'bg-violet-100 text-violet-800 dark:bg-violet-600/30 dark:text-violet-100'
            : 'text-gray-700 dark:text-obsidian-text hover:bg-gray-100 dark:hover:bg-white/10'
          }">
        <span class="shrink-0 opacity-80">📁</span>
        <span class="truncate font-mono text-[11px]">${escapeHtml(item.label)}</span>
      </button>`;
      }).join('');
      if (scroll) {
        listEl.querySelector(`[data-folder-pick-idx="${selectedIndex}"]`)?.scrollIntoView({ block: 'nearest' });
      }
    }

    function updateExplorerFolderPicker(filterByInput = false) {
      if (!state.explorerFolderPicker.active) return;
      const query = filterByInput ? els.explorerModalInput.value : '';
      const items = getExplorerFolderCandidates(query, !filterByInput);
      const currentVal = normalizeTargetFolder(els.explorerModalInput.value).value;
      const exactIdx = !filterByInput ? items.findIndex(item => item.value === currentVal) : -1;
      state.explorerFolderPicker.items = items;
      state.explorerFolderPicker.selectedIndex = exactIdx >= 0 ? exactIdx : 0;
      renderExplorerFolderList({ scroll: exactIdx >= 0 });
    }

    async function submitExplorerModal(rawValue = els.explorerModalInput.value) {
      const cb = state.explorerModalCallback;
      if (!cb) return;
      const res = await cb(rawValue);
      if (res !== false) closeExplorerModal();
    }

    async function selectExplorerFolderItem(index) {
      const item = state.explorerFolderPicker.items[index];
      if (!item) return;
      els.explorerModalInput.value = item.value;
      await submitExplorerModal(item.value);
    }

    function openExplorerModal({ title, desc = '', detail = '', value = '', placeholder = '', hint = '', okText = '확인', showFolderPicker = false, excludeFolderPrefix = null, onConfirm }) {
      if (isReadOnlyMobile()) return;
      els.explorerModalTitle.textContent = title;
      setTextWithDetail(els.explorerModalDesc, desc, detail);
      els.explorerModalDesc.classList.toggle('hidden', !desc && !detail);
      els.explorerModalInput.value = value;
      els.explorerModalInput.placeholder = placeholder;
      els.explorerModalHint.textContent = hint;
      els.explorerModalHint.classList.toggle('hidden', !hint);
      els.btnConfirmExplorerModal.textContent = okText;
      els.explorerModal.classList.toggle('explorer-modal-wide', showFolderPicker);

      if (showFolderPicker) {
        const folders = getAllKnownFolders().filter(f => {
          if (!excludeFolderPrefix) return true;
          return f !== excludeFolderPrefix && !f.startsWith(`${excludeFolderPrefix}/`);
        });
        state.explorerModalFolders = ['', ...folders];
        state.explorerFolderPicker = { active: true, items: [], selectedIndex: 0 };
        updateExplorerFolderPicker(false); // 모달 오픈 시 전체 목록 즉시 표시
      } else {
        state.explorerModalFolders = [];
        state.explorerFolderPicker = { active: false, items: [], selectedIndex: 0 };
        renderExplorerFolderList();
      }

      state.explorerModalCallback = onConfirm;
      setModalOpen(els.explorerModal, true);
      setTimeout(() => {
        els.explorerModalInput.focus();
        els.explorerModalInput.select();
      }, 30);
    }

    function closeExplorerModal() {
      setModalOpen(els.explorerModal, false);
      state.explorerModalCallback = null;
      state.explorerFolderPicker = { active: false, items: [], selectedIndex: 0 };
      renderExplorerFolderList();
    }

    function promptNewFolder(parentFolder = '') {
      openExplorerModal({
        title: '새 폴더 만들기',
        desc: parentFolder ? `위치: ${parentFolder}/` : '위치: 루트 폴더',
        placeholder: '예: 1_Projects',
        hint: 'GitHub 빈 폴더 유지를 위해 숨김 .gitkeep 파일이 함께 커밋됩니다.',
        okText: '생성',
        onConfirm: (raw) => {
          const name = validateSingleName(raw);
          if (!name) {
            showToast('유효한 폴더 이름을 입력해 주세요. (/, \\ 사용 불가)', 'warning');
            return false;
          }
          const folderPath = parentFolder ? `${parentFolder}/${name}` : name;
          if (getAllKnownFolders().includes(folderPath)) {
            showToast('이미 같은 이름의 폴더가 존재합니다.', 'warning');
            return false;
          }
          const keepPath = `${folderPath}/.gitkeep`;
          state.pendingChanges[keepPath] = { type: 'create', content: '', sha: null };
          addFileToIndex(keepPath);
          expandAncestors(folderPath);
          updateDirtyState();
          renderFileTree();
          showToast(`새 폴더 임시 생성: ${folderPath} (저장 시 커밋)`, 'info');
        }
      });
    }

    function createNewBase(parentFolder = '', rawName = '무제') {
      if (isReadOnlyMobile()) return;
      const cleanFolder = String(parentFolder || '').trim().replace(/^\/+|\/+$/g, '');
      const cleaned = String(rawName ?? '').trim().replace(/\.base(\.json)?$/i, '').trim() || '무제';
      const name = validateSingleName(cleaned);
      if (!name) {
        showToast('유효한 베이스 파일 이름을 입력해 주세요.', 'warning');
        return;
      }
      const path = cleanFolder ? `${cleanFolder}/${name}.base.json` : `${name}.base.json`;
      if (getAllFilePaths().includes(path)) {
        showToast('이미 같은 이름의 파일이 존재합니다.', 'warning');
        return;
      }
      const filterExpr = cleanFolder
        ? `file.inFolder(${JSON.stringify(cleanFolder)})`
        : 'file.ext == "md"';
      const content = JSON.stringify({
        schemaVersion: 1,
        filters: { and: [filterExpr] },
        views: [{
          type: 'table',
          name: '테이블 뷰',
          order: ['file.name', 'file.folder']
        }]
      }, null, 2) + '\n';
      openCreatedFile(path, content, cleanFolder);
      showToast(`새 베이스 임시 생성: 저장 버튼을 눌러 커밋하세요`, 'info');
    }

    async function duplicateFile(path) {
      try {
        const newPath = getUniquePath(path);
        const payload = await getFilePayload(path);
        stageFileCreate(newPath, payload);
        addFileToIndex(newPath);
        expandAncestors(getFolderFromPath(newPath));
        if (isMdFile(newPath) || isBaseFile(newPath)) {
          await openNote(newPath);
        }
        refreshExplorerViews();
        showToast(`복사본 생성 대기: ${getBaseName(newPath)} (저장 시 커밋)`, 'info');
      } catch (err) {
        showToast(`복사본 생성 실패: ${err.message}`, 'error');
      }
    }

    async function duplicateFolder(folderPath) {
      const files = getFilesUnderFolder(folderPath);
      if (files.length === 0) return;
      const newFolder = getUniqueFolderPath(folderPath);
      try {
        const pairs = [];
        for (const src of files) {
          const payload = await getFilePayload(src);
          pairs.push({ dest: `${newFolder}/${src.slice(folderPath.length + 1)}`, payload });
        }
        for (const { dest, payload } of pairs) {
          stageFileCreate(dest, payload);
          addFileToIndex(dest);
        }
        expandAncestors(newFolder);
        refreshExplorerViews();
        showToast(`폴더 복사본 생성 대기: ${newFolder} (저장 시 커밋)`, 'info');
      } catch (err) {
        showToast(`폴더 복제 실패: ${err.message}`, 'error');
      }
    }

    async function moveSingleFile(oldPath, newPath, label, targetFolder = '') {
      const payload = await getFilePayload(oldPath);
      const oldAllFiles = getAllFilePaths();
      stageFileMove(oldPath, newPath, payload);
      const linkResult = updateWikilinksForMoves(new Map([[oldPath, newPath]]), oldAllFiles, getAllFilePaths());
      if (targetFolder) expandAncestors(targetFolder);
      refreshExplorerViews();
      showToast(`${label}${formatLinkUpdateToast(linkResult)} (저장 시 커밋)`, linkResult.uncachedCount > 0 ? 'warning' : 'info');
    }

    function promptRenameFile(path) {
      const parent = getFolderFromPath(path);
      const isMd = isMdFile(path);
      const isBase = isBaseFile(path);
      const ext = isMd ? '.md' : isBase ? '.base.json' : '';
      const stripExt = (name) => ext ? name.replace(new RegExp(`${ext.replace(/\./g, '\\.')}$`, 'i'), '') : name;
      const initName = stripExt(getBaseName(path));
      openExplorerModal({
        title: '파일 이름 바꾸기',
        value: initName,
        hint: ext ? `${ext} 확장자는 자동 유지됩니다.` : '확장자를 포함해 입력해 주세요.',
        okText: '변경',
        onConfirm: async (raw) => {
          const base = stripExt(raw.trim());
          const valid = validateSingleName(base);
          if (!valid) {
            showToast('유효한 파일 이름을 입력해 주세요. (/, \\ 사용 불가)', 'warning');
            return false;
          }
          const nextName = `${valid}${ext}`;
          const newPath = parent ? `${parent}/${nextName}` : nextName;
          if (newPath === path) return;
          if (getAllFilePaths().includes(newPath)) {
            showToast('이미 같은 이름의 파일이 존재합니다.', 'warning');
            return false;
          }
          try {
            await moveSingleFile(path, newPath, `이름 변경 대기: ${nextName}`);
          } catch (err) {
            showToast(`이름 변경 실패: ${err.message}`, 'error');
          }
        }
      });
    }

    async function moveFileToFolder(path, targetFolder) {
      const baseName = getBaseName(path);
      const newPath = targetFolder ? `${targetFolder}/${baseName}` : baseName;
      if (newPath === path) return;
      if (getAllFilePaths().includes(newPath)) {
        showToast('대상 폴더에 같은 이름의 파일이 이미 존재합니다.', 'warning');
        return;
      }
      try {
        await moveSingleFile(path, newPath, `파일 이동 대기: ${newPath}`, targetFolder);
      } catch (err) {
        showToast(`파일 이동 실패: ${err.message}`, 'error');
      }
    }

    function promptMoveFile(path) {
      const currentFolder = getFolderFromPath(path);
      openExplorerModal({
        title: '파일 이동',
        desc: '이동할 폴더 경로를 선택하거나 입력하세요.',
        detail: path,
        value: currentFolder,
        placeholder: '비워두면 루트 폴더로 이동',
        showFolderPicker: true,
        okText: '이동',
        onConfirm: async (raw) => {
          const norm = normalizeTargetFolder(raw);
          if (!norm.ok) {
            showToast('올바른 폴더 경로를 입력해 주세요.', 'warning');
            return false;
          }
          await moveFileToFolder(path, norm.value);
        }
      });
    }

    async function relocateFolder(oldFolder, newFolder) {
      if (newFolder === oldFolder) return;
      if (newFolder.startsWith(`${oldFolder}/`)) {
        showToast('자기 자신이나 하위 폴더로는 이동할 수 없습니다.', 'warning');
        return;
      }
      const files = getFilesUnderFolder(oldFolder);
      if (files.length === 0) return;
      const fileSet = new Set(files);
      const existingSet = new Set(getAllFilePaths());
      const mapped = files.map(src => ({ from: src, to: `${newFolder}/${src.slice(oldFolder.length + 1)}` }));
      const conflict = mapped.find(m => existingSet.has(m.to) && !fileSet.has(m.to));
      if (conflict) {
        showToast(`중복되는 경로가 있어 중단했습니다: ${conflict.to}`, 'warning');
        return;
      }
      try {
        const loaded = [];
        for (const m of mapped) {
          const payload = await getFilePayload(m.from);
          loaded.push({ ...m, payload });
        }
        const oldAllFiles = getAllFilePaths();
        const renameMap = new Map(mapped.map(m => [m.from, m.to]));
        for (const item of loaded) {
          stageFileMove(item.from, item.to, item.payload);
        }
        const linkResult = updateWikilinksForMoves(renameMap, oldAllFiles, getAllFilePaths());
        const nextExpanded = new Set();
        for (const f of state.expandedFolders) {
          if (f === oldFolder || f.startsWith(`${oldFolder}/`)) {
            nextExpanded.add(`${newFolder}${f.slice(oldFolder.length)}`);
          } else {
            nextExpanded.add(f);
          }
        }
        state.expandedFolders = nextExpanded;
        expandAncestors(newFolder);
        refreshExplorerViews();
        showToast(
          `폴더 변경 대기: ${oldFolder} → ${newFolder}${formatLinkUpdateToast(linkResult)} (저장 시 커밋)`,
          linkResult.uncachedCount > 0 ? 'warning' : 'info'
        );
      } catch (err) {
        showToast(`폴더 변경 실패: ${err.message}`, 'error');
      }
    }

    function promptRenameFolder(folderPath) {
      const parent = getFolderFromPath(folderPath);
      const currentName = getBaseName(folderPath);
      openExplorerModal({
        title: '폴더 이름 바꾸기',
        value: currentName,
        okText: '변경',
        onConfirm: async (raw) => {
          const valid = validateSingleName(raw);
          if (!valid) {
            showToast('유효한 폴더 이름을 입력해 주세요. (/, \\ 사용 불가)', 'warning');
            return false;
          }
          const newFolder = parent ? `${parent}/${valid}` : valid;
          await relocateFolder(folderPath, newFolder);
        }
      });
    }

    function promptMoveFolder(folderPath) {
      const currentParent = getFolderFromPath(folderPath);
      const folderName = getBaseName(folderPath);
      openExplorerModal({
        title: '폴더 이동',
        desc: '이동할 상위 폴더 경로를 선택하거나 입력하세요.',
        detail: folderPath,
        value: currentParent,
        placeholder: '비워두면 루트 폴더로 이동',
        showFolderPicker: true,
        excludeFolderPrefix: folderPath,
        okText: '이동',
        onConfirm: async (raw) => {
          const norm = normalizeTargetFolder(raw);
          if (!norm.ok) {
            showToast('올바른 폴더 경로를 입력해 주세요.', 'warning');
            return false;
          }
          const newFolder = norm.value ? `${norm.value}/${folderName}` : folderName;
          await relocateFolder(folderPath, newFolder);
        }
      });
    }

    async function finishDelete(wasActive, closedIdx, toastMsg) {
      if (state.tabs.length === 0) {
        openNewEmptyTab({ replaceHistory: true });
      } else if (wasActive) {
        await activateTab(state.tabs[Math.min(Math.max(0, closedIdx), state.tabs.length - 1)].id);
      }
      refreshExplorerViews();
      showToast(toastMsg, 'info');
    }

    function deleteFile(target) {
      openConfirm({
        title: '파일 삭제',
        message: `"${getBaseName(target)}" 파일을 삭제할까요?`,
        detail: target,
        okText: '삭제',
        isDanger: true,
        onConfirm: async () => {
          const wasActive = state.activePath === target;
          const closedIdx = state.tabs.findIndex(t => t.path === target);
          stageFileDelete(target, wasActive ? state.activeSha : null);
          await finishDelete(wasActive, closedIdx, '삭제 대기: 저장 버튼을 눌러 커밋하세요');
        }
      });
    }

    function deleteFolder(folderPath) {
      const files = getFilesUnderFolder(folderPath);
      if (files.length === 0) return;
      const visibleCount = files.filter(p => getBaseName(p) !== '.gitkeep').length;
      const countDesc = visibleCount > 0 ? `내부 파일 ${visibleCount}개 포함` : '빈 폴더';
      openConfirm({
        title: '폴더 삭제',
        message: `"${getBaseName(folderPath)}" 폴더를 삭제할까요? (${countDesc})`,
        detail: folderPath,
        okText: '삭제',
        isDanger: true,
        onConfirm: async () => {
          const wasActive = Boolean(state.activePath && files.includes(state.activePath));
          const closedIdx = wasActive ? state.tabs.findIndex(t => t.id === state.activeTabId) : -1;
          for (const p of files) stageFileDelete(p);
          for (const f of [...state.expandedFolders]) {
            if (f === folderPath || f.startsWith(`${folderPath}/`)) {
              state.expandedFolders.delete(f);
            }
          }
          await finishDelete(wasActive, closedIdx, `폴더 삭제 대기: ${folderPath} (저장 시 커밋)`);
        }
      });
    }

    function revealFileInExplorer(path) {
      if (!path) return;
      if (state.searchQuery) {
        els.searchInput.value = '';
        state.searchQuery = '';
        els.btnClearSearch.classList.add('hidden');
      }
      expandAncestors(getFolderFromPath(path));
      renderFileTree();
      if (window.innerWidth < 768) openDrawer();

      requestAnimationFrame(() => {
        const targetEl = els.fileTree.querySelector(`[data-file-path="${cssEscape(path)}"]`);
        if (!targetEl) return;
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetEl.classList.add('ring-2', 'ring-violet-500');
        setTimeout(() => targetEl.classList.remove('ring-2', 'ring-violet-500'), 1400);
      });
    }

    function closeContextMenu() {
      els.contextMenu.classList.add('hidden');
      els.contextMenu.innerHTML = '';
      if (state.contextMenuTargetEl) {
        state.contextMenuTargetEl.classList.remove('ring-1', 'ring-violet-500/60', 'bg-violet-50/70', 'dark:bg-violet-600/15');
        state.contextMenuTargetEl = null;
      }
    }

    function openContextMenu(clientX, clientY, type, targetPath, targetEl = null) {
      if (state.mode === 'none') return;
      const readOnly = isReadOnlyMobile();
      if (readOnly && type !== 'file') return;
      closeContextMenu();
      state.currentContextMenu = { type, targetPath };
      if (targetEl) {
        state.contextMenuTargetEl = targetEl;
        targetEl.classList.add('ring-1', 'ring-violet-500/60', 'bg-violet-50/70', 'dark:bg-violet-600/15');
      }

      const item = (id, icon, label, danger = false) =>
        `<button type="button" role="menuitem" data-ctx-action="${id}" class="w-full px-3 py-1.5 flex items-center gap-2 text-left transition ${danger
          ? 'text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40'
          : 'hover:bg-violet-50 hover:text-violet-700 dark:hover:bg-violet-600/20 dark:hover:text-violet-200'
        }"><span class="w-4 flex items-center justify-center shrink-0 opacity-80">${icon}</span><span class="truncate">${label}</span></button>`;
      const sep = '<div class="my-1 border-t border-gray-200 dark:border-white/15"></div>';
      const svg = (inner) => svgIcon(inner, '1.75');
      const icons = {
        newNote: svg('<path d="M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M3 15h6"/><path d="M6 12v6"/>'),
        newFolder: svg('<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
        upload: svg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>'),
        rename: svg('<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>'),
        move: svg('<path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1"/><path d="M2 13h10"/><path d="m9 16 3-3-3-3"/>'),
        duplicate: svg('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>'),
        copyPath: svg('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'),
        copyLink: svg('<path d="M16 3h3v18h-3"/><path d="M8 21H5V3h3"/>'),
        delete: svg('<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>'),
        newTab: svg('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M8 12h8"/><path d="M12 8v8"/>'),
        reveal: svg('<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>'),
        expandAll: svg(SVG_PATHS.expandAll),
        collapseAll: svg(SVG_PATHS.collapseAll)
      };

      if (type === 'folder') {
        els.contextMenu.innerHTML = [
          item('new-note', icons.newNote, '새 노트'),
          item('new-folder', icons.newFolder, '새 폴더'),
          item('new-base', getTabIcon('.base.json'), '새 베이스'),
          item('upload-files', icons.upload, '파일 업로드'),
          sep,
          item('rename-folder', icons.rename, '이름 바꾸기'),
          item('move-folder', icons.move, '폴더 이동'),
          item('duplicate-folder', icons.duplicate, '복사본 생성'),
          sep,
          item('copy-path', icons.copyPath, '폴더 경로 복사'),
          sep,
          item('delete-folder', icons.delete, '삭제', true)
        ].join('');
      } else if (type === 'file') {
        els.contextMenu.innerHTML = readOnly
          ? [
            item('open-file-new-tab', icons.newTab, '새 탭에서 열기'),
            item('reveal-file', icons.reveal, '탐색기에서 파일 보기'),
            sep,
            item('copy-path', icons.copyPath, '경로 복사'),
            item('copy-wikilink', icons.copyLink, '링크 복사')
          ].join('')
          : [
            item('open-file', getTabIcon(targetPath), '열기'),
            item('open-file-new-tab', icons.newTab, '새 탭에서 열기'),
            item('reveal-file', icons.reveal, '탐색기에서 파일 보기'),
            item('replace-file', icons.upload, '수정본 업로드 (덮어쓰기)'),
            sep,
            item('rename-file', icons.rename, '이름 바꾸기'),
            item('move-file', icons.move, '파일 이동'),
            item('duplicate-file', icons.duplicate, '복사본 생성'),
            sep,
            item('copy-path', icons.copyPath, '경로 복사'),
            item('copy-wikilink', icons.copyLink, '링크 복사'),
            sep,
            item('delete-file', icons.delete, '삭제', true)
          ].join('');
      } else {
        els.contextMenu.innerHTML = [
          item('new-note', icons.newNote, '새 노트'),
          item('new-folder', icons.newFolder, '새 폴더'),
          item('new-base', getTabIcon('.base.json'), '새 베이스'),
          item('upload-files', icons.upload, '파일 업로드'),
          sep,
          item('expand-all', icons.expandAll, '모두 펼치기'),
          item('collapse-all', icons.collapseAll, '모두 접기')
        ].join('');
      }

      els.contextMenu.classList.remove('hidden');
      els.contextMenu.style.left = '0px';
      els.contextMenu.style.top = '0px';
      const rect = els.contextMenu.getBoundingClientRect();
      const left = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
      const top = Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8));
      els.contextMenu.style.left = `${left}px`;
      els.contextMenu.style.top = `${top}px`;
    }

    function readFileAsBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const commaIdx = result.indexOf(',');
          resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
        };
        reader.onerror = () => reject(new Error(`파일 읽기 실패: ${file.name}`));
        reader.readAsDataURL(file);
      });
    }

    async function stageUploadedFile(targetPath, file) {
      const isTextNote = isMdFile(targetPath) || isBaseFile(targetPath);
      const base64 = await readFileAsBase64(file);
      const content = isTextNote ? base64ToUtf8(base64) : base64;
      const isBase64 = !isTextNote;

      const pending = state.pendingChanges[targetPath];
      const remoteBlob = getFileLookup().blobMap.get(targetPath);
      const isUpdate = pending?.type !== 'create' && (getAllFilePaths().includes(targetPath) || Boolean(remoteBlob));
      state.pendingChanges[targetPath] = {
        type: isUpdate ? 'update' : 'create',
        content,
        sha: isUpdate ? (pending?.sha ?? remoteBlob?.sha ?? null) : null,
        ...(isBase64 ? { isBase64: true } : {})
      };

      addFileToIndex(targetPath);
      clearBlobCache(targetPath);
      if (isTextNote) {
        invalidateBacklinksCache();
        invalidateVaultPropCache();
      }
      if (state.activePath === targetPath && isTextNote) {
        els.markdownEditor.value = content;
        renderPreview();
      }
    }

    function triggerFileUpload(mode, targetPath) {
      if (state.mode === 'none' || isReadOnlyMobile()) return;
      state.pendingUploadTarget = { mode, targetPath: targetPath || '' };
      els.fileUploadInput.multiple = mode !== 'replace';
      els.fileUploadInput.value = '';
      els.fileUploadInput.click();
    }

    async function handleFileUploadInput(fileList) {
      const target = state.pendingUploadTarget;
      state.pendingUploadTarget = null;
      const files = Array.from(fileList || []);
      if (!target || files.length === 0) return;

      const applyUploads = async (items) => {
        try {
          for (const { file, destPath } of items) {
            await stageUploadedFile(destPath, file);
          }
          if (target.mode === 'folder' && target.targetPath) {
            expandAncestors(target.targetPath);
          }
          refreshExplorerViews();
          showToast(
            items.length === 1
              ? `업로드 대기: ${getBaseName(items[0].destPath)} (저장 시 커밋)`
              : `${items.length}개 파일 업로드 대기 (저장 시 커밋)`,
            'info'
          );
        } catch (err) {
          showToast(`업로드 실패: ${err.message}`, 'error');
        }
      };

      if (target.mode === 'replace') {
        const selectedFile = files[0];
        const expectedName = getBaseName(target.targetPath);
        const item = [{ file: selectedFile, destPath: target.targetPath }];
        if (selectedFile.name.normalize('NFC') !== expectedName.normalize('NFC')) {
          openConfirm({
            title: '파일명 불일치 확인',
            message: `선택한 파일("${selectedFile.name}")의 이름이 대상 파일("${expectedName}")과 다릅니다. "${expectedName}" 파일에 덮어쓸까요?`,
            okText: '덮어쓰기',
            isDanger: true,
            onConfirm: () => applyUploads(item)
          });
          return;
        }
        await applyUploads(item);
        return;
      }

      const folder = target.targetPath.replace(/^\/+|\/+$/g, '');
      const mapped = files.map(file => ({
        file,
        destPath: folder ? `${folder}/${file.name}` : file.name
      }));
      const existing = new Set(getAllFilePaths());
      const overwriteTargets = mapped.filter(m => existing.has(m.destPath));

      if (overwriteTargets.length > 0) {
        openConfirm({
          title: '파일 덮어쓰기',
          message: `이미 존재하는 파일(${overwriteTargets.map(m => getBaseName(m.destPath)).join(', ')})이 있습니다. 덮어쓸까요?`,
          okText: '덮어쓰기',
          isDanger: true,
          onConfirm: () => applyUploads(mapped)
        });
        return;
      }
      await applyUploads(mapped);
    }

    function executeContextAction(action) {
      const ctx = state.currentContextMenu;
      closeContextMenu();
      if (!ctx) return;
      const { targetPath } = ctx;
      switch (action) {
        case 'new-note': createNewNote(targetPath, '무제'); break;
        case 'new-folder': promptNewFolder(targetPath); break;
        case 'new-base': createNewBase(targetPath, '무제'); break;
        case 'upload-files': triggerFileUpload('folder', targetPath); break;
        case 'rename-folder': promptRenameFolder(targetPath); break;
        case 'move-folder': promptMoveFolder(targetPath); break;
        case 'duplicate-folder': duplicateFolder(targetPath); break;
        case 'delete-folder': deleteFolder(targetPath); break;
        case 'open-file': openNote(targetPath); break;
        case 'open-file-new-tab': openNote(targetPath, false, { newTab: true }); break;
        case 'reveal-file': revealFileInExplorer(targetPath); break;
        case 'replace-file': triggerFileUpload('replace', targetPath); break;
        case 'rename-file': promptRenameFile(targetPath); break;
        case 'move-file': promptMoveFile(targetPath); break;
        case 'duplicate-file': duplicateFile(targetPath); break;
        case 'delete-file': deleteFile(targetPath); break;
        case 'copy-path': copyTextToClipboard(targetPath, '경로 복사'); break;
        case 'copy-wikilink': {
          const linkName = isMdFile(targetPath)
            ? getNoteTitleFromPath(targetPath)
            : getBaseName(targetPath);
          copyTextToClipboard(`[[${linkName}]]`, '링크 복사');
          break;
        }
        case 'expand-all':
          getAllKnownFolders().forEach(f => state.expandedFolders.add(f));
          renderFileTree();
          break;
        case 'collapse-all':
          state.expandedFolders.clear();
          renderFileTree();
          break;
      }
    }

    // ============================================================
    // 9. 설정 및 세션 복원
    // ============================================================
    function loadJsonStorage(key) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    }

    const loadSavedConfig = () => loadJsonStorage(STORAGE_KEY);
    const loadAppSettings = () => loadJsonStorage(APP_SETTINGS_KEY);
    const loadLastScreen = () => loadJsonStorage(LAST_SCREEN_KEY);

    function saveConfigToStorage(cfg) {
      const gitOnly = { token: cfg.token, repo: cfg.repo, branch: cfg.branch };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(gitOnly));
    }

    function saveAppSettings() {
      localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(state.settings));
    }

    function saveLastScreen() {
      try {
        if (!state.tabs.length) {
          localStorage.removeItem(LAST_SCREEN_KEY);
          return;
        }
        const tabsPayload = state.tabs.map(t => ({
          path: t.path,
          ...(t.path && isBaseFile(t.path) ? { viewIndex: getBaseViewState(t.path).viewIndex || 0 } : {})
        }));
        const activeIdx = state.tabs.findIndex(t => t.id === state.activeTabId);
        const payload = {
          scope: getVaultScope(),
          path: state.activePath,
          tabs: tabsPayload,
          activeIndex: activeIdx >= 0 ? activeIdx : 0
        };
        if (state.activePath && isBaseFile(state.activePath)) {
          payload.viewIndex = getBaseViewState(state.activePath).viewIndex || 0;
        }
        localStorage.setItem(LAST_SCREEN_KEY, JSON.stringify(payload));
      } catch { }
    }

    async function restoreLastScreen() {
      const last = loadLastScreen();
      if (!last || last.scope !== getVaultScope()) return;
      const isValidPath = (p) => p && !isHtmlFile(p) && (
        state.mdFiles.includes(p) || state.baseFiles.includes(p) || state.otherFiles.includes(p)
      );
      if (Array.isArray(last.tabs) && last.tabs.length > 0) {
        const validTabs = last.tabs.filter(t => t.path === null || isValidPath(t.path));
        if (validTabs.length === 0) return;
        state.tabs = validTabs.map(t => {
          const obj = createTabObject(t.path);
          if (!t.path) {
            obj.history = [{ type: 'home' }];
            obj.historyIndex = 0;
          } else if (isBaseFile(t.path) && Number.isInteger(t.viewIndex)) {
            getBaseViewState(t.path).viewIndex = t.viewIndex;
          }
          return obj;
        });
        const safeIdx = Math.max(0, Math.min(Number(last.activeIndex) || 0, state.tabs.length - 1));
        const activeTab = state.tabs[safeIdx];
        state.activeTabId = activeTab.id;
        syncNavPointersFromTab(activeTab);
        if (!activeTab.path) {
          showEmptyTabView();
          if (state.useBrowserHistory) {
            history.replaceState({ gvEpoch: state.navEpoch, gvTabId: activeTab.id, gvNavIndex: 0 }, '');
          }
          return;
        }
        await openNote(activeTab.path, false, {
          fromTabSwitch: true,
          restore: true,
          ...(isBaseFile(activeTab.path) ? { viewIndex: getBaseViewState(activeTab.path).viewIndex || 0 } : {})
        });
        return;
      }
      if (!isValidPath(last.path)) return;
      await openNote(last.path, false, {
        restore: true,
        ...(Number.isInteger(last.viewIndex) ? { viewIndex: last.viewIndex } : {})
      });
    }

    function applyTheme(theme) {
      const isDark = theme !== 'light';
      els.html.classList.toggle('dark', isDark);
      if (els.btnThemeToggle) {
        const nextLabel = isDark ? '라이트 모드로 전환' : '다크 모드로 전환';
        els.btnThemeToggle.title = nextLabel;
        els.btnThemeToggle.setAttribute('aria-label', nextLabel);
        els.btnThemeToggle.innerHTML = svgIcon(isDark
          ? '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'
          : '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>');
      }
      els.metaThemeColor?.setAttribute('content', isDark ? '#111111' : '#ffffff');
    }

    async function loadAppVersion() {
      const el = els.appVersionLabel;
      if (!el) return;
      const formatCommitTime = (iso) => {
        if (!iso) return '';
        const d = new Date(iso);
        return Number.isNaN(d.getTime()) ? '' : formatTemplaterDate('MM-DD HH:mm', d);
      };

      // 1) 로컬 개발 환경 (Live Server 등)
      const host = location.hostname;
      if (host === 'localhost' || host === '127.0.0.1' || location.protocol === 'file:') {
        el.textContent = 'local · dev';
        el.title = '로컬 개발 환경';
        return;
      }

      // 2) GitHub Pages 배포 시 최신 커밋 자동 조회
      if (host.endsWith('.github.io')) {
        const owner = host.replace(/\.github\.io$/, '');
        const repo = location.pathname.split('/').filter(Boolean)[0] || `${owner}.github.io`;
        try {
          const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/commits?per_page=1`, { cache: 'no-store' });
          if (res.ok) {
            const [latest] = await res.json();
            if (latest?.sha) {
              const time = formatCommitTime(latest.commit?.committer?.date);
              el.textContent = time || 'unknown';
              el.title = [time, latest.commit?.message?.split('\n')[0]].filter(Boolean).join(' | ');
              return;
            }
          }
        } catch { }
      }

      el.textContent = 'unknown';
      el.title = '버전 정보를 불러오지 못했습니다.';
    }

    function openSettingsModal() {
      els.inputToken.value = state.config.token || '';
      els.inputRepo.value = state.config.repo || DEFAULT_REPO;
      els.inputBranch.value = state.config.branch || 'main';
      els.inputTemplateFolder.value = state.settings.templateFolder ?? DEFAULT_TEMPLATE_FOLDER;
      els.testResultBox.classList.add('hidden');
      setModalOpen(els.settingsModal, true);
    }

    function closeSettingsModal() {
      setModalOpen(els.settingsModal, false);
    }

    // ============================================================
    // 10. 이벤트 바인딩
    // ============================================================
    // 좌측 상단 아이콘 / 메인 타이틀 클릭 시 초기 화면(문서 미선택 상태)으로 이동
    function goHome(options = {}) {
      const tab = getActiveTab();
      if (!tab) {
        openNewEmptyTab({ replaceHistory: Boolean(options.fromHistory) });
        return;
      }
      if (!state.activePath && tab.path === null) {
        closeDrawer();
        renderTabBar();
        return;
      }
      syncActiveTabState();
      tab.path = null;
      tab.lastActiveAt = Date.now();
      if (!options.fromHistory) {
        pushNavHistory({ type: 'home' });
      }
      showEmptyTabView();
    }

    els.btnGoHome?.addEventListener('click', () => goHome());

    // 멀티 탭 바 제어 (좌클릭 전환 / × 닫기 / 휠 클릭 닫기)
    els.btnNewTab?.addEventListener('click', () => openNewEmptyTab());
    els.tabBar?.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('button[data-tab-close]');
      if (closeBtn) {
        e.stopPropagation();
        closeTab(closeBtn.dataset.tabClose);
        return;
      }
      const tabEl = e.target.closest('[data-tab-id]');
      if (tabEl) activateTab(tabEl.dataset.tabId);
    });
    els.tabBar?.addEventListener('mousedown', (e) => {
      if (e.button === 1 && e.target.closest('[data-tab-id]')) e.preventDefault();
    });
    els.tabBar?.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const tabEl = e.target.closest('[data-tab-id]');
      if (!tabEl) return;
      e.preventDefault();
      closeTab(tabEl.dataset.tabId);
    });

    // 드로어
    els.btnOpenDrawer.addEventListener('click', openDrawer);
    els.drawerBackdrop.addEventListener('click', closeDrawer);
    els.btnFileMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!state.activePath) return;
      if (!els.contextMenu.classList.contains('hidden')) {
        closeContextMenu();
        return;
      }
      const rect = els.btnFileMenu.getBoundingClientRect();
      openContextMenu(rect.right - 190, rect.bottom + 6, 'file', state.activePath);
    });
    els.btnClosePropDrawer?.addEventListener('click', closePropDrawer);
    els.propDrawerBackdrop?.addEventListener('click', closePropDrawer);
    els.btnToggleFrontmatter.addEventListener('click', () => {
      state.frontmatterCollapsed = !state.frontmatterCollapsed;
      applyFrontmatterCollapse();
    });
    els.btnOpenPropDrawer.addEventListener('click', openPropDrawer);

    // 뒤로가기 / 앞으로가기 버튼 및 브라우저 히스토리 연동
    els.btnNavBack.addEventListener('click', () => navigateHistory(-1));
    els.btnNavForward.addEventListener('click', () => navigateHistory(1));
    // 마우스 측면 버튼(3: 뒤로, 4: 앞으로)으로 탭 히스토리 이동
    const getMouseNavDelta = (e) => (e.button === 3 ? -1 : e.button === 4 ? 1 : 0);
    window.addEventListener('mousedown', (e) => {
      if (getMouseNavDelta(e)) e.preventDefault();
    }, true);
    window.addEventListener('mouseup', (e) => {
      const delta = getMouseNavDelta(e);
      if (!delta) return;
      e.preventDefault();
      navigateHistory(delta);
    }, true);
    window.addEventListener('auxclick', (e) => {
      if (getMouseNavDelta(e)) e.preventDefault();
    }, true);
    window.addEventListener('popstate', (e) => {
      if (state.ignoreNextPopstate) {
        state.ignoreNextPopstate = false;
        return;
      }
      if (els.htmlPreviewModal && !els.htmlPreviewModal.classList.contains('hidden')) {
        closeHtmlPreview();
        state.ignoreNextPopstate = true;
        history.forward();
        return;
      }
      if (els.drawerBackdrop && !els.drawerBackdrop.classList.contains('hidden')) {
        closeDrawer();
        state.ignoreNextPopstate = true;
        history.forward();
        return;
      }
      if (!state.useBrowserHistory) return;
      if (e.state?.gvEpoch !== state.navEpoch) return;
      const activeTab = getActiveTab();
      if (activeTab && e.state?.gvTabId !== activeTab.id) {
        if (activeTab.historyIndex > 0) {
          activeTab.historyIndex -= 1;
          syncNavPointersFromTab(activeTab);
          history.replaceState(
            { gvEpoch: state.navEpoch, gvTabId: activeTab.id, gvNavIndex: activeTab.historyIndex },
            ''
          );
          openHistoryEntry(activeTab.history[activeTab.historyIndex]);
        } else {
          history.replaceState(
            { gvEpoch: state.navEpoch, gvTabId: activeTab.id, gvNavIndex: activeTab.historyIndex },
            ''
          );
        }
        return;
      }
      const idx = e.state?.gvNavIndex;
      const tab = (e.state?.gvTabId && state.tabs.find(t => t.id === e.state.gvTabId)) || activeTab;
      if (!tab || typeof idx !== 'number') return;
      if (idx < 0 || idx >= tab.history.length) {
        tab.historyIndex = -1;
        state.activeTabId = tab.id;
        syncNavPointersFromTab(tab);
        goHome({ fromHistory: true });
        return;
      }

      state.activeTabId = tab.id;
      tab.historyIndex = idx;
      syncNavPointersFromTab(tab);
      openHistoryEntry(tab.history[idx]);
    });

    // 테마 전환
    els.btnThemeToggle.addEventListener('click', () => {
      const isDark = !els.html.classList.contains('dark');
      state.settings.theme = isDark ? 'dark' : 'light';
      applyTheme(state.settings.theme);
      saveAppSettings();
    });

    // 사이드바 툴바: 새 노트 / 새 베이스 / 템플릿
    els.btnSidebarNewNote?.addEventListener('click', () => createNewNote('', '무제'));
    els.btnSidebarNewBase?.addEventListener('click', () => createNewBase('', '무제'));
    els.btnSidebarTemplate?.addEventListener('click', () => openTemplatePickerModal());

    // 템플릿 선택 모달 제어
    els.btnCloseTemplatePicker?.addEventListener('click', closeTemplatePickerModal);
    els.templatePickerModal?.addEventListener('click', (e) => {
      if (e.target === els.templatePickerModal) {
        closeTemplatePickerModal();
        return;
      }
      const btn = e.target.closest('button[data-pick-template-id]');
      if (!btn) return;
      const tplId = btn.dataset.pickTemplateId;
      const tplBody = tplId.startsWith('vault:')
        ? (getEffectiveNoteRecord(tplId.slice(6))?.content ?? null)
        : (BUILTIN_TEMPLATES.find(t => t.id === tplId)?.body ?? null);
      closeTemplatePickerModal();
      if (tplBody !== null) createNewNote('', '무제', tplBody);
    });

    // 뷰 모드 전환
    const setViewMode = (mode) => {
      if (isReadOnlyMobile()) return;
      state.viewMode = mode;
      state.settings.viewMode = mode;
      const curTab = getActiveTab();
      if (curTab) curTab.viewMode = mode;
      saveAppSettings();
      applyViewMode();
    };
    els.btnSplitView?.addEventListener('click', () => {
      setViewMode(state.viewMode === 'split' ? 'preview' : 'split');
    });
    els.btnToggleViewMode?.addEventListener('click', () => {
      setViewMode(state.viewMode === 'preview' ? 'edit' : 'preview');
    });

    // 해상도 축소 시 분할 뷰 자동 전환 (1024px 미만)
    const splitMediaQuery = window.matchMedia('(min-width: 1024px)');
    const syncResponsiveViewMode = () => {
      if (isReadOnlyMobile()) {
        applyMobileReadOnlyState();
        return;
      }
      if (!splitMediaQuery.matches && state.viewMode === 'split') {
        state.viewMode = 'preview';
        applyViewMode();
      }
    };
    const onMediaChange = (mq, fn) =>
      typeof mq.addEventListener === 'function' ? mq.addEventListener('change', fn) : window.addEventListener('resize', fn);
    onMediaChange(splitMediaQuery, syncResponsiveViewMode);

    // 모바일 읽기 전용 <-> 데스크톱 전환 반영
    const handleMobileModeChange = () => {
      if (!isReadOnlyMobile()) {
        state.viewMode = (window.innerWidth < 1024 && state.settings.viewMode === 'split')
          ? 'preview'
          : (state.settings.viewMode || 'split');
      }
      applyMobileReadOnlyState();
      if (state.activePath && isMdFile(state.activePath)) {
        refreshActiveFrontmatter();
      }
    };
    onMediaChange(mobileReadOnlyQuery, handleMobileModeChange);

    // 에디터 입력 & 단축키 (Ctrl + S)
    // ============================================================
    // 10-1. 에디터 자동완성 ([[위키링크]], ![[임베드]], #태그)
    // ============================================================
    function closeEditorAutocomplete() {
      if (!state.editorAC.active && els.editorAutocomplete.classList.contains('hidden')) return;
      state.editorAC = { active: false, type: null, start: 0, end: 0, hasClosing: false, items: [], selectedIndex: 0 };
      els.editorAutocomplete.classList.add('hidden');
      els.editorAutocomplete.innerHTML = '';
    }

    function getEditorCaretCoords(textarea, position) {
      const style = window.getComputedStyle(textarea);
      const mirror = document.createElement('div');
      const props = [
        'boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
        'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing',
        'lineHeight', 'textTransform', 'wordSpacing', 'tabSize'
      ];
      mirror.style.position = 'fixed';
      mirror.style.visibility = 'hidden';
      mirror.style.whiteSpace = 'pre-wrap';
      mirror.style.overflowWrap = 'break-word';
      mirror.style.top = '-9999px';
      mirror.style.left = '-9999px';
      for (const p of props) mirror.style[p] = style[p];

      mirror.textContent = textarea.value.slice(0, position);
      const marker = document.createElement('span');
      marker.textContent = textarea.value.slice(position, position + 1) || '\u200b';
      mirror.appendChild(marker);
      document.body.appendChild(mirror);

      const taRect = textarea.getBoundingClientRect();
      const markerRect = marker.getBoundingClientRect();
      const mirrorRect = mirror.getBoundingClientRect();
      const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) * 1.6);
      const left = taRect.left + (markerRect.left - mirrorRect.left) - textarea.scrollLeft;
      const top = taRect.top + (markerRect.top - mirrorRect.top) - textarea.scrollTop;
      mirror.remove();
      return { left, top, lineHeight };
    }

    function getAllVaultTags() {
      const tagSet = new Set();
      for (const path of state.mdFiles) {
        if (state.pendingChanges[path]?.type === 'delete') continue;
        const rec = getEffectiveNoteRecord(path);
        if (rec?.tags) rec.tags.forEach(t => tagSet.add(t));
      }
      return [...tagSet].sort((a, b) => koCollator.compare(a, b));
    }

    function getAutocompleteCandidates(type, query) {
      const q = String(query || '').normalize('NFC').trim().toLowerCase();
      const scoreMatch = (label, sub) => {
        if (!q) return 1;
        const l = label.normalize('NFC').toLowerCase();
        const s = (sub || '').normalize('NFC').toLowerCase();
        if (l.startsWith(q)) return 3;
        if (l.includes(q)) return 2;
        if (s.includes(q)) return 1;
        return 0;
      };

      if (type === 'tag') {
        return getAllVaultTags()
          .map(tag => ({ tag, score: scoreMatch(tag, '') }))
          .filter(x => x.score > 0)
          .sort((a, b) => b.score - a.score || koCollator.compare(a.tag, b.tag))
          .slice(0, 12)
          .map(({ tag }) => ({
            icon: '#',
            label: tag,
            sub: '',
            insertText: tag
          }));
      }

      const pool = type === 'embed'
        ? [...state.otherFiles, ...state.mdFiles, ...state.baseFiles]
        : [...state.mdFiles, ...state.baseFiles, ...state.otherFiles];

      const titleCount = new Map();
      for (const p of pool) {
        if (isHiddenExplorerFile(p) || state.pendingChanges[p]?.type === 'delete') continue;
        const key = (isMdFile(p) ? getNoteTitleFromPath(p) : getBaseName(p))
          .normalize('NFC').toLowerCase();
        titleCount.set(key, (titleCount.get(key) || 0) + 1);
      }

      const ranked = [];
      for (const p of pool) {
        if (isHiddenExplorerFile(p) || state.pendingChanges[p]?.type === 'delete') continue;
        const isMd = isMdFile(p);
        const label = getDisplayTitle(p);
        const folder = getFolderFromPath(p);
        const score = scoreMatch(label, p);
        if (score === 0) continue;

        const dupKey = (isMd ? getNoteTitleFromPath(p) : getBaseName(p)).normalize('NFC').toLowerCase();
        const hasDup = (titleCount.get(dupKey) || 0) > 1;
        const insertText = isMd
          ? (hasDup ? p.replace(/\.md$/i, '') : getNoteTitleFromPath(p))
          : (hasDup ? p : getBaseName(p));
        ranked.push({
          score,
          label,
          icon: getTabIcon(p),
          sub: folder,
          insertText
        });
      }
      return ranked
        .sort((a, b) => b.score - a.score || koCollator.compare(a.label, b.label))
        .slice(0, 12);
    }

    function positionEditorAutocomplete() {
      const acEl = els.editorAutocomplete;
      const caret = getEditorCaretCoords(els.markdownEditor, state.editorAC.end);
      const rect = acEl.getBoundingClientRect();
      const left = Math.max(8, Math.min(caret.left, window.innerWidth - rect.width - 8));
      let top = caret.top + caret.lineHeight + 4;
      if (top + rect.height > window.innerHeight - 8) {
        top = Math.max(8, caret.top - rect.height - 4);
      }
      acEl.style.left = `${left}px`;
      acEl.style.top = `${top}px`;
    }

    function renderEditorAutocomplete() {
      const ac = state.editorAC;
      if (!ac.active || ac.items.length === 0) {
        closeEditorAutocomplete();
        return;
      }
      els.editorAutocomplete.innerHTML = ac.items.map((item, idx) => {
        const selected = idx === ac.selectedIndex;
        return `<button type="button" role="option" aria-selected="${selected}" data-ac-index="${idx}" class="w-full px-2.5 py-1.5 flex items-center gap-2 text-left transition ${selected
          ? 'bg-violet-100 text-violet-800 dark:bg-violet-600/30 dark:text-violet-100'
          : 'hover:bg-gray-100 dark:hover:bg-white/10'
          }">
        <span class="w-4 flex items-center justify-center shrink-0 opacity-80">${item.icon}</span>
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium">${escapeHtml(item.label)}</span>
          ${item.sub ? `<span class="block truncate text-[10px] text-gray-500 dark:text-obsidian-muted">${escapeHtml(item.sub)}</span>` : ''}
        </span>
      </button>`;
      }).join('');
      els.editorAutocomplete.classList.remove('hidden');
      positionEditorAutocomplete();
      const activeBtn = els.editorAutocomplete.querySelector(`[data-ac-index="${ac.selectedIndex}"]`);
      activeBtn?.scrollIntoView({ block: 'nearest' });
    }

    function updateEditorAutocomplete() {
      if (isReadOnlyMobile() || !state.activePath || isBaseFile(state.activePath)) {
        closeEditorAutocomplete();
        return;
      }
      const ta = els.markdownEditor;
      if (ta.selectionStart !== ta.selectionEnd) {
        closeEditorAutocomplete();
        return;
      }
      const pos = ta.selectionStart;
      const before = ta.value.slice(0, pos);
      const after = ta.value.slice(pos);

      let type = null, query = '', start = pos, hasClosing = false;
      let m;
      if ((m = before.match(/!\[\[([^\[\]\r\n|]*)$/))) {
        type = 'embed';
        query = m[1];
        start = pos - query.length;
        hasClosing = after.startsWith(']]');
      } else if ((m = before.match(/\[\[([^\[\]\r\n|]*)$/))) {
        type = 'wikilink';
        query = m[1];
        start = pos - query.length;
        hasClosing = after.startsWith(']]');
      } else if ((m = before.match(/(?:^|[\s,(])#([가-힣a-zA-Z0-9_/-]*)$/))) {
        type = 'tag';
        query = m[1];
        start = pos - query.length;
      }

      if (!type) {
        closeEditorAutocomplete();
        return;
      }
      const items = getAutocompleteCandidates(type, query);
      if (items.length === 0) {
        closeEditorAutocomplete();
        return;
      }
      state.editorAC = { active: true, type, start, end: pos, hasClosing, items, selectedIndex: 0 };
      renderEditorAutocomplete();
    }

    function applyEditorAutocomplete(index) {
      const ac = state.editorAC;
      const item = ac.items[index];
      if (!ac.active || !item) return;
      const ta = els.markdownEditor;
      const needsClose = (ac.type === 'wikilink' || ac.type === 'embed') && !ac.hasClosing;
      const replacement = needsClose ? `${item.insertText}]]` : item.insertText;
      const nextCursor = ac.hasClosing
        ? ac.start + item.insertText.length + 2
        : ac.start + replacement.length;
      ta.focus();
      ta.setRangeText(replacement, ac.start, ac.end, 'end');
      ta.setSelectionRange(nextCursor, nextCursor);
      closeEditorAutocomplete();
      if (state.activePath) stageBaseTextUpdate(state.activePath, ta.value, false);
      else updateDirtyState();
      schedulePreviewRefresh();
    }

    let previewTimer = null;
    const schedulePreviewRefresh = () => {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        if (state.viewMode === 'split') renderPreview();
        else if (state.viewMode === 'preview') renderBacklinks();
        else if (
          state.propPanelOpen &&
          state.activePath &&
          isMdFile(state.activePath) &&
          !state.frontmatterEditingKey &&
          !state.frontmatterAdding
        ) {
          refreshActiveFrontmatter();
        }
      }, 200);
    };
    els.markdownEditor.addEventListener('input', () => {
      if (isReadOnlyMobile()) return;
      if (state.activePath) {
        stageBaseTextUpdate(state.activePath, els.markdownEditor.value, false);
      } else {
        updateDirtyState();
      }
      updateEditorAutocomplete();
      schedulePreviewRefresh();
    });

    els.markdownEditor.addEventListener('keydown', (e) => {
      if (!state.editorAC.active) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.editorAC.selectedIndex = (state.editorAC.selectedIndex + 1) % state.editorAC.items.length;
        renderEditorAutocomplete();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.editorAC.selectedIndex = (state.editorAC.selectedIndex - 1 + state.editorAC.items.length) % state.editorAC.items.length;
        renderEditorAutocomplete();
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyEditorAutocomplete(state.editorAC.selectedIndex);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeEditorAutocomplete();
      }
    });
    els.markdownEditor.addEventListener('click', updateEditorAutocomplete);
    els.markdownEditor.addEventListener('scroll', () => {
      if (state.editorAC.active) positionEditorAutocomplete();
    }, { passive: true });
    els.markdownEditor.addEventListener('blur', () => {
      setTimeout(closeEditorAutocomplete, 120);
    });
    els.editorAutocomplete.addEventListener('mousedown', (e) => {
      const btn = e.target.closest('button[data-ac-index]');
      if (!btn) return;
      e.preventDefault();
      applyEditorAutocomplete(Number(btn.dataset.acIndex));
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'BrowserBack') { e.preventDefault(); navigateHistory(-1); return; }
      if (e.key === 'BrowserForward') { e.preventDefault(); navigateHistory(1); return; }
      if (e.key === 'Escape' && els.htmlPreviewModal && !els.htmlPreviewModal.classList.contains('hidden')) {
        closeHtmlPreview();
        return;
      }
      if (e.key === 'Escape' && els.quickOpenModal && !els.quickOpenModal.classList.contains('hidden')) {
        closeQuickOpenModal();
        return;
      }
      if (e.key === 'Escape' && !els.contextMenu.classList.contains('hidden')) {
        closeContextMenu();
        return;
      }
      if (e.key === 'Escape') {
        const hasOtherModal = [
          els.settingsModal,
          els.confirmModal,
          els.conflictModal,
          els.explorerModal,
          els.templatePickerModal
        ].some(m => m && !m.classList.contains('hidden'));
        if (hasOtherModal) return;
        if (
          state.propPanelOpen &&
          !document.activeElement?.matches?.('input[data-fm-edit-input], [data-fm-add-key], [data-fm-add-val], [data-fm-add-type], [data-fm-add-bool]')
        ) {
          closePropDrawer();
          return;
        }
      }
      if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isReadOnlyMobile()) return;
        saveCurrentNote();
        return;
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.code === 'KeyF') {
        e.preventDefault();
        setSearchBarOpen(true);
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.code === 'KeyW') {
        if (state.activeTabId) {
          e.preventDefault();
          closeTab(state.activeTabId);
        }
        return;
      }
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      const isTyping = tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable;
      if (!isTyping && e.altKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); navigateHistory(-1); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); navigateHistory(1); }
        else if (e.code === 'BracketLeft') { e.preventDefault(); cycleTab(-1); }
        else if (e.code === 'BracketRight') { e.preventDefault(); cycleTab(1); }
        else if (e.code === 'KeyW' && state.activeTabId) { e.preventDefault(); closeTab(state.activeTabId); }
      }
    });

    // 저장 / 동기화 / 삭제 / 충돌 복구
    els.btnSave.addEventListener('click', saveCurrentNote);
    els.btnSync.addEventListener('click', () => {
      if (state.mode === 'none') return openSettingsModal();
      const doSync = async () => {
        state.pendingChanges = {};
        state.originalContents = {};
        state.conflictInfo = null;
        els.conflictBanner.classList.add('hidden');
        invalidateBacklinksCache();
        invalidateVaultPropCache();
        updateDirtyState();
        await loadVaultTree();
        if (state.activePath) {
          if (getAllFilePaths().includes(state.activePath)) await openNote(state.activePath, true);
          else goHome();
        }
      };
      if (state.isDirty) {
        openConfirm({
          title: '동기화 확인',
          message: '커밋되지 않은 변경사항이 모두 초기화됩니다. 원격 저장소를 다시 불러올까요?',
          okText: '다시 불러오기',
          isDanger: true,
          onConfirm: doSync
        });
      } else {
        doSync();
      }
    });

    els.btnReloadLatest.addEventListener('click', () => {
      const target = state.conflictInfo?.path || state.activePath;
      if (target) resolveConflictUseRemote(target);
    });
    els.btnOpenConflictModal.addEventListener('click', openConflictModal);
    els.btnCloseConflictModal.addEventListener('click', closeConflictModal);
    els.btnConflictKeepLocal.addEventListener('click', closeConflictModal);
    els.btnConflictUseRemote.addEventListener('click', () => {
      if (state.conflictInfo?.path) resolveConflictUseRemote(state.conflictInfo.path);
    });
    els.btnConflictOverwrite.addEventListener('click', resolveConflictOverwrite);
    els.btnDismissConflict.addEventListener('click', () => {
      els.conflictBanner.classList.add('hidden');
    });

    // 위키링크 클릭 위임
    const handleWikilinkClick = (e) => {
      const link = e.target.closest('a[data-wikilink-path]');
      if (link) {
        e.preventDefault();
        openNote(link.dataset.wikilinkPath, false, {
          subpath: link.dataset.wikilinkSubpath || '',
          newTab: isNewTabClick(e)
        });
        return true;
      }
      const missing = e.target.closest('a[data-wikilink-missing]');
      if (missing) {
        e.preventDefault();
        const name = missing.dataset.wikilinkMissing;
        if (isReadOnlyMobile()) {
          showToast(`"${name}" 문서는 아직 생성되지 않았습니다.`, 'info');
          return true;
        }
        openConfirm({
          title: '새 노트 생성',
          message: `"${name}" 문서가 존재하지 않습니다. 새로 만드시겠습니까?`,
          okText: '생성하기',
          onConfirm: () => createNewNote('', name)
        });
        return true;
      }
      return false;
    };
    els.frontmatterBody.addEventListener('mousedown', (e) => {
      if (isReadOnlyMobile()) return;
      if ((e.target.closest('button[data-fm-delete-key]') || e.target.closest('[data-fm-edit-key]'))
        && els.frontmatterBody.querySelector('input[data-fm-edit-input]')) {
        e.preventDefault();
      }
    });
    els.frontmatterBody.addEventListener('click', (e) => {
      const activeInput = !isReadOnlyMobile()
        ? els.frontmatterBody.querySelector('input[data-fm-edit-input]')
        : null;
      if (activeInput && e.target.closest('a[data-wikilink-path], a[data-wikilink-missing]')) {
        commitFrontmatterEdit(activeInput);
      }
      if (handleWikilinkClick(e)) return;
      if (isReadOnlyMobile()) return;
      if (e.target.closest('input, select')) return;
      const delBtn = e.target.closest('button[data-fm-delete-key]');
      if (delBtn && state.activePath && isMdFile(state.activePath)) {
        const key = delBtn.dataset.fmDeleteKey;
        if (activeInput && activeInput.dataset.fmEditInput !== key) {
          commitFrontmatterEdit(activeInput);
        } else if (state.frontmatterEditingKey === key) {
          state.frontmatterEditingKey = null;
        }
        applyFrontmatterUpdate(state.activePath, (fm) => { delete fm[key]; });
        return;
      }
      const editEl = e.target.closest('[data-fm-edit-key]');
      if (editEl && state.activePath && isMdFile(state.activePath)) {
        if (activeInput && activeInput.dataset.fmEditInput !== editEl.dataset.fmEditKey) {
          commitFrontmatterEdit(activeInput);
        }
        state.frontmatterEditingKey = editEl.dataset.fmEditKey;
        refreshActiveFrontmatter();
      }
    });
    // 우측 패널 하단 + 속성 추가 폼 이벤트 위임
    els.frontmatterAddBar.addEventListener('click', (e) => {
      if (isReadOnlyMobile()) return;
      if (e.target.closest('button[data-fm-add-open]')) {
        state.frontmatterAdding = true;
        refreshActiveFrontmatter();
        els.frontmatterAddBar.querySelector('[data-fm-add-key]')?.focus();
      } else if (e.target.closest('button[data-fm-add-cancel]')) {
        clearTimeout(fmAddSuggestTimer);
        state.frontmatterAdding = false;
        refreshActiveFrontmatter();
      } else if (e.target.closest('button[data-fm-add-submit]')) {
        submitNewFrontmatterProp();
      }
    });
    els.frontmatterAddBar.addEventListener('input', (e) => {
      const keyInput = e.target.closest('input[data-fm-add-key]');
      if (!keyInput) return;
      clearTimeout(fmAddSuggestTimer);
      fmAddSuggestTimer = setTimeout(() => {
        const dl = els.frontmatterAddBar.querySelector('#gv-fm-add-val-datalist');
        if (!dl) return;
        const normTarget = normBasePropKey(keyInput.value);
        const cache = getVaultPropCache();
        const sig = `${cache.version}:${normTarget}`;
        if (dl.dataset.cacheSig === sig) return;
        dl.dataset.cacheSig = sig;
        const vals = collectVaultPropSuggestions(normTarget);
        if (vals.length === 0 && !dl.hasChildNodes()) return;
        dl.innerHTML = vals.map(v => `<option value="${escapeHtml(v)}"></option>`).join('');
      }, 120);
    });
    els.frontmatterAddBar.addEventListener('change', (e) => {
      const addType = e.target.closest('select[data-fm-add-type]');
      if (!addType) return;
      const isBool = addType.value === 'bool';
      els.frontmatterAddBar.querySelector('[data-fm-add-val]')?.classList.toggle('hidden', isBool);
      els.frontmatterAddBar.querySelector('[data-fm-add-bool-wrap]')?.classList.toggle('hidden', !isBool);
    });
    els.frontmatterAddBar.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && e.target.closest('[data-fm-add-key], [data-fm-add-val]')) {
        e.preventDefault();
        submitNewFrontmatterProp();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        clearTimeout(fmAddSuggestTimer);
        state.frontmatterAdding = false;
        refreshActiveFrontmatter();
      }
    });
    els.frontmatterBody.addEventListener('change', (e) => {
      if (isReadOnlyMobile()) return;
      const boolInput = e.target.closest('input[data-fm-bool-key]');
      if (boolInput && state.activePath && isMdFile(state.activePath)) {
        const key = boolInput.dataset.fmBoolKey;
        applyFrontmatterUpdate(state.activePath, (fm) => { fm[key] = boolInput.checked; });
        return;
      }
    });
    els.frontmatterBody.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const editInput = e.target.closest('input[data-fm-edit-input]');
      if (editInput) {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitFrontmatterEdit(editInput);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          editInput.dataset.handled = '1';
          state.frontmatterEditingKey = null;
          refreshActiveFrontmatter();
        }
        return;
      }
    });
    els.frontmatterBody.addEventListener('focusout', (e) => {
      const editInput = e.target.closest('input[data-fm-edit-input]');
      if (editInput) commitFrontmatterEdit(editInput);
    });
    els.markdownPreview.addEventListener('click', (e) => {
      const activeBaseInput = !isReadOnlyMobile()
        ? els.markdownPreview.querySelector('input[data-base-edit-input]')
        : null;
      if (
        activeBaseInput &&
        !e.target.closest('input[data-base-edit-input]') &&
        e.target.closest('a[data-wikilink-path], a[data-wikilink-missing], a[href], th[data-base-sort-col], [data-base-group-toggle], td[data-base-edit-path], [data-base-note-path]')
      ) {
        commitBaseCellEdit(activeBaseInput);
      }
      if (handleWikilinkClick(e)) return;
      if (e.target.closest('[data-base-embed] button[data-base-index-all]')) {
        indexAllNotes(true);
        return;
      }
      const embedNoteEl = e.target.closest('[data-base-embed] [data-base-note-path]');
      if (embedNoteEl && !e.target.closest('a[href]')) {
        openNote(embedNoteEl.dataset.baseNotePath, false, { newTab: isNewTabClick(e) });
        return;
      }
      if (state.activePath && isBaseFile(state.activePath)) {
        const viewState = getBaseViewState(state.activePath);
        const tabBtn = e.target.closest('button[data-base-view-idx]');
        if (tabBtn) {
          const nextIdx = Number(tabBtn.dataset.baseViewIdx) || 0;
          viewState.viewIndex = nextIdx;
          viewState.userSort = null;
          viewState.guiDraft = null;
          const curNav = state.navHistory[state.navIndex];
          if (curNav && curNav.type === 'note' && curNav.path === state.activePath) {
            curNav.viewIndex = nextIdx;
            const { data: baseConfig } = parseBaseConfig(els.markdownEditor.value);
            const views = getNormalizedBaseViews(baseConfig);
            if (views[nextIdx]?.name) curNav.subpath = views[nextIdx].name;
            else delete curNav.subpath;
          }
          saveLastScreen();
          renderPreview({ skipBacklinks: true });
          return;
        }
        if (!isReadOnlyMobile() && e.target.closest('button[data-base-toggle-yaml]')) {
          viewState.showYaml = !viewState.showYaml;
          renderPreview({ skipBacklinks: true });
          return;
        }
        if (!isReadOnlyMobile() && e.target.closest('button[data-base-toggle-settings]')) {
          viewState.showSettings = !viewState.showSettings;
          viewState.guiDraft = null;
          renderPreview({ skipBacklinks: true });
          return;
        }
        if (!isReadOnlyMobile() && e.target.closest('button[data-base-gui-cancel]')) {
          viewState.showSettings = false;
          viewState.guiDraft = null;
          renderPreview({ skipBacklinks: true });
          return;
        }
        if (!isReadOnlyMobile() && e.target.closest('button[data-base-gui-apply]')) {
          applyBaseGuiSettings(state.activePath);
          return;
        }
        if (!isReadOnlyMobile() && viewState.guiDraft && e.target.closest('[data-base-settings-panel]')) {
          const draft = viewState.guiDraft;
          const fltDel = e.target.closest('button[data-base-flt-del]');
          if (fltDel) {
            syncBaseGuiBasicInputs(draft);
            const key = fltDel.dataset.baseFltScope === 'global' ? 'globalFilter' : 'viewFilter';
            draft[key].rules.splice(Number(fltDel.dataset.baseFltIdx), 1);
            refreshBaseSettingsPanel(state.activePath);
            return;
          }
          const qfAdd = e.target.closest('button[data-base-qf-add]');
          if (qfAdd) {
            syncBaseGuiBasicInputs(draft);
            const scope = qfAdd.dataset.baseFltScope;
            const key = scope === 'global' ? 'globalFilter' : 'viewFilter';
            const { data: baseConfig } = parseBaseConfig(els.markdownEditor.value);
            const meta = collectFilteredBaseMeta(baseConfig, state.activePath, draft);
            const expr = buildQuickFilterExpr(draft.qf[scope], meta);
            if (!expr) {
              showToast('추가할 필터 값을 입력해 주세요.', 'warning');
              return;
            }
            draft[key].rules.push({ kind: 'expr', value: expr });
            draft.qf[scope].val = '';
            refreshBaseSettingsPanel(state.activePath);
            return;
          }
          for (const cfg of [
            { prefix: 'order', ds: 'baseOrder', key: 'order', norm: normBasePropKey },
            { prefix: 'gorder', ds: 'baseGorder', key: 'groupOrder', norm: normBaseGroupKey }
          ]) {
            const addBtn = e.target.closest(`button[data-base-${cfg.prefix}-add]`);
            if (addBtn) {
              syncBaseGuiBasicInputs(draft);
              const val = addBtn.dataset[`${cfg.ds}Add`];
              if (val && !draft[cfg.key].some(x => cfg.norm(x) === cfg.norm(val))) {
                draft[cfg.key].push(val);
              }
              refreshBaseSettingsPanel(state.activePath);
              return;
            }
            const delBtn = e.target.closest(`button[data-base-${cfg.prefix}-del]`);
            if (delBtn) {
              syncBaseGuiBasicInputs(draft);
              draft[cfg.key].splice(Number(delBtn.dataset[`${cfg.ds}Del`]), 1);
              refreshBaseSettingsPanel(state.activePath);
              return;
            }
            const moveBtn = e.target.closest(`button[data-base-${cfg.prefix}-move]`);
            if (moveBtn) {
              syncBaseGuiBasicInputs(draft);
              const idx = Number(moveBtn.dataset[`${cfg.ds}Idx`]);
              const nextIdx = idx + Number(moveBtn.dataset[`${cfg.ds}Move`]);
              if (nextIdx >= 0 && nextIdx < draft[cfg.key].length) {
                [draft[cfg.key][idx], draft[cfg.key][nextIdx]] = [draft[cfg.key][nextIdx], draft[cfg.key][idx]];
              }
              refreshBaseSettingsPanel(state.activePath);
              return;
            }
            if (e.target.closest(`button[data-base-${cfg.prefix}-reset]`)) {
              syncBaseGuiBasicInputs(draft);
              draft[cfg.key] = [];
              refreshBaseSettingsPanel(state.activePath);
              return;
            }
          }
          if (e.target.closest('button[data-base-gorder-add-all]')) {
            syncBaseGuiBasicInputs(draft);
            const { data: baseConfig } = parseBaseConfig(els.markdownEditor.value);
            const meta = collectFilteredBaseMeta(baseConfig, state.activePath, draft);
            for (const val of meta.groupValues) {
              if (!draft.groupOrder.some(x => normBaseGroupKey(x) === normBaseGroupKey(val))) {
                draft.groupOrder.push(val);
              }
            }
            refreshBaseSettingsPanel(state.activePath);
            return;
          }
          const ratioPreset = e.target.closest('button[data-base-gui-ratio-preset]');
          if (ratioPreset) {
            syncBaseGuiBasicInputs(draft);
            draft.imageAspectRatio = ratioPreset.dataset.baseGuiRatioPreset;
            draft.imageHeight = '';
            refreshBaseSettingsPanel(state.activePath);
            applyLiveBaseLayoutStyles(draft);
            return;
          }
          if (e.target.closest('button[data-base-gui-img-h-reset]')) {
            syncBaseGuiBasicInputs(draft);
            draft.imageHeight = '';
            refreshBaseSettingsPanel(state.activePath);
            applyLiveBaseLayoutStyles(draft);
            return;
          }
          return;
        }
        if (!isReadOnlyMobile() && e.target.closest('button[data-base-format-json]')) {
          const { data, error } = parseBaseConfig(els.markdownEditor.value);
          if (error) { showToast(error, 'error'); return; }
          stageBaseTextUpdate(state.activePath, JSON.stringify(data, null, 2) + '\n');
          renderPreview();
          return;
        }
        if (e.target.closest('button[data-base-index-all]')) {
          indexAllNotes(true);
          return;
        }
        const th = e.target.closest('th[data-base-sort-col]');
        if (th) {
          const col = th.dataset.baseSortCol;
          if (!viewState.userSort || viewState.userSort.col !== col) viewState.userSort = { col, dir: 'ASC' };
          else if (viewState.userSort.dir === 'ASC') viewState.userSort = { col, dir: 'DESC' };
          else viewState.userSort = null; // 3번째 클릭 시 YAML 기본 sort로 복귀
          refreshActiveBaseTable();
          return;
        }
        const groupRow = e.target.closest('[data-base-group-toggle]');
        if (groupRow) {
          const gKey = groupRow.dataset.baseGroupToggle;
          if (viewState.collapsedGroups.has(gKey)) viewState.collapsedGroups.delete(gKey);
          else viewState.collapsedGroups.add(gKey);
          refreshActiveBaseTable();
          return;
        }
        if (e.target.closest('a[href]')) return;
        if (e.target.closest('select[data-base-kanban-move-select], input[data-base-bool-path], input[data-base-edit-input], td[data-base-bool-cell]')) return;
        const editTd = !isReadOnlyMobile() ? e.target.closest('td[data-base-edit-path]') : null;
        if (editTd) {
          state.baseEditingCell = { path: editTd.dataset.baseEditPath, col: editTd.dataset.baseEditCol };
          refreshActiveBaseTable();
          return;
        }
        const noteRow = e.target.closest('[data-base-note-path]');
        if (noteRow) openNote(noteRow.dataset.baseNotePath, false, { newTab: isNewTabClick(e) });
      }
    });

    els.markdownPreview.addEventListener('mousedown', (e) => {
      if (e.button === 1 && e.target.closest('a[data-wikilink-path], [data-base-note-path]')) {
        e.preventDefault();
        return;
      }
      if (
        e.button === 0 &&
        !isReadOnlyMobile() &&
        els.markdownPreview.querySelector('input[data-base-edit-input]') &&
        !e.target.closest('input[data-base-edit-input]') &&
        e.target.closest('td[data-base-edit-path], td[data-base-bool-cell], input[data-base-bool-path], th[data-base-sort-col], [data-base-group-toggle], [data-base-note-path], a[data-wikilink-path], a[data-wikilink-missing], a[href]')
      ) {
        e.preventDefault();
      }
    });
    els.markdownPreview.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const link = e.target.closest('a[data-wikilink-path]');
      if (link) {
        e.preventDefault();
        openNote(link.dataset.wikilinkPath, false, { subpath: link.dataset.wikilinkSubpath || '', newTab: true });
        return;
      }
      if (e.target.closest('select, input, a[href], button[data-base-group-toggle]')) return;
      const noteEl = e.target.closest('[data-base-note-path]');
      if (noteEl) {
        e.preventDefault();
        openNote(noteEl.dataset.baseNotePath, false, { newTab: true });
      }
    });

    // .base 내장 테이블 검색 입력 (포커스 유지를 위해 테이블 영역만 갱신)
    let baseFilterTimer = null;
    els.markdownPreview.addEventListener('input', (e) => {
      if (!isReadOnlyMobile() && state.activePath && isBaseFile(state.activePath)) {
        const draft = getBaseViewState(state.activePath).guiDraft;
        if (draft) {
          const syncImageMetricUI = ({ hasFixedH, labelText, ratioVal, imgHVal }) => {
            const root = els.markdownPreview;
            const ratioLbl = root.querySelector('[data-base-gui-ratio-label]');
            const resetBtn = root.querySelector('[data-base-gui-img-h-reset]');
            const hintEl = root.querySelector('[data-base-gui-img-h-hint]');
            if (ratioVal !== undefined) {
              const el = root.querySelector('input[data-base-gui-ratio-num]');
              if (el) el.value = ratioVal;
            }
            if (imgHVal !== undefined) {
              const el = root.querySelector('input[data-base-gui-img-h-num]');
              if (el) el.value = imgHVal;
            }
            if (ratioLbl) ratioLbl.textContent = labelText;
            if (resetBtn) resetBtn.classList.toggle('hidden', !hasFixedH);
            if (hintEl) hintEl.classList.toggle('hidden', hasFixedH);
            applyLiveBaseLayoutStyles(draft);
          };
          const fltExpr = e.target.closest('input[data-base-flt-expr]');
          if (fltExpr) {
            const key = fltExpr.dataset.baseFltScope === 'global' ? 'globalFilter' : 'viewFilter';
            const rule = draft[key].rules[Number(fltExpr.dataset.baseFltIdx)];
            if (rule) rule.value = fltExpr.value;
            refreshBaseSettingsDerived(state.activePath);
            return;
          }
          const qfVal = e.target.closest('input[data-base-qf-val]');
          if (qfVal) {
            draft.qf[qfVal.dataset.baseFltScope].val = qfVal.value;
            return;
          }
          const sizeInput = e.target.closest('input[data-base-gui-size-range], input[data-base-gui-size-num]');
          if (sizeInput) {
            const isRange = sizeInput.hasAttribute('data-base-gui-size-range');
            const key = sizeInput.dataset.sizeKey;
            draft[key] = sizeInput.value;
            const pairSel = isRange
              ? `input[data-base-gui-size-num][data-size-key="${key}"]`
              : `input[data-base-gui-size-range][data-size-key="${key}"]`;
            const pairEl = els.markdownPreview.querySelector(pairSel);
            const n = Number(sizeInput.value);
            if (pairEl && (isRange || (Number.isFinite(n) && n > 0))) pairEl.value = sizeInput.value;
            applyLiveBaseLayoutStyles(draft);
            return;
          }
          const ratioRange = e.target.closest('input[data-base-gui-ratio-range]');
          if (ratioRange) {
            draft.imageAspectRatio = ratioRange.value;
            draft.imageHeight = '';
            syncImageMetricUI({ hasFixedH: false, labelText: ratioRange.value, ratioVal: ratioRange.value, imgHVal: '' });
            return;
          }
          const ratioNumInput = e.target.closest('input[data-base-gui-ratio-num]');
          if (ratioNumInput) {
            draft.imageAspectRatio = ratioNumInput.value;
            const n = Number(ratioNumInput.value);
            const ratioRangeEl = els.markdownPreview.querySelector('input[data-base-gui-ratio-range]');
            if (ratioNumInput.value.trim() !== '' && Number.isFinite(n) && n > 0) {
              draft.imageHeight = '';
              if (ratioRangeEl) ratioRangeEl.value = String(Math.max(0.25, Math.min(2.5, n)));
              syncImageMetricUI({ hasFixedH: false, labelText: String(n), imgHVal: '' });
            } else {
              const hasFixedH = draft.imageHeight !== '' && Number(draft.imageHeight) > 0;
              syncImageMetricUI({ hasFixedH, labelText: hasFixedH ? '고정 높이 사용 중' : '1' });
            }
            return;
          }
          const imgHRange = e.target.closest('input[data-base-gui-img-h-range]');
          if (imgHRange) {
            draft.imageHeight = imgHRange.value;
            syncImageMetricUI({ hasFixedH: true, labelText: '고정 높이 사용 중', imgHVal: imgHRange.value });
            return;
          }
          const imgHNumInput = e.target.closest('input[data-base-gui-img-h-num]');
          if (imgHNumInput) {
            draft.imageHeight = imgHNumInput.value;
            const n = Number(imgHNumInput.value);
            const activeH = imgHNumInput.value.trim() !== '' && Number.isFinite(n) && n > 0;
            const imgHRangeEl = els.markdownPreview.querySelector('input[data-base-gui-img-h-range]');
            if (activeH && imgHRangeEl) imgHRangeEl.value = String(Math.max(40, Math.min(600, n)));
            syncImageMetricUI({ hasFixedH: activeH, labelText: activeH ? '고정 높이 사용 중' : String(draft.imageAspectRatio || 1) });
            return;
          }
          if (e.target.closest('[data-base-gui-name], [data-base-gui-limit]')) {
            syncBaseGuiBasicInputs(draft);
            return;
          }
        }
      }
      const filterInput = e.target.closest('input[data-base-filter-input]');
      if (!filterInput || !state.activePath || !isBaseFile(state.activePath)) return;
      const targetPath = state.activePath;
      getBaseViewState(targetPath).filterText = filterInput.value;
      clearTimeout(baseFilterTimer);
      baseFilterTimer = setTimeout(() => {
        if (state.activePath === targetPath && isBaseFile(targetPath)) {
          refreshActiveBaseTable();
        }
      }, 120);
    });

    // .base 테이블 셀 인라인 편집 & 칸반 그룹 이동
    els.markdownPreview.addEventListener('change', (e) => {
      if (isReadOnlyMobile()) return;
      if (!state.activePath || !isBaseFile(state.activePath)) return;
      const draft = getBaseViewState(state.activePath).guiDraft;
      if (draft && e.target.closest('[data-base-settings-panel]')) {
        syncBaseGuiBasicInputs(draft);
        const fltMode = e.target.closest('select[data-base-flt-mode]');
        if (fltMode) {
          const key = fltMode.dataset.baseFltScope === 'global' ? 'globalFilter' : 'viewFilter';
          draft[key].mode = fltMode.value;
          refreshBaseSettingsPanel(state.activePath);
          return;
        }
        const qfKind = e.target.closest('select[data-base-qf-kind]');
        if (qfKind) {
          const scope = qfKind.dataset.baseFltScope;
          draft.qf[scope].kind = qfKind.value;
          draft.qf[scope].val = '';
          refreshBaseSettingsPanel(state.activePath);
          return;
        }
        const qfProp = e.target.closest('select[data-base-qf-prop]');
        if (qfProp) {
          const scope = qfProp.dataset.baseFltScope;
          draft.qf[scope].prop = qfProp.value;
          draft.qf[scope].val = '';
          refreshBaseSettingsPanel(state.activePath);
          return;
        }
        const qfFolder = e.target.closest('select[data-base-qf-folder]');
        if (qfFolder) {
          draft.qf[qfFolder.dataset.baseFltScope].folder = qfFolder.value;
          return;
        }
        const qfTag = e.target.closest('select[data-base-qf-tag]');
        if (qfTag) {
          draft.qf[qfTag.dataset.baseFltScope].tag = qfTag.value;
          return;
        }
        const groupPropSel = e.target.closest('select[data-base-gui-group-prop]');
        if (groupPropSel) {
          const nextProp = groupPropSel.value;
          if (normBasePropKey(draft.groupProp) !== normBasePropKey(nextProp)) {
            draft.groupProp = nextProp;
            draft.groupOrder = [];
          }
          refreshBaseSettingsPanel(state.activePath);
          return;
        }
        const typeSel = e.target.closest('select[data-base-gui-type]');
        if (typeSel) {
          draft.type = typeSel.value;
          refreshBaseSettingsPanel(state.activePath);
          if (!getBaseViewState(state.activePath).showYaml) refreshActiveBaseTable();
          return;
        }
        const imgSel = e.target.closest('select[data-base-gui-image]');
        if (imgSel) {
          draft.image = imgSel.value;
          refreshBaseSettingsPanel(state.activePath);
          if (!getBaseViewState(state.activePath).showYaml) refreshActiveBaseTable();
          return;
        }
        const imgFitSel = e.target.closest('select[data-base-gui-image-fit]');
        if (imgFitSel) {
          draft.imageFit = imgFitSel.value;
          applyLiveBaseLayoutStyles(draft);
          return;
        }
        if (e.target.closest('input[data-base-gui-size-range], input[data-base-gui-size-num]')) {
          if (isCardViewType(draft.type) && !getBaseViewState(state.activePath).showYaml) {
            refreshActiveBaseTable();
          }
          return;
        }
        return;
      }
      const boolInput = e.target.closest('input[data-base-bool-path]');
      if (boolInput) {
        const activeBaseInput = els.markdownPreview.querySelector('input[data-base-edit-input]');
        if (activeBaseInput) commitBaseCellEdit(activeBaseInput);
        const path = boolInput.dataset.baseBoolPath;
        const col = boolInput.dataset.baseBoolCol;
        applyFrontmatterUpdate(path, (fm) => { fm[resolveFmKey(fm, col)] = boolInput.checked; });
        return;
      }
      const moveSel = e.target.closest('select[data-base-kanban-move-select]');
      if (moveSel) {
        const opt = moveSel.options[moveSel.selectedIndex];
        const isEmpty = opt?.dataset?.empty === '1';
        moveKanbanCard(moveSel.dataset.baseKanbanMoveSelect, moveSel.dataset.baseKanbanProp, moveSel.value, isEmpty);
      }
    });
    els.markdownPreview.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const qfValInput = e.target.closest('input[data-base-qf-val]');
      if (qfValInput && e.key === 'Enter' && state.activePath && isBaseFile(state.activePath)) {
        e.preventDefault();
        const scope = qfValInput.dataset.baseFltScope;
        els.markdownPreview.querySelector(`button[data-base-qf-add][data-base-flt-scope="${scope}"]`)?.click();
        return;
      }
      const editInput = e.target.closest('input[data-base-edit-input]');
      if (!editInput) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        commitBaseCellEdit(editInput);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        editInput.dataset.handled = '1';
        state.baseEditingCell = null;
        refreshActiveBaseTable();
      }
    });
    els.markdownPreview.addEventListener('focusout', (e) => {
      const editInput = e.target.closest('input[data-base-edit-input]');
      if (editInput) commitBaseCellEdit(editInput);
    });
    els.markdownPreview.addEventListener('dragstart', (e) => {
      if (isReadOnlyMobile()) return;
      const card = e.target.closest('[data-base-kanban-card]');
      if (!card) return;
      state.kanbanDragState = { path: card.dataset.baseKanbanCard, fromGroup: card.dataset.baseKanbanFrom };
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', card.dataset.baseKanbanCard);
      }
      card.classList.add('opacity-50');
    });
    els.markdownPreview.addEventListener('dragend', () => {
      state.kanbanDragState = null;
      els.markdownPreview.querySelectorAll('[data-base-kanban-card].opacity-50').forEach(el => el.classList.remove('opacity-50'));
      els.markdownPreview.querySelectorAll('[data-base-kanban-col].ring-2').forEach(el => el.classList.remove('ring-2', 'ring-violet-500'));
    });
    els.markdownPreview.addEventListener('dragover', (e) => {
      const col = e.target.closest('[data-base-kanban-col]');
      if (!col || !state.kanbanDragState) return;
      if (col.dataset.baseKanbanCol === state.kanbanDragState.fromGroup) {
        els.markdownPreview.querySelectorAll('[data-base-kanban-col].ring-2').forEach(el => el.classList.remove('ring-2', 'ring-violet-500'));
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      els.markdownPreview.querySelectorAll('[data-base-kanban-col].ring-2').forEach(el => {
        if (el !== col) el.classList.remove('ring-2', 'ring-violet-500');
      });
      col.classList.add('ring-2', 'ring-violet-500');
    });
    els.markdownPreview.addEventListener('dragleave', (e) => {
      const col = e.target.closest('[data-base-kanban-col]');
      if (!col || col.contains(e.relatedTarget)) return;
      col.classList.remove('ring-2', 'ring-violet-500');
    });
    els.markdownPreview.addEventListener('drop', (e) => {
      if (isReadOnlyMobile()) return;
      const col = e.target.closest('[data-base-kanban-col]');
      if (!col) return;
      e.preventDefault();
      col.classList.remove('ring-2', 'ring-violet-500');
      const drag = state.kanbanDragState;
      state.kanbanDragState = null;
      if (!drag || drag.fromGroup === col.dataset.baseKanbanCol) return;
      moveKanbanCard(drag.path, col.dataset.baseKanbanProp, col.dataset.baseKanbanValue, col.dataset.baseKanbanEmpty === '1');
    });

    // 백링크 클릭 이동
    els.backlinksList.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-backlink-path]');
      if (!btn) return;
      e.preventDefault();
      const targetPath = btn.dataset.backlinkPath;
      if (targetPath) openNote(targetPath, false, { newTab: isNewTabClick(e) });
    });
    els.backlinksList.addEventListener('mousedown', (e) => {
      if (e.button === 1 && e.target.closest('button[data-backlink-path]')) e.preventDefault();
    });
    els.backlinksList.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const btn = e.target.closest('button[data-backlink-path]');
      if (btn?.dataset.backlinkPath) {
        e.preventDefault();
        openNote(btn.dataset.backlinkPath, false, { newTab: true });
      }
    });

    els.btnIndexVault.addEventListener('click', () => indexAllNotes(true));
    els.btnToggleAllFolders?.addEventListener('click', () => {
      const knownFolders = getAllKnownFolders();
      const hasExpanded = knownFolders.some(f => state.expandedFolders.has(f));
      if (hasExpanded) {
        state.expandedFolders.clear();
      } else {
        knownFolders.forEach(f => state.expandedFolders.add(f));
      }
      renderFileTree();
    });

    // 검색
    let searchTimer = null;
    function resetSearchFilter() {
      clearTimeout(searchTimer);
      if (!els.searchInput.value && !state.searchQuery) return;
      els.searchInput.value = '';
      state.searchQuery = '';
      els.btnClearSearch.classList.add('hidden');
      renderFileTree();
    }

    function setSearchBarOpen(open) {
      if (!els.searchBarRow) return;
      els.searchBarRow.classList.toggle('hidden', !open);
      if (els.btnToggleSearch) {
        els.btnToggleSearch.setAttribute('aria-expanded', String(open));
        const label = open ? '검색창 닫기 (Esc)' : '검색창 열기 (Ctrl+Shift+F)';
        els.btnToggleSearch.title = label;
        els.btnToggleSearch.setAttribute('aria-label', label);
        els.btnToggleSearch.classList.toggle('text-violet-600', open);
        els.btnToggleSearch.classList.toggle('dark:text-violet-400', open);
        els.btnToggleSearch.classList.toggle('bg-violet-50', open);
        els.btnToggleSearch.classList.toggle('dark:bg-violet-950/40', open);
      }
      if (open) {
        requestAnimationFrame(() => els.searchInput.focus());
      } else {
        resetSearchFilter();
      }
    }

    els.btnToggleSearch?.addEventListener('click', () => {
      const isHidden = els.searchBarRow?.classList.contains('hidden');
      setSearchBarOpen(Boolean(isHidden));
    });

    els.searchInput.addEventListener('input', () => {
      state.searchQuery = els.searchInput.value;
      els.btnClearSearch.classList.toggle('hidden', !state.searchQuery);
      clearTimeout(searchTimer);
      searchTimer = setTimeout(renderFileTree, 120);
    });
    els.searchInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        els.searchInput.blur();
        setSearchBarOpen(false);
      }
    });
    els.btnClearSearch.addEventListener('click', () => {
      resetSearchFilter();
      els.searchInput.focus();
    });

    // 설정 모달
    els.btnOpenSettings.addEventListener('click', openSettingsModal);
    els.btnEmptySettings.addEventListener('click', openSettingsModal);
    els.btnCloseSettings.addEventListener('click', closeSettingsModal);
    els.btnEmptyNewNote.addEventListener('click', () => createNewNote('', '무제'));
    els.btnEmptyNewBase?.addEventListener('click', () => createNewBase('', '무제'));
    els.btnEmptyGoToFile?.addEventListener('click', openQuickOpenModal);
    els.btnEmptyOpenDrawer.addEventListener('click', openDrawer);

    // 파일로 이동하기(빠른 파일 검색) 모달 제어
    els.btnCloseQuickOpen?.addEventListener('click', closeQuickOpenModal);
    els.quickOpenInput?.addEventListener('input', () => {
      state.quickOpen.items = getQuickOpenCandidates(els.quickOpenInput.value);
      state.quickOpen.selectedIndex = 0;
      renderQuickOpenList();
    });
    els.quickOpenInput?.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const len = state.quickOpen.items.length;
      if (e.key === 'ArrowDown' && len > 0) {
        e.preventDefault();
        state.quickOpen.selectedIndex = (state.quickOpen.selectedIndex + 1) % len;
        renderQuickOpenList();
      } else if (e.key === 'ArrowUp' && len > 0) {
        e.preventDefault();
        state.quickOpen.selectedIndex = (state.quickOpen.selectedIndex - 1 + len) % len;
        renderQuickOpenList();
      } else if (e.key === 'Enter' && len > 0) {
        e.preventDefault();
        selectQuickOpenItem(state.quickOpen.selectedIndex);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeQuickOpenModal();
      }
    });
    els.quickOpenModal?.addEventListener('click', (e) => {
      if (e.target === els.quickOpenModal) {
        closeQuickOpenModal();
        return;
      }
      const btn = e.target.closest('button[data-quick-open-idx]');
      if (btn) selectQuickOpenItem(Number(btn.dataset.quickOpenIdx));
    });

    els.btnTestConn.addEventListener('click', async () => {
      const box = els.testResultBox;
      box.classList.remove('hidden');
      box.className = 'p-2.5 rounded-lg text-xs bg-gray-100 dark:bg-obsidian-bg text-gray-600 dark:text-gray-300';
      box.textContent = '연결 확인 중...';
      try {
        const info = await testGitHubConnection(els.inputToken.value, els.inputRepo.value, els.inputBranch.value);
        box.className = 'p-2.5 rounded-lg text-xs bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800';
        box.textContent = `연결 성공! (${info.fullName}, ${info.isPrivate ? 'Private' : 'Public'})`;
      } catch (err) {
        box.className = 'p-2.5 rounded-lg text-xs bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800';
        box.textContent = `연결 실패: ${err.message}`;
      }
    });

    els.btnSaveSettings.addEventListener('click', async () => {
      const token = els.inputToken.value.trim();
      const repo = normalizeRepoInput(els.inputRepo.value || DEFAULT_REPO);
      const branch = els.inputBranch.value.trim() || 'main';
      const normTpl = normalizeTargetFolder(els.inputTemplateFolder.value);
      if (!normTpl.ok) {
        showToast('올바른 템플릿 폴더 경로를 입력해 주세요.', 'warning');
        return;
      }
      const templateFolder = normTpl.value || DEFAULT_TEMPLATE_FOLDER;
      if (!repo || !repo.includes('/')) {
        showToast('저장소 경로를 "owner/repo" 형식으로 입력해 주세요.', 'warning');
        return;
      }
      const isGitChanged =
        state.mode !== 'github' ||
        state.config.token !== token ||
        state.config.repo !== repo ||
        state.config.branch !== branch;

      state.settings.templateFolder = templateFolder;
      saveAppSettings();

      state.config = { token, repo, branch };
      saveConfigToStorage(state.config);
      syncServiceWorkerConfig().catch(() => { });
      closeSettingsModal();

      if (!isGitChanged) {
        showToast('설정이 저장되었습니다.', 'success');
        return;
      }

      state.mode = 'github';
      state.activePath = null;
      state.activeSha = null;
      state.originalContent = '';
      state.isDirty = false;
      state.noteCache = {};
      clearBlobCache();
      state.baseViewState = {};
      state.pendingChanges = {};
      state.originalContents = {};
      invalidateFileLookup();
      state.conflictInfo = null;
      els.conflictBanner.classList.add('hidden');
      closePropDrawer();
      resetNavHistory();
      resetTabs();
      saveLastScreen();
      updateDirtyState();
      await loadVaultTree();
      applyViewMode();
    });

    // 확인 모달
    els.btnConfirmCancel.addEventListener('click', closeConfirm);
    els.btnConfirmOk.addEventListener('click', () => {
      const cb = state.confirmCallback;
      closeConfirm();
      if (cb) cb();
    });

    // HTML 미리보기 모달
    els.btnCloseHtmlPreview?.addEventListener('click', closeHtmlPreview);
    els.htmlPreviewFrame?.addEventListener('load', () => {
      if (els.htmlPreviewFrame.dataset.previewActive === 'true') {
        setHtmlPreviewLoading(false);
      }
    });
    els.htmlPreviewModal?.addEventListener('click', (e) => {
      if (e.target === els.htmlPreviewModal) closeHtmlPreview();
    });

    // 탐색기 빈 영역 우클릭 & 컨텍스트 메뉴 제어
    els.fileTree.addEventListener('click', (e) => {
      const newTabBtn = e.target.closest('[data-file-new-tab]');
      if (newTabBtn) {
        e.stopPropagation();
        openNote(newTabBtn.dataset.fileNewTab, false, { newTab: true });
        return;
      }
      const folderEl = e.target.closest('[data-folder-path]');
      if (folderEl) {
        const fullPath = folderEl.dataset.folderPath;
        if (state.expandedFolders.has(fullPath)) state.expandedFolders.delete(fullPath);
        else state.expandedFolders.add(fullPath);
        renderFileTree();
        return;
      }
      const fileEl = e.target.closest('[data-file-path]');
      if (fileEl) openNote(fileEl.dataset.filePath, false, { newTab: isNewTabClick(e) });
    });
    els.fileTree.addEventListener('mousedown', (e) => {
      if (e.button === 1 && e.target.closest('[data-file-path]')) e.preventDefault();
    });
    els.fileTree.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const fileEl = e.target.closest('[data-file-path]');
      if (fileEl) {
        e.preventDefault();
        openNote(fileEl.dataset.filePath, false, { newTab: true });
      }
    });
    els.fileTree.addEventListener('contextmenu', (e) => {
      if (state.mode === 'none' || isReadOnlyMobile()) return;
      const folderEl = e.target.closest('[data-folder-path]');
      const fileEl = e.target.closest('[data-file-path]');
      e.preventDefault();
      if (folderEl) {
        e.stopPropagation();
        openContextMenu(e.clientX, e.clientY, 'folder', folderEl.dataset.folderPath, folderEl);
      } else if (fileEl) {
        e.stopPropagation();
        openContextMenu(e.clientX, e.clientY, 'file', fileEl.dataset.filePath, fileEl);
      } else {
        openContextMenu(e.clientX, e.clientY, 'root', '');
      }
    });
    els.fileTree.addEventListener('scroll', closeContextMenu, { passive: true });

    const clearExplorerDragHighlight = () => {
      els.fileTree.querySelectorAll('.ring-2.ring-violet-500').forEach(el => {
        el.classList.remove('ring-2', 'ring-violet-500');
      });
      els.fileTree.classList.remove('ring-2', 'ring-inset', 'ring-violet-500/70');
    };

    const canDropExplorerTarget = (drag, targetFolder) => {
      if (!drag) return false;
      if (drag.type === 'file') {
        return getFolderFromPath(drag.path) !== targetFolder;
      }
      if (drag.type === 'folder') {
        if (targetFolder === drag.path || targetFolder.startsWith(`${drag.path}/`)) return false;
        return getFolderFromPath(drag.path) !== targetFolder;
      }
      return false;
    };

    els.fileTree.addEventListener('dragstart', (e) => {
      if (isReadOnlyMobile()) return;
      const folderEl = e.target.closest('[data-folder-path]');
      const fileEl = e.target.closest('[data-file-path]');
      if (!folderEl && !fileEl) return;
      const drag = folderEl
        ? { type: 'folder', path: folderEl.dataset.folderPath }
        : { type: 'file', path: fileEl.dataset.filePath };
      state.explorerDragState = drag;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', drag.path);
      }
      (folderEl || fileEl).classList.add('opacity-50');
    });

    let explorerAutoScrollRaf = null;
    let explorerAutoScrollSpeed = 0;

    const stopExplorerAutoScroll = () => {
      explorerAutoScrollSpeed = 0;
      if (explorerAutoScrollRaf !== null) {
        cancelAnimationFrame(explorerAutoScrollRaf);
        explorerAutoScrollRaf = null;
      }
    };

    const runExplorerAutoScroll = () => {
      if (!state.explorerDragState || explorerAutoScrollSpeed === 0) {
        explorerAutoScrollRaf = null;
        return;
      }
      els.fileTree.scrollTop += explorerAutoScrollSpeed;
      explorerAutoScrollRaf = requestAnimationFrame(runExplorerAutoScroll);
    };

    const updateExplorerAutoScroll = (clientY) => {
      const rect = els.fileTree.getBoundingClientRect();
      const edge = 48; // 상/하단 자동 스크롤 감지 여백(px)
      const maxSpeed = 12; // 프레임당 최대 스크롤 속도(px)
      if (clientY < rect.top + edge) {
        const ratio = Math.min(1, Math.max(0, (rect.top + edge - clientY) / edge));
        explorerAutoScrollSpeed = -Math.ceil(ratio * maxSpeed);
      } else if (clientY > rect.bottom - edge) {
        const ratio = Math.min(1, Math.max(0, (clientY - (rect.bottom - edge)) / edge));
        explorerAutoScrollSpeed = Math.ceil(ratio * maxSpeed);
      } else {
        stopExplorerAutoScroll();
        return;
      }
      if (explorerAutoScrollRaf === null) {
        explorerAutoScrollRaf = requestAnimationFrame(runExplorerAutoScroll);
      }
    };

    els.fileTree.addEventListener('dragend', () => {
      state.explorerDragState = null;
      els.fileTree.querySelectorAll('.opacity-50').forEach(el => el.classList.remove('opacity-50'));
      clearExplorerDragHighlight();
      stopExplorerAutoScroll();
    });

    els.fileTree.addEventListener('dragover', (e) => {
      const drag = state.explorerDragState;
      if (!drag) return;
      updateExplorerAutoScroll(e.clientY);

      const folderEl = e.target.closest('[data-folder-path]');
      const fileEl = e.target.closest('[data-file-path]');
      const targetFolder = folderEl
        ? folderEl.dataset.folderPath
        : (fileEl ? getFolderFromPath(fileEl.dataset.filePath) : '');

      if (!canDropExplorerTarget(drag, targetFolder)) {
        clearExplorerDragHighlight();
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      clearExplorerDragHighlight();
      if (folderEl) {
        folderEl.classList.add('ring-2', 'ring-violet-500');
      } else if (targetFolder) {
        const parentRow = els.fileTree.querySelector(`[data-folder-path="${cssEscape(targetFolder)}"]`);
        (parentRow || els.fileTree).classList.add(
          ...(parentRow ? ['ring-2', 'ring-violet-500'] : ['ring-2', 'ring-inset', 'ring-violet-500/70'])
        );
      } else {
        els.fileTree.classList.add('ring-2', 'ring-inset', 'ring-violet-500/70');
      }
    });

    els.fileTree.addEventListener('dragleave', (e) => {
      if (!els.fileTree.contains(e.relatedTarget)) {
        clearExplorerDragHighlight();
        stopExplorerAutoScroll();
      }
    });

    els.fileTree.addEventListener('drop', async (e) => {
      stopExplorerAutoScroll();
      const drag = state.explorerDragState;
      state.explorerDragState = null;
      clearExplorerDragHighlight();
      if (!drag) return;
      const folderEl = e.target.closest('[data-folder-path]');
      const fileEl = e.target.closest('[data-file-path]');
      const targetFolder = folderEl
        ? folderEl.dataset.folderPath
        : (fileEl ? getFolderFromPath(fileEl.dataset.filePath) : '');

      if (!canDropExplorerTarget(drag, targetFolder)) return;
      e.preventDefault();
      if (drag.type === 'file') {
        await moveFileToFolder(drag.path, targetFolder);
      } else {
        const folderName = getBaseName(drag.path);
        const newFolder = targetFolder ? `${targetFolder}/${folderName}` : folderName;
        await relocateFolder(drag.path, newFolder);
      }
    });
    window.addEventListener('resize', closeContextMenu);
    document.addEventListener('pointerdown', (e) => {
      if (
        !els.contextMenu.classList.contains('hidden') &&
        !e.target.closest('#contextMenu') &&
        !e.target.closest('#btnFileMenu')
      ) {
        closeContextMenu();
      }
    });
    els.contextMenu.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-ctx-action]');
      if (btn) executeContextAction(btn.dataset.ctxAction);
    });
    els.fileUploadInput.addEventListener('change', (e) => {
      handleFileUploadInput(e.target.files);
      e.target.value = '';
    });

    // 탐색기 공용 입력 / 이동 모달 이벤트
    els.btnCancelExplorerModal.addEventListener('click', closeExplorerModal);
    els.btnConfirmExplorerModal.addEventListener('click', () => submitExplorerModal());
    els.explorerModalInput.addEventListener('input', () => {
      if (state.explorerFolderPicker.active) updateExplorerFolderPicker(true);
    });
    els.explorerModalInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const picker = state.explorerFolderPicker;
      if (picker.active) {
        if (e.key === 'Tab' && picker.items[picker.selectedIndex]) {
          e.preventDefault();
          const useBackslash = els.explorerModalInput.value.includes('\\') && !els.explorerModalInput.value.includes('/');
          const val = picker.items[picker.selectedIndex].value;
          const target = useBackslash ? val.replace(/\//g, '\\') : val;
          els.explorerModalInput.value = target;
          els.explorerModalInput.setSelectionRange(target.length, target.length);
          updateExplorerFolderPicker(true);
          return;
        }
        if (e.key === 'ArrowDown' && picker.items.length > 0) {
          e.preventDefault();
          picker.selectedIndex = (picker.selectedIndex + 1) % picker.items.length;
          updateExplorerFolderHighlight();
          els.explorerFolderList
            .querySelector(`[data-folder-pick-idx="${picker.selectedIndex}"]`)
            ?.scrollIntoView({ block: 'nearest' });
          return;
        }
        if (e.key === 'ArrowUp' && picker.items.length > 0) {
          e.preventDefault();
          picker.selectedIndex = (picker.selectedIndex - 1 + picker.items.length) % picker.items.length;
          updateExplorerFolderHighlight();
          els.explorerFolderList
            .querySelector(`[data-folder-pick-idx="${picker.selectedIndex}"]`)
            ?.scrollIntoView({ block: 'nearest' });
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (!e.shiftKey && picker.items.length > 0) {
            selectExplorerFolderItem(picker.selectedIndex);
          } else {
            submitExplorerModal(els.explorerModalInput.value);
          }
          return;
        }
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        submitExplorerModal();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeExplorerModal();
      }
    });

    els.explorerFolderList.addEventListener('mouseover', (e) => {
      const btn = e.target.closest('button[data-folder-pick-idx]');
      if (!btn) return;
      const idx = Number(btn.dataset.folderPickIdx);
      if (state.explorerFolderPicker.selectedIndex === idx) return;
      state.explorerFolderPicker.selectedIndex = idx;
      updateExplorerFolderHighlight();
    });

    els.explorerFolderList.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-folder-pick-idx]');
      if (!btn) return;
      selectExplorerFolderItem(Number(btn.dataset.folderPickIdx));
    });

    // ============================================================
    // 11. 초기 실행
    // ============================================================
    resetNavHistory();
    if (state.useBrowserHistory) {
      history.replaceState({ gvEpoch: state.navEpoch, gvNavIndex: -1 }, '');
    }
    const saved = loadSavedConfig();
    const savedSettings = loadAppSettings();
    state.settings = {
      templateFolder: DEFAULT_TEMPLATE_FOLDER,
      theme: 'dark',
      viewMode: window.innerWidth < 1024 ? 'preview' : 'split',
      ...(savedSettings || {})
    };
    if (isReadOnlyMobile() || (window.innerWidth < 1024 && state.settings.viewMode === 'split')) {
      state.viewMode = 'preview';
    } else {
      state.viewMode = state.settings.viewMode;
    }
    applyTheme(state.settings.theme);
    loadAppVersion();

    if (saved && saved.repo) {
      state.config = { token: '', repo: '', branch: 'main', ...saved };
      state.mode = 'github';
      loadVaultTree({ restoreLast: true });
      if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
        syncServiceWorkerConfig().catch(() => { });
      }
    }
    applyMobileReadOnlyState();
    if (!(saved && saved.repo) && state.tabs.length === 0) {
      openNewEmptyTab({ replaceHistory: true });
    }
  }) ();