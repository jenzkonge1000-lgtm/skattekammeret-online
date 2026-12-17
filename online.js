// Skattekammeret online table: the page's claude.use('db') and claude.use('user') are answered by the GM's own free
// Firebase project (Cloud Firestore + anonymous sign-in), so players join from anywhere with a link and no login.
// tools/build-online.ps1 puts window.__LOCAL_TABLE, window.__ONLINE_CFG, the Firebase scripts and this file into the page,
// before the page's own script.
(() => {
  'use strict';
  if (window.claude && window.claude.use) return;   // on claude.ai the real thing is there
  const cfg = window.__ONLINE_CFG, table = window.__LOCAL_TABLE;
  if (!cfg || !table || typeof table !== 'object') return;
  table.urls = [location.origin + location.pathname];

  // GM: the GM opens the site once with the secret GM link (…#gm=<key>). This browser keeps a hash of the key, never the key.
  // The database must also know the device as the GM (app/firestore.rules): the link saves the device's id as gm/<id>,
  // together with the key, which the rules check against the same hash. Only that device can read its own gm/<id>.
  const GM_KEY = 'skattekammeret-gm';
  let mine = null;
  try { mine = localStorage.getItem(GM_KEY); } catch (e) {}
  table.gm = !!(cfg.gmHash && mine === cfg.gmHash);
  let gmSave = null;   // set further down, once Firebase is there
  const m = /^#gm=([\w-]{16,80})$/.exec(location.hash);
  if (m) {
    history.replaceState(null, '', location.pathname + location.search);   // keep the key out of the address bar
    if (window.crypto && crypto.subtle) {
      crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1])).then(async buf => {
        const h = Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
        if (h !== cfg.gmHash) return;
        try { localStorage.setItem(GM_KEY, h); } catch (e) {}
        // Save the device as the GM before a reload (waiting at most 10 seconds for the database)
        if (gmSave) {
          const ok = await Promise.race([gmSave(m[1]).then(() => true, e => { console.warn('Skattekammeret: could not save this device as the GM', e); return false; }),
            new Promise(r => setTimeout(() => r(false), 10000))]);
          if (ok && table.gmLink) { table.gmLink = false; window.dispatchEvent(new Event('sk-online-gm')); }
        }
        if (!table.gm) location.reload();
      }).catch(() => {});
    }
  }

  const fb = window.firebase;
  if (!fb || !fb.initializeApp || !cfg.firebase) { console.warn('Skattekammeret: Firebase did not load, so nothing is shared.'); return; }
  let auth, fs;
  try {
    if (!(fb.apps && fb.apps.length)) fb.initializeApp(cfg.firebase);
    auth = fb.auth();
    fs = fb.firestore();
  } catch (e) { console.error(e); return; }

  // Every device signs in by itself, with no name or password (anonymous sign-in). The id stays in this browser.
  // With no connection (a phone with no signal the first time), sign-in tries again when the device is back online
  // or after a while, and the page starts sharing then. Before, the page stayed "this device only" until a reload.
  const signedIn = new Promise(resolve => {
    let asked = false, wait = 0;
    const retryable = e => /network-request-failed|internal-error|too-many-requests|timeout/.test(String((e && e.code) || ''));
    const tryIn = () => auth.signInAnonymously().catch(e => {
      if (!retryable(e)) { console.error('Skattekammeret: sign-in failed. Is Anonymous sign-in turned on in Firebase?', e); resolve(null); return; }
      console.warn('Skattekammeret: could not sign in yet (no connection?). Trying again soon.', e);
      wait = Math.min(60000, (wait || 5000) * 2);
      let tm = 0;
      const again = () => { window.removeEventListener('online', again); clearTimeout(tm); tryIn(); };
      tm = setTimeout(again, wait);
      window.addEventListener('online', again);
    });
    auth.onAuthStateChanged(u => {
      if (u) { resolve(u); return; }
      if (asked) return;
      asked = true;
      tryIn();
    });
  });
  // The GM link: save this device as the GM in the database
  gmSave = async key => {
    const u = await signedIn;
    if (!u) throw new Error('not signed in');
    await fs.doc('gm/' + u.uid).set({ k: key, t: Date.now() });
  };
  // A browser with the GM mark: check that the database knows this device as the GM. If it doesn't, the page asks
  // the GM to open the GM link once (table.gmLink).
  if (table.gm && !m) {
    signedIn.then(async u => {
      if (!u) return;
      const s = await fs.doc('gm/' + u.uid).get();
      if (s.exists) return;
      table.gmLink = true;
      console.warn('Skattekammeret: this browser has the GM mark, but the database does not know it as the GM. Open the GM link once.');
      window.dispatchEvent(new Event('sk-online-gm'));
    }).catch(() => {});
  }
  // Firebase's error codes, in the words the page knows
  const fail = e => {
    if (e && typeof e.code === 'string' && /^[a-z_]+$/.test(e.code)) return e;   // already one of ours
    const c = (e && e.code) || '';
    const code = c === 'permission-denied' || c === 'unauthenticated' ? 'not_granted'
      : c === 'resource-exhausted' ? 'quota_exceeded'
      : c === 'invalid-argument' || c === 'out-of-range' ? 'invalid_argument'
      : 'unavailable';
    return { code, message: (e && e.message) || String(e) };
  };
  const ready = async () => {
    const u = await signedIn;
    if (!u) throw { code: 'not_granted', message: 'Firebase sign-in failed' };
    return u;
  };
  // Each document is kept as one JSON text, so Firestore's own rules for values (no arrays inside arrays,
  // no undefined, no odd keys) never matter. Firestore allows 1 MiB per document.
  const enc = data => {
    const j = JSON.stringify(data === undefined ? null : data);
    if (new TextEncoder().encode(j).length > 1000000) throw { code: 'quota_exceeded', message: 'Document too big' };
    return { j, t: Date.now() };
  };
  const dec = s => {
    const v = s.data();
    if (v && typeof v.j === 'string') { try { return JSON.parse(v.j); } catch (e) { return null; } }
    return v === undefined ? null : v;
  };
  const meta = s => ({ fromCache: !!(s.metadata && s.metadata.fromCache), hasPendingWrites: !!(s.metadata && s.metadata.hasPendingWrites) });
  const wrapDoc = s => ({ id: s.id, ref: { path: s.ref.path }, exists: !!s.exists, data: () => (s.exists ? dec(s) : undefined), metadata: meta(s) });
  const wrapCol = q => {
    const docs = q.docs.map(wrapDoc);
    return { docs, size: docs.length, empty: !docs.length, forEach: f => docs.forEach(f), docChanges: () => [], metadata: meta(q) };
  };
  const ref = (kind, path) => { try { return kind === 'doc' ? fs.doc(path) : fs.collection(path); } catch (e) { throw { code: 'invalid_argument', message: e.message }; } };
  // A listener starts once the device is signed in; stopping it before that also works
  const listen = (kind, path, wrap) => (next, err) => {
    let off = null, stopped = false;
    const bad = e => { if (typeof err === 'function') { try { err(fail(e)); } catch (x) { console.error(x); } } };
    ready().then(() => {
      if (stopped) return;
      off = ref(kind, path).onSnapshot(s => { try { next(wrap(s)); } catch (e) { console.error(e); } }, bad);
    }).catch(bad);
    return () => { stopped = true; if (off) off(); };
  };
  const call = async f => { await ready(); try { return await f(); } catch (e) { throw fail(e); } };
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const mkDoc = path => ({
    id: String(path).split('/').pop(), path,
    get: () => call(async () => wrapDoc(await ref('doc', path).get())),
    set: async data => { const body = enc(data); return call(() => ref('doc', path).set(body)); },
    update: data => call(async () => {
      const s = await ref('doc', path).get();
      const now = s.exists ? dec(s) : null;
      await ref('doc', path).set(enc({ ...(now && typeof now === 'object' ? now : {}), ...data }));
    }),
    delete: () => call(() => ref('doc', path).delete()),
    onSnapshot: listen('doc', path, wrapDoc),
    collection: p => mkCol(path + '/' + p)
  });
  const mkCol = path => ({
    path,
    doc: id => mkDoc(path + '/' + (id || newId())),
    // A new document with a made-up id (the page uses it for new homebrew)
    add: async data => { const d = mkDoc(path + '/' + newId()); await d.set(data); return d; },
    get: () => call(async () => wrapCol(await ref('col', path).get())),
    onSnapshot: listen('col', path, wrapCol)
  });
  const db = Object.freeze({ doc: mkDoc, collection: mkCol });
  const user = Object.freeze({
    id: async () => { const u = await signedIn; return u ? u.uid : null; },
    can: async () => true,
    canEdit: async () => table.gm,
    isOwner: async () => table.gm
  });
  window.claude = Object.freeze({ use: async name => (name === 'db' ? db : name === 'user' ? user : null) });
})();
