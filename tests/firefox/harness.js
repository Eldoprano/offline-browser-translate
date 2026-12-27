// Copied only into the temporary test extension, never shipped in a package.
// Execute browser APIs in the extension realm, not WebDriver's JS sandbox.
document.getElementById('run').addEventListener('click', async () => {
    const result = document.getElementById('result');
    result.textContent = '';
    try {
        const request = JSON.parse(document.getElementById('request').value);
        if (request.action === 'translatePage') {
            const tab = await browser.tabs.create({ url: request.url });
            const deadline = Date.now() + 8000;
            while ((await browser.tabs.get(tab.id)).status !== 'complete') {
                if (Date.now() > deadline) throw new Error('Test page did not load');
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            const injections = await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
            const failure = injections.find(r => r.error);
            if (failure) throw new Error(String(failure.error.message || failure.error));
            const response = await browser.tabs.sendMessage(tab.id, {
                type: 'START_TRANSLATION', targetLanguage: 'de', sourceLanguage: 'en'
            });
            result.textContent = JSON.stringify({ ...response, id: tab.id });
        } else if (request.action === 'cancel') {
            result.textContent = JSON.stringify(await browser.tabs.sendMessage(request.id, { type: 'CANCEL_TRANSLATION' }));
        } else if (request.action === 'close') {
            await browser.tabs.remove(request.id);
            result.textContent = '{}';
        } else if (request.action === 'navigate') {
            await browser.tabs.update(request.id, { url: request.url });
            result.textContent = '{}';
        } else if (request.action === 'restore') {
            result.textContent = JSON.stringify(await browser.tabs.sendMessage(request.id, { type: 'RESTORE_ORIGINAL' }));
        }
    } catch (error) {
        result.textContent = JSON.stringify({ error: error.message });
    }
});
