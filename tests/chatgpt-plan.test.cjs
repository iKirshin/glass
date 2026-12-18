const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ChatGPTPlan } = require('../src/features/common/services/chatgptPlan');
const { verifyIdentity } = require('../src/features/common/services/chatgptAuth');
const { createLLM, createStreamingLLM } = require('../src/features/common/ai/factory');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const issuer = 'https://auth.openai.com';
const account = { client: 'fixture', sub: 'person', refresh_token: 'refresh-secret',
    access_token: 'access-secret', expires: Date.now() + 3600000, scope: 'chatgpt.tokens.use.direct' };
function jwt(nonce) {
    const encode = x => Buffer.from(JSON.stringify(x)).toString('base64url');
    const data = encode({ kid: 'one', alg: 'RS256' }) + '.' + encode({ iss: issuer, nonce, sub: account.sub,
        aud: account.client, exp: Math.floor(Date.now()/1000) + 60 });
    return data + '.' + crypto.sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}
const keys = () => Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'one' }] });

function fixture(t, openExternal) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const options = { app: { getPath: () => dir }, shell: { openExternal }, safeStorage: {
        isEncryptionAvailable: () => true, encryptString: x => Buffer.from(x).reverse(),
        decryptString: x => x.reverse().toString(),
    }, notify(state) { assert.doesNotMatch(JSON.stringify(state), /secret|id_token|access_token|refresh_token/); } };
    return () => new ChatGPTPlan(options);
}

test('loopback login checks state, PKCE, identity and model visibility, persists and revokes', async t => {
    const local = global.fetch;
    let query;
    const init = fixture(t, async url => {
        query = new URL(url).searchParams;
        assert.equal(query.get('client_id'), 'dynamic_agent_client');
        const callback = new URL(query.get('redirect_uri'));
        assert.equal(callback.hostname, '127.0.0.1');
        assert.equal((await local(callback)).status, 400);
        callback.search = new URLSearchParams({ client_id: account.client, state: query.get('state'), code: 'code' });
        assert.equal((await local(callback)).status, 200);
    });
    let revoked = false;
    t.mock.method(global, 'fetch', async (url, opts) => {
        if (url.endsWith('jwks.json')) return keys();
        if (url.endsWith('/oauth/token')) {
            assert.equal(opts.body.get('client_id'), account.client);
            assert.equal(opts.body.get('redirect_uri'), query.get('redirect_uri'));
            assert.equal(crypto.createHash('sha256').update(opts.body.get('code_verifier')).digest('base64url'), query.get('code_challenge'));
            return Response.json({ ...account, expires_in: 3600, id_token: jwt(query.get('nonce')) });
        }
        if (url.endsWith('/openid-configuration')) return Response.json({ revocation_endpoint: issuer + '/revoke' });
        if (url.endsWith('/revoke')) {
            revoked = opts.body.get('token') === account.refresh_token;
            return new Response('');
        }
        assert.equal(url, 'https://api.openai.com/v1/models');
        assert.equal(opts.headers.Authorization, 'Bearer ' + account.access_token);
        return Response.json({ models: [{ slug: 'hidden' },{ slug: 'other', visibility: 'list' },
            { slug: 'gpt-6.2-sol', visibility: 'list', display_name: 'Sol' }] });
    });
    const first = init();
    await first.command('login');
    assert.equal(first.status().model, 'gpt-6.2-sol');
    assert.equal(first.status().models.length, 2);
    assert.equal(first.status().fallback, '');
    await assert.rejects(first.command('model','hidden'));
    await first.command('model','other');
    const restored = init();
    assert.equal(restored.status().model, 'other');
    await restored.command('logout');
    assert.equal(revoked, true);
    assert.equal(restored.status().connected, false);
    assert.equal(restored.status().enabled, true);
    await restored.command('api');
    assert.equal(init().status().enabled, false);
});

test('reject incorrect nonce, audience, account and invalid signatures', async t => {
    t.mock.method(global,'fetch',keys);
    const token = jwt('nonce');
    await assert.rejects(verifyIdentity(token,'fixture','wrong'));
    await assert.rejects(verifyIdentity(token,'other','nonce'));
    await assert.rejects(verifyIdentity(token,'fixture','nonce','someone'));
    await assert.rejects(verifyIdentity(token.split('.').slice(0,2).join('.')+'.xxx','fixture','nonce'));
});

