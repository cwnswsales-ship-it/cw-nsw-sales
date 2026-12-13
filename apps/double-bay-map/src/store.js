/* Double Bay map: local data store.
 * SQLite (sql.js) in the browser, persisted to IndexedDB. Licensed data never
 * leaves this browser unless the user saves a data file themselves.
 */
(function () {
  'use strict';
  const IDB_NAME = 'cw-double-bay-map', IDB_STORE = 'db', IDB_KEY = 'main';
  const Store = { db: null, persistent: true, savedAt: null, listeners: [] };

  function idb() {
    return new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open(IDB_NAME, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGet() {
    const d = await idb();
    return new Promise((res, rej) => {
      const r = d.transaction(IDB_STORE).objectStore(IDB_STORE).get(IDB_KEY);
      r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error);
    });
  }
  async function idbPut(bytes) {
    const d = await idb();
    return new Promise((res, rej) => {
      const tx = d.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(bytes, IDB_KEY);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  }
  async function idbClear() {
    const d = await idb();
    return new Promise((res, rej) => {
      const tx = d.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(IDB_KEY);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  }

  let SQLlib = null;
  async function open(bytes) {
    if (!SQLlib) SQLlib = await initSqlJs();
    if (Store.db) { try { Store.db.close(); } catch (e) { /* already closed */ } }
    const raw = bytes ? new SQLlib.Database(bytes) : new SQLlib.Database();
    const db = wrapSqlJs(raw);
    db.pragma('foreign_keys = ON');
    db.exec(DbayCore.schema.SQL);              // idempotent: adds any new tables
    Store.db = db;
    return db;
  }

  Store.init = async function () {
    let bytes = null;
    try { bytes = await idbGet(); } catch (e) { Store.persistent = false; console.warn('IndexedDB unavailable', e); }
    await open(bytes);
    return Store.db;
  };

  // Debounced save after writes.
  let timer = null;
  Store.changed = function () {
    clearTimeout(timer);
    timer = setTimeout(Store.saveNow, 400);
    Store.listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } });
  };
  Store.saveNow = async function () {
    clearTimeout(timer);
    if (!Store.persistent) return false;
    try {
      // sql.js export frees cached statements; the adapter re-prepares lazily.
      await idbPut(Store.db.export());
      Store.savedAt = new Date();
      return true;
    } catch (e) {
      Store.persistent = false;
      console.warn('Could not save to IndexedDB', e);
      return false;
    }
  };
  Store.exportBytes = () => Store.db.export();
  Store.loadBytes = async function (bytes) {
    // Validate before replacing what is there.
    if (!SQLlib) SQLlib = await initSqlJs();
    const test = new SQLlib.Database(bytes);
    try { test.exec('SELECT count(*) FROM dbay_buildings'); } finally { test.close(); }
    await open(bytes);
    await Store.saveNow();
    Store.changed();
  };
  Store.reset = async function () {
    try { await idbClear(); } catch (e) { /* nothing stored */ }
    await open(null);
    Store.changed();
  };
  Store.onChange = fn => Store.listeners.push(fn);

  window.Store = Store;
})();
