// Anmeldung für den Claude-Connector (OAuth 2.1: Authorization Code mit PKCE). Die Person meldet sich mit ihrem
// Haustechnik-Konto an, nur Administratoren. Claude bekommt nie das Passwort, sondern ein eigenes, zeitlich begrenztes Token.
// Codes und Tokens liegen nur als SHA-256-Wert in `claude_auth/` (für Browser gesperrt, siehe firestore.rules „alles andere bleibt zu").
const { createHash, randomBytes } = require('crypto');
const { loginEmailFor } = require('./userAdmin');

const ORIGIN = 'https://drk-facility-dashboard.web.app';
const RESOURCE = `${ORIGIN}/claude`;
// Nur die Rückleitungen der Claude-Apps. Keine anderen Adressen aufnehmen: sonst könnten Fremde Anmeldungen abfangen.
const RUECKLEITUNGEN = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const CODE_MS = 5 * 60 * 1000, ACCESS_MS = 60 * 60 * 1000, REFRESH_MS = 90 * 24 * 60 * 60 * 1000, NACHFRIST_MS = 2 * 60 * 1000;
// Öffentlicher Web-Schlüssel der App (steht auch in firebase-applet-config.json), kein Geheimnis
const WEB_API_KEY = 'AIzaSyAbLtdcbvM7qbAhiifzMI-nAGAzBfRwSrU';
const AUTH_URL = process.env.FIREBASE_AUTH_EMULATOR_HOST ? `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const b64sha = (s) => createHash('sha256').update(String(s)).digest('base64url');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const text = (v) => (typeof v === 'string' ? v : '');

module.exports = (db, auth) => {
  const ablage = (geheim) => db().doc(`claude_auth/${sha(geheim)}`);

  /** Aktiver Administrator? Wird bei jedem Aufruf geprüft: gesperrte Konten verlieren den Zugang sofort. */
  const adminProfil = async (uid) => {
    const p = (await db().doc(`users/${uid}`).get()).data();
    return p && p.role === 'admin' && p.active !== false ? p : null;
  };

  /** Person zum Zugriffstoken, sonst null */
  const person = async (token) => {
    if (!/^drka_/.test(token)) return null;
    const d = (await ablage(token).get()).data();
    if (!d || d.art !== 'access' || d.bis < Date.now()) return null;
    const p = await adminProfil(d.uid);
    return p ? p.name : null;
  };

  const tokensAusstellen = async (tx, { uid, seit }) => {
    const access = `drka_${randomBytes(32).toString('base64url')}`, refresh = `drkr_${randomBytes(32).toString('base64url')}`;
    tx.set(ablage(access), { art: 'access', uid, seit, bis: Date.now() + ACCESS_MS });
    tx.set(ablage(refresh), { art: 'refresh', uid, seit, bis: Date.now() + REFRESH_MS });
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: 'tickets' };
  };

  const pruefeAnfrage = (q) => {
    if (!RUECKLEITUNGEN.includes(text(q.redirect_uri))) return 'Diese Rückleitung ist nicht erlaubt.';
    if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(text(q.code_challenge))) return 'Die Anfrage ist unvollständig.';
    if (q.resource && text(q.resource).replace(/\/$/, '') !== RESOURCE) return 'Die Anfrage gilt für einen anderen Dienst.';
    return null;
  };

  const seite = (res, status, inhalt) => res.status(status).set({
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self' https://claude.ai https://claude.com; frame-ancestors 'none'; base-uri 'none'",
  }).send(`<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Haustechnik mit Claude verbinden</title>
