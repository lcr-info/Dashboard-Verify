// noc-engine.js — versão 0.2.1
// Roda no navegador do Grafana (embutido no app do Claude, ou Chrome), com a sessão SSO de quem executa. Somente leitura no Grafana.
// Uso: NOC.start(PAINEIS, CONFIG) → roda em segundo plano; NOC.status() para acompanhar.
// Ao final: NOC.msgs (mensagem da rodada, em blocos por operadora), NOC.commit() depois do envio, NOC.diag (cache e tempos).
//
// 0.2.0
// - Cache no IndexedDB (antes: localStorage, que estourava a cota de ~5 MB com 174 gráficos). Migração automática.
// - O dia de hoje, já lido pelas rodadas incrementais, é promovido ao cache na virada. A referência só busca o trecho
//   depois da última rodada (com 45 min de sobreposição), em vez do dia inteiro.
// - Consultas em paralelo por datasource (uma fila por datasource, no máximo `paralelo` filas ao mesmo tempo).
// - Dashboards nas pastas de `ignorarPastas` (ex.: "Monitoramento NOC") ficam fora da rodada.
// - Tolerância padrão 25%.
// - Uma mensagem por rodada, com um bloco por operadora, uma linha por gráfico e o resumo no fim.
//
// 0.2.1
// - Painéis de erro não geram "sem dados": série de erro sem pontos quer dizer que não houve erro.
// - Linha em branco entre os gráficos da mensagem; cada linha começa com :grafana: (sai o marcador de novo).
(() => {
  const OVERLAP = 45 * 60e3, STEP = 15 * 60e3, H = 3600e3, DIAS_CACHE = 21;
  let TOL = 0.25, PISO = 100, SEM_DADOS_MIN = 40, MENCAO = '', OFFSET = {}, REBUSCAR = false, PARALELO = 3, IGNORAR = [], EMOJI = {}, ORDEM = [];
  // relógio da operadora = agora − OFFSET; OFFSET = (fuso do navegador − fuso da operadora) em horas
  function configure(cfg = {}) {
    REBUSCAR = !!cfg.rebuscarDiaRecente; TOL = cfg.tolerancia ?? 0.25; PISO = cfg.pisoVolume ?? 100; SEM_DADOS_MIN = cfg.semDadosMin ?? 40;
    PARALELO = Math.max(1, cfg.paralelo ?? 3);
    IGNORAR = (cfg.ignorarPastas || []).map(s => String(s).trim().toLowerCase());
    MENCAO = cfg.alerta?.mencao && cfg.alerta.mencao !== 'auto' ? cfg.alerta.mencao : '';
    const tzNav = -new Date().getTimezoneOffset() / 60; OFFSET = {}; EMOJI = {}; ORDEM = Object.keys(cfg.operadoras || {});
    for (const [op, o] of Object.entries(cfg.operadoras || {})) { OFFSET[op] = (tzNav - (o.fuso ?? tzNav)) * H; EMOJI[op] = o.emoji || ''; }
  }
  const lnk = (url, txt = 'link') => `[${txt}](${url})`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const pad = n => String(n).padStart(2, '0');
  const dayStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const r2 = v => Math.round(v * 100) / 100;
  const nf = x => Math.round(x).toLocaleString('pt-BR');
  const pct1 = x => (Math.abs(x) * 100).toFixed(1).replace('.', ',');
  const sinal = x => (x > 0 ? '+' : x < 0 ? '-' : '');
  const linkOf = (uid, pid) => `${location.origin}/d/${uid}?orgId=1&fullscreen&panelId=${pid}`;
  const parseData = d => { if (!d) return {}; if (typeof d === 'object') return { ...d }; const t = String(d).trim(); if (!t) return {}; try { return JSON.parse(t); } catch { return {}; } };

  // ---------- armazenamento: IndexedDB (padrão) ou localStorage (reserva) ----------
  const IDB = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('noc-desvios', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => {
      const t = db.transaction('kv', mode), req = fn(t.objectStore('kv'));
      t.oncomplete = () => res(req.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('abort'));
    }); };
    return { nome: 'indexeddb', get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)),
      del: k => tx('readwrite', s => s.delete(k)), keys: () => tx('readonly', s => s.getAllKeys()) };
  })();
  const LS = { nome: 'localStorage', P: 'noc:v3:',
    async get(k) { try { return JSON.parse(localStorage[this.P + k] || 'null'); } catch { return null; } },
    async set(k, v) { localStorage[this.P + k] = JSON.stringify(v); },
    async del(k) { localStorage.removeItem(this.P + k); },
    async keys() { return Object.keys(localStorage).filter(k => k.startsWith(this.P)).map(k => k.slice(this.P.length)); } };
  let kv = null, diag = null;
  const novoDiag = () => ({ store: null, persistente: null, usoMB: null, migradas: 0, paineis: 0, comCache: 0, promovidos: 0,
    diasBaixados: 0, diasCompletados: 0, diasCache: 0, consultas: 0, falhasGravacao: 0, ultimaFalha: null, filas: 0, excluidos: 0, tempos: [] });
  async function kvSet(k, v) {
    try { await kv.set(k, v); return true; }
    catch (e) { diag.falhasGravacao++; diag.ultimaFalha = String(e); return false; }
  }
  async function initStore(log) {
    try { if (typeof indexedDB === 'undefined') throw new Error('sem IndexedDB'); await IDB.set('meta:probe', Date.now()); kv = IDB; }
    catch (e) { kv = LS; log('AVISO IndexedDB indisponível, usando localStorage: ' + e); }
    diag.store = kv.nome;
    try { diag.persistente = navigator.storage?.persist ? await navigator.storage.persist() : null; } catch { diag.persistente = null; }
    await migrar(log);
    try { const e = await navigator.storage?.estimate?.(); if (e) diag.usoMB = +(e.usage / 1e6).toFixed(2); } catch {}
  }
  // 0.1.x → 0.2.x: move o cache do localStorage para o IndexedDB e libera o localStorage
  async function migrar(log) {
    if (kv !== IDB || typeof localStorage === 'undefined') return;
    for (const k of Object.keys(localStorage)) {
      let nk = null;
      if (k.startsWith('noc:v2:dias:')) nk = 'dias:' + k.slice(12);
      else if (k.startsWith('noc:v1:alertas:')) nk = 'alertas:' + k.slice(15);
      else if (k.startsWith('noc:v1:')) nk = 'painel:' + k.slice(7);
      else continue;
      try { const v = JSON.parse(localStorage[k]); if (v && !(await IDB.get(nk))) await IDB.set(nk, v); localStorage.removeItem(k); diag.migradas++; }
      catch (e) { log('AVISO migração ' + k + ': ' + e); }
    }
    if (diag.migradas) log(`cache migrado do localStorage para o IndexedDB: ${diag.migradas} chaves`);
  }
  // apaga dias com mais de `manter` dias e estados de alerta antigos
  async function limparDias(manter = DIAS_CACHE) {
    const lim = new Date(); lim.setHours(0, 0, 0, 0); lim.setDate(lim.getDate() - manter - 1); const corte = dayStr(lim);
    for (const k of await kv.keys()) {
      if (k.startsWith('dias:')) {
        const c = await kv.get(k); if (!c?.dias) { await kv.del(k); continue; }
        let mud = false; for (const d of Object.keys(c.dias)) if (d < corte) { delete c.dias[d]; mud = true; }
        if (!Object.keys(c.dias).length) await kv.del(k); else if (mud) await kvSet(k, c);
      } else if (k.startsWith('alertas:') && k.slice(-10) < corte) await kv.del(k);
    }
  }

  // ---------- Grafana ----------
  let dsIds = null; const dashCache = {};
  async function getJSON(url, opt, tries = 3) {
    for (let i = 0; i < tries; i++) {
      try { const r = await fetch(url, opt); const txt = (await r.text()).trim(); if (r.ok && txt) return JSON.parse(txt); }
      catch (e) { if (i === tries - 1) throw e; }
      await sleep(1500 * (i + 1));
    }
    throw new Error('sem resposta: ' + url);
  }
  async function dsId(name) {
    if (!dsIds) { const fs = await getJSON('/api/frontend/settings'); dsIds = {}; for (const [n, v] of Object.entries(fs.datasources)) dsIds[n] = v.id; }
    return dsIds[name];
  }
  const dashboard = uid => dashCache[uid] || (dashCache[uid] = getJSON('/api/dashboards/uid/' + uid).catch(e => { delete dashCache[uid]; throw e; }));
  function panelInfo(dash, pid) {
    const d = dash.dashboard, flat = [];
    (function walk(ps) { for (const p of ps || []) { flat.push(p); if (p.panels) walk(p.panels); } })(d.panels || (d.rows || []).flatMap(r => r.panels));
    const p = flat.find(x => x.id == pid);
    if (!p) throw new Error(`painel ${pid} não encontrado em ${d.title}`);
    // séries ativas: sem hide, sem daysOffset (D-7). Nome duplicado ganha sufixo " (k)".
    const seen = {}, targets = [];
    for (const t of p.targets || []) {
      if (t.hide) continue;
      const data = parseData(t.data);
      if (data.daysOffset != null) continue;
      delete data.usingForecast;
      const base = data.name || t.target; seen[base] = (seen[base] || 0) + 1;
      const key = seen[base] > 1 ? `${base} (${seen[base]})` : base;
      targets.push({ key, base, refId: t.refId, target: t.target, data });
    }
    return { title: `${d.title} › ${p.title}`, ds: p.datasource || d.templating?.list?.find(x => x.type === 'datasource')?.current?.value, targets };
  }
  // consulta em grupos sem nome repetido, em sequência
  async function query(ds, targets, from, to, scoped) {
    if (!targets.length) return {};
    const id = await dsId(ds), groups = [];
    for (const t of targets) { let g = groups.find(g => !g.some(x => x.base === t.base)); if (!g) groups.push(g = []); g.push(t); }
    const out = {};
    for (const g of groups) {
      const body = { range: { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, intervalMs: STEP, maxDataPoints: 2000,
        targets: g.map(t => ({ refId: t.refId, target: t.target, type: 'timeseries', data: t.data })), ...(scoped ? { scopedVars: scoped } : {}) };
      diag.consultas++;
      const res = await getJSON(`/api/datasources/proxy/${id}/query`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      for (const s of res) { const t = g.find(x => x.base === s.target) || (g.length === 1 ? g[0] : null); if (!t) continue; out[t.key] = s.datapoints.filter(p => p[0] != null).map(([v, ts]) => [ts, v]); }
      for (const t of g) out[t.key] = out[t.key] || [];
    }
    return out;
  }

  // ---------- referência ----------
  const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
  const hourly = (pts, s, e) => { const h = Array(24).fill(0); for (const [ts, v] of pts) if (ts >= s && ts < e) h[new Date(ts).getHours()] += v; return h.map(r2); };
  const floorH = x => { const d = new Date(x); d.setMinutes(0, 0, 0); return d.getTime(); };
  const diaDe = ds => { const [y, m, d] = ds.split('-').map(Number); return [new Date(y, m - 1, d).getTime(), new Date(y, m - 1, d + 1).getTime()]; };

  // Na virada, o dia que as rodadas incrementais acompanharam vira um dia parcial do cache (`ate` = último ponto lido).
  async function promover(pk, c) {
    const hj = c.hoje; if (!hj?.dia || !hj.pts) return;
    const [s, e] = diaDe(hj.dia), dk = 'dias:' + pk, dc = (await kv.get(dk)) || { dias: {} }, atual = dc.dias[hj.dia];
    if (atual && atual.ate == null) return; // já completo
    const dia = { em: Date.now(), ate: hj.confirmado || s, h: { ...(atual?.h || {}) } };
    for (const [serie, p] of Object.entries(hj.pts)) dia.h[serie] = hourly(Object.entries(p).map(([ts, v]) => [+ts, v]), s, e);
    dc.dias[hj.dia] = dia;
    if (await kvSet(dk, dc)) diag.promovidos++;
  }
  // Completa um dia: séries que faltam → dia inteiro; dia parcial → só o trecho depois de `ate` (com sobreposição).
  async function completarDia(info, s, e, dia, scoped) {
    const out = { em: Date.now(), h: { ...(dia?.h || {}) } };
    const falta = info.targets.filter(t => !out.h[t.key]), tem = info.targets.filter(t => out.h[t.key]);
    if (falta.length) { const data = await query(info.ds, falta, s, e - 1, scoped); for (const t of falta) out.h[t.key] = hourly(data[t.key], s, e); }
    if (dia?.ate != null && tem.length) {
      const g0 = Math.max(s, floorH(dia.ate - OVERLAP));
      if (g0 < e) {
        const data = await query(info.ds, tem, g0, e - 1, scoped), h0 = new Date(g0).getHours();
        for (const t of tem) { const nh = hourly(data[t.key], g0, e), h = [...out.h[t.key]]; for (let i = h0; i < 24; i++) h[i] = nh[i]; out.h[t.key] = h; }
      }
    }
    return out;
  }
  // Dia útil × dias úteis dos 7 dias anteriores. Fim de semana × o mesmo dia da semana (D-7, D-14, D-21).
  async function buildRef(info, dayStart, log, scoped, pk) {
    const wd = dayStart.getDay(), weekend = wd === 0 || wd === 6, back = [];
    if (weekend) back.push(7, 14, 21);
    else for (let b = 1; b <= 7; b++) { const d = new Date(dayStart); d.setDate(d.getDate() - b); if (d.getDay() % 6) back.push(b); }
    const dk = 'dias:' + pk, dc = (await kv.get(dk)) || { dias: {} };
    const perDay = {}; let baixados = 0, completados = 0, cache = 0, mud = false;
    for (const b of back) {
      const s0 = new Date(dayStart); s0.setDate(s0.getDate() - b); const e0 = new Date(s0); e0.setDate(e0.getDate() + 1);
      const s = s0.getTime(), e = e0.getTime(), ds = dayStr(s0);
      let dia = dc.dias[ds];
      if (REBUSCAR && dia && dia.ate == null && dia.em < e + 24 * H) dia = null; // rebusca dia recente para pegar correções
      if (!dia || dia.ate != null || info.targets.some(t => !dia.h[t.key])) {
        const parcial = !!dia && dia.ate != null;
        dia = await completarDia(info, s, e, dia, scoped); dc.dias[ds] = dia; mud = true;
        parcial ? completados++ : baixados++;
      } else cache++;
      for (const t of info.targets) (perDay[t.key] = perDay[t.key] || []).push(dia.h[t.key]);
    }
    if (mud) await kvSet(dk, dc);
    const med = {}, zeradas = [];
    for (const t of info.targets) {
      const days = perDay[t.key] || [];
      if (days.every(h => h.every(v => !v))) { zeradas.push(t.key); continue; }
      med[t.key] = Array.from({ length: 24 }, (_, h) => median(days.map(d => d[h])));
    }
    diag.diasBaixados += baixados; diag.diasCompletados += completados; diag.diasCache += cache;
    log(`  ref ${info.title}: dias ${back.join(',')} (${baixados} baixados, ${completados} completados, ${cache} do cache), ${Object.keys(med).length} ativas, ${zeradas.length} zeradas`);
    return { refDays: back, med, zeradas, baixados };
  }

  // ---------- avaliação ----------
  function evaluate(dir, med, pts, nowOp) {
    const tss = Object.keys(pts).map(Number).sort((a, b) => a - b);
    const last = tss.length ? tss[tss.length - 1] : null;
    const semDadosMin = last == null ? Infinity : Math.round((nowOp - (last + STEP)) / 60e3);
    // painel de erro sem pontos = sem erro: não é "sem dados"
    if (dir !== 'erro' && semDadosMin > SEM_DADOS_MIN) return { st: 'SEM_DADOS', semDadosMin };
    if (last == null) return { st: 'OK', T: 0, R: 0, dev: 0, fora: [], pico: 0, complete: -1, acc: false, up: false };
    const hours = {}; for (const ts of tss) { const h = new Date(ts).getHours(); hours[h] = (hours[h] || 0) + pts[ts]; }
    // erro: as horas sem ponto até agora contam como zero; nos demais, só até o último ponto recebido
    const refTs = dir === 'erro' ? Math.max(last, nowOp - STEP) : last;
    const lastH = new Date(refTs).getHours(); const complete = new Date(refTs).getMinutes() >= 45 ? lastH : lastH - 1;
    let T = 0, R = 0; const fora = [], foraDev = []; let run = 0, persist = false, sgn = 0;
    for (let h = 0; h <= complete; h++) {
      const v = hours[h] || 0, r = med[h] || 0; T += v; R += r;
      const dev = r ? (v - r) / r : 0;
      const out = r >= PISO && ((dir !== 'sucesso' && dev > TOL) || (dir !== 'erro' && dev < -TOL));
      if (out) { fora.push(`${pad(h)}h ${dev > 0 ? '+' : '-'}${Math.round(Math.abs(dev) * 100)}%`); foraDev.push(dev); run++; if (run >= 2) { persist = true; sgn = Math.sign(dev); } } else run = 0;
    }
    const dev = R ? (T - R) / R : 0;
    const accOut = R >= PISO && ((dir !== 'sucesso' && dev > TOL) || (dir !== 'erro' && dev < -TOL));
    // pico: maior desvio horário na direção do alarme (usado quando só a persistência disparou)
    const pico = foraDev.filter(d => Math.sign(d) === sgn).reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
    return { st: (accOut || persist) ? 'ALARME' : 'OK', T, R, dev, fora, pico, complete, acc: accOut, up: accOut ? dev > 0 : sgn > 0 };
  }

  async function preparar(op, dir, url, idx) {
    const u = new URL(url), uid = u.pathname.split('/')[2], pid = u.searchParams.get('panelId');
    // Variáveis do dashboard (var-Region=RJ etc.) vão como scopedVars. "All" é ignorado.
    const vars = [...u.searchParams].filter(([k, v]) => k.startsWith('var-') && k !== 'var-Granularity' && v !== 'All' && v !== '$__all').map(([k, v]) => [k.slice(4), v]);
    const scoped = vars.length ? Object.fromEntries(vars.map(([k, v]) => [k, { text: v, value: [v] }])) : null;
    const vsuf = vars.map(([k, v]) => `${k}=${v}`).join(',');
    const pk = `${uid}:${pid}` + (vsuf ? ':' + vsuf : ''), link = linkOf(uid, pid) + vars.map(([k, v]) => `&var-${k}=${encodeURIComponent(v)}`).join('');
    const dash = await dashboard(uid), pasta = dash.meta?.folderTitle || 'General';
    if (IGNORAR.includes(pasta.trim().toLowerCase())) return { idx, op, dir, link, excluido: pasta, title: dash.dashboard?.title };
    const info0 = panelInfo(dash, pid), info = vars.length ? { ...info0, title: `${info0.title} [${vars.map(x => x[1]).join(' ')}]` } : info0;
    return { idx, op, dir, link, pk, scoped, info, pasta };
  }

  async function runPanel(p, nowReal, log) {
    const t0 = Date.now(), { op, dir, info, scoped, pk, link } = p;
    const nowOp = nowReal - (OFFSET[op] || 0), today = dayStr(new Date(nowOp));
    const ck = 'painel:' + pk; let c = await kv.get(ck);
    if (c) diag.comCache++;
    const dayStart = new Date(nowOp); dayStart.setHours(0, 0, 0, 0);
    if (c?.hoje && c.hoje.dia !== today) await promover(pk, c);
    if (!c || c.ref?.dia !== today) {
      c = { ref: await buildRef(info, dayStart, log, scoped, pk), hoje: c?.hoje?.dia === today ? c.hoje : null, zeroCheck: 0 };
      c.ref.dia = today; await kvSet(ck, c);
    }
    if (c.hoje?.dia !== today) c.hoje = { dia: today, pts: {}, confirmado: dayStart.getTime() };
    const ativos = info.targets.filter(t => c.ref.med[t.key]);
    const from = Math.max(dayStart.getTime(), (c.hoje.confirmado || dayStart.getTime()) - OVERLAP);
    const data = await query(info.ds, ativos, from, nowReal, scoped);
    let maxTs = c.hoje.confirmado || 0;
    for (const t of ativos) { const pp = c.hoje.pts[t.key] = c.hoje.pts[t.key] || {}; for (const [ts, v] of data[t.key]) { if (ts >= dayStart.getTime()) { pp[ts] = v; if (ts > maxTs) maxTs = ts; } } }
    c.hoje.confirmado = maxTs;
    const series = ativos.map(t => ({ serie: t.key, ...evaluate(dir, c.ref.med[t.key], c.hoje.pts[t.key], nowOp) }));
    // erro: séries zeradas checadas de hora em hora (os pontos também entram no dia de hoje, para a promoção)
    if (dir === 'erro' && c.ref.zeradas?.length && nowReal - (c.zeroCheck || 0) >= H - 5 * 60e3) {
      const zt = info.targets.filter(t => c.ref.zeradas.includes(t.key));
      const z = await query(info.ds, zt, dayStart.getTime(), nowReal, scoped);
      for (const t of zt) {
        const pts = z[t.key].filter(q => q[0] >= dayStart.getTime()), tot = pts.reduce((a, q) => a + q[1], 0);
        c.hoje.pts[t.key] = Object.fromEntries(pts);
        series.push({ serie: t.key, st: tot > 0 ? 'ERRO_NOVO' : 'OK', T: tot, zerada: true });
      }
      c.zeroCheck = nowReal;
    }
    await kvSet(ck, c);
    const ms = Date.now() - t0; diag.tempos.push([info.title, ms]);
    log(`${op} ${info.title}: ${series.filter(s => s.st !== 'OK').length} fora (${Math.round(ms / 1000)} s)`);
    return { idx: p.idx, op, dir, link, title: info.title, series, ms };
  }

  // ---------- mensagem ----------
  const prioridade = s => (s.st === 'ERRO_NOVO' ? 3e9 : s.st === 'SEM_DADOS' ? 2e9 : Math.abs(s.acc ? s.dev : s.pico) * 1e6);
  function descr(s) {
    if (s.st === 'ALARME') {
      const lado = s.up ? 'acima' : 'abaixo';
      if (s.acc) return `${lado} do esperado em ${pct1(s.dev)}% — ${s.serie} (${nf(s.T)} × ${nf(s.R)} esperados)`;
      return `${lado} do esperado em ${Math.round(Math.abs(s.pico) * 100)}% — ${s.serie}: horas ${s.fora.join(', ')} (acumulado do dia ${sinal(s.dev)}${pct1(s.dev)}%)`;
    }
    if (s.st === 'ERRO_NOVO') return `com erro novo — ${s.serie}: ${nf(s.T)} (série zerada nos últimos 7 dias)`;
    if (s.st === 'SEM_DADOS') return `sem dados ${s.semDadosMin === Infinity ? 'hoje' : `há ${s.semDadosMin} min`} — ${s.serie}`;
    return s.serie;
  }
  function curta(s) {
    if (s.st === 'ALARME') return s.acc ? `${s.serie} ${sinal(s.dev)}${pct1(s.dev)}%` : `${s.serie} ${sinal(s.pico)}${Math.round(Math.abs(s.pico) * 100)}% por hora`;
    if (s.st === 'ERRO_NOVO') return `${s.serie} erro novo (${nf(s.T)})`;
    return `${s.serie} sem dados`;
  }
  async function montar(results, t0) {
    const nowReal = Date.now(), prevBy = {};
    for (const op of new Set(results.map(r => r.op))) {
      const sk = `alertas:${op}:${dayStr(new Date(nowReal - (OFFSET[op] || 0)))}`;
      prevBy[op] = { sk, st: (await kv.get(sk)) || {} };
    }
    const ops = [...ORDEM.filter(o => prevBy[o]), ...Object.keys(prevBy).filter(o => !ORDEM.includes(o))];
    const blocos = [], itens = []; let nOk = 0, nFora = 0, nErro = 0;
    for (const op of ops) {
      const prev = prevBy[op].st, fora = [], normal = [], erros = [];
      const antes = (r, s) => prev[`serie|${r.link}|${s.serie}`]?.st || 'OK';
      for (const r of results.filter(r => r.op === op)) {
        if (!r.series) { nErro++; erros.push(r); continue; }
        for (const s of r.series) itens.push({ sk: prevBy[op].sk, k: `serie|${r.link}|${s.serie}`, st: s.st });
        const bad = r.series.filter(s => s.st !== 'OK').sort((a, b) => prioridade(b) - prioridade(a));
        if (!bad.length) { nOk++; if (r.series.some(s => antes(r, s) !== 'OK')) normal.push(r); continue; }
        nFora++; fora.push({ r, bad });
      }
      if (!fora.length && !normal.length && !erros.length) continue;
      fora.sort((a, b) => prioridade(b.bad[0]) - prioridade(a.bad[0]));
      const em = EMOJI[op] ? ` ${EMOJI[op]}` : '', n = fora.length;
      let txt = `[${op}]${em} ` + (n ? `${n} ${n > 1 ? 'gráficos' : 'gráfico'} fora da curva em mais de ${Math.round(TOL * 100)}%` : 'nenhum gráfico fora da curva');
      for (const { r, bad } of fora) {
        const extra = bad.slice(1);
        txt += `\n\n:grafana: ${r.title} ${descr(bad[0])}`
          + (extra.length ? ` · também ${extra.slice(0, 3).map(curta).join(', ')}${extra.length > 3 ? ` e mais ${extra.length - 3}` : ''}` : '')
          + ` ${lnk(r.link)}`;
      }
      if (normal.length) txt += `\n\n✅ Voltaram ao normal: ${normal.map(r => `${r.title} ${lnk(r.link)}`).join('; ')}`;
      if (erros.length) txt += `\n\n⚠️ Não consultados: ${erros.map(r => r.title || r.link).join('; ')}`;
      blocos.push(txt);
    }
    const hhmm = d => `${pad(d.getHours())}h${pad(d.getMinutes())}`;
    let rod = `Rodada NOC ${hhmm(new Date(t0))}: ${nOk + nFora + nErro} gráficos verificados, ${nOk} OK, ${nFora} fora da curva${nErro ? `, ${nErro} com erro de consulta` : ''}.`;
    if (nFora && MENCAO) rod += ' ' + MENCAO;
    if (diag.paineis && diag.comCache === 0 && !diag.migradas) rod += '\n⚠️ Cache vazio ao iniciar: a rodada montou a referência do zero.';
    if (diag.falhasGravacao) rod += `\n⚠️ ${diag.falhasGravacao} gravações no cache falharam (${diag.ultimaFalha}).`;
    // uma mensagem só; se passar do limite seguro do Slack, um bloco por mensagem (o resumo vai no fim)
    const inteira = [...blocos, rod].join('\n\n');
    const textos = inteira.length <= 3500 ? [inteira] : [...blocos, rod];
    return textos.map((text, i) => ({ text, itens: i === textos.length - 1 ? itens : [] }));
  }
  // grava o status de todas as séries da rodada (base do "voltaram ao normal" da próxima)
  async function commit() {
    const porChave = {};
    for (const m of NOC.msgs || []) for (const it of m.itens) (porChave[it.sk] = porChave[it.sk] || []).push(it);
    const ts = Date.now();
    for (const [sk, list] of Object.entries(porChave)) { const st = (await kv.get(sk)) || {}; for (const it of list) st[it.k] = { st: it.st, ts }; await kvSet(sk, st); }
    return 'ok';
  }

  window.NOC = {
    version: '0.2.1', state: 'idle', logs: [], result: null, msgs: null, diag: null, excluidos: null,
    status() { return { state: this.state, n: this.logs.length, last: this.logs.slice(-3) }; },
    start(PAINEIS, CONFIG) {
      configure(CONFIG); this.config = CONFIG || {};
      this.state = 'running'; this.logs = []; this.msgs = null; const t0 = Date.now(); diag = novoDiag();
      const log = m => this.logs.push(m);
      (async () => {
        await initStore(log);
        try { await limparDias(); } catch (e) { log('AVISO limpeza do cache: ' + e); }
        try { await dsId(''); } catch (e) { log('AVISO /api/frontend/settings: ' + e); }
        const results = [], prep = [], excl = [];
        for (const [i, [op, dir, url]] of PAINEIS.entries()) {
          try { const p = await preparar(op, dir, url, i); (p.excluido ? excl : prep).push(p); }
          catch (e) { results.push({ idx: i, op, dir, link: url, erro: String(e) }); log('ERRO ' + url + ' ' + e); }
        }
        diag.paineis = prep.length; diag.excluidos = excl.length;
        if (excl.length) log(`${excl.length} gráficos fora da rodada (pastas ignoradas)`);
        // uma fila por datasource; no máximo PARALELO filas ao mesmo tempo
        const filas = new Map(); for (const p of prep) { const k = p.info.ds || '?'; if (!filas.has(k)) filas.set(k, []); filas.get(k).push(p); }
        const lista = [...filas.values()].sort((a, b) => b.length - a.length); diag.filas = lista.length;
        let prox = 0;
        const worker = async () => { while (prox < lista.length) { for (const p of lista[prox++]) {
          try { results.push(await runPanel(p, Date.now(), log)); }
          catch (e) { results.push({ idx: p.idx, op: p.op, dir: p.dir, link: p.link, title: p.info.title, erro: String(e) }); log('ERRO ' + p.info.title + ' ' + e); }
        } } };
        await Promise.all(Array.from({ length: Math.min(PARALELO, lista.length) }, worker));
        results.sort((a, b) => a.idx - b.idx);
        this.result = results; this.excluidos = excl.map(p => ({ op: p.op, title: p.title, pasta: p.excluido, link: p.link }));
        this.msgs = await montar(results, t0);
        diag.maisLentos = [...diag.tempos].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([t, ms]) => `${t}: ${Math.round(ms / 1000)} s`);
        delete diag.tempos; this.diag = diag;
        this.state = `done em ${Math.round((Date.now() - t0) / 1000)} s`;
      })().catch(e => { this.state = 'erro: ' + e; log('ERRO geral ' + (e?.stack || e)); });
      return 'iniciado';
    },
    commit, evaluate,
  };
  return 'NOC ' + window.NOC.version + ' carregado';
})();
