const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const auth = require('./chatgptAuth');

const RECONNECT = 'Sign in again to enable ChatGPT plan usage.';
const LIMIT = 'ChatGPT usage limit reached. Open Manage usage, then resume in Settings.';
const FALLBACK = { openai: 'gpt-6.2-sol', gemini: 'gemini-3.8-flash' };

class ChatGPTPlan {
    constructor({ app, safeStorage, shell, notify }) {
        this.storage = safeStorage;
        this.open = url => shell.openExternal(url);
        this.notify = notify;
        this.file = path.join(app.getPath('userData'), 'chatgpt-plan.bin');
        this.state = { host: randomUUID() };
        if (fs.existsSync(this.file)) {
            try {
                this.state = JSON.parse(safeStorage.decryptString(fs.readFileSync(this.file)));
            } catch {
                // A failed Keychain read must never silently select paid inference.
                this.locked = true;
            }
        }
    }

    save(changes) {
        if (this.locked || !this.storage.isEncryptionAvailable() ||
            (process.platform === 'linux' && this.storage.getSelectedStorageBackend?.() === 'basic_text')) throw Error('Secure storage unavailable.');
        const next = { ...this.state, ...changes };
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, this.storage.encryptString(JSON.stringify(next)), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        this.state = next;
        this.notify(this.status());
    }

    status() {
        const { enabled, account, model, models, fallback, paused } = this.state;
        return { enabled: !!enabled || !!this.locked, connected: !!account?.refresh_token,
            email: account?.email, model, models: models || [], fallback: fallback || '',
            paused: !!paused, locked: !!this.locked, busy: !!this.busy };
    }

    async access() {
        const { account } = this.state;
        if (!account?.refresh_token || this.disconnecting) throw Error(RECONNECT);
        if (account.expires > Date.now() + 60000) return account.access_token;
        if (!this.renewal) {
            this.renewal = auth.refresh(account).then(fresh => {
                if (account !== this.state.account) throw Error(RECONNECT);
                this.save({ account: fresh });
                return fresh.access_token;
            }).catch(error => {
                if (error.expired && account === this.state.account) {
                    this.save({ account: { client: account.client, sub: account.sub }, fallback: '' });
                }
                throw Error(RECONNECT);
            }).finally(() => { this.renewal = null; });
        }
        return this.renewal;
    }

    async request(endpoint, body, signal) {
        if (body && this.state.paused) throw Object.assign(Error(LIMIT), { fallback: true });
        const token = await this.access();
        if (body && (!this.state.enabled || this.state.paused || body.model !== this.state.model)) {
            throw Error('ChatGPT selection changed. Try again.');
        }
        const response = await fetch(auth.RESOURCE + endpoint, {
            redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(20000),
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            ...(body && { method: 'POST', body: JSON.stringify(body) }),
        });
        if (response.ok) return response;
        const data = await response.json().catch(() => ({}));
        if (data.error?.code === 'subscription_sharing_usage_limit_exceeded' && token === this.state.account?.access_token) {
            this.save({ paused: true });
            throw Object.assign(Error(LIMIT), { fallback: true });
        }
        if (response.status === 401 || response.status === 403) throw Error(RECONNECT);
        throw Object.assign(Error('ChatGPT request failed (' + response.status + '). Check the model and plan in Settings.'),
            { fallback: response.status >= 500 });
    }

    async catalog(preferred = this.state.model) {
        const data = await (await this.request('/models')).json();
        const models = (data.models || []).filter(m => m.visibility === 'list' && typeof m.slug === 'string' && m.slug)
            .map(m => ({ id: m.slug, name: m.display_name || m.slug }));
        if (!models.length) throw Error('No ChatGPT models available.');
        const model = [preferred, 'gpt-6.2-sol'].find(id => models.some(m => m.id === id)) || models[0].id;
        this.save({ models, model });
    }

    async command(action, value) {
        if (action === 'status') return this.status();
        if (action === 'usage') {
            await this.open('https://chatgpt.com/settings/usage');
            return this.status();
        }
        if (this.busy || this.locked) throw Error('ChatGPT is busy or locked.');
        this.busy = true;
        this.notify(this.status());
        try {
            if (action === 'login') {
                this.save({});
                if (this.renewal) await this.renewal.catch(() => {});
                const account = await auth.signIn(this.open, this.state.host, this.state.account);
                const preferred = this.state.model;
                this.save({ account, models: [], model: null, paused: false, fallback: '', enabled: true });
                await this.catalog(preferred);
            } else if (action === 'logout') {
                this.disconnecting = true;
                if (this.renewal) await this.renewal.catch(() => {});
                const { account } = this.state;
                try {
                    if (account?.refresh_token) await auth.revoke(account);
                } finally {
                    // Require explicit API selection after disconnecting an active plan.
                    this.save({ account: undefined, models: [], model: null, paused: false, fallback: '' });
                }
            } else if (action === 'api') {
                this.save({ enabled: false, fallback: '' });
            } else if (action === 'enable' || action === 'refresh') {
                await this.catalog();
                if (action === 'enable') this.save({ enabled: true, paused: false });
            } else if (action === 'model' && this.state.models?.some(m => m.id === value)) {
                this.save({ model: value });
            } else if (action === 'fallback' && this.state.enabled && (value === '' || Object.hasOwn(FALLBACK, value))) {
                this.save({ fallback: value });
            } else throw Error('Invalid ChatGPT setting.');
            return this.status();
        } finally {
            this.disconnecting = false;
            this.busy = false;
            this.notify(this.status());
        }
    }
}

module.exports = { ChatGPTPlan, FALLBACK, LIMIT };
