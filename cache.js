/**
 * Translation cache.
 *
 * Stores translated strings keyed by the exact inputs that determine the model
 * prompt — model id + source lang + target lang + request format + source text.
 * Because the extension translates each text segment context-free, a cached hit
 * is a translation produced under identical conditions, so it can be reused both
 * later on the same page and across completely different pages/sessions.
 *
 * Two layers:
 *  - Browser storage.session for memory-only session caching, with a RAM Map
 *    fallback if unavailable. Never reads from or writes to IndexedDB.
 *  - An in-memory Map (`mem`) that acts as a fast lookup layer and as the *only*
 *    store when IndexedDB is unavailable. Some hardened browsers (e.g. Mullvad /
 *    Tor-based Firefox) block IndexedDB schema creation; there the cache silently
 *    falls back to memory-only, so it still de-dups and reuses within a session
 *    even though nothing is written to disk.
 *  - IndexedDB, for persistence across sessions when the browser allows it.
 *
 * Loaded in the background context (service worker on Chrome, event-page script
 * on Firefox). Exposes its API on the global object: cacheKey, cacheGetMany,
 * cacheSetMany, cacheClear, cacheCount.
 */
(function () {
    const DB_NAME = 'llm-translator-cache';
    const STORE = 'translations';
    const DB_VERSION = 1;
    const MAX_ENTRIES = 100000;   // soft cap for IndexedDB; oldest entries trimmed when exceeded
    const MEM_MAX = 50000;        // cap for the in-memory layer (bounds RAM use)
    const SEP = String.fromCharCode(0); // NUL — cannot appear in page text

    // In-memory layer: key -> translated text. Fast hits and the fallback store.
    const mem = new Map();
    // Session translations must never touch IndexedDB. storage.session lives in
    // RAM and survives MV3 worker suspension, without being exposed to pages.
    const session = new Map();
    const api = typeof browser !== 'undefined' ? browser : globalThis.chrome;
    const sessionStorage = api?.storage?.session;
    const SESSION_KEY = 'translationCache';
    let sessionLoaded;
    let sessionWrites = Promise.resolve();
    let generation = 0;

    function loadSession() {
        if (!sessionLoaded) sessionLoaded = (async () => {
            try {
                const data = await sessionStorage?.get(SESSION_KEY);
                for (const [k, v] of data?.[SESSION_KEY] || []) session.set(k, v);
            } catch (_) { /* RAM-only fallback; never use storage.local. */ }
        })();
        return sessionLoaded;
    }

    function saveSession() {
        // Bound both entries and text size well below the browser's 10 MB quota.
        let chars = 0;
        for (const [k, v] of [...session].reverse()) {
            chars += k.length + v.length;
            if (chars > 1000000) session.delete(k);
        }
        while (session.size > 2000) session.delete(session.keys().next().value);
        const entries = [...session];
        sessionWrites = sessionWrites.catch(() => {}).then(() =>
            sessionStorage?.set({ [SESSION_KEY]: entries }));
        return sessionWrites;
    }
    const PROBE_KEY = '\u0000write-probe';
    let idbDisabled = false;   // flipped on once IndexedDB proves unusable, so we
                               // stop retrying (and log-spamming) for this context.
    let dbPromise = null;
    let approxCount = null;    // in-memory entry count; avoids a COUNT on every write

    function memSet(k, v) {
        if (mem.has(k)) mem.delete(k); // re-insert so it counts as most-recent
        mem.set(k, v);
        if (mem.size > MEM_MAX) mem.delete(mem.keys().next().value); // drop oldest
    }

    function openDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            let settled = false;
            const fail = error => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                dbPromise = null;
                idbDisabled = true;
                reject(error || new Error('Translation cache unavailable'));
            };
            const timer = setTimeout(() => fail(new Error('Translation cache timed out')), 2000);
            let req;
            try { req = indexedDB.open(DB_NAME, DB_VERSION); }
            catch (error) { fail(error); return; }
            req.onupgradeneeded = () => {
                try {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(STORE)) {
                        const store = db.createObjectStore(STORE, { keyPath: 'k' });
                        store.createIndex('ts', 'ts', { unique: false });
                    }
                } catch (error) {
                    // Some hardened Firefox builds allow open() but refuse
                    // schema creation. Handle that as a normal RAM fallback.
                    try { req.transaction?.abort(); } catch (_) {}
                    fail(error);
                }
            };
            req.onsuccess = () => {
                if (settled) { req.result.close(); return; }
                settled = true;
                clearTimeout(timer);
                req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
                resolve(req.result);
            };
            // If the DB can't be opened/upgraded (e.g. hardened browsers that
            // block IndexedDB), disable it for this context and fall back to memory.
            req.onerror = () => fail(req.error);
            req.onblocked = () => fail(new Error('Translation cache blocked by another extension page'));
        });
        return dbPromise;
    }

    // Open the DB and prove it accepts writes. Some private-browsing setups
    // (seen in Mullvad Browser) open IndexedDB fine but refuse every write with a
    // ReadOnlyError, so opening alone does not mean the disk cache works.
    let writableDbPromise = null;
    function openWritableDB() {
        if (idbDisabled) return Promise.reject(new Error('Translation cache unavailable'));
        if (writableDbPromise) return writableDbPromise;
        writableDbPromise = openDB().then(db => new Promise((resolve, reject) => {
            try {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                store.put({ k: PROBE_KEY, v: '', ts: 0 });
                store.delete(PROBE_KEY);
                tx.oncomplete = () => resolve(db);
                tx.onerror = tx.onabort = () => reject(tx.error || new Error('Cache write refused'));
            } catch (error) { reject(error); }
        })).catch(error => {
            idbDisabled = true;
            writableDbPromise = null;
            throw error;
        });
        return writableDbPromise;
    }

    // Composite, collision-free key (NUL-separated).
    function cacheKey(model, sourceCode, targetCode, format, text) {
        return [model || '', sourceCode || '', targetCode || '', format || '', text].join(SEP);
    }

    // Look up many keys at once. Returns a Map of key -> translated text for the
    // keys that were present. Serves from memory first, then IndexedDB for the rest;
    // IndexedDB hits are folded back into the memory layer. Never rejects — on any
    // IndexedDB error it returns whatever the memory layer had.
    async function cacheGetMany(keys, mode = 'persistent') {
        const epoch = generation;
        if (mode === 'off') return new Map();
        if (mode === 'session') {
            await loadSession();
            return new Map((keys || []).filter(k => session.has(k)).map(k => [k, session.get(k)]));
        }
        if (!keys || keys.length === 0) return Promise.resolve(new Map());
        const out = new Map();
        const missing = [];
        for (const key of keys) {
            if (mem.has(key)) out.set(key, mem.get(key));
            else missing.push(key);
        }
        if (missing.length === 0 || idbDisabled) return Promise.resolve(out);
        return openDB().then(db => new Promise((resolve) => {
            const store = db.transaction(STORE, 'readonly').objectStore(STORE);
            let remaining = missing.length;
            const done = () => { if (--remaining === 0) resolve(out); };
            missing.forEach((key) => {
                const r = store.get(key);
                r.onsuccess = () => { if (r.result && epoch === generation) { out.set(key, r.result.v); memSet(key, r.result.v); } done(); };
                r.onerror = () => done();
            });
        })).catch(() => out);
    }

    // Persist many [key, value] pairs. Always written to the memory layer; also
    // written to IndexedDB when available. Never rejects — an IndexedDB failure
    // just disables it and leaves the entries in memory.
    async function cacheSetMany(entries, mode = 'persistent', expectedGeneration = generation) {
        if (mode === 'off' || expectedGeneration !== generation) return;
        if (mode === 'session') {
            await loadSession();
            if (expectedGeneration !== generation) return;
            for (const [k, v] of entries || []) {
                session.delete(k);
                session.set(k, v);
            }
            await saveSession().catch(() => {});
            return;
        }
        if (!entries || entries.length === 0) return Promise.resolve();
        for (const [k, v] of entries) memSet(k, v);
        if (idbDisabled) return Promise.resolve();
        const ts = Date.now();
        return openDB().then(db => new Promise((resolve, reject) => {
            if (expectedGeneration !== generation) { resolve(); return; }
            const t = db.transaction(STORE, 'readwrite');
            const store = t.objectStore(STORE);
            for (const [k, v] of entries) store.put({ k, v, ts });
            t.oncomplete = () => resolve();
            t.onerror = () => reject(t.error);
            t.onabort = () => reject(t.error || new Error('Cache write aborted'));
        })).then(() => maybeTrim(entries.length))
           .catch(() => { idbDisabled = true; });
    }

    // Evict oldest entries (by write time) when the store grows past MAX_ENTRIES.
    // Tracks the count in memory so the common path doesn't COUNT the whole store
    // on every write (only once to seed, then on the rare over-cap trim).
    function maybeTrim(added) {
        const seed = (approxCount !== null)
            ? Promise.resolve(approxCount)
            : cacheCount().then(c => (approxCount = c));
        return seed.then(() => {
            approxCount += (added || 0);
            if (approxCount <= MAX_ENTRIES) return;
            let toDelete = approxCount - MAX_ENTRIES + Math.floor(MAX_ENTRIES * 0.1); // slack
            return openDB().then(db => new Promise((resolve) => {
                const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
                const cur = store.index('ts').openCursor();
                cur.onsuccess = () => {
                    const c = cur.result;
                    if (c && toDelete > 0) { c.delete(); toDelete--; approxCount--; c.continue(); }
                    else resolve();
                };
                cur.onerror = () => resolve();
            }));
        });
    }

    async function cacheClear() {
        generation++;
        mem.clear();
        await loadSession();
        session.clear();
        await saveSession();
        let db;
        try { db = await openDB(); }
        catch (_) {
            // The browser blocks IndexedDB (e.g. Mullvad), so nothing was ever
            // saved there: nothing on disk to clear.
            approxCount = 0;
            return;
        }
        try {
            await new Promise((resolve, reject) => {
                try {
                    const tx = db.transaction(STORE, 'readwrite');
                    tx.objectStore(STORE).clear();
                    tx.oncomplete = resolve;
                    tx.onerror = tx.onabort = () => reject(tx.error || new Error('Cache clear failed'));
                } catch (error) { reject(error); }
            });
        } catch (error) {
            // Some browsers (seen in Mullvad) open IndexedDB but refuse all writes.
            // If the store is empty anyway, the cache is cleared; otherwise report it.
            const count = await idbCount(db).catch(() => -1);
            if (count !== 0) throw error;
        }
        approxCount = 0;
    }

    function idbCount(db) {
        return new Promise((resolve, reject) => {
            try {
                const r = db.transaction(STORE, 'readonly').objectStore(STORE).count();
                r.onsuccess = () => resolve(r.result);
                r.onerror = () => reject(r.error);
            } catch (error) { reject(error); }
        });
    }

    // Entry count for display. IndexedDB count when available (authoritative, since
    // memory is a subset of it); otherwise the memory layer's size.
    async function cacheCount(mode = 'persistent') {
        if (mode === 'session') { await loadSession(); return session.size; }
        if (idbDisabled) return Promise.resolve(mem.size);
        return openDB().then(idbCount).catch(() => mem.size);
    }

    // Whether real cross-session persistence (IndexedDB) is usable in this browser.
    // Probes with a real write, so it detects browsers that block IndexedDB or
    // refuse writes to it. Used by the UI to grey out "Keep across sessions".
    function cachePersistentAvailable() {
        return openWritableDB().then(() => true).catch(() => false);
    }

    const g = (typeof self !== 'undefined') ? self
        : (typeof globalThis !== 'undefined') ? globalThis : window;
    Object.assign(g, { cacheKey, cacheGetMany, cacheSetMany, cacheClear, cacheCount, cachePersistentAvailable,
        cacheGeneration: () => generation });
})();
