// Exercise the real isolated Electron preload and Settings IPC, without a browser login.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpro-plan-ui-'));
app.setPath('userData', dir);
app.disableHardwareAcceleration();
const timeout = setTimeout(() => app.exit(1), 20000);

app.whenReady().then(async () => {
    const win = new BrowserWindow({ width: 240, height: 400, show: false, webPreferences: {
        preload: path.join(__dirname, '../src/preload.js'), contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false } });
    const windowModule = require.resolve('../src/window/windowManager');
    require.cache[windowModule] = { exports: { windowPool: new Map([['settings',win]]) } };
    const service = {};
    require('../src/bridge/chatgptBridge')(service);
    const plan = service.chatgpt;
    plan.storage = { isEncryptionAvailable: () => true, encryptString: x => Buffer.from(x).reverse() };
    const file = path.join(dir,'fixture.html');
    fs.writeFileSync(file, '<body style="margin:0;background:#191919"></body>');
    await win.loadFile(file);
    const bundle = await esbuild.build({entryPoints:[path.join(__dirname,'../src/ui/settings/SettingsView.js')],
        bundle:true,platform:'browser',format:'iife',write:false});
    const js = code => win.webContents.executeJavaScript(code);
    await js(bundle.outputFiles[0].text+'\nvoid 0;');
    await js(`(async () => {
        const proto = customElements.get('settings-view').prototype;
        for(const m of ['setupEventListeners','setupIpcListeners','setupWindowResize','loadAutoUpdateSetting','updateScrollHeight']) proto[m]=()=>{};
        proto.loadInitialData = function(){ this.isLoading=false; this.providerConfig={}; };
        window.view = document.createElement('settings-view');
        document.body.append(view);
        window.settle = async () => {await window.api.plan.command('status'); await view.updateComplete;};
        await settle();
        window.panel = () => view.shadowRoot.querySelector('.plan-settings');
    })()`);
    assert.match(await js('panel().innerText'),/Sign in with ChatGPT/);
    plan.save({ enabled:true, account:{refresh_token:'fixture'}, model:'first',
        models:[{id:'first',name:'First model'},{id:'second',name:'Second model'}] });
    await js(`(async () => {
        await settle();
        const select=panel().querySelector('select');
        select.value='second'; select.dispatchEvent(new Event('change'));
        await settle();
        panel().scrollIntoView(); await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    })()`);
    assert.equal(plan.status().model,'second');
    assert.equal(await js("panel().scrollWidth <= panel().clientWidth"),true);
    assert.equal(await js("JSON.stringify(view.plan).includes('fixture')"),false);
    fs.writeFileSync(path.join(dir,'settings.png'),(await win.webContents.capturePage()).toPNG());
    await js(`(async () => { [...panel().querySelectorAll('button')].find(b=>b.textContent.includes('Use API')).click(); await settle(); })()`);
    assert.equal(plan.status().enabled,false);
    console.log('ChatGPT plan IPC and Settings passed', dir);
    clearTimeout(timeout);
    app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
