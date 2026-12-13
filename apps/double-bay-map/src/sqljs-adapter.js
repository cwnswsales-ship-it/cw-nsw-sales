'use strict';
// Wraps a sql.js Database in the small slice of the better-sqlite3 API the
// Double Bay importer and queries use: prepare().run/get/all, exec,
// transaction(fn)(), pragma(). Lets the same tested code run in the browser.
function wrapSqlJs(raw) {
  const cache = new Map();
  let depth = 0, sp = 0;
  const norm = args => (args.length === 1 && Array.isArray(args[0]) ? args[0] : args).map(v =>
    v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : typeof v === 'bigint' ? Number(v) : v);
  const lastId = () => { const r = raw.exec('SELECT last_insert_rowid()'); return r.length ? r[0].values[0][0] : 0; };

  function prepare(sql) {
    let st = cache.get(sql);
    if (!st) { st = raw.prepare(sql); cache.set(sql, st); }
    const rows = (args, one) => {
      st.bind(norm(args));
      const out = [];
      try { while (st.step()) { out.push(st.getAsObject()); if (one) break; } }
      finally { st.reset(); }
      return out;
    };
    return {
      run: (...args) => {
        st.bind(norm(args));
        try { st.step(); } finally { st.reset(); }
        return { changes: raw.getRowsModified(), lastInsertRowid: lastId() };
      },
      get: (...args) => rows(args, true)[0],
      all: (...args) => rows(args, false),
    };
  }

  function transaction(fn) {
    return (...args) => {
      const outer = depth === 0;
      const name = `sp${++sp}`;
      raw.exec(outer ? 'BEGIN' : `SAVEPOINT ${name}`);
      depth++;
      try {
        const out = fn(...args);
        depth--;
        raw.exec(outer ? 'COMMIT' : `RELEASE ${name}`);
        return out;
      } catch (e) {
        depth--;
        raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw e;
      }
    };
  }

  return {
    raw, prepare, transaction,
    exec: sql => raw.exec(sql),
    pragma: p => raw.exec(`PRAGMA ${p}`),
    // sql.js closes and reopens the database to export it, which frees
    // statements and resets pragmas.
    export: () => {
      for (const s of cache.values()) s.free();
      cache.clear();
      const bytes = raw.export();
      raw.exec('PRAGMA foreign_keys = ON');
      return bytes;
    },
    close: () => { for (const s of cache.values()) s.free(); cache.clear(); raw.close(); },
  };
}
if (typeof module !== 'undefined') module.exports = { wrapSqlJs };
if (typeof window !== 'undefined') window.wrapSqlJs = wrapSqlJs;
