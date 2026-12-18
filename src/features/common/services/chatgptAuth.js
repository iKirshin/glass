const crypto = require('node:crypto');
const http = require('node:http');

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const PLAN = 'chatgpt.tokens.use.direct';
const random = () => crypto.randomBytes(32).toString('base64url');

async function authFetch(url, body) {
    if (new URL(url).origin !== ISSUER) throw Error('Unexpected identity provider.');
    return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000),
        ...(body && { method: 'POST', body: new URLSearchParams(body) }) });
}

async function verifyIdentity(token, client, nonce, previous) {
    const parts = token.split('.');
    if (parts.length !== 3) throw Error('Bad identity token.');
    const [header, claims] = parts.slice(0, 2).map(p => JSON.parse(Buffer.from(p, 'base64url')));
    if (header.alg !== 'RS256' || !header.kid) throw Error('Invalid signing algorithm.');
    const { keys } = await (await authFetch(ISSUER + '/.well-known/jwks.json')).json();
    const jwk = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig'));
    const now = Date.now() / 1000;
    if (!jwk || !crypto.verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')),
        crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url')) ||
        claims.iss !== ISSUER || ![claims.aud].flat().includes(client) ||
        ((claims.azp || (Array.isArray(claims.aud) && claims.aud.length > 1)) && claims.azp !== client) ||
        !Number.isFinite(claims.exp) || claims.exp <= now || claims.nbf > now ||
        !nonce || claims.nonce !== nonce || typeof claims.sub !== 'string' || !claims.sub ||
        (previous && previous !== claims.sub)) throw Error('Identity check failed.');
    return { sub: claims.sub, email: claims.email };
}

async function exchange(params, previous = {}) {
    const response = await authFetch(ISSUER + '/api/accounts/oauth/token', { ...params, resource: RESOURCE });
    const data = await response.json();
    if (!response.ok) {
        const error = Error('ChatGPT authorization failed.');
        error.expired = ['invalid_grant','invalid_refresh_token','token_expired','refresh_token_expired',
            'refresh_token_invalidated','refresh_token_reused'].includes(data.error?.code || data.error);
        throw error;
    }
    const scope = data.scope ?? previous.scope;
    if (!scope?.split(/\s+/).includes(PLAN) || !data.access_token ||
        !(data.refresh_token || previous.refresh_token) || !(Number(data.expires_in) > 0)) {
        throw Error('ChatGPT plan permission required.');
    }
    return { ...previous, scope, client: params.client_id, access_token: data.access_token,
        refresh_token: data.refresh_token || previous.refresh_token,
        id_token: previous.id_token || data.id_token, expires: Date.now() + data.expires_in * 1000 };
}

async function signIn(open, host, previous = {}) {
    const state = random(), nonce = random(), verifier = random();
    const server = http.createServer();
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = '127.0.0.1:' + server.address().port;
        const redirect_uri = 'http://' + address + '/auth/callback';
        const params = new URLSearchParams({
            client_id: previous.client || 'dynamic_agent_client', ext_agent_host_id: host,
            ...(!previous.client && { agent_name_hint: 'InPro' }),
            ...(previous.id_token && { id_token_hint: previous.id_token }),
            response_type: 'code', redirect_uri, state, nonce, resource: RESOURCE,
            scope: 'openid profile email offline_access resource.invoke ' + PLAN,
            code_challenge_method: 'S256',
            code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        });
        const callback = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Sign-in timed out.')), 180000);
            server.once('close', () => clearTimeout(timer));
            server.on('request', (req, res) => {
                if (!req.url.startsWith('/auth/callback?')) return res.writeHead(400).end();
                const url = new URL('http://' + address + req.url);
                res.setHeader('Cache-Control', 'no-store');
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                if (req.method !== 'GET' || req.headers.host !== address || url.pathname !== '/auth/callback' ||
                    url.searchParams.get('state') !== state) return res.writeHead(400).end('Invalid callback.');
                const client = url.searchParams.get('client_id') || previous.client;
                const code = url.searchParams.get('code');
                if (!code || !client || client === 'dynamic_agent_client' || url.searchParams.has('error') ||
                    (previous.client && previous.client !== client)) {
                    res.end('Authorization cancelled. Return to InPro.');
                    return reject(Error('Authorization cancelled.'));
                }
                res.end('Return to InPro Settings to check your ChatGPT connection. You can close this tab.');
                resolve({ code, client_id: client });
            });
            open(ISSUER + '/api/accounts/authorize?' + params).catch(reject);
        });
        const tokens = await exchange({ ...callback, grant_type: 'authorization_code', redirect_uri, code_verifier: verifier });
        return { ...tokens, ...await verifyIdentity(tokens.id_token, tokens.client, nonce, previous.sub) };
    } finally {
        server.close();
        server.closeAllConnections();
    }
}

async function revoke(account) {
    const metadata = await (await authFetch(ISSUER + '/.well-known/openid-configuration')).json();
    const result = await authFetch(metadata.revocation_endpoint, { client_id: account.client,
        token_type_hint: 'refresh_token', token: account.refresh_token });
    if (!result.ok) throw Error('Session revocation failed.');
}

module.exports = { RESOURCE, signIn, revoke, verifyIdentity,
    refresh: account => exchange({ grant_type: 'refresh_token', client_id: account.client,
        refresh_token: account.refresh_token }, account) };
