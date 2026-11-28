// Supabase Edge Function "cotacoes" — busca cotações para o app de Aportes.
// Pedidos aceitos:
//   { itens: [{ id, tipo, ticker, simbolo }] } → { resultados: [{ id, preco, preco_venda, data, fonte } | { id, erro }] }
//   { indices: true }                          → { indices: [{ id, nome, moeda, valor, variacao, data } | { id, erro }] }
// Fontes: ETFs/ações/FIIs → brapi.dev (se houver o segredo BRAPI_TOKEN) ou Yahoo Finance;
//         Tesouro → arquivo oficial PrecoTaxaTesouroDireto.csv (Tesouro Transparente);
//         Cripto → CoinGecko.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const CKAN_PACOTE = 'https://www.tesourotransparente.gov.br/ckan/api/3/action/package_show?id=taxas-dos-titulos-ofertados-pelo-tesouro-direto';
const UA = { 'User-Agent': 'Mozilla/5.0 (aportes-app)' };

// ---------- Tesouro ----------
const num = (s) => { const t = String(s ?? '').trim(); return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t); };
const dataISO = (s) => { const m = String(s ?? '').match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// Renda+ e Educa+ são vendidos pelo ano em que começam a pagar, mas o arquivo oficial
// os registra pelo vencimento: Renda+ 2045 vence em 15/12/2064 (+19 anos); Educa+ 2041 vence em 15/12/2045 (+4 anos).
const FAMILIAS = [
  { chave: 'renda+', tipo: 'tesouro renda+ aposentadoria extra', somaAnos: 19 },
  { chave: 'educa+', tipo: 'tesouro educa+', somaAnos: 4 },
];

/* Devolve as possibilidades de busca para um título do Tesouro.
   Aceita o código de cotação digitado pelo usuário ("Tesouro IPCA+ 2040", "Renda+ 2045", "Tesouro Educa+ 2041",
   "Tesouro Renda+ Aposentadoria Extra 2064") ou, em branco, o ticker ("NTNB40", "LTN29", "LFT31", "RENDA45", "EDUCA41"). */
export function candidatosTesouro(simbolo, ticker) {
  const out = [];
  const s = norm(simbolo);
  const m = s.match(/^(.*?)\s*(\d{4})$/);
  if (m) {
    let nome = m[1].trim(); const ano = Number(m[2]);
    if (!nome.startsWith('tesouro')) nome = 'tesouro ' + nome;
    const fam = FAMILIAS.find((f) => nome.includes(f.chave));
    if (fam) {
      out.push({ tipo: fam.tipo, ano: String(ano + fam.somaAnos), chave: fam.chave }); // nome comercial → vencimento
      out.push({ tipo: fam.tipo, ano: String(ano), chave: fam.chave });                 // já digitado pelo vencimento
    } else {
      out.push({ tipo: nome, ano: String(ano) });
    }
    return out;
  }
  const t = String(ticker || '').toUpperCase().replace(/\s+/g, '');
  const tf = t.match(/^(RENDA|EDUCA)\+?(\d{2})$/);
  if (tf) return candidatosTesouro(`${tf[1].toLowerCase()}+ 20${tf[2]}`, '');
  const tn = t.match(/^(NTNB|NTN-B|LTN|LFT|NTNF|NTN-F)P?(\d{2})$/);
  if (!tn) return out;
  const tipo = { NTNB: 'tesouro ipca+', 'NTN-B': 'tesouro ipca+', LTN: 'tesouro prefixado', LFT: 'tesouro selic',
                 NTNF: 'tesouro prefixado com juros semestrais', 'NTN-F': 'tesouro prefixado com juros semestrais' }[tn[1]];
  out.push({ tipo, ano: '20' + tn[2] });
  return out;
}

// Procura no mapa do arquivo: primeiro pelo nome exato; depois, para Renda+/Educa+, por qualquer variação do nome
export function acharTesouro(mapa, cands) {
  for (const c of cands) { const r = mapa.get(c.tipo + '|' + c.ano); if (r) return r; }
  for (const c of cands) {
    if (!c.chave) continue;
    for (const [k, r] of mapa) { const [tipo, ano] = k.split('|'); if (ano === c.ano && tipo.includes(c.chave)) return r; }
  }
  return null;
}

// Lê o CSV oficial e devolve o registro mais recente de cada título: chave "tipo|ano do vencimento"
export function lerCsvTesouro(texto) {
  const linhas = texto.split(/\r?\n/).filter((l) => l.trim());
  const sep = linhas[0].includes(';') ? ';' : ',';
  const h = linhas[0].split(sep).map(norm);
  const c = (nome) => h.indexOf(nome);
  const iTipo = c('tipo titulo'), iVenc = c('data vencimento'), iBase = c('data base'),
        iCompra = c('pu compra manha'), iVenda = c('pu venda manha');
  if ([iTipo, iVenc, iBase, iCompra, iVenda].some((i) => i < 0)) throw new Error('CSV do Tesouro em formato inesperado');
  const mapa = new Map();
  for (const l of linhas.slice(1)) {
    const f = l.split(sep);
    const venc = dataISO(f[iVenc]), base = dataISO(f[iBase]);
    if (!venc || !base) continue;
    const k = norm(f[iTipo]) + '|' + venc.slice(0, 4);
    const atual = mapa.get(k);
    if (!atual || base > atual.data) {
      mapa.set(k, { data: base, vencimento: venc, nome: f[iTipo].trim(), preco: num(f[iCompra]), preco_venda: num(f[iVenda]) });
    }
  }
  return mapa;
}

let cacheTesouro = null; // reaproveitado enquanto a instância da função estiver viva
async function precosTesouro() {
  if (cacheTesouro && Date.now() - cacheTesouro.t < 30 * 60 * 1000) return cacheTesouro.mapa;
  const pacote = await (await fetch(CKAN_PACOTE, { headers: UA })).json();
  const rec = (pacote?.result?.resources || []).find((r) => /precotaxatesourodireto/i.test(r.url || r.name || ''));
  if (!rec) throw new Error('Arquivo de preços do Tesouro não encontrado no Tesouro Transparente');
  const resp = await fetch(rec.url, { headers: UA });
  if (!resp.ok) throw new Error('Tesouro Transparente respondeu ' + resp.status);
  const buf = new Uint8Array(await resp.arrayBuffer());
  let texto = new TextDecoder('utf-8').decode(buf);
  if (texto.includes('�')) texto = new TextDecoder('latin1').decode(buf);
  cacheTesouro = { t: Date.now(), mapa: lerCsvTesouro(texto) };
  return cacheTesouro.mapa;
}

// ---------- Bolsa ----------
async function precoBrapi(simbolo, token) {
  const r = await fetch(`https://brapi.dev/api/quote/${encodeURIComponent(simbolo)}`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json();
  const q = j?.results?.[0];
  if (!r.ok || !(q?.regularMarketPrice > 0)) throw new Error(j?.message || `brapi ${r.status}`);
  return { preco: q.regularMarketPrice, data: q.regularMarketTime || new Date().toISOString(), fonte: 'brapi' };
}
async function precoYahoo(simbolo) {
  const s = simbolo.includes('.') ? simbolo : simbolo + '.SA';
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?range=5d&interval=1d`, { headers: UA });
  const j = await r.json().catch(() => null);
  const m = j?.chart?.result?.[0]?.meta;
  if (!r.ok || !(m?.regularMarketPrice > 0)) throw new Error(j?.chart?.error?.description || `Yahoo ${r.status}`);
  return { preco: m.regularMarketPrice, data: new Date((m.regularMarketTime || Date.now() / 1000) * 1000).toISOString(), fonte: 'yahoo' };
}
async function precoBolsa(simbolo) {
  const token = Deno.env.get('BRAPI_TOKEN');
  if (token) { try { return await precoBrapi(simbolo, token); } catch (_) { /* tenta o Yahoo */ } }
  return await precoYahoo(simbolo);
}

// ---------- Cripto ----------
async function precoCripto(simbolo) {
  const id = (simbolo || 'bitcoin').toLowerCase() === 'btc' ? 'bitcoin' : (simbolo || 'bitcoin').toLowerCase();
  const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=brl&include_last_updated_at=true`);
  const j = await r.json();
  const p = j?.[id]?.brl;
  if (!(p > 0)) throw new Error(`CoinGecko sem preço para ${id}`);
  return { preco: p, data: new Date((j[id].last_updated_at || Date.now() / 1000) * 1000).toISOString(), fonte: 'coingecko' };
}

// ---------- Índices do dia (faixa do Painel) ----------
// Variação do dia = último preço ÷ fechamento anterior − 1
async function indiceYahoo(simbolo) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(simbolo)}?range=1d&interval=1d`, { headers: UA });
  const j = await r.json().catch(() => null);
  const m = j?.chart?.result?.[0]?.meta;
  const ant = m?.chartPreviousClose ?? m?.previousClose;
  if (!r.ok || !(m?.regularMarketPrice > 0) || !(ant > 0)) throw new Error(j?.chart?.error?.description || `Yahoo ${r.status}`);
  return { valor: m.regularMarketPrice, variacao: m.regularMarketPrice / ant - 1, data: new Date((m.regularMarketTime || Date.now() / 1000) * 1000).toISOString() };
}
async function indiceBrapi(simbolo) {
  const token = Deno.env.get('BRAPI_TOKEN');
  if (!token) throw new Error('sem token brapi');
  const r = await fetch(`https://brapi.dev/api/quote/${encodeURIComponent(simbolo)}`, { headers: { Authorization: `Bearer ${token}` } });
  const q = (await r.json())?.results?.[0];
  if (!r.ok || !(q?.regularMarketPrice > 0)) throw new Error(`brapi ${r.status}`);
  const pct = q.regularMarketChangePercent;
  return { valor: q.regularMarketPrice, variacao: pct != null ? pct / 100 : (q.regularMarketPreviousClose > 0 ? q.regularMarketPrice / q.regularMarketPreviousClose - 1 : null),
           data: q.regularMarketTime || new Date().toISOString() };
}
async function primeiro(tentativas) {
  let ultimo;
  for (const t of tentativas) { try { return await t(); } catch (e) { ultimo = e; } }
  throw ultimo;
}
const INDICES = [
  { id: 'IBOV', nome: 'IBOV', moeda: 'pts', busca: () => primeiro([() => indiceYahoo('^BVSP'), () => indiceBrapi('^BVSP')]) },
  { id: 'SP500', nome: 'S&P 500', moeda: 'pts', busca: () => primeiro([() => indiceYahoo('^GSPC'), () => indiceBrapi('^GSPC')]) },
  { id: 'IFIX', nome: 'IFIX', moeda: 'pts', busca: () => primeiro([() => indiceYahoo('IFIX.SA'), () => indiceBrapi('IFIX'), () => indiceYahoo('^IFIX')]) },
  { id: 'BTC', nome: 'BTC', moeda: 'BRL', busca: async () => {
      const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=brl&include_24hr_change=true&include_last_updated_at=true');
      const b = (await r.json())?.bitcoin;
      if (!(b?.brl > 0)) throw new Error('CoinGecko indisponível');
      return { valor: b.brl, variacao: b.brl_24h_change != null ? b.brl_24h_change / 100 : null, data: new Date((b.last_updated_at || Date.now() / 1000) * 1000).toISOString(), periodo: '24h' };
    } },
];
async function buscarIndices() {
  return Promise.all(INDICES.map(async (i) => {
    try { return { id: i.id, nome: i.nome, moeda: i.moeda, ...(await i.busca()) }; }
    catch (e) { return { id: i.id, nome: i.nome, moeda: i.moeda, erro: String(e?.message || e) }; }
  }));
}

