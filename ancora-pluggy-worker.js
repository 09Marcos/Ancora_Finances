// Âncora Finances: intermediário entre o app e a Pluggy (Open Finance).
// Guarda o Client ID e o Client Secret da Pluggy longe do código público do app
// e só responde para a sua conta do Âncora (login do Firebase com o e-mail permitido).
//
// Rotas: /status, /balances (saldos e, com txFrom, lançamentos), /connect-token (abre o Pluggy Connect dentro do app).
//
// Variáveis no Cloudflare (Settings → Variables and Secrets):
//   PLUGGY_CLIENT_ID      (Secret)  Client ID da aplicação no dashboard.pluggy.ai
//   PLUGGY_CLIENT_SECRET  (Secret)  Client Secret da aplicação
//   FIREBASE_PROJECT_ID   (Text)    ancora-finances
//   ALLOWED_EMAIL         (Text)    o e-mail que você usa para entrar no Âncora
//   ALLOWED_ORIGIN        (Text, opcional) https://09marcos.github.io

const PLUGGY = 'https://api.pluggy.ai';
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwksCache = null, jwksAt = 0, pluggyKey = null, pluggyKeyAt = 0, pluggyKeyFor = '';

export default {
  async fetch(request, env) {
    const origin = env.ALLOWED_ORIGIN || 'https://09marcos.github.io';
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    try {
      const missing = ['PLUGGY_CLIENT_ID', 'PLUGGY_CLIENT_SECRET', 'FIREBASE_PROJECT_ID', 'ALLOWED_EMAIL'].filter(k => !env[k]);
      if (missing.length) return json({ error: 'config', message: 'Faltam variáveis no Cloudflare: ' + missing.join(', ') }, 500);

      const auth = request.headers.get('Authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const user = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID);
      if (!user) return json({ error: 'auth', message: 'Login inválido ou expirado. Entre de novo no Âncora.' }, 401);
      if (String(user.email || '').toLowerCase() !== String(env.ALLOWED_EMAIL).trim().toLowerCase())
        return json({ error: 'forbidden', message: 'Esta conta do Âncora não tem permissão neste intermediário.' }, 403);

      if (url.pathname.endsWith('/status')) {
        await pluggyAuth(env);
        return json({ ok: true, email: user.email });
      }

      if (url.pathname.endsWith('/connect-token') && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const itemId = typeof body.itemId === 'string' && /^[0-9a-f-]{20,}$/i.test(body.itemId) ? body.itemId : undefined;
        const tok = await pluggy(env, 'POST', '/connect_token', itemId ? { itemId } : {});
        let connectorId = null;
        try {
          const c = await pluggy(env, 'GET', '/connectors?name=' + encodeURIComponent('MeuPluggy'));
          const hit = (c.results || []).find(x => String(x.name || '').replace(/\s/g, '').toLowerCase() === 'meupluggy');
          if (hit) connectorId = hit.id;
        } catch (e) {}
        return json({ accessToken: tok.accessToken, connectorId });
      }

      if (url.pathname.endsWith('/balances') && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        let ids = Array.isArray(body.itemIds) ? body.itemIds : [];
        if (env.ITEM_IDS) ids = ids.concat(String(env.ITEM_IDS).split(/[\s,;]+/));
        ids = [...new Set(ids.map(s => String(s).trim()).filter(s => /^[0-9a-f-]{20,}$/i.test(s)))].slice(0, 30);
        if (!ids.length) {
          const found = await pluggy(env, 'GET', '/items').catch(() => null);
          const list = found && (found.results || (Array.isArray(found) ? found : null));
          if (list) ids = list.map(i => i.id).filter(Boolean).slice(0, 30);
        }
        if (!ids.length) return json({ error: 'no_items', message: 'Nenhuma conexão da Pluggy informada.' }, 400);

        const txFrom = typeof body.txFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.txFrom) ? body.txFrom : null;
        const items = [], accounts = [], errors = [], transactions = [];
        for (const id of ids) {
          try {
            if (body.refresh) await pluggy(env, 'PATCH', '/items/' + id, {}).catch(() => null);
            const it = await pluggy(env, 'GET', '/items/' + id);
            items.push({
              id: it.id, status: it.status, executionStatus: it.executionStatus,
              lastUpdatedAt: it.lastUpdatedAt || it.updatedAt || null,
              connector: it.connector ? { id: it.connector.id, name: it.connector.name } : null,
              error: it.error ? (it.error.message || it.error.code || '') : null
            });
            const acc = await pluggy(env, 'GET', '/accounts?itemId=' + encodeURIComponent(id));
            for (const a of (acc.results || acc || [])) {
              accounts.push({
                id: a.id, itemId: a.itemId || id, type: a.type, subtype: a.subtype,
                name: a.name || '', marketingName: a.marketingName || '', number: a.number || '',
                owner: a.owner || '', balance: typeof a.balance === 'number' ? a.balance : Number(a.balance),
                currencyCode: a.currencyCode || 'BRL',
                bankName: (a.bankData && (a.bankData.institutionName || a.bankData.bankName)) || '',
                credit: a.creditData ? {
                  limit: a.creditData.creditLimit ?? null, available: a.creditData.availableCreditLimit ?? null,
                  dueDate: a.creditData.balanceDueDate || null, closeDate: a.creditData.balanceCloseDate || null
                } : null
              });
            }
          } catch (e) { errors.push({ itemId: id, message: String(e.message || e) }); }
        }
        if (txFrom) {
          const want = new Set(Array.isArray(body.txAccounts) ? body.txAccounts : accounts.map(a => a.id));
          for (const a of accounts) {
            if (!want.has(a.id)) continue;
            try {
              for (let page = 1; page <= 4; page++) {
                const r = await pluggy(env, 'GET', '/transactions?accountId=' + encodeURIComponent(a.id) + '&from=' + txFrom + '&pageSize=500&page=' + page);
                for (const t of (r.results || [])) {
                  transactions.push({
                    id: t.id, accountId: a.id, date: String(t.date || '').slice(0, 10),
                    description: t.description || t.descriptionRaw || '',
                    merchant: (t.merchant && (t.merchant.name || t.merchant.businessName)) || '',
                    amount: typeof t.amount === 'number' ? t.amount : Number(t.amount),
                    type: t.type || '', status: t.status || '', category: t.category || ''
                  });
                }
                if (!r.totalPages || page >= r.totalPages) break;
              }
            } catch (e) { errors.push({ itemId: a.itemId, message: 'Lançamentos: ' + String(e.message || e) }); }
          }
        }
        return json({ items, accounts, errors, transactions, at: new Date().toISOString() });
      }
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      return json({ error: 'server', message: String(e.message || e) }, 502);
    }
  }
};