<style>body{margin:0;background:#f3f4f6;color:#222;font:16px/1.5 system-ui,-apple-system,Arial,sans-serif}main{max-width:380px;margin:8vh auto;padding:28px 24px;background:#fff;border-radius:14px;box-shadow:0 2px 16px rgba(0,0,0,.08)}img{width:200px;display:block;margin-bottom:20px}h1{font-size:20px;margin:0 0 8px}p{margin:0 0 16px;color:#555;font-size:15px}label{display:block;font-weight:600;font-size:14px;margin:14px 0 4px}input{width:100%;box-sizing:border-box;padding:12px;font-size:16px;border:1px solid #bbb;border-radius:8px}button{width:100%;margin-top:20px;padding:13px;font-size:16px;font-weight:700;color:#fff;background:#9d0a0e;border:0;border-radius:8px}.f{color:#9d0a0e;font-weight:600}</style></head>
<body><main><img src="/drk-logo-wide.png" alt="Deutsches Rotes Kreuz">${inhalt}</main></body></html>`);

  const formular = (res, q, fehler) => seite(res, fehler ? 401 : 200, `<h1>Haustechnik mit Claude verbinden</h1>
<p>Melde dich mit deinem Haustechnik-Konto an. Claude darf danach Tickets lesen und neue anlegen.</p>
${fehler ? `<p class="f" role="alert">${esc(fehler)}</p>` : ''}
<form method="post" action="/claude/authorize">
${['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'].map((k) => `<input type="hidden" name="${k}" value="${esc(text(q[k]))}">`).join('')}
<label for="n">Name</label><input id="n" name="name" autocomplete="username" autocapitalize="words" required value="${esc(text(q.name))}">
<label for="p">Passwort</label><input id="p" name="passwort" type="password" autocomplete="current-password" required>
<button>Anmelden und verbinden</button></form>
<p style="margin:16px 0 0;font-size:13px">Danach geht es zurück zu ${esc(new URL(q.redirect_uri).hostname)}.</p>`);

  const anmelden = async (name, passwort) => {
    const r = await fetch(`${AUTH_URL}/v1/accounts:signInWithPassword?key=${WEB_API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Referer: `${ORIGIN}/` },
      // kurze Passwörter sind aufgefüllt gespeichert, siehe toAuthPassword in utils/loginName.ts
      body: JSON.stringify({ email: loginEmailFor(name), password: passwort.padEnd(6, '#'), returnSecureToken: true }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return { uid: j.localId };
    const code = String(j.error?.message || '');
    if (code.startsWith('TOO_MANY_ATTEMPTS')) return { fehler: 'Zu viele Versuche. Bitte in ein paar Minuten erneut probieren.' };
    if (/INVALID|NOT_FOUND|DISABLED|MISSING/.test(code) && !code.includes('API')) return { fehler: 'Name oder Passwort ist ungültig.' };
    console.error('Anmeldung nicht möglich:', code || r.status);
    return { fehler: 'Die Anmeldung ist gerade nicht möglich. Bitte später erneut probieren.' };
  };

  const authorize = async (req, res) => {
    const q = req.method === 'POST' ? req.body || {} : req.query;
    const falsch = pruefeAnfrage(q);
    if (falsch) return seite(res, 400, `<h1>Verbinden nicht möglich</h1><p>${esc(falsch)}</p>`);
    if (req.method !== 'POST') return formular(res, q);
    const { uid, fehler } = await anmelden(text(q.name), text(q.passwort));
    if (fehler) return formular(res, q, fehler);
    if (!(await adminProfil(uid))) return formular(res, q, 'Dieser Zugang ist nur für Administratoren.');
    // Abgelaufenes bei jeder Anmeldung aufräumen
    const alt = await db().collection('claude_auth').where('bis', '<', Date.now()).limit(200).get();
    await Promise.all(alt.docs.map((d) => d.ref.delete()));
    const code = randomBytes(32).toString('base64url');
    await ablage(code).set({ art: 'code', uid, seit: Date.now(), bis: Date.now() + CODE_MS, redirect: q.redirect_uri, challenge: q.code_challenge });
    const ziel = new URL(q.redirect_uri);
    ziel.searchParams.set('code', code);
    if (text(q.state)) ziel.searchParams.set('state', q.state);
    return res.set('Cache-Control', 'no-store').redirect(303, ziel.href);
  };

  const token = async (req, res) => {
    const b = req.body || {};
    const antwort = await db().runTransaction(async (tx) => {
      const istCode = b.grant_type === 'authorization_code';
      if (!istCode && b.grant_type !== 'refresh_token') return { error: 'unsupported_grant_type' };
      const geheim = text(istCode ? b.code : b.refresh_token);
      const ref = ablage(geheim || 'leer');
      const d = (await tx.get(ref)).data();
      if (!d || d.art !== (istCode ? 'code' : 'refresh') || d.bis < Date.now()) return { error: 'invalid_grant' };
      if (istCode && (d.redirect !== b.redirect_uri || d.challenge !== b64sha(text(b.code_verifier)))) { tx.delete(ref); return { error: 'invalid_grant' }; }
      const konto = await auth().getUser(d.uid).catch(() => null);
      // Passwort seit der Anmeldung geändert oder Konto gesperrt → neu anmelden
      if (!konto || konto.disabled || Date.parse(konto.tokensValidAfterTime || 0) > d.seit || !(await adminProfil(d.uid))) { tx.delete(ref); return { error: 'invalid_grant' }; }
      const neu = await tokensAusstellen(tx, d);
      // Code gilt genau einmal. Altes Refresh-Token noch kurz gültig lassen, falls die Antwort im Funkloch verloren geht.
      if (istCode) tx.delete(ref); else tx.update(ref, { bis: Math.min(d.bis, Date.now() + NACHFRIST_MS) });
      return neu;
    });
    return res.status(antwort.error ? 400 : 200).set('Cache-Control', 'no-store').json(antwort);
  };

  const register = (req, res) => {
    const uris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris : [];
    if (!uris.length || !uris.every((u) => RUECKLEITUNGEN.includes(u))) return res.status(400).json({ error: 'invalid_redirect_uri' });
    return res.status(201).set('Cache-Control', 'no-store').json({
      client_id: 'claude', client_name: 'Claude', redirect_uris: uris, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    });
  };

  /** Beantwortet alle Anmelde-Adressen. false = keine davon, also der Connector selbst. */
  const route = async (req, res) => {
    const pfad = req.path.replace(/\/+$/, '');
    const m = req.method;
    if (m === 'GET' && /^\/\.well-known\/oauth-protected-resource(\/claude)?$/.test(pfad)) {
      res.set('Cache-Control', 'no-store').json({ resource: RESOURCE, authorization_servers: [ORIGIN], scopes_supported: ['tickets'], bearer_methods_supported: ['header'], resource_name: 'DRK Haustechnik' });
    } else if (m === 'GET' && /^\/\.well-known\/oauth-authorization-server(\/claude)?$/.test(pfad)) {
      res.set('Cache-Control', 'no-store').json({
        issuer: ORIGIN, authorization_endpoint: `${RESOURCE}/authorize`, token_endpoint: `${RESOURCE}/token`, registration_endpoint: `${RESOURCE}/register`,
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['tickets'],
      });
    } else if (pfad === '/claude/authorize' && ['GET', 'POST'].includes(m)) await authorize(req, res);
    else if (pfad === '/claude/token' && m === 'POST') await token(req, res);
    else if (pfad === '/claude/register' && m === 'POST') register(req, res);
    else if (pfad === '' || pfad === '/claude') return false;
    else res.status(404).json({ error: 'not_found' });
    return true;
  };

  return { route, person, WWW_AUTHENTICATE: `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/claude", scope="tickets"` };
};
