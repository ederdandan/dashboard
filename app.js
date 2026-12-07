/* ==========================================================================
   GoatCounter Hub — painel multi-sites para a API do GoatCounter (/api/v0)

   Como funciona:
   1. A pessoa entra com o site principal da conta + um token da API.
   2. /api/v0/sites no site principal lista TODOS os sites da conta. Isso é refeito
      a cada atualização, então sites novos aparecem sozinhos (com aviso).
   3. Para cada site: /stats/total (período e período anterior), /stats/hits (paginado)
      e, depois, os detalhamentos (telas, sistemas, navegadores, países, origens, campanhas).
   4. Tudo passa por uma fila de ~3,5 req/s (limite da API: 4 req/s) e fica em cache local.

   Fatos verificados na API (2026-11-27):
   - Um token de usuário lê todos os sites da conta; o site é escolhido pelo subdomínio.
   - /sites num site filho devolve só ele mesmo; no site principal devolve todos.
   - CORS liberado (Access-Control-Allow-Origin: *), então o navegador chama a API direto.
   - "total" de /stats/total inclui eventos; visitas = total - total_events.
   - Paginação de /stats/hits: exclude_paths=<ids separados por vírgula> enquanto more=true.
   ========================================================================== */
(() => {
  'use strict';

  const APP_VERSION = '2.6.2';
  const THEMES = [
    { id: 'meia-noite', label: 'Tema: Meia-noite', name: 'Meia-noite', desc: 'escuro azulado', sw: ['#0b1120', '#121a2b', '#4da3ff'] },
    { id: 'grafite', label: 'Tema: Grafite', name: 'Grafite', desc: 'escuro neutro', sw: ['#0b0b0b', '#191919', '#2fcf8f'] },
    { id: 'claro', label: 'Tema: Claro', name: 'Claro', desc: 'claro neutro', sw: ['#f3f5f8', '#ffffff', '#1f6fd1'] },
    { id: 'papel', label: 'Tema: Papel', name: 'Papel', desc: 'claro quente', sw: ['#efe9dd', '#fbf8f1', '#b4532a'] },
  ];
  const THEME_COLOR = { 'meia-noite': '#0b1120', grafite: '#0b0b0b', claro: '#f3f5f8', papel: '#efe9dd' };
  const KEY = {
    token: 'gch_token',
    base: 'gch_base',
    theme: 'gch_theme',
    prefs: 'gch_prefs',
    known: 'gch_known_sites',
    sitePrefs: 'gch_site_prefs',
    sitesCache: 'gch_sites_cache',
    cache: 'gch_cache',
  };
  // A API do GoatCounter tem dois limites: 4 req/s e ~500 chamadas por janela de alguns minutos,
  // contadas POR IP (todos os aparelhos da mesma rede somam). Cada chamada com token também gera
  // uma checagem de CORS (OPTIONS) que conta no limite. Por isso o painel economiza chamadas:
  //
  // Modelo "guardar primeiro": os dados baixados ficam guardados no navegador (IndexedDB).
  // Ao abrir, o painel mostra o que está guardado SEM chamar a API. A API só é chamada quando:
  //   - a pessoa clica em "Atualizar";
  //   - os dados guardados têm mais de 1 dia (ou, em "Hoje", são de outro dia);
  //   - ainda não há dados guardados para o período escolhido.
  // Tempo até os dados guardados "vencerem" e o painel buscar de novo sozinho. A pessoa escolhe no
  // topo ("Auto: …"). Valores em minutos; 0 = nunca (só no botão Atualizar).
  const STALE_OPTIONS = [
    { min: 15, label: '15 min' }, { min: 30, label: '30 min' }, { min: 60, label: '1 hora' },
    { min: 180, label: '3 horas' }, { min: 360, label: '6 horas' }, { min: 720, label: '12 horas' },
    { min: 1440, label: '1 dia' }, { min: 4320, label: '3 dias' }, { min: 10080, label: '7 dias' },
    { min: 0, label: 'nunca (só manual)' },
  ];
  const DEFAULT_STALE_MIN = 1440;
  // Quanto tempo o aparelho fica conectado sem pedir a senha (recarregar, arrastar, reabrir o app).
  const KEEP_OPTIONS = [
    { min: 0, label: 'não (pedir a senha sempre que abrir)' }, { min: 60, label: '1 hora' },
    { min: 480, label: '8 horas' }, { min: 1440, label: '1 dia' }, { min: 10080, label: '7 dias' },
  ];
  const DEFAULT_KEEP_MIN = 1440;
  const LOW_STALE_MIN = 30; // a partir daqui (para baixo) o painel avisa sobre o limite da API
  const MIN_FORCE_GAP_MS = 60 * 1000; // "Atualizar" vai à API no máximo 1x por minuto
  const KEEP_MS = 45 * 24 * 60 * 60 * 1000; // apaga dados guardados há mais de 45 dias
  const RATE_KEY = 'gch_rate_until';
  const MAX_HIT_PAGES = 5; // até 500 rotas/eventos por site
  const SERIES_SLOTS = 8;
  const BREAKDOWNS = ['sizes', 'systems', 'browsers', 'locations', 'toprefs', 'campaigns'];
  const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
  const HEAT_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Seg → Dom
  const SIZE_LABELS = {
    phone: 'Celular', largephone: 'Celular grande', tablet: 'Tablet',
    desktop: 'Computador', desktophd: 'Computador (tela grande)', unknown: 'Desconhecido',
  };

  /* ------------------------------------------------------------------------
     Utilitários
     ------------------------------------------------------------------------ */
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nf = new Intl.NumberFormat('pt-BR');
  const fmt = (n) => nf.format(Math.round(Number(n) || 0));
  const pctFmt = (v, d = 1) => `${(Number(v) || 0).toFixed(d).replace('.', ',')}%`;
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

  function readJSON(storage, key, fallback) {
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }
  function writeJSON(storage, key, value) {
    try {
      storage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }
  function debounce(fn, ms) {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  }

  const pad2 = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const fromKey = (k) => new Date(`${k}T12:00:00`);
  const shortDate = (k) => { const d = fromKey(k); return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`; };
  const longDate = (k) => { const d = fromKey(k); return `${WEEKDAYS[d.getDay()]}, ${shortDate(k)}/${d.getFullYear()}`; };
  const isoHour = (d) => d.toISOString().replace(/:\d{2}\.\d{3}Z$/, ':00Z');

  function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
  function ceilHour(d) {
    const x = new Date(d);
    const exact = x.getMinutes() === 0 && x.getSeconds() === 0 && x.getMilliseconds() === 0;
    x.setMinutes(0, 0, 0);
    if (!exact) x.setHours(x.getHours() + 1);
    return x;
  }

  function relDay(k) {
    if (!k) return '—';
    const diff = Math.round((startOfDay(new Date()) - startOfDay(fromKey(k))) / 86400000);
    if (diff <= 0) return 'hoje';
    if (diff === 1) return 'ontem';
    return `há ${diff} dias`;
  }

  function deltaInfo(cur, prev) {
    if (!prev && !cur) return { text: '–', cls: 'delta-flat', value: 0 };
    if (!prev) return { text: 'novo', cls: 'delta-up', value: Infinity };
    const v = ((cur - prev) / prev) * 100;
    const text = `${v > 0 ? '+' : ''}${pctFmt(v, Math.abs(v) < 10 ? 1 : 0)}`;
    return { text, cls: Math.abs(v) < 0.5 ? 'delta-flat' : v > 0 ? 'delta-up' : 'delta-down', value: v };
  }

  function niceMax(v) {
    if (v <= 4) return 4;
    const p = 10 ** Math.floor(Math.log10(v));
    const m = v / p;
    const step = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10;
    return step * p;
  }

  // Linhas por vez na lista de páginas/eventos: menos no celular, onde cada linha vira um cartão.
  const pageSize = () => (window.matchMedia && matchMedia('(max-width: 640px)').matches ? 10 : 25);

  /* ------------------------------------------------------------------------
     Estado
     ------------------------------------------------------------------------ */
  const savedPrefs = readJSON(localStorage, KEY.prefs, {});
  const state = {
    mode: 'none', // 'live' | 'demo' | 'snapshot'
    base: null, // { origin, gc, code }
    api: null,
    gen: 0,
    loading: false,
    progress: 0,
    lastUpdated: null,
    sites: [], // metadados + dados por site
    childWarning: null,
    newSites: [],
    removedSites: [],
    // Avisos fechados (✕) não voltam; avisos já vistos não contam no sininho. Guardados no navegador.
    dismissed: new Set(readJSON(localStorage, 'gch_alerts', {}).dismissed || []),
    seen: new Set(readJSON(localStorage, 'gch_alerts', {}).seen || []),
    errors: [],
    prefs: {
      days: savedPrefs.days ?? 30,
      customStart: savedPrefs.customStart || '',
      customEnd: savedPrefs.customEnd || '',
      metric: savedPrefs.metric || 'total',
      compare: savedPrefs.compare ?? true,
      activeOnly: savedPrefs.activeOnly ?? true, // só apps com registros no período
      staleMin: STALE_OPTIONS.some((o) => o.min === savedPrefs.staleMin) ? savedPrefs.staleMin : DEFAULT_STALE_MIN,
      keepMin: KEEP_OPTIONS.some((o) => o.min === savedPrefs.keepMin) ? savedPrefs.keepMin : DEFAULT_KEEP_MIN,
    },
    site: 'ALL',
    pathType: 'all',
    pathQuery: '',
    pathLimit: 25, // ajustado no início conforme a tela
    sitesSort: { key: 'total', dir: -1 },
    pathsSort: { key: 'count', dir: -1 },
    sitePrefs: readJSON(localStorage, KEY.sitePrefs, {}),
  };

  function savePrefs() { writeJSON(localStorage, KEY.prefs, state.prefs); }

  /* ------------------------------------------------------------------------
     Período
     ------------------------------------------------------------------------ */
  function computeRange() {
    const now = new Date();
    let start;
    let end;
    if (state.prefs.days === 'custom' && state.prefs.customStart && state.prefs.customEnd) {
      start = startOfDay(fromKey(state.prefs.customStart));
      end = startOfDay(fromKey(state.prefs.customEnd));
      if (end < start) [start, end] = [end, start];
      end.setDate(end.getDate() + 1);
      if (end > now) end = ceilHour(now);
    } else {
      const days = Number(state.prefs.days) || 30;
      start = startOfDay(now);
      start.setDate(start.getDate() - (days - 1));
      end = ceilHour(now);
    }
    const span = end - start;
    const prevEnd = new Date(start);
    const prevStart = new Date(start.getTime() - span);
    prevStart.setMinutes(0, 0, 0);

    const keys = [];
    for (let d = new Date(start); d < end; d.setDate(d.getDate() + 1)) keys.push(dayKey(d));
    return { start, end, prevStart, prevEnd, keys, hourly: keys.length === 1 };
  }

  /** Identifica o período escolhido (não a hora exata), para guardar um conjunto de dados por período. */
  function rangeId() {
    return state.prefs.days === 'custom' ? `c:${state.prefs.customStart}:${state.prefs.customEnd}` : `p:${Number(state.prefs.days) || 30}`;
  }
  /** Período dos dados que estão na tela (o dos dados guardados, se for o caso). */
  function currentRange() { return state.viewRange || computeRange(); }
  const serializeRange = (r) => ({ start: r.start.toISOString(), end: r.end.toISOString(), prevStart: r.prevStart.toISOString(), prevEnd: r.prevEnd.toISOString(), keys: r.keys, hourly: r.hourly });
  const reviveRange = (r) => ({ start: new Date(r.start), end: new Date(r.end), prevStart: new Date(r.prevStart), prevEnd: new Date(r.prevEnd), keys: r.keys, hourly: r.hourly });

  /** Dados guardados precisam ser buscados de novo? (mais de 1 dia, ou "Hoje" de outro dia) */
  function isStale(meta) {
    if (!meta) return true; // nada guardado para este período: precisa baixar
    const min = state.prefs.staleMin;
    if (!min) return false; // "nunca": só no botão Atualizar
    if (Date.now() - meta.at > min * 60 * 1000) return true;
    if (Number(state.prefs.days) === 1 && dayKey(new Date(meta.at)) !== dayKey(new Date())) return true;
    return false;
  }
  const staleLabel = (min) => STALE_OPTIONS.find((o) => o.min === min)?.label || '';

  function whenText(d) {
    if (!d) return '';
    const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const k = dayKey(d);
    const today = dayKey(new Date());
    const y = new Date(); y.setDate(y.getDate() - 1);
    if (k === today) return `hoje às ${hm}`;
    if (k === dayKey(y)) return `ontem às ${hm}`;
    const t = new Date(); t.setDate(t.getDate() + 1);
    if (k === dayKey(t)) return `amanhã às ${hm}`;
    return `${shortDate(k)} às ${hm}`;
  }

  /* ------------------------------------------------------------------------
     Endereço do site principal e dos sites
     ------------------------------------------------------------------------ */
  function parseBase(input) {
    const s = String(input || '').trim().toLowerCase().replace(/\/+$/, '');
    if (!s) throw new Error('Informe o site principal da conta.');
    if (/^https?:\/\//.test(s)) {
      const u = new URL(s);
      if (u.protocol !== 'https:') throw new Error('Use um endereço https.');
      const gc = u.hostname.endsWith('.goatcounter.com');
      return { origin: u.origin, gc, code: gc ? u.hostname.split('.')[0] : u.hostname, input: s };
    }
    if (s.endsWith('.goatcounter.com')) {
      const code = s.split('.')[0];
      return { origin: `https://${code}.goatcounter.com`, gc: true, code, input: s };
    }
    if (/^[a-z0-9][a-z0-9-]*$/.test(s)) return { origin: `https://${s}.goatcounter.com`, gc: true, code: s, input: s };
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(s)) return { origin: `https://${s}`, gc: false, code: s, input: s };
    throw new Error('Endereço inválido. Use o código (ex.: meusite) ou o endereço completo.');
  }

  function siteOrigin(base, site) {
    if (base.gc) return `https://${site.code}.goatcounter.com`;
    if (site.cname) return `https://${site.cname}`;
    return base.origin;
  }

  /* ------------------------------------------------------------------------
     Cliente da API com fila (4 req/s) e trava de limite (429)
     ------------------------------------------------------------------------ */
  class ApiError extends Error {
    constructor(status, message, retryAfter = 0) { super(message); this.status = status; this.retryAfter = retryAfter; }
  }

  // Momento até o qual a API recusa chamadas (limite atingido). Fica salvo para valer em
  // recarregamentos e outras abas: insistir só prolonga o bloqueio.
  let rateUntil = Number(localStorage.getItem(RATE_KEY)) || 0;
  function setRateLimited(seconds) {
    rateUntil = Date.now() + Math.max(30, seconds) * 1000;
    try { localStorage.setItem(RATE_KEY, String(rateUntil)); } catch { /* ignora */ }
  }
  const rateWaitSec = () => Math.max(0, Math.ceil((rateUntil - Date.now()) / 1000));
  function waitText(sec) {
    const m = Math.floor(sec / 60);
    const r = sec % 60;
    return m ? `${m} min${r ? ` ${r} s` : ''}` : `${r} s`;
  }
  function parseRetry(text, res) {
    const h = Number(res.headers.get('Retry-After') || res.headers.get('X-Rate-Limit-Reset'));
    if (h > 0) return h;
    const m = /try again in (?:(\d+)m)?([\d.]+)s/.exec(text || '');
    return m ? (Number(m[1] || 0) * 60 + Math.ceil(Number(m[2]))) : 120;
  }

  class GoatApi {
    constructor(token) {
      this.token = token;
      this.gap = 300; // ~3,3 req/s
      this.last = 0;
      this.chain = Promise.resolve();
    }

    get(url) {
      const run = async () => {
        for (let attempt = 0; ; attempt++) {
          if (rateWaitSec() > 0) {
            throw new ApiError(429, `limite de uso da API do GoatCounter atingido; tente de novo em ${waitText(rateWaitSec())}`, rateWaitSec());
          }
          const wait = Math.max(0, this.last + this.gap - Date.now());
          if (wait) await sleep(wait);
          this.last = Date.now();
          let res;
          try {
            res = await fetch(url, {
              headers: { Authorization: `Bearer ${this.token}` },
              credentials: 'omit',
              cache: 'no-store',
              referrerPolicy: 'no-referrer',
            });
          } catch {
            // O navegador esconde o motivo. Com o limite estourado, o GoatCounter recusa até a
            // checagem de CORS e isso parece "sem rede". Uma sonda sem token diferencia os casos.
            if (!navigator.onLine) throw new ApiError(0, 'sem internet');
            let reachable = false;
            try {
              await fetch(`${new URL(url).origin}/`, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
              reachable = true;
            } catch { /* fora do ar ou sem rede */ }
            if (reachable) {
              setRateLimited(300);
              throw new ApiError(429, `o GoatCounter recusou as chamadas (limite de uso da API); tente de novo em ${waitText(rateWaitSec())}`, rateWaitSec());
            }
            throw new ApiError(0, `sem conexão com ${new URL(url).host}`);
          }
          if (res.status === 429) {
            const sec = parseRetry(await res.text().catch(() => ''), res);
            if (sec <= 3 && attempt < 3) { await sleep(sec * 1000 + 300); continue; } // limite por segundo
            setRateLimited(sec);
            throw new ApiError(429, `limite de uso da API do GoatCounter atingido; tente de novo em ${waitText(rateWaitSec())}`, rateWaitSec());
          }
          const type = res.headers.get('content-type') || '';
          if (!res.ok) {
            const msg = res.status === 401 ? 'chave da API inválida ou apagada'
              : res.status === 403 ? 'a chave não tem permissão para esta leitura'
              : res.status === 404 ? 'site não encontrado'
              : `HTTP ${res.status}`;
            throw new ApiError(res.status, msg);
          }
          if (!type.includes('json')) throw new ApiError(res.status, 'resposta inesperada (o site existe?)');
          return res.json();
        }
      };
      const p = this.chain.then(run, run);
      this.chain = p.catch(() => {});
      return p;
    }
  }

  /* ------------------------------------------------------------------------
     Cache local (dados por site e período)
     ------------------------------------------------------------------------ */
  // Guarda no IndexedDB (cabe bem mais que o localStorage, que é dividido com os outros apps do
  // mesmo domínio). Uma cópia fica em memória para leitura imediata.
  const idb = (() => {
    let dbp = null;
    const open = () => (dbp ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('gch-hub', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
    const run = (mode, fn) => open().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const out = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }));
    return {
      all: () => run('readonly', (st) => ({ keys: st.getAllKeys(), vals: st.getAll() }))
        .then(({ keys, vals }) => Object.fromEntries(keys.result.map((k, i) => [k, vals.result[i]]))),
      put: (k, v) => run('readwrite', (st) => st.put(v, k)),
      del: (k) => run('readwrite', (st) => st.delete(k)),
      clear: () => run('readwrite', (st) => st.clear()),
    };
  })();

  let memCache = {};
  const cacheReady = (async () => {
    try { memCache = (await idb.all()) || {}; } catch { memCache = {}; }
    try { localStorage.removeItem(KEY.cache); } catch { /* versão antiga guardava aqui */ }
    const now = Date.now();
    for (const [k, e] of Object.entries(memCache)) {
      if (!e || now - e.at > KEEP_MS) { delete memCache[k]; idb.del(k).catch(() => {}); }
    }
  })();

  /** Dado guardado com no máximo `ttl` ms de idade; com ttl = Infinity devolve qualquer idade. */
  function cacheGet(key, ttl = Infinity) {
    const e = memCache[key];
    return e && Date.now() - e.at < ttl ? e.data : null;
  }
  const cacheAt = (key) => memCache[key]?.at || 0;
  function cacheSet(key, data) {
    const entry = { at: Date.now(), data };
    memCache[key] = entry;
    idb.put(key, entry).catch(() => { /* sem IndexedDB: fica só em memória */ });
  }
  function cacheClear() {
    memCache = {};
    idb.clear().catch(() => {});
  }

  /* ------------------------------------------------------------------------
     Leitura dos dados
     ------------------------------------------------------------------------ */
  // Resposta de /sites da validação no primeiro acesso: reaproveitada para não repetir a chamada.
  let prefetchedSites = null;
  async function discoverSites(api, base) {
    const fresh = prefetchedSites && prefetchedSites.origin === base.origin && Date.now() - prefetchedSites.at < 60000;
    const r = fresh ? prefetchedSites.data : await api.get(`${base.origin}/api/v0/sites`);
    prefetchedSites = null;
    const list = (r.sites || []).filter((s) => s && s.code && s.state !== 'd');
    const childWarning = list.length === 1 && list[0].parent ? { code: list[0].code, parent: list[0].parent } : null;
    const sites = list.map((s) => ({
      id: s.id,
      code: s.code,
      cname: s.cname || null,
      parent: s.parent || null,
      receivedData: Boolean(s.received_data),
      linkDomain: s.link_domain || '',
      createdAt: s.created_at || null,
      origin: siteOrigin(base, s),
    }));
    return { sites, childWarning };
  }

  async function fetchCore(api, site, range) {
    const o = site.origin;
    const q = `start=${encodeURIComponent(isoHour(range.start))}&end=${encodeURIComponent(isoHour(range.end))}`;
    const total = await api.get(`${o}/api/v0/stats/total?${q}`);

    const paths = [];
    const split = {}; // dia → { p, e }
    const exclude = [];
    let truncated = false;
    for (let page = 0; page < MAX_HIT_PAGES; page++) {
      const ex = exclude.length ? `&exclude_paths=${exclude.join(',')}` : '';
      const r = await api.get(`${o}/api/v0/stats/hits?${q}&limit=100${ex}`);
      for (const h of r.hits || []) {
        exclude.push(h.path_id);
        const isEvent = Boolean(h.event);
        paths.push({ id: h.path_id, path: String(h.path ?? ''), title: String(h.title ?? ''), event: isEvent, count: h.count || 0 });
        for (const st of h.stats || []) {
          const d = (split[st.day] ||= { p: 0, e: 0 });
          if (isEvent) d.e += st.daily || 0; else d.p += st.daily || 0;
        }
      }
      if (!r.more) { truncated = false; break; }
      truncated = true;
    }

    const days = {};
    for (const st of total.stats || []) {
      const s = split[st.day];
      const t = st.daily || 0;
      days[st.day] = { t, p: s ? s.p : t, e: s ? s.e : 0, h: (st.hourly || []).slice(0, 24) };
    }
    const totalAll = total.total || 0;
    const events = total.total_events || 0;
    return { total: totalAll, events, pages: Math.max(0, totalAll - events), days, paths, truncated };
  }

  /** Período anterior (para as variações e a linha tracejada). */
  async function fetchPrev(api, site, range) {
    const qp = `start=${encodeURIComponent(isoHour(range.prevStart))}&end=${encodeURIComponent(isoHour(range.prevEnd))}`;
    const prev = await api.get(`${site.origin}/api/v0/stats/total?${qp}`);
    const prevStats = (prev.stats || []).slice().sort((a, b) => a.day.localeCompare(b.day));
    const prevAll = prev.total || 0;
    const prevEvents = prev.total_events || 0;
    return {
      prevTotal: prevAll,
      prevEvents,
      prevPages: Math.max(0, prevAll - prevEvents),
      prevSeries: prevStats.map((st) => st.daily || 0),
      prevHourly: range.hourly && prevStats.length ? (prevStats[prevStats.length - 1].hourly || []).slice(0, 24) : null,
    };
  }

  const EMPTY_PREV = { prevTotal: 0, prevEvents: 0, prevPages: 0, prevSeries: [], prevHourly: null };
  const EMPTY_CORE = { total: 0, events: 0, pages: 0, days: {}, paths: [], truncated: false };

  function bdLabel(kind, s) {
    if (kind === 'sizes') return SIZE_LABELS[s.id] || s.name || s.id || 'Desconhecido';
    if (kind === 'toprefs') return s.name ? s.name : 'Direto / sem origem';
    return s.name || s.id || 'Desconhecido';
  }

  async function fetchBreakdown(api, site, range) {
    const q = `start=${encodeURIComponent(isoHour(range.start))}&end=${encodeURIComponent(isoHour(range.end))}`;
    const out = {};
    for (const kind of BREAKDOWNS) {
      try {
        const r = await api.get(`${site.origin}/api/v0/stats/${kind}?${q}&limit=10`);
        out[kind] = (r.stats || [])
          .filter((s) => (s.count || 0) > 0)
          .map((s) => ({ key: String(s.id ?? s.name ?? ''), name: bdLabel(kind, s), count: s.count || 0 }));
      } catch (e) {
        if (e.status === 401) throw e;
        out[kind] = null; // indisponível
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------------
     Carregamento (com descoberta de sites novos a cada atualização)
     ------------------------------------------------------------------------ */
  function knownSites() { return readJSON(localStorage, KEY.known, {}); }

  function trackSiteChanges(baseOrigin, sites) {
    const all = knownSites();
    const before = all[baseOrigin];
    const codes = sites.map((s) => s.code);
    if (Array.isArray(before)) {
      const added = codes.filter((c) => !before.includes(c));
      const removed = before.filter((c) => !codes.includes(c));
      if (added.length) state.newSites = [...new Set([...state.newSites, ...added])];
      if (removed.length) state.removedSites = [...new Set([...state.removedSites, ...removed])];
    }
    all[baseOrigin] = codes;
    writeJSON(localStorage, KEY.known, all);
  }

  function assignColors(sites) {
    // A cor segue o site (ordem de criação), não a posição no ranking.
    const byId = sites.slice().sort((a, b) => a.id - b.id);
    byId.forEach((s, i) => { s.color = i < SERIES_SLOTS ? `var(--s${i + 1})` : 'var(--s-other)'; });
  }

  let lastForced = 0;
  let rateRetryTimer = null;

  async function loadLive(force) {
    await cacheReady;
    if (state.mode !== 'live' || !state.base) return;
    const gen = ++state.gen;
    const origin = state.base.origin;
    const api = state.api;
    const rid = rangeId();
    const metaKey = `${origin}|${rid}|meta`;
    const meta = getMeta(origin, rid);

    if (force) {
      if (Date.now() - lastForced < MIN_FORCE_GAP_MS) {
        force = false; // evita gastar o limite da API com cliques repetidos
        toast('Os dados foram atualizados há menos de 1 minuto.', null, 3000);
      } else {
        lastForced = Date.now();
      }
    }
    const sitesSaved = readJSON(localStorage, KEY.sitesCache, null);
    const haveSites = sitesSaved && sitesSaved.origin === origin;
    // Vai à API só se pediu, se está velho ou se não há nada guardado.
    const network = force || isStale(meta) || !haveSites;
    const range = network || !meta ? computeRange() : reviveRange(meta.range);
    state.viewRange = range;

    const key = (site, kind) => `${site.origin}|${rid}|${kind}`;
    const combine = (core, prev) => (core ? { ...EMPTY_PREV, ...core, ...(prev || {}) } : null);

    state.loading = network;
    state.errors = [];
    state.rateLimited = 0;
    clearTimeout(rateRetryTimer);
    if (network) setProgress(0.03);
    renderStatus();

    try {
      // 1. Lista de sites: da API (procura sites novos) ou a guardada.
      let found = haveSites ? sitesSaved : null;
      if (network) {
        try {
          found = await discoverSites(api, state.base);
          writeJSON(localStorage, KEY.sitesCache, { origin, sites: found.sites, childWarning: found.childWarning });
          trackSiteChanges(origin, found.sites);
        } catch (e) {
          if (e.status === 401) { tokenRejected(); return; }
          if (e.status === 429) state.rateLimited = e.retryAfter || rateWaitSec();
          if (!haveSites) throw e;
          found = sitesSaved;
          if (e.status !== 429) state.errors.push(`Lista de sites indisponível (${e.message}); usando a lista guardada.`);
        }
      }
      if (gen !== state.gen) return;

      // 2. Mostra na hora tudo o que está guardado (de qualquer idade).
      state.childWarning = found.childWarning;
      state.sites = found.sites.map((m) => ({
        ...m,
        data: combine(cacheGet(key(m, 'core')), cacheGet(key(m, 'prev'))),
        breakdown: cacheGet(key(m, 'bd')),
        error: null,
      }));
      assignColors(state.sites);
      state.lastUpdated = meta ? new Date(meta.at) : null;
      renderAll();
      if (state.rateLimited) throw new ApiError(429, 'limite', state.rateLimited);

      const visible = state.sites.filter((s) => !isHidden(s.code));
      // Site que nunca recebeu dados não gasta chamadas: os números são zero.
      for (const site of visible) {
        if (!site.receivedData) { site.data = { ...EMPTY_CORE, ...EMPTY_PREV }; site.breakdown = Object.fromEntries(BREAKDOWNS.map((k) => [k, []])); }
      }
      const active = visible.filter((s) => s.receivedData);
      const needCore = active.filter((s) => network || !cacheGet(key(s, 'core')));
      if (needCore.length) { state.loading = true; setProgress(0.05); renderStatus(); }
      let done = 0;
      const steps = needCore.length + (state.breakdownsWanted ? active.length : 0) || 1;
      const tick = () => { done++; setProgress(0.05 + (done / steps) * 0.95); };

      // 3. Números principais + período anterior (o anterior é reaproveitado se for o mesmo período).
      const psIso = isoHour(range.prevStart);
      for (const site of needCore) {
        try {
          const core = await fetchCore(api, site, range);
          cacheSet(key(site, 'core'), core);
          let prev = cacheGet(key(site, 'prev'));
          if (!prev || prev.ps !== psIso) {
            prev = { ...(await fetchPrev(api, site, range)), ps: psIso };
            cacheSet(key(site, 'prev'), prev);
          }
          site.data = combine(core, prev);
          site.error = null;
        } catch (e) {
          if (e.status === 401) { tokenRejected(); return; }
          if (e.status === 429) throw e;
          site.error = e.message;
        }
        if (gen !== state.gen) return;
        tick();
        scheduleRender();
      }
      if (network) {
        cacheSet(metaKey, { range: serializeRange(range) });
        state.lastUpdated = new Date();
      }

      // 4. Detalhamentos: só quando a seção aparece na tela. Valem enquanto forem
      //    mais novos que os números principais do mesmo site.
      if (state.breakdownsWanted) {
        for (const site of active) {
          const bdKey = key(site, 'bd');
          const valid = site.breakdown && cacheAt(bdKey) >= cacheAt(key(site, 'core')) - 5 * 60 * 1000;
          if (site.error || valid) { tick(); continue; }
          if (site.data && site.data.total === 0) { site.breakdown = Object.fromEntries(BREAKDOWNS.map((k) => [k, []])); tick(); continue; }
          if (!state.loading) { state.loading = true; renderStatus(); }
          try {
            site.breakdown = await fetchBreakdown(api, site, range);
            cacheSet(bdKey, site.breakdown);
          } catch (e) {
            if (e.status === 401) { tokenRejected(); return; }
            if (e.status === 429) throw e;
            site.breakdown = Object.fromEntries(BREAKDOWNS.map((k) => [k, null]));
          }
          if (gen !== state.gen) return;
          tick();
          scheduleRender();
        }
      }
    } catch (e) {
      if (gen !== state.gen) return;
      if (e.status === 429) {
        state.rateLimited = e.retryAfter || rateWaitSec() || 120;
        // Tenta de novo sozinho quando o bloqueio acabar.
        rateRetryTimer = setTimeout(() => { if (state.mode === 'live') loadLive(false); }, (rateWaitSec() + 3) * 1000);
      } else {
        state.errors.push(`Não foi possível carregar: ${e.message}.`);
      }
    } finally {
      if (gen === state.gen) {
        state.loading = false;
        setProgress(1);
        renderAll();
      }
    }
  }

  /** Registro do último download do período: { at, range } (at = quando foi guardado). */
  function getMeta(origin, rid) {
    const k = `${origin}|${rid}|meta`;
    const d = cacheGet(k);
    return d && d.range ? { range: d.range, at: cacheAt(k) } : null;
  }

  /** Atualiza sozinho só quando os dados guardados passaram de 1 dia (sem gastar chamadas à toa). */
  function maybeAutoRefresh() {
    if (state.mode !== 'live' || state.loading || !navigator.onLine || document.hidden || !state.base) return;
    if (isStale(getMeta(state.base.origin, rangeId()))) loadLive(false);
  }

  // Detalhamentos só carregam quando a pessoa rola até eles (economiza ~6 chamadas por site).
  function watchBreakdowns() {
    const el = $('breakdowns');
    const want = () => {
      if (state.breakdownsWanted) return;
      state.breakdownsWanted = true;
      if (state.mode === 'live' && !state.loading) loadLive(false);
    };
    if (!('IntersectionObserver' in window)) { want(); return; }
    new IntersectionObserver((entries, obs) => {
      if (entries.some((en) => en.isIntersecting)) { want(); obs.disconnect(); }
    }, { rootMargin: '200px' }).observe(el);
  }

  const rangeKey = (r) => `${isoHour(r.start)}|${isoHour(r.end)}`;

  function refresh(force = false) {
    if (state.mode === 'live') return loadLive(force);
    if (state.mode === 'demo') {
      state.gen++;
      state.viewRange = null;
      state.sites = makeDemo(computeRange());
      assignColors(state.sites);
      state.lastUpdated = new Date();
      renderAll();
    }
    return Promise.resolve();
  }

  /* ------------------------------------------------------------------------
     Demonstração (dados fictícios, mesmo formato dos dados reais)
     ------------------------------------------------------------------------ */
  function seeded(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) { h = Math.imul(h ^ str.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
    return () => {
      h = Math.imul(h ^ (h >>> 16), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      return ((h ^= h >>> 16) >>> 0) / 4294967296;
    };
  }

  function makeDemo(range) {
    const defs = [
      { id: 1, code: 'blog', w: 1.5, ev: 0.25, paths: [['/', 'Início', 0, 0.42], ['/posts/primeiros-passos', 'Primeiros passos', 0, 0.33], ['/sobre', 'Sobre', 0, 0.25], ['newsletter/inscricao', 'Inscrição na newsletter', 1, 0.6], ['post/compartilhar', 'Post compartilhado', 1, 0.4]] },
      { id: 2, code: 'loja-online', w: 1.25, ev: 0.45, paths: [['/', 'Vitrine', 0, 0.5], ['/produto', 'Página de produto', 0, 0.35], ['/carrinho', 'Carrinho', 0, 0.15], ['carrinho/adicionar', 'Produto no carrinho', 1, 0.55], ['checkout/concluido', 'Compra concluída', 1, 0.2], ['busca/usada', 'Busca usada', 1, 0.25]] },
      { id: 3, code: 'app-tarefas', w: 1.0, ev: 0.65, paths: [['/', 'Lista de tarefas', 0, 0.7], ['/ajustes', 'Ajustes', 0, 0.3], ['tarefa/criada', 'Tarefa criada', 1, 0.5], ['tarefa/concluida', 'Tarefa concluída', 1, 0.38], ['app/instalado', 'App instalado', 1, 0.12]] },
      { id: 4, code: 'docs', w: 0.8, ev: 0.1, paths: [['/', 'Documentação', 0, 0.4], ['/guia/instalacao', 'Instalação', 0, 0.35], ['/api', 'Referência da API', 0, 0.25], ['codigo/copiado', 'Código copiado', 1, 1]] },
      { id: 5, code: 'jogo-palavras', w: 0.7, ev: 0.7, paths: [['/', 'Desafio do dia', 0, 1], ['partida/vitoria', 'Vitória', 1, 0.45], ['partida/derrota', 'Derrota', 1, 0.3], ['resultado/compartilhado', 'Resultado compartilhado', 1, 0.25]] },
      { id: 6, code: 'portfolio', w: 0.35, ev: 0.15, paths: [['/', 'Início', 0, 0.6], ['/projetos', 'Projetos', 0, 0.4], ['contato/enviado', 'Contato enviado', 1, 1]] },
      { id: 7, code: 'novo-projeto', w: 0, ev: 0, paths: [] },
    ];
    const keys = range.keys;
    const profile = (h) => (h <= 5 ? 0.1 : h <= 8 ? 0.5 : h <= 11 ? 0.9 : h <= 14 ? 1.1 : h <= 18 ? 0.85 : h <= 22 ? 1.25 : 0.5);
    const profSum = Array.from({ length: 24 }, (_, h) => profile(h)).reduce((a, b) => a + b, 0);

    return defs.map((def) => {
      const rnd = seeded(def.code + keys[0] + keys.length);
      const meta = { id: def.id, code: def.code, cname: null, parent: def.id === 1 ? null : 1, receivedData: def.w > 0, linkDomain: '', origin: '', demo: true };
      if (!def.w) return { ...meta, data: { total: 0, events: 0, pages: 0, prevTotal: 0, prevEvents: 0, prevPages: 0, days: {}, prevSeries: [], prevHourly: null, paths: [], truncated: false }, breakdown: Object.fromEntries(BREAKDOWNS.map((k) => [k, []])) };

      const days = {};
      let total = 0;
      let events = 0;
      keys.forEach((k, i) => {
        const dow = fromKey(k).getDay();
        const weekend = dow === 0 || dow === 6 ? 1.3 : 1;
        const trend = 1 + (i / Math.max(1, keys.length)) * 0.2;
        const t = Math.round(60 * def.w * weekend * trend * (0.75 + rnd() * 0.5));
        const e = Math.round(t * def.ev);
        const h = Array.from({ length: 24 }, (_, hr) => Math.round((t * profile(hr)) / profSum * (0.7 + rnd() * 0.6)));
        days[k] = { t, p: t - e, e, h };
        total += t;
        events += e;
      });
      const prevSeries = keys.map(() => Math.round(60 * def.w * (0.65 + rnd() * 0.45)));
      const prevTotal = prevSeries.reduce((a, b) => a + b, 0);
      const pages = total - events;
      const paths = def.paths.map(([path, title, ev, share], i) => ({
        id: def.id * 100 + i, path, title, event: Boolean(ev), count: Math.max(1, Math.round((ev ? events : pages) * share)),
      }));
      const bd = (pairs) => pairs.map(([key, name, share]) => ({ key, name, count: Math.round(total * share) }));
      return {
        ...meta,
        data: {
          total, events, pages,
          prevTotal, prevEvents: Math.round(prevTotal * def.ev), prevPages: prevTotal - Math.round(prevTotal * def.ev),
          days, prevSeries, prevHourly: range.hourly ? Array.from({ length: 24 }, (_, hr) => Math.round(prevTotal * profile(hr) / profSum)) : null,
          paths, truncated: false,
        },
        breakdown: {
          sizes: bd([['phone', 'Celular', 0.62], ['desktophd', 'Computador (tela grande)', 0.2], ['desktop', 'Computador', 0.12], ['tablet', 'Tablet', 0.06]]),
          systems: bd([['Android', 'Android', 0.55], ['iOS', 'iOS', 0.2], ['Windows', 'Windows', 0.17], ['Linux', 'Linux', 0.05], ['macOS', 'macOS', 0.03]]),
          browsers: bd([['Chrome', 'Chrome', 0.7], ['Safari', 'Safari', 0.17], ['Firefox', 'Firefox', 0.08], ['Edge', 'Edge', 0.05]]),
          locations: bd([['BR', 'Brazil', 0.86], ['PT', 'Portugal', 0.08], ['US', 'United States', 0.06]]),
          toprefs: bd([['', 'Direto / sem origem', 0.62], ['google', 'www.google.com', 0.2], ['wa', 'web.whatsapp.com', 0.12], ['gh', 'github.com', 0.06]]),
          campaigns: def.code === 'loja-online' ? bd([['black-friday', 'black-friday', 0.08]]) : [],
        },
      };
    });
  }

  /* ------------------------------------------------------------------------
     Preferências por site (nome de exibição, visível/oculto)
     ------------------------------------------------------------------------ */
  const isHidden = (code) => Boolean(state.sitePrefs[code]?.hidden);
  const siteName = (s) => state.sitePrefs[s.code]?.alias || s.code;
  const visibleSites = () => state.sites.filter((s) => !isHidden(s.code));
  // Teve movimento no período? Sem dados ainda (carregando) ou com erro conta como sim, para não sumir à toa.
  const hasActivity = (s) => !s.data || Boolean(s.error) || s.data.total > 0;
  // Sites mostrados no painel: os visíveis, menos os parados quando "só apps com movimento" está ligado.
  // O site escolhido no seletor fica sempre, para a tela não esvaziar de repente.
  // A busca na API continua usando visibleSites(), para um app parado voltar quando tiver movimento.
  const shownSites = () => (state.prefs.activeOnly
    ? visibleSites().filter((s) => s.code === state.site || hasActivity(s))
    : visibleSites());
  const scopeSites = () => shownSites().filter((s) => state.site === 'ALL' || s.code === state.site);

  /* ------------------------------------------------------------------------
     Renderização
     ------------------------------------------------------------------------ */
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderAll(); });
  }

  function renderAll() {
    renderStatus();
    renderSiteSelect();
    renderAlerts();
    renderKpis();
    renderTimeline();
    renderSitesTable();
    renderPaths();
    renderHeatmap();
    renderBreakdowns();
  }

  function setProgress(p) {
    state.progress = p;
    const bar = $('progressBar');
    bar.style.width = `${Math.round(p * 100)}%`;
    if (p >= 1) setTimeout(() => { if (!state.loading) bar.style.width = '0'; }, 400);
    $('refreshIcon').classList.toggle('spin', state.loading);
  }

  function renderStatus() {
    const badge = $('modeBadge');
    const line = $('statusLine');
    const labels = { live: ['Ao vivo', 'badge badge-live'], demo: ['Demo', 'badge badge-demo'], snapshot: ['Snapshot', 'badge badge-snap'] };
    const [text, cls] = labels[state.mode] || ['—', 'badge'];
    badge.textContent = text;
    badge.className = cls;

    const n = visibleSites().length;
    const when = state.lastUpdated ? state.lastUpdated.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : null;
    let msg;
    if (state.mode === 'live') {
      msg = state.loading
        ? `Atualizando ${state.base?.code || ''}… ${Math.round(state.progress * 100)}%`
        : state.rateLimited
        ? `Aguardando o limite da API · ${n} site${n === 1 ? '' : 's'}${state.lastUpdated ? ` · dados de ${whenText(state.lastUpdated)}` : ''}`
        : `${n} site${n === 1 ? '' : 's'} · conta ${state.base?.code || ''}${state.lastUpdated ? ` · dados de ${whenText(state.lastUpdated)}` : ''}`;
    } else if (state.mode === 'demo') {
      msg = 'Dados fictícios para conhecer o painel';
    } else if (state.mode === 'snapshot') {
      msg = `Snapshot importado${state.snapshotName ? `: ${state.snapshotName}` : ''}`;
    } else {
      msg = '';
    }
    line.textContent = msg;
  }

  function renderSiteSelect() {
    const sel = $('siteSelect');
    const sites = shownSites();
    if (state.site !== 'ALL' && !sites.some((s) => s.code === state.site)) state.site = 'ALL';
    sel.innerHTML = `<option value="ALL">Todos os sites (${sites.length})</option>${sites
      .slice()
      .sort((a, b) => siteName(a).localeCompare(siteName(b)))
      .map((s) => `<option value="${esc(s.code)}">${esc(siteName(s))}</option>`)
      .join('')}`;
    sel.value = state.site;
  }

  function renderAlerts() {
    const items = [];
    const add = (id, kind, html, action) => { if (!state.dismissed.has(id)) items.push({ id, kind, html, action }); };

    if (state.childWarning) {
      add('child', 'warn', `Você entrou pelo site <strong>${esc(state.childWarning.code)}</strong>, que é um site filho. Só ele aparece. Para ver todos, entre com o <strong>site principal</strong> da conta.`);
    }
    for (const code of state.newSites) add(`new:${code}`, 'info', `<span class="icon">＋</span>Site novo encontrado na conta: <strong>${esc(code)}</strong>. Ele já entrou no painel.`);
    for (const code of state.removedSites) add(`rm:${code}`, 'warn', `O site <strong>${esc(code)}</strong> não aparece mais na conta.`);
    if (state.rateLimited && state.mode === 'live') {
      const sec = rateWaitSec();
      add(`rate:${Math.round(rateUntil / 60000)}`, 'warn', `<strong>Limite de uso da API do GoatCounter atingido.</strong> Ele soma todos os aparelhos da sua internet (cerca de 500 chamadas a cada poucos minutos). ${state.sites.some((s) => s.data) ? 'Mostrando os últimos dados salvos. ' : ''}${sec ? `O painel tenta de novo sozinho em ${esc(waitText(sec))}.` : 'Tentando de novo…'}`);
    }
    for (const e of state.errors) add(`err:${e}`, 'error', esc(e));

    if (state.mode !== 'none' && !state.loading) {
      // "Sem registros" só faz sentido em períodos de 7 dias ou mais (em "Hoje" é normal).
      const longRange = currentRange().keys.length >= 7;
      const zero = [];
      for (const s of visibleSites()) {
        if (s.error) {
          add(`siteerr:${s.code}`, 'error', `Não foi possível ler <strong>${esc(siteName(s))}</strong>: ${esc(s.error)}.`);
        } else if (!s.receivedData) {
          add(`nodata:${s.code}`, 'warn', `<strong>${esc(siteName(s))}</strong> nunca recebeu dados. Confira se o app envia para <code>${esc(s.code)}.goatcounter.com/count</code>, com o mesmo nome do site.`);
        } else if (s.data && s.data.total === 0) {
          if (longRange) zero.push(s);
        } else if (s.data && s.data.prevTotal >= 20 && s.data.total < s.data.prevTotal * 0.5) {
          const d = deltaInfo(s.data.total, s.data.prevTotal);
          add(`drop:${s.code}:${rangeId()}:${state.lastUpdated ? dayKey(state.lastUpdated) : ''}`, 'warn', `<strong>${esc(siteName(s))}</strong> caiu ${esc(d.text)} em relação ao período anterior.`);
        }
      }
      if (zero.length) {
        add(`zero:${zero.map((s) => s.code).join(',')}:${rangeId()}`, 'warn', `Sem registros neste período: ${zero.map((s) => `<strong>${esc(siteName(s))}</strong>`).join(', ')}.`);
      }
    }

    state.alertItems = items;
    const fresh = items.filter((a) => !state.seen.has(a.id));
    const old = items.filter((a) => state.seen.has(a.id));
    const row = (a, isOld) => `<div class="alert alert-${a.kind} alert-row${isOld ? ' alert-seen' : ''}" data-alert="${esc(a.id)}"><span>${a.html}</span><button type="button" class="btn btn-ghost btn-sm" data-dismiss="${esc(a.id)}" aria-label="Fechar aviso" title="Fechar (não aparece mais)">✕</button></div>`;
    $('alerts').innerHTML = items.length
      ? `${fresh.map((a) => row(a, false)).join('')}${old.length ? `<p class="alerts-sep">Já vistos</p>${old.map((a) => row(a, true)).join('')}` : ''}`
      : '<p class="empty">Nenhum aviso. Tudo certo por aqui.</p>';
    $('alertsClearAll').classList.toggle('hidden', !items.length);

    // Sininho: só conta os avisos que a pessoa ainda não viu.
    const badge = $('alertsBadge');
    badge.textContent = fresh.length > 9 ? '9+' : String(fresh.length);
    badge.classList.toggle('hidden', !fresh.length);
    badge.classList.toggle('badge-count-bad', fresh.some((a) => a.kind === 'error' || a.id.startsWith('rate:')));
    $('alertsBtn').setAttribute('aria-label', fresh.length ? `Avisos: ${fresh.length} novo${fresh.length === 1 ? '' : 's'}` : 'Avisos');
  }

  function saveAlerts() {
    // Guarda só os mais recentes, para a lista não crescer sem fim.
    writeJSON(localStorage, 'gch_alerts', { dismissed: [...state.dismissed].slice(-300), seen: [...state.seen].slice(-300) });
  }

  function openAlerts() {
    renderAlerts();
    $('alertsDialog').showModal();
    // Abriu o painel: tudo o que está na lista passa a contar como visto.
    for (const a of state.alertItems || []) state.seen.add(a.id);
    saveAlerts();
    const badge = $('alertsBadge');
    badge.classList.add('hidden');
    $('alertsBtn').setAttribute('aria-label', 'Avisos');
  }

  function aggregate(sites) {
    const range = currentRange();
    const out = { total: 0, pages: 0, events: 0, prevTotal: 0, prevPages: 0, prevEvents: 0, loaded: 0 };
    const byDay = Object.fromEntries(range.keys.map((k) => [k, { t: 0, p: 0, e: 0 }]));
    for (const s of sites) {
      if (!s.data) continue;
      out.loaded++;
      out.total += s.data.total;
      out.pages += s.data.pages;
      out.events += s.data.events;
      out.prevTotal += s.data.prevTotal;
      out.prevPages += s.data.prevPages;
      out.prevEvents += s.data.prevEvents;
      for (const [k, v] of Object.entries(s.data.days)) {
        if (!byDay[k]) continue;
        byDay[k].t += v.t;
        byDay[k].p += v.p;
        byDay[k].e += v.e;
      }
    }
    return { ...out, byDay, range };
  }

  function setDelta(el, cur, prev) {
    const d = deltaInfo(cur, prev);
    el.textContent = d.text;
    el.className = `delta ${d.cls}`;
  }

  function renderKpis() {
    const sites = scopeSites();
    const a = aggregate(sites);
    const empty = a.loaded === 0;
    $('kpiPages').textContent = empty ? '–' : fmt(a.pages);
    $('kpiEvents').textContent = empty ? '–' : fmt(a.events);
    setDelta($('kpiPagesDelta'), a.pages, a.prevPages);
    setDelta($('kpiEventsDelta'), a.events, a.prevEvents);

    const nDays = a.range.keys.length || 1;
    $('kpiAvg').textContent = empty ? '–' : fmt(a.total / nDays);
    $('kpiAvgFoot').textContent = `visitas + eventos por dia (${nDays} dia${nDays === 1 ? '' : 's'})`;

    let best = null;
    for (const [k, v] of Object.entries(a.byDay)) if (!best || v.t > best.v) best = { k, v: v.t };
    $('kpiBest').textContent = empty || !best || !best.v ? '–' : fmt(best.v);
    $('kpiBestFoot').textContent = best && best.v ? longDate(best.k) : 'sem registros';

    const vis = visibleSites();
    const active = vis.filter((s) => s.data && s.data.total > 0).length;
    $('kpiSites').textContent = vis.length ? `${active}/${vis.length}` : '–';
    $('kpiSitesFoot').textContent = 'com registros no período';
  }

  /* ---------- Gráfico de evolução ---------- */
  function renderTimeline() {
    const svg = $('timelineSvg');
    const box = $('timelineBox');
    const legendEl = $('timelineLegend');
    const range = currentRange();
    const metric = range.hourly ? 'total' : state.prefs.metric;
    const metricLabel = { total: 'Registros', pages: 'Visitas', events: 'Eventos' }[metric];
    const sites = scopeSites().filter((s) => s.data);

    document.querySelectorAll('#metricSeg button').forEach((b) => {
      b.disabled = range.hourly && b.dataset.metric !== 'total';
      b.setAttribute('aria-pressed', String(b.dataset.metric === metric));
    });

    const xs = range.hourly ? Array.from({ length: 24 }, (_, h) => h) : range.keys;
    const valueOf = (s, i) => {
      if (range.hourly) return s.data.days[range.keys[0]]?.h?.[i] || 0;
      const d = s.data.days[xs[i]];
      return d ? d[metric === 'total' ? 't' : metric === 'pages' ? 'p' : 'e'] : 0;
    };

    const series = [];
    if (state.site === 'ALL' && sites.length > 1) {
      const totals = xs.map((_, i) => sites.reduce((acc, s) => acc + valueOf(s, i), 0));
      series.push({ name: 'Todos os sites', color: 'var(--text-secondary)', values: totals, area: true });
      sites
        .slice()
        .sort((a, b) => b.data.total - a.data.total)
        .slice(0, 4)
        .forEach((s) => series.push({ name: siteName(s), color: s.color, values: xs.map((_, i) => valueOf(s, i)) }));
    } else if (sites.length) {
      const s = sites[0];
      series.push({ name: siteName(s), color: s.color, values: xs.map((_, i) => valueOf(s, i)), area: true });
    }

    // Período anterior (só para o total): linha tracejada.
    if (state.prefs.compare && metric === 'total' && sites.length) {
      const prevVals = xs.map((_, i) => sites.reduce((acc, s) => {
        if (range.hourly) return acc + (s.data.prevHourly?.[i] || 0);
        return acc + (s.data.prevSeries?.[i] || 0);
      }, 0));
      if (prevVals.some((v) => v > 0)) series.push({ name: 'Período anterior', color: 'var(--text-muted)', values: prevVals, dashed: true });
    }

    $('timelineSub').textContent = range.hourly
      ? 'Registros por hora hoje (visitas + eventos)'
      : `${metricLabel} por dia${state.site === 'ALL' ? ' — todos os sites e os 4 maiores' : ''}`;

    legendEl.innerHTML = series.length > 1
      ? series.map((s) => `<span class="legend-item"><span class="legend-swatch${s.dashed ? ' dashed' : ''}" style="background:${s.color}"></span>${esc(s.name)}</span>`).join('')
      : '';

    const width = Math.max(320, box.clientWidth || 800);
    const narrow = width < 560;
    const height = narrow ? 220 : 280;
    const pad = { top: 14, right: narrow ? 8 : 16, bottom: 30, left: narrow ? 40 : 52 };
    const pw = width - pad.left - pad.right;
    const ph = height - pad.top - pad.bottom;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('height', String(height));

    if (!series.length) {
      svg.innerHTML = `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" style="fill:var(--text-secondary);font-size:13px">${state.loading ? 'Carregando…' : 'Sem dados para mostrar'}</text>`;
      return;
    }

    const max = niceMax(Math.max(1, ...series.flatMap((s) => s.values)));
    const n = xs.length;
    const x = (i) => pad.left + (n > 1 ? (i / (n - 1)) * pw : pw / 2);
    const y = (v) => pad.top + ph - (v / max) * ph;

    let out = '';
    for (let t = 0; t <= 4; t++) {
      const v = (max / 4) * t;
      const yy = y(v);
      out += `<line x1="${pad.left}" x2="${width - pad.right}" y1="${yy}" y2="${yy}" style="stroke:${t === 0 ? 'var(--axis)' : 'var(--grid)'};stroke-width:1" />`;
      out += `<text x="${pad.left - 8}" y="${yy + 4}" text-anchor="end" class="num" style="fill:var(--text-muted);font-size:10px">${fmt(v)}</text>`;
    }
    const every = Math.max(1, Math.ceil(n / (narrow ? 4 : 8)));
    xs.forEach((xv, i) => {
      if (i % every !== 0 && i !== n - 1) return;
      if (i === n - 1 && i % every !== 0 && (n - 1) % every < every / 2) return; // evita rótulo colado
      const label = range.hourly ? `${pad2(xv)}h` : shortDate(xv);
      out += `<text x="${x(i)}" y="${height - 8}" text-anchor="middle" style="fill:var(--text-muted);font-size:10px">${label}</text>`;
    });

    for (const s of series) {
      const pts = s.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
      if (s.area && pts.length > 1) {
        out += `<path d="M${pts.join('L')}L${x(n - 1).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z" style="fill:${s.color};fill-opacity:0.12;stroke:none" />`;
      }
      if (pts.length > 1) {
        out += `<path d="M${pts.join('L')}" style="fill:none;stroke:${s.color};stroke-width:2;stroke-linejoin:round;stroke-linecap:round${s.dashed ? ';stroke-dasharray:5 4' : ''}" />`;
      } else {
        out += `<circle cx="${x(0)}" cy="${y(s.values[0])}" r="4" style="fill:${s.color}" />`;
      }
    }

    out += `<line id="tlGuide" x1="0" x2="0" y1="${pad.top}" y2="${pad.top + ph}" style="stroke:var(--text-secondary);stroke-width:1;stroke-dasharray:2 3;opacity:0" />`;
    out += `<g id="tlDots"></g>`;
    out += `<rect id="tlHit" x="${pad.left - 6}" y="${pad.top}" width="${pw + 12}" height="${ph}" style="fill:transparent;cursor:crosshair" />`;
    svg.innerHTML = out;

    const hit = svg.querySelector('#tlHit');
    const guide = svg.querySelector('#tlGuide');
    const dots = svg.querySelector('#tlDots');
    const move = (ev) => {
      const pt = ev.touches ? ev.touches[0] : ev;
      const rect = svg.getBoundingClientRect();
      const sx = ((pt.clientX - rect.left) / rect.width) * width;
      const i = n > 1 ? Math.max(0, Math.min(n - 1, Math.round(((sx - pad.left) / pw) * (n - 1)))) : 0;
      guide.setAttribute('x1', x(i));
      guide.setAttribute('x2', x(i));
      guide.style.opacity = '0.8';
      dots.innerHTML = series.map((s) => `<circle cx="${x(i)}" cy="${y(s.values[i])}" r="4" style="fill:${s.color};stroke:var(--bg-surface);stroke-width:2" />`).join('');
      const title = range.hourly ? `${longDate(range.keys[0])}, ${pad2(xs[i])}h` : longDate(xs[i]);
      showTooltip(pt, `<div class="tt-title">${esc(title)}</div>${series
        .map((s) => `<div class="tt-row"><span class="tt-key"><span class="dot" style="background:${s.color}"></span>${esc(s.name)}</span><strong class="num">${fmt(s.values[i])}</strong></div>`)
        .join('')}`);
    };
    const leave = () => { guide.style.opacity = '0'; dots.innerHTML = ''; hideTooltip(); };
    hit.addEventListener('mousemove', move);
    hit.addEventListener('touchstart', move, { passive: true });
    hit.addEventListener('touchmove', move, { passive: true });
    hit.addEventListener('mouseleave', leave);
    hit.addEventListener('touchend', leave);
  }

  /* ---------- Tabela de sites ---------- */
  function sparkline(site, keys) {
    if (!site.data || keys.length < 2) return '<span class="muted">—</span>';
    const vals = keys.map((k) => site.data.days[k]?.t || 0);
    const max = Math.max(1, ...vals);
    const w = 96;
    const h = 24;
    const pts = vals.map((v, i) => `${((i / (vals.length - 1)) * (w - 2) + 1).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(' ');
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" style="fill:none;stroke:${site.color};stroke-width:1.6;stroke-linejoin:round;stroke-linecap:round" /></svg>`;
  }

  function lastDay(site) {
    if (!site.data) return null;
    const keys = Object.keys(site.data.days).filter((k) => site.data.days[k].t > 0).sort();
    return keys[keys.length - 1] || null;
  }

  function renderSitesTable() {
    const body = $('sitesBody');
    const range = currentRange();
    const sites = shownSites();
    const hiddenCount = state.sites.length - visibleSites().length;
    const idleCount = visibleSites().length - sites.length;
    $('sitesCount').textContent = `${sites.length} site${sites.length === 1 ? '' : 's'}`
      + `${idleCount ? ` · ${idleCount} sem movimento` : ''}`
      + `${hiddenCount ? ` · ${hiddenCount} oculto${hiddenCount === 1 ? '' : 's'}` : ''}`;
    $('activeOnlyToggle').checked = Boolean(state.prefs.activeOnly);

    if (!sites.length) {
      const msg = state.loading ? 'Procurando os sites da conta…'
        : idleCount ? 'Nenhum app teve movimento neste período. Desmarque “Só apps com movimento” para ver todos.'
        : 'Nenhum site para mostrar.';
      body.innerHTML = `<tr><td colspan="8" class="empty">${msg}</td></tr>`;
      return;
    }

    const grand = sites.reduce((acc, s) => acc + (s.data ? s.data.total : 0), 0);
    const rows = sites.map((s) => {
      const d = s.data;
      const delta = d ? deltaInfo(d.total, d.prevTotal) : null;
      return { s, d, delta, last: lastDay(s) };
    });
    const { key, dir } = state.sitesSort;
    const val = (r) => {
      switch (key) {
        case 'name': return siteName(r.s).toLowerCase();
        case 'pages': return r.d ? r.d.pages : -1;
        case 'events': return r.d ? r.d.events : -1;
        case 'delta': return r.delta ? (Number.isFinite(r.delta.value) ? r.delta.value : 1e9) : -1e9;
        case 'last': return r.last || '';
        default: return r.d ? r.d.total : -1;
      }
    };
    rows.sort((a, b) => { const va = val(a); const vb = val(b); return (va > vb ? 1 : va < vb ? -1 : 0) * dir; });
    document.querySelectorAll('#sitesTable th[data-sort]').forEach((th) => {
      if (th.dataset.sort === key) th.setAttribute('aria-sort', dir > 0 ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
    });

    body.innerHTML = rows.map(({ s, d, delta, last }) => {
      const alias = state.sitePrefs[s.code]?.alias;
      const status = s.error ? '<span class="pill pill-bad">erro</span>'
        : !s.receivedData ? '<span class="pill pill-warn">nunca recebeu dados</span>'
        : d && d.total === 0 ? '<span class="pill">sem registros</span>' : '';
      const link = s.origin ? ` <a href="${esc(s.origin)}" target="_blank" rel="noopener noreferrer" title="Abrir no GoatCounter" aria-label="Abrir ${esc(siteName(s))} no GoatCounter">↗</a>` : '';
      const loading = !d && !s.error ? '<div class="skeleton" style="width:60px;margin-left:auto"></div>' : null;
      return `<tr class="clickable${state.site === s.code ? ' selected' : ''}" data-code="${esc(s.code)}">
        <td class="c-site"><div class="site-cell"><span class="dot" style="background:${s.color}"></span>${esc(siteName(s))}${link}</div>
          ${alias ? `<div class="sub mono">${esc(s.code)}</div>` : ''}${status ? `<div>${status}</div>` : ''}</td>
        <td class="c-trend">${sparkline(s, range.keys)}</td>
        <td class="right num c-pages" data-label="Visitas">${loading || fmt(d?.pages)}</td>
        <td class="right num c-events" data-label="Eventos">${loading || fmt(d?.events)}</td>
        <td class="right num c-total"><strong>${loading || fmt(d?.total)}</strong></td>
        <td class="c-share">${d && grand ? `<div class="bar-cell"><div class="bar-track"><div class="bar-fill" style="width:${Math.max(1.5, (d.total / grand) * 100).toFixed(2)}%;background:${s.color}"></div></div><span class="muted num" style="min-width:3.4em;text-align:right;font-size:0.76rem">${pctFmt((d.total / grand) * 100)}</span></div>` : ''}</td>
        <td class="right c-delta">${delta ? `<span class="delta ${delta.cls}">${esc(delta.text)}</span>` : ''}</td>
        <td class="muted c-last" data-label="Último">${!s.receivedData ? 'nunca' : esc(relDay(last))}</td>
      </tr>`;
    }).join('');
  }

  /* ---------- Páginas e eventos ---------- */
  function currentPaths() {
    const q = state.pathQuery.trim().toLowerCase();
    const list = [];
    for (const s of scopeSites()) {
      if (!s.data) continue;
      for (const p of s.data.paths) {
        if (state.pathType === 'page' && p.event) continue;
        if (state.pathType === 'event' && !p.event) continue;
        if (q && !p.path.toLowerCase().includes(q) && !p.title.toLowerCase().includes(q)) continue;
        list.push({ ...p, site: s });
      }
    }
    const { key, dir } = state.pathsSort;
    const val = (r) => (key === 'site' ? siteName(r.site).toLowerCase() : key === 'path' ? r.path.toLowerCase() : r.count);
    list.sort((a, b) => { const va = val(a); const vb = val(b); return (va > vb ? 1 : va < vb ? -1 : 0) * dir || b.count - a.count; });
    return list;
  }

  function renderPaths() {
    const body = $('pathsBody');
    const list = currentPaths();
    const scope = scopeSites().filter((s) => s.data);
    const scopeTotal = scope.reduce((a, s) => a + s.data.total, 0) || 1;
    const truncated = scope.filter((s) => s.data.truncated).map((s) => siteName(s));
    $('pathsSub').textContent = truncated.length
      ? `Telas e ações registradas. ${truncated.join(', ')}: só as 500 rotas mais usadas foram carregadas.`
      : 'Telas visitadas e ações registradas pelos apps';

    document.querySelectorAll('#pathsTable th[data-sort]').forEach((th) => {
      if (th.dataset.sort === state.pathsSort.key) th.setAttribute('aria-sort', state.pathsSort.dir > 0 ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
    });

    if (!list.length) {
      body.innerHTML = `<tr><td colspan="5" class="empty">${state.loading && !scope.length ? 'Carregando…' : 'Nenhuma rota ou evento com esses filtros.'}</td></tr>`;
      $('pathsMore').classList.add('hidden');
      return;
    }
    const max = Math.max(...list.map((p) => p.count), 1);
    body.innerHTML = list.slice(0, state.pathLimit).map((p) => {
      const pct = (p.count / scopeTotal) * 100;
      return `<tr>
        <td class="c-site"><span class="site-cell"><span class="dot" style="background:${p.site.color}"></span>${esc(siteName(p.site))}</span></td>
        <td class="c-path"><div class="path">${esc(p.path || '/')}</div>${p.title && p.title !== p.path ? `<div class="sub">${esc(p.title)}</div>` : ''}</td>
        <td class="c-type"><span class="pill">${p.event ? 'Evento' : 'Página'}</span></td>
        <td class="right num c-count"><strong>${fmt(p.count)}</strong></td>
        <td class="c-bar"><div class="bar-cell"><div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, (p.count / max) * 100).toFixed(1)}%;background:${p.site.color}"></div></div><span class="muted num" style="min-width:3.2em;text-align:right;font-size:0.76rem">${pctFmt(pct)}</span></div></td>
      </tr>`;
    }).join('');
    const more = $('pathsMore');
    more.classList.toggle('hidden', list.length <= state.pathLimit);
    more.textContent = `Mostrar mais (${fmt(list.length - state.pathLimit)} restantes)`;
  }

  /* ---------- Mapa de calor ---------- */
  function renderHeatmap() {
    const grid = $('heatmap');
    const range = currentRange();
    const m = Array.from({ length: 7 }, () => Array(24).fill(0));
    const daysPerDow = Array(7).fill(0);
    range.keys.forEach((k) => { daysPerDow[fromKey(k).getDay()]++; });
    for (const s of scopeSites()) {
      if (!s.data) continue;
      for (const [k, v] of Object.entries(s.data.days)) {
        const dow = fromKey(k).getDay();
        (v.h || []).forEach((n, h) => { if (h < 24) m[dow][h] += n || 0; });
      }
    }
    const max = Math.max(1, ...m.flat());
    let html = '<div></div>';
    for (let h = 0; h < 24; h++) html += `<div class="heat-h" data-h="${pad2(h)}h">${pad2(h)}</div>`;
    for (const dow of HEAT_ORDER) {
      html += `<div class="heat-d">${WEEKDAYS[dow]}</div>`;
      for (let h = 0; h < 24; h++) {
        const v = m[dow][h];
        const level = v === 0 ? 0 : Math.min(5, Math.max(1, Math.ceil((v / max) * 5)));
        html += `<div class="heat-c" style="background:var(--q${level})" data-dow="${dow}" data-h="${h}" data-v="${v}"></div>`;
      }
    }
    grid.innerHTML = html;
    grid.onmousemove = (ev) => {
      const c = ev.target.closest('.heat-c');
      if (!c) { hideTooltip(); return; }
      const dow = Number(c.dataset.dow);
      const v = Number(c.dataset.v);
      const nd = daysPerDow[dow] || 1;
      showTooltip(ev, `<div class="tt-title">${WEEKDAYS[dow]}, ${pad2(c.dataset.h)}h às ${pad2(Number(c.dataset.h) + 1)}h</div><div class="tt-row"><span>Total no período</span><strong class="num">${fmt(v)}</strong></div><div class="tt-row"><span>Média por ${WEEKDAYS[dow].toLowerCase()}</span><strong class="num">${(v / nd).toFixed(1).replace('.', ',')}</strong></div>`);
    };
    grid.onmouseleave = hideTooltip;
  }

  /* ---------- Detalhamentos ---------- */
  function renderBreakdowns() {
    const sites = scopeSites();
    for (const kind of BREAKDOWNS) {
      const el = document.querySelector(`[data-bd="${kind}"]`);
      const loaded = sites.filter((s) => s.breakdown);
      const pending = sites.some((s) => !s.breakdown && !s.error && s.receivedData);
      if (!loaded.length) {
        el.innerHTML = pending || state.loading
          ? '<div class="skeleton"></div><div class="skeleton" style="width:70%"></div><div class="skeleton" style="width:45%"></div>'
          : '<p class="empty">Sem dados.</p>';
        continue;
      }
      const merged = new Map();
      let unavailable = 0;
      for (const s of loaded) {
        const list = s.breakdown[kind];
        if (list === null) { unavailable++; continue; }
        for (const it of list) {
          const k = `${it.key}|${it.name}`;
          const cur = merged.get(k) || { name: it.name, count: 0 };
          cur.count += it.count;
          merged.set(k, cur);
        }
      }
      let items = [...merged.values()].sort((a, b) => b.count - a.count);
      if (items.length > 6) {
        const rest = items.slice(5).reduce((a, i) => a + i.count, 0);
        items = [...items.slice(0, 5), { name: 'Outros', count: rest, other: true }];
      }
      const total = items.reduce((a, i) => a + i.count, 0);
      if (!total) {
        el.innerHTML = `<p class="empty">${kind === 'campaigns' ? 'Nenhuma campanha no período.' : unavailable ? 'Indisponível para esta chave.' : 'Sem registros no período.'}</p>`;
        continue;
      }
      el.innerHTML = items.map((i) => {
        const pct = (i.count / total) * 100;
        return `<div class="bars-item"><div class="bars-top"><span title="${esc(i.name)}">${esc(i.name)}</span><span class="muted num"><strong>${fmt(i.count)}</strong> · ${pctFmt(pct)}</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(1.5, pct).toFixed(1)}%;background:${i.other ? 'var(--s-other)' : 'var(--s1)'}"></div></div></div>`;
      }).join('') + (pending ? '<p class="hint">Carregando os outros sites…</p>' : '');
    }
  }

  /* ------------------------------------------------------------------------
     Tooltip e avisos rápidos
     ------------------------------------------------------------------------ */
  const tooltip = $('tooltip');
  function showTooltip(pt, html) {
    tooltip.innerHTML = html;
    tooltip.classList.add('visible');
    const r = tooltip.getBoundingClientRect();
    const padding = 12;
    let left = pt.clientX + 14;
    if (left + r.width > window.innerWidth - padding) left = pt.clientX - r.width - 14;
    let top = pt.clientY - r.height - 12;
    if (top < padding) top = pt.clientY + 16;
    tooltip.style.left = `${Math.max(padding, left)}px`;
    tooltip.style.top = `${top}px`;
  }
  function hideTooltip() { tooltip.classList.remove('visible'); }

  function toast(message, action, ms = 5000) {
    const el = document.createElement('div');
    el.className = 'toast';
    const span = document.createElement('span');
    span.textContent = message;
    el.append(span);
    if (action) {
      const b = document.createElement('button');
      b.className = 'btn btn-sm btn-primary';
      b.textContent = action.label;
      b.addEventListener('click', () => { el.remove(); action.run(); });
      el.append(b);
    }
    $('toasts').append(el);
    if (ms) setTimeout(() => el.remove(), ms);
  }

  /* ------------------------------------------------------------------------
     Temas
     ------------------------------------------------------------------------ */
  function applyTheme(id) {
    const theme = THEMES.some((t) => t.id === id) ? id : 'meia-noite';
    document.documentElement.setAttribute('data-theme', theme);
    document.querySelector('meta[name="theme-color"]').setAttribute('content', THEME_COLOR[theme]);
    document.querySelectorAll('[data-theme-select]').forEach((s) => { s.value = theme; });
    document.querySelectorAll('#themeGrid [data-theme-id]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.themeId === theme)));
    try { localStorage.setItem(KEY.theme, theme); } catch { /* ignora */ }
    if (state.mode !== 'none') renderTimeline();
  }

  /* ------------------------------------------------------------------------
     Cofre: a chave da API fica guardada CIFRADA com a senha do usuário.
     - Senha → chave AES-256 via PBKDF2-SHA-256 (600 mil iterações, salt aleatório de 16 bytes).
     - Chave da API + site principal → AES-GCM (IV aleatório de 12 bytes; o usuário entra como
       dado autenticado, então trocar o usuário no storage invalida o cofre).
     - No localStorage fica só { usuário, salt, iv, texto cifrado }. A senha nunca é salva.
     - Senha errada = a decifragem falha (o AES-GCM confere a integridade); não existe "hash da senha".
     - Destravada, a chave da API fica só na memória desta aba. Recarregar ou bloquear pede a senha de novo.
     ------------------------------------------------------------------------ */
  const VAULT_KEY = 'gch_vault';
  const PBKDF2_ITERATIONS = 600000;
  const AUTO_LOCK_MS = 30 * 60 * 1000;
  const te = new TextEncoder();
  const td = new TextDecoder();
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const normUser = (u) => String(u || '').trim().toLowerCase();

  function cryptoReady() {
    return Boolean(window.isSecureContext && window.crypto && crypto.subtle);
  }

  async function deriveKey(password, salt, iterations) {
    const material = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  async function vaultSave(user, password, secret) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);
    const u = normUser(user);
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: te.encode(`gch-vault-v1|${u}`) },
      key,
      te.encode(JSON.stringify(secret)),
    );
    const vault = { v: 1, user: u, kdf: 'PBKDF2-SHA256', iter: PBKDF2_ITERATIONS, salt: b64(salt), iv: b64(iv), ct: b64(ct), createdAt: new Date().toISOString() };
    if (!writeJSON(localStorage, VAULT_KEY, vault)) throw new Error('não foi possível salvar neste navegador');
  }

  function vaultRead() {
    const v = readJSON(localStorage, VAULT_KEY, null);
    return v && v.v === 1 && v.user && v.salt && v.iv && v.ct ? v : null;
  }

  async function vaultOpen(user, password) {
    const v = vaultRead();
    if (!v) throw new Error('nenhuma conta salva');
    const u = normUser(user);
    try {
      const key = await deriveKey(password, unb64(v.salt), v.iter || PBKDF2_ITERATIONS);
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unb64(v.iv), additionalData: te.encode(`gch-vault-v1|${u}`) },
        key,
        unb64(v.ct),
      );
      return JSON.parse(td.decode(pt));
    } catch {
      throw new Error('Usuário ou senha incorretos.');
    }
  }

  function vaultForget() {
    try { localStorage.removeItem(VAULT_KEY); } catch { /* ignora */ }
  }

  // Versões anteriores guardavam o token em texto puro: lê uma vez (para o primeiro acesso) e apaga.
  let legacyToken = '';
  function takeLegacyToken() {
    try {
      legacyToken = sessionStorage.getItem(KEY.token) || localStorage.getItem(KEY.token) || '';
      localStorage.removeItem(KEY.token);
      sessionStorage.removeItem(KEY.token);
    } catch { /* ignora */ }
  }

  /* ------------------------------------------------------------------------
     Tela de entrada: primeiro acesso ou senha
     ------------------------------------------------------------------------ */
  function loginMessage(kind, text) {
    const err = $('loginError');
    const info = $('loginInfo');
    err.classList.add('hidden');
    info.classList.add('hidden');
    if (!text) return;
    const el = kind === 'error' ? err : info;
    el.textContent = text;
    el.classList.remove('hidden');
  }

  function showLogin(message, { mode, kind = 'error', prefillUser = '' } = {}) {
    const vault = vaultRead();
    const view = mode === 'unlock' && !vault ? 'setup' : mode || (vault ? 'unlock' : 'setup');
    $('login').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    $('unlockForm').classList.toggle('hidden', view !== 'unlock');
    $('setupForm').classList.toggle('hidden', view !== 'setup');
    $('setupBack').classList.toggle('hidden', !(view === 'setup' && vault));
    $('forgetConfirm').classList.add('hidden');
    loginMessage(kind, message || (!cryptoReady()
      ? 'Este navegador não permite cifrar a chave aqui. Abra o painel por https (ou localhost).'
      : ''));

    if (view === 'unlock') {
      $('unlockUser').value = vault.user;
      $('unlockPass').value = '';
      setTimeout(() => $('unlockPass').focus(), 30);
    } else {
      try { $('loginSite').value = $('loginSite').value || localStorage.getItem(KEY.base) || ''; } catch { /* ignora */ }
      $('setupUser').value = prefillUser || (vault ? vault.user : '') || $('setupUser').value;
      if (legacyToken && !$('loginToken').value) {
        $('loginToken').value = legacyToken;
        loginMessage('info', 'Encontramos uma chave salva sem proteção por uma versão anterior. Crie um usuário e uma senha para guardá-la cifrada.');
      }
      setTimeout(() => ($('loginSite').value ? ($('loginToken').value ? $('setupUser') : $('loginToken')) : $('loginSite')).focus(), 30);
    }
  }

  function hideLogin() {
    $('login').classList.add('hidden');
    document.body.style.overflow = '';
    ['unlockPass', 'setupPass', 'setupPass2', 'loginToken'].forEach((id) => { $(id).value = ''; });
  }

  function resetData() {
    state.gen++;
    state.viewRange = null;
    state.sites = [];
    state.newSites = [];
    state.removedSites = [];
    state.errors = [];
    state.childWarning = null;
    state.site = 'ALL';
    state.loading = false;
  }

  function startLive(base, token) {
    resetData();
    state.mode = 'live';
    state.base = base;
    state.api = new GoatApi(token); // a chave decifrada vive só aqui, na memória
    hideLogin();
    renderAll();
    loadLive(false);
    setupAutoRefresh();
    armAutoLock();
  }

  function startDemo() {
    resetData();
    state.mode = 'demo';
    state.api = null;
    hideLogin();
    refresh();
    setupAutoRefresh();
  }

  /* ------------------------------------------------------------------------
     Sessão de "continuar conectado" (padrão: 1 dia)
     - Ao entrar, a chave da API é cifrada de novo com uma chave AES aleatória e NÃO exportável
       (os bytes dela nunca saem do navegador), guardada no IndexedDB com a data de expiração.
     - Recarregar, arrastar para atualizar ou reabrir o app dentro do prazo destrava sem senha.
     - Bloquear, remover a conta, chave recusada ou prazo vencido apagam a sessão.
     - Troca: durante o prazo, a senha não protege a chave neste aparelho. Quem quiser a proteção
       máxima escolhe "não" em Ajustes → Conta.
     ------------------------------------------------------------------------ */
  const sessDb = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('gch-session', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  async function sessOp(mode, fn) {
    const db = await sessDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', mode);
        const r = fn(tx.objectStore('kv'));
        tx.oncomplete = () => resolve(r && r.result);
        tx.onerror = () => reject(tx.error);
      });
    } finally { db.close(); }
  }

  async function sessionSave(token, baseInput) {
    const min = state.prefs.keepMin;
    if (!min || !cryptoReady()) { await sessionClear(); return; }
    try {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify({ token, base: baseInput })));
      const user = vaultRead()?.user || '';
      await sessOp('readwrite', (st) => st.put({ key, iv, ct, user, exp: Date.now() + min * 60 * 1000 }, 'session'));
    } catch { /* sem IndexedDB/WebCrypto: só não lembra a sessão */ }
  }

  async function sessionRestore() {
    try {
      const sess = await sessOp('readonly', (st) => st.get('session'));
      if (!sess) return null;
      const vault = vaultRead();
      if (!vault || sess.user !== vault.user || Date.now() > sess.exp) { await sessionClear(); return null; }
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sess.iv }, sess.key, sess.ct);
      return { ...JSON.parse(td.decode(pt)), exp: sess.exp };
    } catch {
      await sessionClear();
      return null;
    }
  }

  async function sessionClear() {
    try { await sessOp('readwrite', (st) => st.delete('session')); } catch { /* ignora */ }
  }

  async function sessionExpiry() {
    try { return (await sessOp('readonly', (st) => st.get('session')))?.exp || 0; } catch { return 0; }
  }

  /** Tira a chave da memória e volta para a tela de senha. O cofre continua salvo. */
  function lock(message, opts) {
    clearTimeout(autoLockTimer);
    sessionClear();
    resetData();
    state.mode = 'none';
    state.api = null;
    state.base = null;
    clearInterval(dailyTimer);
    renderAll();
    showLogin(message, opts);
  }

  /** A chave foi recusada pelo GoatCounter: pede uma chave nova (mantendo site e usuário). */
  function tokenRejected() {
    const user = vaultRead()?.user || '';
    lock('A chave da API foi recusada pelo GoatCounter (apagada ou sem permissão). Cole uma chave nova e defina a senha de novo.', { mode: 'setup', prefillUser: user });
  }

  function forgetAccount() {
    state.dismissed.clear();
    state.seen.clear();
    try { localStorage.removeItem('gch_alerts'); } catch { /* ignora */ }
    vaultForget();
    cacheClear();
    try { localStorage.removeItem(KEY.sitesCache); } catch { /* ignora */ }
    lock('Conta removida deste navegador.', { mode: 'setup', kind: 'info' });
  }

  // Bloqueio automático depois de 30 min sem mexer no painel.
  let autoLockTimer = null;
  function armAutoLock() {
    clearTimeout(autoLockTimer);
    if (state.mode !== 'live' || state.prefs.keepMin) return; // com "continuar conectado", não bloqueia por inatividade
    autoLockTimer = setTimeout(() => lock('Painel bloqueado depois de 30 minutos sem uso.', { kind: 'info' }), AUTO_LOCK_MS);
  }
  const onActivity = debounce(armAutoLock, 1000);

  // Atraso crescente depois de senhas erradas (atrapalha quem tenta adivinhar pela tela).
  let failedTries = 0;

  function friendlyApiError(e) {
    return e.status === 401 ? 'A chave da API foi recusada. Confira se copiou o token inteiro.'
      : e.status === 403 ? 'A chave não tem permissão de leitura. Crie outra com permissão de ler estatísticas.'
      : e.status === 0 ? 'Sem conexão com o GoatCounter. Confira a internet e o endereço do site.'
      : `Não foi possível entrar: ${e.message}. Confira o endereço do site principal.`;
  }

  async function handleSetup(ev) {
    ev.preventDefault();
    const btn = $('loginSubmit');
    loginMessage();
    if (!cryptoReady()) { loginMessage('error', 'Este navegador não permite cifrar a chave aqui. Abra o painel por https (ou localhost).'); return; }

    let base;
    try { base = parseBase($('loginSite').value); } catch (e) { loginMessage('error', e.message); return; }
    const token = $('loginToken').value.trim();
    const user = normUser($('setupUser').value);
    const pass = $('setupPass').value;
    if (!token) { loginMessage('error', 'Cole a chave da API.'); return; }
    if (user.length < 3) { loginMessage('error', 'O usuário precisa ter pelo menos 3 caracteres.'); return; }
    if (pass.length < 8) { loginMessage('error', 'A senha precisa ter pelo menos 8 caracteres.'); return; }
    if (pass !== $('setupPass2').value) { loginMessage('error', 'As duas senhas não são iguais.'); return; }

    btn.disabled = true;
    btn.textContent = 'Verificando a chave…';
    try {
      let validated = true;
      try {
        const data = await new GoatApi(token).get(`${base.origin}/api/v0/sites`);
        prefetchedSites = { origin: base.origin, data, at: Date.now() };
      } catch (e) {
        // Limite da API estourado: não dá para conferir a chave agora, mas dá para salvar.
        // Se a chave estiver errada, o painel avisa (401) e volta para esta tela.
        if (e.status !== 429) throw e;
        validated = false;
      }
      btn.textContent = 'Cifrando…';
      await vaultSave(user, pass, { token, base: base.input });
      try { localStorage.setItem(KEY.base, base.input); } catch { /* ignora */ }
      legacyToken = '';
      failedTries = 0;
      startLive(base, token);
      sessionSave(token, base.input);
      if (!validated) toast(`Chave salva sem conferir: a API do GoatCounter está no limite de uso. O painel carrega sozinho em ${waitText(rateWaitSec())}.`, null, 9000);
    } catch (e) {
      loginMessage('error', e instanceof ApiError ? friendlyApiError(e) : `Não foi possível salvar: ${e.message}.`);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Salvar e entrar';
    }
  }

  async function handleUnlock(ev) {
    ev.preventDefault();
    const btn = $('unlockSubmit');
    loginMessage();
    if (!cryptoReady()) { loginMessage('error', 'Este navegador não permite decifrar a chave aqui. Abra o painel por https (ou localhost).'); return; }
    btn.disabled = true;
    btn.textContent = 'Destravando…';
    try {
      if (failedTries >= 3) await sleep(Math.min(30, 2 ** (failedTries - 2)) * 1000);
      const secret = await vaultOpen($('unlockUser').value, $('unlockPass').value);
      failedTries = 0;
      startLive(parseBase(secret.base), secret.token);
      sessionSave(secret.token, secret.base);
    } catch (e) {
      failedTries++;
      $('unlockPass').value = '';
      $('unlockPass').focus();
      loginMessage('error', e.message || 'Usuário ou senha incorretos.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Entrar';
    }
  }

  /* ------------------------------------------------------------------------
     Exportar / importar
     ------------------------------------------------------------------------ */
  function download(name, type, content) {
    const blob = new Blob([content], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function exportJson() {
    if (!state.sites.length) { toast('Nada para exportar ainda.'); return; }
    const range = currentRange();
    const snapshot = {
      app: 'goatcounter-hub',
      version: 2,
      exportedAt: new Date().toISOString(),
      range: { start: range.start.toISOString(), end: range.end.toISOString(), keys: range.keys },
      sites: state.sites.map(({ id, code, receivedData, origin, data, breakdown }) => ({ id, code, receivedData, origin, data, breakdown })),
    };
    download(`goatcounter-hub-${dayKey(new Date())}.json`, 'application/json', JSON.stringify(snapshot, null, 2));
  }

  function csvCell(v) {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // evita fórmula ao abrir no Excel
    return `"${s.replace(/"/g, '""')}"`;
  }
  function exportCsv() {
    const rows = currentPaths();
    if (!rows.length) { toast('Nenhuma rota ou evento para exportar.'); return; }
    const lines = [['site', 'rota', 'titulo', 'tipo', 'registros'].join(';')];
    for (const r of rows) lines.push([r.site.code, r.path, r.title, r.event ? 'evento' : 'pagina', r.count].map(csvCell).join(';'));
    download(`goatcounter-rotas-${dayKey(new Date())}.csv`, 'text/csv;charset=utf-8', `﻿${lines.join('\r\n')}`);
  }

  function sanitizeSnapshot(raw) {
    if (!raw || raw.app !== 'goatcounter-hub' || !Array.isArray(raw.sites)) throw new Error('arquivo não é um snapshot do GoatCounter Hub');
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const str = (v) => String(v ?? '').slice(0, 500);
    return raw.sites.slice(0, 200).map((s, i) => {
      const d = s.data || {};
      const days = {};
      for (const [k, v] of Object.entries(d.days || {})) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
        days[k] = { t: num(v.t), p: num(v.p), e: num(v.e), h: Array.isArray(v.h) ? v.h.slice(0, 24).map(num) : [] };
      }
      const bd = {};
      for (const kind of BREAKDOWNS) {
        const list = s.breakdown?.[kind];
        bd[kind] = Array.isArray(list) ? list.slice(0, 50).map((it) => ({ key: str(it.key), name: str(it.name), count: num(it.count) })) : null;
      }
      return {
        id: num(s.id) || i + 1,
        code: str(s.code).replace(/[^a-z0-9.-]/gi, '-') || `site-${i + 1}`,
        cname: null,
        parent: null,
        receivedData: Boolean(s.receivedData),
        origin: /^https:\/\/[a-z0-9.-]+$/i.test(s.origin || '') ? s.origin : '',
        data: {
          total: num(d.total), events: num(d.events), pages: num(d.pages),
          prevTotal: num(d.prevTotal), prevEvents: num(d.prevEvents), prevPages: num(d.prevPages),
          days,
          prevSeries: Array.isArray(d.prevSeries) ? d.prevSeries.map(num) : [],
          prevHourly: Array.isArray(d.prevHourly) ? d.prevHourly.slice(0, 24).map(num) : null,
          paths: Array.isArray(d.paths) ? d.paths.slice(0, 1000).map((p) => ({ id: num(p.id), path: str(p.path), title: str(p.title), event: Boolean(p.event), count: num(p.count) })) : [],
          truncated: Boolean(d.truncated),
        },
        breakdown: bd,
      };
    });
  }

  function importJson(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const raw = JSON.parse(String(reader.result));
        const sites = sanitizeSnapshot(raw);
        resetData();
        state.mode = 'snapshot';
        state.snapshotName = file.name;
        state.sites = sites;
        assignColors(state.sites);
        // O snapshot tem um período fixo: ajusta o filtro para os dias dele.
        const keys = Array.isArray(raw.range?.keys) ? raw.range.keys.filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)) : [];
        if (keys.length) {
          state.prefs.days = 'custom';
          state.prefs.customStart = keys[0];
          state.prefs.customEnd = keys[keys.length - 1];
          syncPeriodUi();
        }
        state.lastUpdated = raw.exportedAt ? new Date(raw.exportedAt) : null;
        hideLogin();
        renderAll();
        toast(`Snapshot "${file.name}" carregado.`);
      } catch (e) {
        toast(`Falha ao importar: ${e.message}.`);
      }
    };
    reader.readAsText(file);
  }

  /* ------------------------------------------------------------------------
     Gerenciar sites
     ------------------------------------------------------------------------ */
  function openSitesDialog() {
    const ed = $('sitesEditor');
    if (!state.sites.length) { toast('Nenhum site carregado ainda.'); return; }
    ed.innerHTML = state.sites
      .slice()
      .sort((a, b) => a.id - b.id)
      .map((s) => `<div class="site-edit" data-code="${esc(s.code)}">
        <input type="checkbox" ${isHidden(s.code) ? '' : 'checked'} aria-label="Mostrar ${esc(s.code)}" />
        <span class="site-cell"><span class="dot" style="background:${s.color}"></span><span class="mono">${esc(s.code)}</span></span>
        <input type="text" class="control" maxlength="40" placeholder="Nome de exibição" value="${esc(state.sitePrefs[s.code]?.alias || '')}" aria-label="Nome de exibição de ${esc(s.code)}" />
        ${s.origin ? `<a href="${esc(s.origin)}" target="_blank" rel="noopener noreferrer">abrir ↗</a>` : '<span></span>'}
      </div>`)
      .join('');
    $('sitesDialog').showModal();
  }

  function saveSitesDialog() {
    const prefs = {};
    let needsLoad = false;
    document.querySelectorAll('#sitesEditor .site-edit').forEach((row) => {
      const code = row.dataset.code;
      const visible = row.querySelector('input[type="checkbox"]').checked;
      const alias = row.querySelector('input[type="text"]').value.trim().slice(0, 40);
      if (!visible || alias) prefs[code] = { hidden: !visible, alias };
      const site = state.sites.find((s) => s.code === code);
      if (visible && site && !site.data && state.mode === 'live') needsLoad = true;
    });
    state.sitePrefs = prefs;
    writeJSON(localStorage, KEY.sitePrefs, prefs);
    $('sitesDialog').close();
    renderAll();
    if (needsLoad) loadLive(false);
  }

  /* ------------------------------------------------------------------------
     Atualização automática: uma vez por dia (checagem barata a cada 30 min, sem chamar a API)
     ------------------------------------------------------------------------ */
  let dailyTimer = null;
  function setupAutoRefresh() {
    clearInterval(dailyTimer);
    $('staleSelect').value = String(state.prefs.staleMin);
    const min = state.prefs.staleMin;
    if (!min) return;
    // Confere com frequência proporcional ao tempo escolhido (entre 5 e 30 min). Conferir não gasta
    // chamadas: só olha a data dos dados guardados.
    const every = Math.min(30, Math.max(5, Math.round(min / 3)));
    dailyTimer = setInterval(maybeAutoRefresh, every * 60 * 1000);
  }

  async function updateKeepInfo() {
    const el = $('keepInfo');
    if (state.mode !== 'live') { el.textContent = ''; return; }
    const exp = state.prefs.keepMin ? await sessionExpiry() : 0;
    el.textContent = exp
      ? `Conectado até ${whenText(new Date(exp))}. Depois disso, ou ao tocar em Bloquear, o painel pede a senha.`
      : 'A senha é pedida sempre que o painel é aberto ou recarregado.';
  }

  function openSettings() {
    const live = state.mode === 'live';
    const days = state.prefs.days === 'custom' ? 'período personalizado' : Number(state.prefs.days) === 1 ? 'hoje' : `${state.prefs.days} dias`;
    $('dataInfo').textContent = live
      ? (state.lastUpdated ? `Dados guardados de ${whenText(state.lastUpdated)} (${days}).` : 'Ainda não há dados guardados para este período.')
      : state.mode === 'demo' ? 'Modo demonstração: dados fictícios, nada é baixado.' : 'Snapshot importado: os dados não são atualizados.';
    const v = vaultRead();
    $('accountInfo').textContent = live
      ? `Conta ${state.base?.code || ''}${v ? ` · usuário ${v.user}` : ''}. A chave da API fica cifrada com a sua senha.`
      : 'Você não entrou com uma conta.';
    $('lockBtn').textContent = live ? 'Bloquear (pede a senha de novo)' : 'Sair para a tela de entrada';
    $('forgetMenuBtn').classList.toggle('hidden', !v);
    $('staleSelect').value = String(state.prefs.staleMin);
    $('staleWarn').classList.toggle('hidden', !(state.prefs.staleMin && state.prefs.staleMin <= LOW_STALE_MIN));
    $('keepSelect').value = String(state.prefs.keepMin);
    $('keepField').classList.toggle('hidden', state.mode !== 'live');
    updateKeepInfo();
    $('appVersion2').textContent = `v${APP_VERSION}`;
    applyTheme(document.documentElement.getAttribute('data-theme'));
    $('settingsDialog').showModal();
  }

  function onStaleChange(min) {
    state.prefs.staleMin = min;
    savePrefs();
    setupAutoRefresh();
    // O aviso de risco fica visível dentro dos Ajustes enquanto o tempo for curto.
    $('staleWarn').classList.toggle('hidden', !(min && min <= LOW_STALE_MIN));
    toast(min ? `Atualização automática: quando os dados tiverem mais de ${staleLabel(min)}.` : 'Atualização automática desligada: os dados só mudam quando você tocar em Atualizar.', null, 3500);
    maybeAutoRefresh();
  }

  /* ------------------------------------------------------------------------
     PWA: service worker com aviso de versão nova, instalação, rede
     ------------------------------------------------------------------------ */
  function setupPwa() {
    const secure = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
    if ('serviceWorker' in navigator && secure) {
      let userAskedUpdate = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (userAskedUpdate) location.reload();
      });
      navigator.serviceWorker.register('sw.js').then((reg) => {
        const offer = (worker) => toast('Versão nova do painel disponível.', {
          label: 'Atualizar agora',
          run: () => { userAskedUpdate = true; worker.postMessage({ type: 'SKIP_WAITING' }); },
        }, 0);
        if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
        reg.addEventListener('updatefound', () => {
          const w = reg.installing;
          if (!w) return;
          w.addEventListener('statechange', () => {
            if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
          });
        });
        const check = () => reg.update().catch(() => {});
        setInterval(check, 60 * 60 * 1000);
        document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
      }).catch(() => { /* sem service worker: o painel funciona igual, só sem modo offline */ });
    }

    let deferred = null;
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferred = e;
      $('installBtn').classList.remove('hidden');
    });
    $('installBtn').addEventListener('click', async () => {
      if (!deferred) return;
      deferred.prompt();
      await deferred.userChoice.catch(() => {});
      deferred = null;
      $('installBtn').classList.add('hidden');
    });
    window.addEventListener('appinstalled', () => $('installBtn').classList.add('hidden'));

    const net = () => {
      $('netDot').classList.toggle('off', !navigator.onLine);
      $('netText').textContent = navigator.onLine ? 'Online' : 'Offline — mostrando os últimos dados salvos';
    };
    window.addEventListener('online', () => { net(); maybeAutoRefresh(); });
    window.addEventListener('offline', net);
    net();
  }

  /* ------------------------------------------------------------------------
     Interface
     ------------------------------------------------------------------------ */
  function syncPeriodUi() {
    document.querySelectorAll('#periodSeg button').forEach((b) => b.setAttribute('aria-pressed', String(String(state.prefs.days) === b.dataset.days)));
    $('customRange').classList.toggle('hidden', state.prefs.days !== 'custom');
    $('customStart').value = state.prefs.customStart || '';
    $('customEnd').value = state.prefs.customEnd || '';
    $('compareToggle').checked = Boolean(state.prefs.compare);
    $('activeOnlyToggle').checked = Boolean(state.prefs.activeOnly);
    $('activeOnlySetting').checked = Boolean(state.prefs.activeOnly);
  }

  function periodChanged() {
    state.pathLimit = pageSize();
    savePrefs();
    syncPeriodUi();
    if (state.mode === 'snapshot') { renderAll(); return; }
    refresh(false);
  }

  function bindUi() {
    // Temas
    document.querySelectorAll('[data-theme-select]').forEach((sel) => {
      sel.innerHTML = THEMES.map((t) => `<option value="${t.id}">${esc(t.label)}</option>`).join('');
      sel.value = document.documentElement.getAttribute('data-theme');
      sel.addEventListener('change', () => applyTheme(sel.value));
    });

    // Atualização automática: tempo de expiração dos dados guardados
    const stale = $('staleSelect');
    stale.innerHTML = STALE_OPTIONS.map((o) => `<option value="${o.min}">${esc(o.label)}${o.min === DEFAULT_STALE_MIN ? ' (recomendado)' : ''}${o.min && o.min <= LOW_STALE_MIN ? ' ⚠ pode bloquear' : ''}</option>`).join('');
    stale.value = String(state.prefs.staleMin);
    stale.addEventListener('change', () => onStaleChange(Number(stale.value)));

    const keep = $('keepSelect');
    keep.innerHTML = KEEP_OPTIONS.map((o) => `<option value="${o.min}">${esc(o.label)}${o.min === DEFAULT_KEEP_MIN ? ' (padrão)' : ''}</option>`).join('');
    keep.value = String(state.prefs.keepMin);
    keep.addEventListener('change', async () => {
      state.prefs.keepMin = Number(keep.value);
      savePrefs();
      if (!state.prefs.keepMin) {
        await sessionClear();
        armAutoLock();
        toast('Este aparelho vai pedir a senha sempre que o painel for aberto.', null, 4000);
      } else if (state.mode === 'live' && state.api) {
        clearTimeout(autoLockTimer);
        await sessionSave(state.api.token, state.base.input); // novo prazo vale a partir de agora
        toast(`Conectado neste aparelho por ${KEEP_OPTIONS.find((o) => o.min === state.prefs.keepMin).label}.`, null, 4000);
      }
      updateKeepInfo();
    });

    // Entrada
    $('setupForm').addEventListener('submit', handleSetup);
    $('unlockForm').addEventListener('submit', handleUnlock);
    $('loginDemo').addEventListener('click', startDemo);
    document.querySelectorAll('[data-toggle-pass]').forEach((b) => b.addEventListener('click', () => {
      const i = $(b.dataset.togglePass);
      let hidden;
      if (i.id === 'loginToken') hidden = i.classList.toggle('masked'); // chave: texto mascarado
      else { i.type = i.type === 'password' ? 'text' : 'password'; hidden = i.type === 'password'; }
      b.textContent = hidden ? 'ver' : 'ocultar';
    }));
    $('forgetBtn').addEventListener('click', () => $('forgetConfirm').classList.remove('hidden'));
    $('forgetNo').addEventListener('click', () => $('forgetConfirm').classList.add('hidden'));
    $('forgetYes').addEventListener('click', forgetAccount);
    $('setupBack').addEventListener('click', () => showLogin('', { mode: 'unlock' }));
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((t) => document.addEventListener(t, onActivity, { passive: true }));

    // Topo
    $('refreshBtn').addEventListener('click', () => refresh(true));

    // Arrastar para atualizar (celular): atualiza os dados sem recarregar a página.
    const pull = $('pullIndicator');
    let pullStart = null;
    let pullReady = false;
    document.addEventListener('touchstart', (e) => {
      const blocked = state.mode === 'none' || document.querySelector('dialog[open]') || window.scrollY > 0;
      pullStart = blocked ? null : e.touches[0].clientY;
      pullReady = false;
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      if (pullStart === null) return;
      const dy = e.touches[0].clientY - pullStart;
      if (dy <= 10 || window.scrollY > 0) { pull.classList.remove('show', 'ready'); pullReady = false; return; }
      const y = Math.min(dy, 120) * 0.6 - 50;
      pull.style.transform = `translate(-50%, ${y}px)`;
      pullReady = dy > 90;
      pull.classList.add('show');
      pull.classList.toggle('ready', pullReady);
      pull.querySelector('.pull-text').textContent = pullReady ? 'Solte para atualizar' : 'Puxe para atualizar';
    }, { passive: true });
    const endPull = () => {
      if (pullStart === null) return;
      pullStart = null;
      pull.classList.remove('show', 'ready');
      pull.style.transform = '';
      if (pullReady) { pullReady = false; refresh(true); }
    };
    document.addEventListener('touchend', endPull, { passive: true });
    document.addEventListener('touchcancel', () => { pullReady = false; endPull(); }, { passive: true });

    // Detalhamentos em abas no celular (um cartão por vez)
    $('bdTabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-bd-tab]');
      if (!b) return;
      document.querySelectorAll('#bdTabs [data-bd-tab]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      document.querySelectorAll('#breakdowns > .card').forEach((c) => c.classList.toggle('bd-active', c.querySelector('[data-bd]')?.dataset.bd === b.dataset.bdTab));
    });

    // Ajustes (folha de baixo no celular, janela no computador)
    const sheet = $('settingsDialog');
    $('settingsBtn').addEventListener('click', openSettings);
    $('settingsClose').addEventListener('click', () => sheet.close());
    sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); }); // toque fora fecha
    $('themeGrid').innerHTML = THEMES.map((t) => `<button type="button" role="radio" class="theme-opt" data-theme-id="${t.id}" aria-checked="false">
        <span class="theme-sw" aria-hidden="true">${t.sw.map((c) => `<i style="background:${c}"></i>`).join('')}</span>
        <span><strong>${esc(t.name)}</strong><span class="sub">${esc(t.desc)}</span></span></button>`).join('');
    $('themeGrid').addEventListener('click', (e) => {
      const b = e.target.closest('[data-theme-id]');
      if (b) applyTheme(b.dataset.themeId);
    });
    sheet.addEventListener('click', (e) => {
      const action = e.target.closest('[data-action]')?.dataset.action;
      if (!action) return;
      sheet.close();
      if (action === 'sites') openSitesDialog();
      else if (action === 'export-json') exportJson();
      else if (action === 'export-csv') exportCsv();
      else if (action === 'print') setTimeout(() => window.print(), 100);
      else if (action === 'clear-cache') { cacheClear(); lastForced = 0; toast('Dados guardados apagados; buscando de novo.'); refresh(true); }
      else if (action === 'lock') lock(state.mode === 'live' ? 'Painel bloqueado.' : '', { kind: 'info' });
      else if (action === 'forget') {
        lock('', { mode: 'unlock' });
        if (vaultRead()) $('forgetConfirm').classList.remove('hidden');
      }
    });
    $('importInput').addEventListener('change', (e) => {
      const f = e.target.files[0];
      sheet.close();
      if (f) importJson(f);
      e.target.value = '';
    });

    // Filtros
    document.querySelectorAll('#periodSeg button').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.days === 'custom') {
        state.prefs.days = 'custom';
        if (!state.prefs.customStart || !state.prefs.customEnd) {
          const end = new Date();
          const start = new Date();
          start.setDate(end.getDate() - 13);
          state.prefs.customStart = dayKey(start);
          state.prefs.customEnd = dayKey(end);
        }
        periodChanged();
        return;
      }
      state.prefs.days = Number(b.dataset.days);
      periodChanged();
    }));
    $('customApply').addEventListener('click', () => {
      const s = $('customStart').value;
      const e = $('customEnd').value;
      if (!s || !e) { toast('Escolha as duas datas.'); return; }
      if (s > dayKey(new Date())) { toast('A data inicial está no futuro.'); return; }
      state.prefs.customStart = s;
      state.prefs.customEnd = e;
      periodChanged();
    });
    $('siteSelect').addEventListener('change', (e) => { state.site = e.target.value; state.pathLimit = pageSize(); renderAll(); });
    $('compareToggle').addEventListener('change', (e) => { state.prefs.compare = e.target.checked; savePrefs(); renderTimeline(); });
    for (const id of ['activeOnlyToggle', 'activeOnlySetting']) {
      $(id).addEventListener('change', (e) => {
        state.prefs.activeOnly = e.target.checked;
        $('activeOnlyToggle').checked = e.target.checked;
        $('activeOnlySetting').checked = e.target.checked;
        savePrefs();
        renderAll();
      });
    }
    document.querySelectorAll('#metricSeg button').forEach((b) => b.addEventListener('click', () => {
      state.prefs.metric = b.dataset.metric;
      savePrefs();
      renderTimeline();
    }));

    // Avisos: sininho no topo abre o painel
    $('alertsBtn').addEventListener('click', openAlerts);
    $('alertsClose').addEventListener('click', () => $('alertsDialog').close());
    $('alertsDialog').addEventListener('click', (e) => { if (e.target === $('alertsDialog')) $('alertsDialog').close(); });
    $('alertsClearAll').addEventListener('click', () => {
      for (const a of state.alertItems || []) { state.dismissed.add(a.id); state.seen.add(a.id); }
      state.newSites = [];
      state.removedSites = [];
      saveAlerts();
      renderAlerts();
    });
    $('alerts').addEventListener('click', (e) => {
      const id = e.target.closest('[data-dismiss]')?.dataset.dismiss;
      if (!id) return;
      state.dismissed.add(id);
      state.seen.add(id);
      saveAlerts();
      if (id.startsWith('new:')) state.newSites = state.newSites.filter((c) => `new:${c}` !== id);
      if (id.startsWith('rm:')) state.removedSites = state.removedSites.filter((c) => `rm:${c}` !== id);
      renderAlerts();
    });

    // Tabela de sites: clique filtra, cabeçalho ordena
    $('sitesBody').addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      const code = e.target.closest('tr[data-code]')?.dataset.code;
      if (!code) return;
      state.site = state.site === code ? 'ALL' : code;
      state.pathLimit = pageSize();
      renderAll();
    });
    const sortable = (tableId, sortState, render) => {
      document.querySelectorAll(`#${tableId} th[data-sort]`).forEach((th) => th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (sortState.key === key) sortState.dir *= -1;
        else { sortState.key = key; sortState.dir = ['name', 'site', 'path'].includes(key) ? 1 : -1; }
        render();
      }));
    };
    sortable('sitesTable', state.sitesSort, renderSitesTable);
    sortable('pathsTable', state.pathsSort, renderPaths);

    // Páginas e eventos
    document.querySelectorAll('#typeSeg button').forEach((b) => b.addEventListener('click', () => {
      state.pathType = b.dataset.type;
      state.pathLimit = pageSize();
      document.querySelectorAll('#typeSeg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      renderPaths();
    }));
    $('pathSearch').addEventListener('input', debounce((e) => { state.pathQuery = e.target.value; state.pathLimit = pageSize(); renderPaths(); }, 150));
    $('pathsMore').addEventListener('click', () => { state.pathLimit += pageSize(); renderPaths(); });

    // Diálogo de sites
    $('sitesSave').addEventListener('click', saveSitesDialog);
    $('sitesCancel').addEventListener('click', () => $('sitesDialog').close());
    $('sitesReset').addEventListener('click', () => {
      document.querySelectorAll('#sitesEditor .site-edit').forEach((row) => {
        row.querySelector('input[type="checkbox"]').checked = true;
        row.querySelector('input[type="text"]').value = '';
      });
    });

    // Teclado: R atualiza, Esc fecha o menu
    document.addEventListener('keydown', (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
      if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'r' || e.key === 'R') && state.mode !== 'none') {
        e.preventDefault();
        refresh(true);
      }
    });

    // Volta para a aba/app: atualiza só se os dados guardados passaram de 1 dia.
    document.addEventListener('visibilitychange', maybeAutoRefresh);

    window.addEventListener('resize', debounce(() => { if (state.mode !== 'none') renderTimeline(); }, 150));
  }

  /* ------------------------------------------------------------------------
     Início
     ------------------------------------------------------------------------ */
  function init() {
    $('appVersion').textContent = `v${APP_VERSION}`;
    state.pathLimit = pageSize();
    bindUi();
    applyTheme(document.documentElement.getAttribute('data-theme'));
    syncPeriodUi();
    setupPwa();
    watchBreakdowns();

    takeLegacyToken();
    renderAll();
    restoreOrLogin();
  }

  // Dentro do prazo de "continuar conectado", entra direto, sem pedir a senha.
  async function restoreOrLogin() {
    const login = $('login');
    login.style.visibility = 'hidden'; // evita piscar a tela de senha enquanto confere a sessão
    const sess = await sessionRestore();
    login.style.visibility = '';
    if (sess) {
      try { startLive(parseBase(sess.base), sess.token); return; } catch { /* sessão inválida */ }
    }
    showLogin();
  }

  init();
})();