test('concurrent renewal rotates once, terminal errors disconnect without switching to paid API', async t => {
    const init = fixture(t), plan = init();
    plan.save({ account: { ...account, expires: 0 }, enabled: true });
    let count = 0;
    t.mock.method(global, 'fetch', async (_, opts) => {
        count++;
        assert.equal(opts.body.get('grant_type'),'refresh_token');
        return count === 1 ? Response.json({ access_token: 'new', refresh_token: 'rotated', expires_in: 3600 }) :
            Response.json({ error: 'invalid_grant' }, {status:400});
    });
    assert.deepEqual(await Promise.all([plan.access(),plan.access()]),['new','new']);
    assert.equal(count,1);
    assert.equal(init().state.account.refresh_token,'rotated');
    plan.save({ account: { ...plan.state.account, expires: 0 } });
    await assert.rejects(plan.access());
    assert.equal(plan.status().connected,false);
    assert.equal(plan.status().enabled,true);
});

test('plan supports streaming Ask with images and text completions with no API key', async t => {
    const plan = fixture(t)();
    plan.save({ account, enabled: true, model: 'gpt-6.2-sol' });
    const options = { plan, model: plan.status().model };
    const messages = [{ role: 'system', content:'brief' }, {role:'user', content:[
        {type:'text',text:'Hi'}, {type:'image_url',image_url:{url:'data:image/jpeg;base64,QQ=='}}]}];
    t.mock.method(global,'fetch', async (url,opts) => {
        assert.equal(url,'https://api.openai.com/v1/responses');
        const body = JSON.parse(opts.body);
        assert.equal(body.instructions,'brief');
        assert.equal(body.input.length,1);
        assert.equal(body.input[0].content[1].type,'input_image');
        assert.equal(body.store,false);
        assert.equal(body.stream,true);
        assert.equal(body.max_output_tokens,undefined);
        const bytes = new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Привет"}\r\n\r\ndata: {"type":"response.completed"}\n\n');
        return new Response(new ReadableStream({ start(c) {
            for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
            c.close();
        }}));
    });
    assert.equal((await createLLM('chatgpt',options).chat(messages)).content,'Привет');
    assert.match(await (await createStreamingLLM('chatgpt',options).streamChat(messages)).text(),/Привет/);
});

test('plan limit pauses calls without paid retry or forwarding to a second provider', async t => {
    const plan = fixture(t)();
    plan.save({ enabled:true, account, model:'sol' });
    let calls = 0;
    t.mock.method(global,'fetch',async () => {
        calls++;
        return Response.json({error:{code:'subscription_sharing_usage_limit_exceeded'}},{status:429});
    });
    const llm = createStreamingLLM('chatgpt',{plan,model:'sol'});
    for (let i=0;i<2;i++) await assert.rejects(llm.streamChat([]),/limit reached/);
    assert.equal(calls,1);
    assert.equal(plan.status().paused,true);
});

test('explicit Ask fallback uses only the approved target and never retries authorization errors', async t => {
    const plan = fixture(t)();
    plan.save({ enabled: true, account, model: 'sol' });
    await plan.command('fallback', 'gemini');
    let status = 403;
    t.mock.method(global,'fetch',async () => Response.json({ error: {} }, { status }));
    const repo = require.resolve('../src/features/common/repositories/providerSettings');
    require.cache[repo] = { exports: { getByProvider: async provider => {
        assert.equal(provider, 'gemini');
        return { api_key: 'fixture' };
    } } };
    t.after(() => { delete require.cache[repo]; });
    let paid = 0;
    const provider = require('../src/features/common/ai/factory').PROVIDERS.gemini;
    t.mock.method(provider,'handler', () => ({createStreamingLLM({ model, apiKey }) {
        assert.equal(model,'gemini-3.8-flash');
        assert.equal(apiKey,'fixture');
        return { streamChat: async () => ++paid };
    }}));
    const llm = createStreamingLLM('chatgpt',{plan,model:'sol'});
    await assert.rejects(llm.streamChat([]));
    assert.equal(paid,0);
    status = 503;
    assert.equal(await llm.streamChat([]),1);
    await plan.command('fallback','');
    await assert.rejects(llm.streamChat([]));
    assert.equal(paid,1);
});