// ---------- Entrada ----------
async function usuarioValido(req) {
  const auth = req.headers.get('Authorization') || '';
  const apikey = req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || '';
  if (!auth.startsWith('Bearer ')) return false;
  const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, { headers: { Authorization: auth, apikey } });
  return r.ok;
}

if (typeof Deno !== 'undefined') Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (!(await usuarioValido(req))) return json({ erro: 'Faça login para atualizar cotações.' }, 401);
  let corpo = {};
  try { corpo = (await req.json()) || {}; } catch (_) { return json({ erro: 'Pedido inválido' }, 400); }
  if (corpo.indices) return json({ indices: await buscarIndices() });
  let itens = corpo.itens || [];
  if (itens.length > 50) itens = itens.slice(0, 50);

  let tesouro = null, erroTesouro = null;
  if (itens.some((i) => i.tipo === 'tesouro')) {
    try { tesouro = await precosTesouro(); } catch (e) { erroTesouro = e.message; }
  }

  const resultados = await Promise.all(itens.map(async (i) => {
    try {
      if (i.tipo === 'tesouro') {
        if (!tesouro) throw new Error(erroTesouro || 'Tesouro indisponível');
        const cands = candidatosTesouro(i.simbolo, i.ticker);
        if (!cands.length) throw new Error('Informe em Estratégia o código de cotação, ex.: "Tesouro IPCA+ 2040" ou "Renda+ 2045"');
        const t = acharTesouro(tesouro, cands);
        if (!t) throw new Error(`Título "${i.simbolo || i.ticker}" não encontrado no arquivo do Tesouro`);
        return { id: i.id, preco: t.preco, preco_venda: t.preco_venda, data: t.data + 'T12:00:00Z', fonte: 'tesouro', titulo: t.nome };
      }
      if (i.tipo === 'cripto') return { id: i.id, ...(await precoCripto(i.simbolo || (i.ticker === 'BTC' ? 'bitcoin' : i.ticker))) };
      return { id: i.id, ...(await precoBolsa(i.simbolo || i.ticker)) };
    } catch (e) {
      return { id: i.id, erro: String(e?.message || e) };
    }
  }));
  return json({ resultados });
});