async function pluggyAuth(env) {
  const who = env.PLUGGY_CLIENT_ID + ':' + env.PLUGGY_CLIENT_SECRET;
  if (pluggyKey && pluggyKeyFor === who && Date.now() - pluggyKeyAt < 90 * 60 * 1000) return pluggyKey;
  const r = await fetch(PLUGGY + '/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: env.PLUGGY_CLIENT_ID, clientSecret: env.PLUGGY_CLIENT_SECRET }) });
  if (!r.ok) throw new Error('A Pluggy recusou o Client ID ou o Client Secret (' + r.status + ').');
  const j = await r.json();
  pluggyKey = j.apiKey; pluggyKeyAt = Date.now(); pluggyKeyFor = who;
  return pluggyKey;
}
async function pluggy(env, method, path, body) {
  for (let tries = 0; tries < 2; tries++) {
    const key = await pluggyAuth(env);
    const r = await fetch(PLUGGY + path, { method, headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401 || r.status === 403) { pluggyKey = null; if (tries === 0) continue; }
    if (!r.ok) throw new Error('Pluggy ' + method + ' ' + path.split('?')[0] + ': ' + r.status);
    return r.json();
  }
}

function b64urlBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
async function getJwks() {
  if (jwksCache && Date.now() - jwksAt < 60 * 60 * 1000) return jwksCache;
  const r = await fetch(JWKS_URL);
  if (!r.ok) throw new Error('Não foi possível validar o login agora.');
  jwksCache = (await r.json()).keys || []; jwksAt = Date.now();
  return jwksCache;
}
async function verifyFirebaseToken(token, projectId) {
  try {
    const parts = token.split('.'); if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1])));
    if (header.alg !== 'RS256') return null;
    let jwk = (await getJwks()).find(k => k.kid === header.kid);
    if (!jwk) { jwksCache = null; jwk = (await getJwks()).find(k => k.kid === header.kid); }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
    if (!ok) return null;
    const now = Math.floor(Date.now() / 1000);
    if (payload.aud !== projectId || payload.iss !== 'https://securetoken.google.com/' + projectId) return null;
    if (!payload.exp || payload.exp < now - 30 || (payload.iat && payload.iat > now + 300) || !payload.sub) return null;
    return { uid: payload.sub, email: payload.email || '', verified: !!payload.email_verified };
  } catch (e) { return null; }
}
