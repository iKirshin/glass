const { ipcMain, app, shell, safeStorage, dialog } = require('electron');
const { ChatGPTPlan, FALLBACK } = require('../features/common/services/chatgptPlan');

module.exports = function registerChatGPT(modelState) {
    const pool = require('../window/windowManager').windowPool;
    const windows = () => ['header', 'settings', 'ask'].map(name => pool.get(name))
        .filter(win => win && !win.isDestroyed());
    const plan = new ChatGPTPlan({ app, shell, safeStorage, notify: state => {
        for (const win of windows()) win.webContents.send('plan:changed', state);
    } });
    modelState.chatgpt = plan;
    ipcMain.handle('plan:command', async (event, action, value) => {
        const win = windows().find(w => w.webContents === event.sender);
        if (!win || event.senderFrame !== event.sender.mainFrame || !event.sender.getURL().startsWith('file:') ||
            (win === pool.get('ask') && !['status','usage'].includes(action))) throw Error('Unauthorized window.');
        try {
            if (action === 'fallback' && value && Object.hasOwn(FALLBACK, value)) {
                const { response } = await dialog.showMessageBox({
                    type: 'question', buttons: ['Cancel', 'Enable paid fallback'], defaultId: 0, cancelId: 0,
                    message: 'Send Ask requests to ' + FALLBACK[value] + ' using your paid API key?',
                    detail: 'When the plan limit is reached or ChatGPT reports a server error, the same request, including any attached screen and personal context, will be sent automatically. API charges apply.',
                });
                if (!response) return plan.status();
            }
            await plan.command(action, value);
            if (action === 'login' && !plan.state.welcomed) {
                await dialog.showMessageBox({ type: 'info', buttons: ['Continue'],
                    message: 'Using ChatGPT plan',
                    detail: 'Ask, résumé optimization and conversation summaries use your ChatGPT plan or credits. Manage usage in ChatGPT settings. Transcription is billed separately.' });
                plan.save({ welcomed: true });
            }
            return plan.status();
        } catch {
            // Never propagate provider errors, OAuth URLs or token-exchange bodies to a renderer.
            const status = plan.status();
            const error = action === 'logout' ? 'Check your connection and revoke InPro in ChatGPT settings.' :
                status.connected ? 'Could not load ChatGPT models. Refresh the list or reconnect.' :
                'Sign-in failed or cancelled. Allow ChatGPT plan usage and check secure storage.';
            return { ...status, error };
        }
    });
};
