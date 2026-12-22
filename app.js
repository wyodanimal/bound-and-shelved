/* Bound & Shelved — reading tracker front end.
 *
 * Data lives in a Google Sheet behind an Apps Script web app (see backend/).
 * This page:
 *   - is set up once per device with a link ending  #api=<exec url>&key=<secret>
 *     (both saved in localStorage, then wiped from the address bar, so the key
 *     is never part of this public repo);
 *   - shows the last copy of the data instantly from localStorage, then refreshes;
 *   - applies every change on screen at once and queues it ("ops") in localStorage,
 *     sending the queue in the background and retrying until the Sheet has it.
 */
(function () {
  'use strict';

  // ---------- constants ----------
  var LS = { api: 'bs_api', key: 'bs_key', data: 'bs_data', queue: 'bs_queue', ui: 'bs_ui' };
  var PAL = [['#8E3B55', '#FFF3F5'], ['#E7B7C3', '#3B1824'], ['#6E2B3F', '#FFF3F5'], ['#D9A0AE', '#3B1824'], ['#B5617A', '#FFFFFF'],
    ['#F1D3DA', '#3B1824'], ['#A14D66', '#FFFFFF'], ['#C88FA0', '#3B1824'], ['#7C3A52', '#FFF3F5'], ['#EBC2CC', '#3B1824']];
  var MON = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
  var FIRST_YEAR = 2024;
  var STAR = 'M12 2l2.9 6.6 7.1.6-5.4 4.7 1.6 7.1L12 17.3 5.8 21l1.6-7.1L2 9.2l7.1-.6z';
  var SPINE_PAGE = 150;           // spines drawn per "page" of the bookcase
  var REFRESH_MS = 5 * 60 * 1000; // re-read the Sheet when the app comes back after this long

  // ---------- state ----------
  var API = null, KEY = null;
  var data = null;        // {books, reads, shelves, goals}
  var queue = [];         // pending ops, oldest first
  var inFlight = 0;       // how many ops at the head of the queue are being sent
  var lastFetch = 0;
  var syncState = 'ok';   // ok | saving | offline | error
  var syncMsg = '';
  var retryTimer = null, retryDelay = 3000;
  var tmpSeq = Date.now() % 100000;
  var sentLog = [];       // ops the Sheet confirmed recently: {t, op}, re-applied over a read that started earlier
  var serverErrs = 0;

  var thisYear = new Date().getFullYear();
  var ui = {
    tab: 'shelf', year: String(thisYear), shelf: 'All', statShelf: 'All', pep: 'Any', sort: 'new', listSort: 'new',
    q: '', sel: null, walk: null, newFor: null, addOpen: false, goalEditing: false, goalYear: String(thisYear), goalDraft: '',
    rereadDate: '', shown: SPINE_PAGE, cardOpen: false, status: 'finished', cov: null, filtersOpen: null, draft: null, addErr: ''
  };
  try { Object.assign(ui, JSON.parse(localStorage.getItem(LS.ui) || '{}'), { addOpen: false, cardOpen: false, newFor: null, goalEditing: false, walk: null, shown: SPINE_PAGE }); } catch (e) { /* ignore */ }

  // derived (rebuilt by derive())
  var D = null;

  // ---------- small helpers ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function todayISO() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function fmtDate(iso) {
    if (!iso) return '—';
    var p = String(iso).split('-');
    if (p.length < 3) return String(iso);
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function yearOf(iso) { return iso ? String(iso).slice(0, 4) : null; }
  function splitShelves(s) { return String(s || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean); }
  function joinShelves(a) { return a.join(', '); }
  function num(v) { return v == null || v === '' || isNaN(Number(v)) ? null : Number(v); }
  function ratingTxt(r) { return r ? (r % 1 ? Math.floor(r) + '½' : String(r)) : ''; }
  function hash(s) { var h = 0; s = String(s); for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
  function pal(id) { return PAL[hash(id) % PAL.length]; }
  function save(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); return; } catch (e) { console.warn('save failed', k, e); }
    // The device's storage is full. Unsent changes matter most, so they push out the saved copy of the data;
    // that copy is then kept without the pasted pictures, which come back with the next refresh.
    try {
      if (k === LS.queue) { localStorage.removeItem(LS.data); localStorage.setItem(k, JSON.stringify(v)); }
      if (k === LS.data) localStorage.setItem(k, JSON.stringify(v, function (key, x) { return key === 'cover_url' && /^data:/.test(x) ? null : x; }));
    } catch (e2) { console.warn('save failed again', k, e2); }
  }
  function saveUI() {
    save(LS.ui, { tab: ui.tab, year: ui.year, shelf: ui.shelf, statShelf: ui.statShelf, pep: ui.pep, sort: ui.sort, listSort: ui.listSort, sel: ui.sel });
  }
  function toast(msg) {
    var t = document.getElementById('toast');
    t.textContent = msg; t.classList.add('on');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove('on'); }, 2600);
  }
  function coverSrc(u) {
    if (!u) return '';
    u = String(u).trim();
    if (/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(u)) return u; // a pasted picture, stored as text
    if (/^http:\/\//i.test(u)) u = 'https://' + u.slice(7);
    return /^https:\/\//i.test(u) ? u : '';
  }

  // ---------- setup (API url + key) ----------
  function readSetup() {
    var h = new URLSearchParams(location.hash.slice(1));
    if (h.get('api') && h.get('key')) {
      localStorage.setItem(LS.api, h.get('api'));
      localStorage.setItem(LS.key, h.get('key'));
      history.replaceState(null, '', location.pathname + location.search);
    }
    API = localStorage.getItem(LS.api);
    KEY = localStorage.getItem(LS.key);
  }
  function apiUrl(extra) { return API + (API.indexOf('?') >= 0 ? '&' : '?') + 'key=' + encodeURIComponent(KEY) + (extra || ''); }

  function fetchJSON(url, opts, ms) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, ms || 45000);
    opts = Object.assign({ cache: 'no-store', redirect: 'follow' }, opts || {}, ctl ? { signal: ctl.signal } : {});
    return fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).finally(function () { if (timer) clearTimeout(timer); });
  }

  // ---------- cover lookup ----------
  // Two free lookups that need no key: Apple Books and Open Library. Only the title and author are sent.
  function plain(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  /** "Kiss Me Forever (The Maxwell Brothers #4)" -> "Kiss Me Forever" */
  function shortTitle(t) {
    t = String(t || '').trim();
    var s = t.replace(/\s*[(\[][^)\]]*[)\]]\s*/g, ' ').replace(/\s*:.*$/, '').trim();
    return s || t;
  }
  function firstAuthor(a) { return String(a || '').split(/,|&|\band\b/)[0].replace(/\s+/g, ' ').trim(); }
  /** How well a found book fits: 0 = not this book, higher is better. */
  function coverFit(title, author, foundTitle, foundAuthor) {
    var want = plain(shortTitle(title)), got = plain(shortTitle(foundTitle)), full = ' ' + plain(foundTitle) + ' ';
    if (!want || !got) return 0;
    var fit = got === want ? 4 : full.indexOf(' ' + want + ' ') === 0 ? 2 : full.indexOf(' ' + want + ' ') > 0 ? 1 : 0;
    if (!fit) return 0;
    var last = plain(firstAuthor(author)).split(' ').pop();
    if (last) {
      if ((' ' + plain(foundAuthor) + ' ').indexOf(' ' + last + ' ') < 0) return 0;
      fit += 4;
    }
    if (/\b(summary|study guide|workbook|collection|box(ed)? set|books? \d+ ?-)/i.test(foundTitle)) fit -= 1;
    return fit;
  }
  function appleCovers(title, author, media) {
    var term = (shortTitle(title) + ' ' + firstAuthor(author)).trim();
    return fetchJSON('https://itunes.apple.com/search?country=US&limit=10&media=' + media + '&term=' + encodeURIComponent(term), { cache: 'default' }, 12000).then(function (r) {
      return (r.results || []).map(function (x) {
        var t = x.trackName || x.collectionName || '', art = coverSrc(x.artworkUrl100);
        return { url: art.replace(/\/100x100bb\.(\w+)$/, '/600x600bb.$1'), title: t, author: x.artistName || '', from: 'Apple Books', fit: coverFit(title, author, t, x.artistName) };
      });
    });
  }
  function openLibraryCovers(title, author) {
    var q = 'title=' + encodeURIComponent(shortTitle(title)) + (author ? '&author=' + encodeURIComponent(firstAuthor(author)) : '');
    return fetchJSON('https://openlibrary.org/search.json?limit=10&fields=title,author_name,cover_i&' + q, { cache: 'default' }, 12000).then(function (r) {
      return (r.docs || []).filter(function (x) { return x.cover_i > 0; }).map(function (x) {
        var a = (x.author_name || []).join(', ');
        return { url: 'https://covers.openlibrary.org/b/id/' + Number(x.cover_i) + '-L.jpg', title: x.title || '', author: a, from: 'Open Library', fit: coverFit(title, author, x.title, a) };
      });
    });
  }
  /** -> {found: [best first, up to 8], failed: true if a lookup could not be reached} */
  function findCovers(title, author) {
    var failed = false;
    var safe = function (p) { return p.catch(function (e) { failed = true; console.warn('cover lookup failed', e); return []; }); };
    // Audiobooks matter most: many of her indie titles are only there. Their art is square, so book covers go first on a tie.
    return Promise.all([safe(appleCovers(title, author, 'ebook')), safe(openLibraryCovers(title, author)), safe(appleCovers(title, author, 'audiobook'))]).then(function (r) {
      var all = r[0].concat(r[1], r[2]);
      var seen = {};
      all = all.filter(function (c) { if (!c.url || c.fit <= 0 || seen[c.url]) return false; seen[c.url] = 1; return true; });
      all.sort(function (a, b) { return b.fit - a.fit; });
      return { found: all.slice(0, 8), failed: failed };
    });
  }

  /** Does this link really open as a picture? -> resolves true/false */
  function isPicture(url) {
    return new Promise(function (ok) {
      var img = new Image(), t = setTimeout(function () { ok(false); }, 12000);
      img.referrerPolicy = 'no-referrer';
      img.onload = function () { clearTimeout(t); ok(img.naturalWidth >= 40); };
      img.onerror = function () { clearTimeout(t); ok(false); };
      img.src = url;
    });
  }
  /** A snip or photo -> a small JPEG as text, short enough for one Sheet cell (limit 50,000 characters). */
  function shrinkPicture(file) {
    return new Promise(function (ok, no) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onerror = function () { URL.revokeObjectURL(url); no(new Error('not a picture')); };
      img.onload = function () {
        var out = '', w = img.naturalWidth, h = img.naturalHeight;
        [[360, 0.8], [360, 0.65], [300, 0.6], [240, 0.5], [160, 0.5]].some(function (t) {
          var k = Math.min(1, t[0] / Math.max(w, h)), cv = document.createElement('canvas');
          cv.width = Math.max(1, Math.round(w * k)); cv.height = Math.max(1, Math.round(h * k));
          var g = cv.getContext('2d');
          g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
          g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, cv.width, cv.height);
          out = cv.toDataURL('image/jpeg', t[1]);
          return out.length <= 24000;
        });
        URL.revokeObjectURL(url);
        if (out.length < 45000 && coverSrc(out)) ok(out); else no(new Error('could not shrink'));
      };
      img.src = url;
    });
  }
  /** A pasted link -> the picture link to try, or '' if it isn't a web link. */
  function pictureLink(text) {
    var m = /https?:\/\/[^\s<>"']+/i.exec(String(text || ''));
    if (!m) return '';
    // An Amazon book page: Amazon serves the cover by the book's ID (works for most print editions, not Kindle).
    var a = /^https?:\/\/(?:[\w-]+\.)*amazon\.[a-z.]+\/(?:.*\/)?(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:[/?#]|$)/i.exec(m[0]);
    return a ? 'https://m.media-amazon.com/images/P/' + a[1].toUpperCase() + '.01._SCLZZZZZZZ_.jpg' : coverSrc(m[0]);
  }

  // ---------- data model ----------
  // A book with no reads is a Future read. A read with status READING is in process. Neither is ever counted.
  function counts(r) { return r.status !== 'GIVE_UP' && r.status !== 'READING' && !!r.finished; }

  function derive() {
    var books = {}, byBook = {};
    data.books.forEach(function (b) { books[b.book_id] = b; byBook[b.book_id] = []; });
    data.reads.forEach(function (r) { if (byBook[r.book_id]) byBook[r.book_id].push(r); });
    var info = {};
    var years = {};
    data.books.forEach(function (b) {
      var rs = byBook[b.book_id].slice().sort(function (x, y) {
        if ((x.status === 'READING') !== (y.status === 'READING')) return x.status === 'READING' ? 1 : -1;
        var a = x.finished || x.started || '9999', c = y.finished || y.started || '9999';
        return a < c ? -1 : a > c ? 1 : (num(x.read_no) || 0) - (num(y.read_no) || 0);
      });
      var done = rs.filter(counts);
      var reading = rs.filter(function (r) { return r.status === 'READING'; })[0] || null;
      var latest = rs.filter(function (r) { return r.status !== 'READING'; }).pop() || null; // latest read that is over
      var yrs = {};
      done.forEach(function (r) { var y = yearOf(r.finished); yrs[y] = (yrs[y] || 0) + 1; years[y] = 1; });
      rs.forEach(function (r) { if (r.status === 'GIVE_UP' && r.started) yrs[yearOf(r.started)] = yrs[yearOf(r.started)] || 0; });
      info[b.book_id] = {
        reads: rs, done: done, latest: latest, reading: reading, status: reading ? 'reading' : latest ? 'finished' : 'future',
        rating: latest ? num(latest.rating) : null,
        last: done.length ? done[done.length - 1].finished : (latest || reading ? ((latest || reading).finished || (latest || reading).started) : (b.added_on || '')),
        years: yrs, shelves: splitShelves(b.shelves), sugg: splitShelves(b.suggested_shelves),
        pepper: num(b.pepper), pages: num(b.pages), gaveUp: !!(latest && latest.status === 'GIVE_UP')
      };
    });
    var shelfNames = [];
    data.shelves.forEach(function (s) { var n = String(s.shelf || '').trim(); if (n && shelfNames.indexOf(n) < 0) shelfNames.push(n); });
    // shelves typed onto books but missing from the Shelves tab still show up
    data.books.forEach(function (b) { info[b.book_id].shelves.forEach(function (n) { if (shelfNames.indexOf(n) < 0) shelfNames.push(n); }); });
    var goals = {};
    data.goals.forEach(function (g) { if (num(g.year) && num(g.goal)) goals[String(num(g.year))] = num(g.goal); });
    var yearList = Object.keys(years).filter(Boolean);
    yearList.push(String(thisYear));
    Object.keys(goals).forEach(function (y) { yearList.push(y); });
    yearList = Array.from(new Set(yearList)).sort(function (a, b) { return b - a; });
    D = { books: books, info: info, shelfNames: shelfNames, goals: goals, years: yearList };
    if (!ui.sel || !books[ui.sel]) ui.sel = null;
    if (ui.year !== 'All' && yearList.indexOf(ui.year) < 0) ui.year = String(thisYear);
    if (ui.shelf !== 'All' && shelfNames.indexOf(ui.shelf) < 0) ui.shelf = 'All';
    if (ui.statShelf !== 'All' && shelfNames.indexOf(ui.statShelf) < 0) ui.statShelf = 'All';
  }

  /** Apply one op to the local copy. Used for new changes and to re-apply the queue on fresh data. */
  function applyLocal(op) {
    var i;
    switch (op.op) {
      case 'updateBook':
        for (i = 0; i < data.books.length; i++) if (data.books[i].book_id === op.book_id) { Object.assign(data.books[i], op.fields); break; }
        break;
      case 'addBook':
        if (!data.books.some(function (b) { return b.book_id === op.tmp; })) {
          data.books.push(Object.assign({ added_on: todayISO() }, op.fields, { book_id: op.tmp }));
        }
        break;
      case 'addRead':
        if (!data.reads.some(function (r) { return r.read_id === op.tmp; })) {
          var n = data.reads.filter(function (r) { return r.book_id === op.book_id; }).length;
          data.reads.push({ read_id: op.tmp, book_id: op.book_id, read_no: n + 1, started: op.started || op.finished, finished: op.status === 'READING' ? null : op.finished,
            rating: op.rating == null ? null : op.rating, status: op.status || 'DONE' });
        }
        break;
      case 'updateRead':
        for (i = 0; i < data.reads.length; i++) if (data.reads[i].read_id === op.read_id) { Object.assign(data.reads[i], op.fields); break; }
        break;
      case 'deleteRead':
        data.reads = data.reads.filter(function (r) { return r.read_id !== op.read_id; });
        break;
      case 'addShelf':
        if (!data.shelves.some(function (s) { return String(s.shelf).toLowerCase() === op.shelf.toLowerCase(); })) data.shelves.push({ shelf: op.shelf, created: todayISO() });
        break;
      case 'setGoal':
        var g = data.goals.filter(function (x) { return String(num(x.year)) === String(op.year); })[0];
        if (g) g.goal = op.goal; else data.goals.push({ year: op.year, goal: op.goal });
        break;
    }
  }

  /** Record a change: show it now, queue it for the Sheet. */
  function change(op) {
    applyLocal(op);
    // merge into a queued, not-yet-sent update of the same row
    var last = queue[queue.length - 1];
    if (last && queue.length > inFlight && last.op === op.op && (op.op === 'updateBook' || op.op === 'updateRead') &&
        (last.book_id || last.read_id) === (op.book_id || op.read_id)) {
      Object.assign(last.fields, op.fields);
    } else if (op.op === 'deleteRead' && String(op.read_id).indexOf('tmp') === 0 && dropUnsent(op.read_id)) {
      // read was never sent: nothing to delete on the Sheet
    } else {
      queue.push(op);
    }
    save(LS.queue, queue);
    save(LS.data, data);
    derive();
    kick();
  }

  /** A read added and removed before it was sent: drop its queued ops instead. */
  function dropUnsent(readId) {
    for (var i = 0; i < inFlight; i++) if (queue[i].tmp === readId || queue[i].read_id === readId) return false;
    var before = queue.length;
    queue = queue.filter(function (o, i) { return i < inFlight || (o.tmp !== readId && o.read_id !== readId); });
    return queue.length !== before;
  }

  function newTmp(prefix) { tmpSeq += 1; return 'tmp' + prefix + Date.now().toString(36) + tmpSeq; }

  function remap(from, to) {
    data.books.forEach(function (b) { if (b.book_id === from) b.book_id = to; });
    data.reads.forEach(function (r) { if (r.book_id === from) r.book_id = to; if (r.read_id === from) r.read_id = to; });
    queue.forEach(function (o) { if (o.book_id === from) o.book_id = to; if (o.read_id === from) o.read_id = to; });
    if (ui.sel === from) ui.sel = to;
    if (ui.walk) ui.walk.done = ui.walk.done.map(function (x) { return x === from ? to : x; });
  }

  // ---------- sync ----------
  function setSync(state, msg) { syncState = state; syncMsg = msg || ''; renderSync(); }

  function kick() {
    if (inFlight || !queue.length || !API) { if (!queue.length && !inFlight) setSync('ok'); return; }
    clearTimeout(retryTimer);
    // Batch: up to 20 ops, ending right after the first add (its new id must be known before
    // later ops use it). Updates are safe to resend, so a failed batch can be retried as-is.
    var n = 0;
    while (n < queue.length && n < 20) {
      var o = queue[n]; n++;
      if (o.op === 'addBook' || o.op === 'addRead') break;
    }
    var batch = queue.slice(0, n);
    var hasTmp = batch.some(function (o) { return String(o.book_id || '').indexOf('tmp') === 0 || (o.op !== 'addRead' && String(o.read_id || '').indexOf('tmp') === 0); });
    if (hasTmp) { setSync('error', 'Waiting on a new book to save'); return; }
    inFlight = n;
    setSync('saving');
    var body = JSON.stringify({ ops: batch.map(function (o) { var c = Object.assign({}, o); delete c.tmp; return c; }) });
    fetchJSON(apiUrl(), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body })
      .then(function (res) {
        if (!res.ok) {
          // A delete of a row that is already gone counts as done.
          if (/^Not found/.test(res.error || '') && batch.length === 1 && batch[0].op === 'deleteRead') res = { ok: true, results: [{ ok: true }] };
          else { var e = new Error(res.error || 'Save failed'); e.server = res.error !== 'bad key'; throw e; }
        }
        var results = res.results || [];
        batch.forEach(function (o, i) {
          var r = results[i] || {};
          if (o.op === 'addBook' && r.book_id) { remap(o.tmp, r.book_id); o.tmp = r.book_id; }
          if (o.op === 'addRead' && r.read_id) { remap(o.tmp, r.read_id); o.tmp = r.read_id; }
          sentLog.push({ t: Date.now(), op: o });
        });
        sentLog = sentLog.filter(function (x) { return Date.now() - x.t < 120000; });
        serverErrs = 0;
        queue.splice(0, n);
        inFlight = 0; retryDelay = 3000;
        save(LS.queue, queue); save(LS.data, data);
        derive();
        if (queue.length) kick();
        else { setSync('ok'); }
        if (batch.some(function (o) { return o.op === 'addBook' || o.op === 'addRead'; })) render();
      })
      .catch(function (err) {
        inFlight = 0;
        var msg = String(err && err.message || err);
        if (msg === 'bad key') { setSync('error', 'Not connected. Open the setup link again.'); return; }
        if (err && err.server) {
          // The Sheet refused a change (not a network problem). After 3 tries, drop that one change.
          serverErrs++;
          if (serverErrs >= 3) {
            var dropped = queue.shift(); serverErrs = 0; save(LS.queue, queue);
            console.warn('dropped change', dropped, msg);
            toast('One change could not be saved (' + msg + '). Refreshing.');
            setTimeout(function () { load(true); }, 500);
            return;
          }
        }
        var offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        setSync(offline ? 'offline' : 'error', offline ? 'Offline. Changes are kept on this device.' : 'Not saved yet. Retrying…');
        console.warn('save failed:', msg);
        retryTimer = setTimeout(kick, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 60000);
      });
  }

  function load(quiet) {
    if (!API) return Promise.resolve();
    if (inFlight || queue.length) { kick(); }
    var t0 = Date.now();
    return fetchJSON(apiUrl()).then(function (res) {
      if (!res.ok) throw new Error(res.error || 'Load failed');
      lastFetch = Date.now();
      flushNotes();
      data = { books: res.books || [], reads: res.reads || [], shelves: res.shelves || [], goals: res.goals || [] };
      // keep changes the Sheet confirmed after this read started, and those not sent yet
      sentLog.forEach(function (x) { if (x.t >= t0) applyLocal(x.op); });
      queue.forEach(applyLocal);
      save(LS.data, data);
      derive();
      render();
    }).catch(function (err) {
      var msg = String(err && err.message || err);
      if (msg === 'bad key') { setSync('error', 'Not connected. Open the setup link again.'); if (!data) renderSetup('That setup link did not work. Ask Dan for a fresh one.'); return; }
      if (!data) { renderError(msg); return; }
      if (!quiet) toast('Could not refresh. Showing the copy saved on this device.');
    });
  }

  // ---------- selectors ----------
  function inYear(id) { return ui.year === 'All' || D.info[id].years[ui.year] !== undefined; }
  /** Is the book part of a bookcase view? A reread in process shows under both Finished and In process. */
  function inStatus(id, st) { var inf = D.info[id]; return st === 'finished' ? !!inf.latest && inYear(id) : inf.status === st; }
  /** All books: unfinished ones belong to no year, so they are listed with the current one. */
  function inList(id) { return inYear(id) || (D.info[id].status !== 'finished' && ui.year === String(thisYear)); }
  function onShelf(id, shelf) { return shelf === 'All' || D.info[id].shelves.indexOf(shelf) >= 0; }
  function matchQ(b) {
    var q = ui.q.trim().toLowerCase();
    return !q || (String(b.title || '') + ' ' + String(b.author || '')).toLowerCase().indexOf(q) >= 0;
  }
  /** Latest finish date inside the year filter (for "recent" sorting and the list). */
  function lastIn(id) {
    var inf = D.info[id];
    if (ui.year === 'All') return inf.last || '';
    var d = inf.done.filter(function (r) { return yearOf(r.finished) === ui.year; });
    return d.length ? d[d.length - 1].finished : (inf.last || '');
  }
  function sorter(key) {
    var I = D.info;
    var byTitle = function (a, b) { return String(a.title || '').localeCompare(String(b.title || '')); };
    var cmp = {
      new: function (a, b) { var x = lastIn(a.book_id), y = lastIn(b.book_id); return x < y ? 1 : x > y ? -1 : byTitle(a, b); },
      rate: function (a, b) { return (I[b.book_id].rating || 0) - (I[a.book_id].rating || 0) || byTitle(a, b); },
      pep: function (a, b) { return (I[b.book_id].pepper || 0) - (I[a.book_id].pepper || 0) || byTitle(a, b); },
      pages: function (a, b) { return (I[b.book_id].pages || 0) - (I[a.book_id].pages || 0) || byTitle(a, b); },
      title: byTitle,
      author: function (a, b) { return String(a.author || '').localeCompare(String(b.author || '')) || byTitle(a, b); },
      reads: function (a, b) { return I[b.book_id].done.length - I[a.book_id].done.length || byTitle(a, b); },
      format: function (a, b) { return String(a.format || '').localeCompare(String(b.format || '')) || byTitle(a, b); }
    }[key] || byTitle;
    return cmp;
  }
  function caseBooks() {
    return data.books.filter(function (b) {
      var inf = D.info[b.book_id];
      return (ui.q.trim() ? inList(b.book_id) : inStatus(b.book_id, ui.status)) && onShelf(b.book_id, ui.shelf) && matchQ(b) &&
        (ui.pep === 'Any' || (ui.pep === 'Unrated' ? !inf.pepper : inf.pepper === Number(ui.pep)));
    }).sort(sorter(ui.sort));
  }
  function needsScore(b) { var inf = D.info[b.book_id]; return !!inf.latest && !inf.gaveUp && (!inf.rating || !inf.pepper); }
  function walkList(kind) {
    return data.books.filter(function (b) {
      return inYear(b.book_id) && (kind === 'score' ? needsScore(b) : D.info[b.book_id].sugg.length > 0);
    }).sort(sorter('new'));
  }

  // ---------- rendering ----------
  var root;
  function render() {
    if (!data) return;
    saveUI();
    var scrollY = window.scrollY;
    var oldCard = document.getElementById('card'), cardScroll = oldCard ? oldCard.scrollTop : 0;
    var focusId = document.activeElement && document.activeElement.id;
    var caret = focusId && document.activeElement.selectionStart;
    root.innerHTML = headerHTML() + '<main>' + (ui.tab === 'shelf' ? shelfHTML() : ui.tab === 'dash' ? statsHTML() : listHTML()) + '</main>' + addHTML();
    layoutCase();
    renderSync();
    if (focusId) {
      var el = document.getElementById(focusId);
      if (el) { el.focus({ preventScroll: true }); try { if (caret != null) el.setSelectionRange(caret, caret); } catch (e) { /* not a text field */ } }
    }
    window.scrollTo(0, scrollY);
    var newCard = document.getElementById('card'); if (newCard && cardScroll) newCard.scrollTop = cardScroll;
    document.body.style.overflow = (ui.addOpen || (ui.cardOpen && isPhone())) ? 'hidden' : '';
  }
  function isPhone() { return window.matchMedia('(max-width: 760px)').matches; }

  function renderSync() {
    var els = document.querySelectorAll('.sync');
    if (!els.length) return;
    var txt = '', cls = 'sync';
    if (syncState === 'saving') { txt = 'Saving…'; cls += ' saving'; }
    else if (syncState === 'offline' || syncState === 'error') { txt = syncMsg || 'Not saved yet'; cls += ' bad'; }
    else if (queue.length) { txt = queue.length + ' to save'; cls += ' saving'; }
    else txt = 'Saved';
    for (var i = 0; i < els.length; i++) { els[i].className = cls + (els[i].id === 'sync' ? '' : ' incard'); els[i].textContent = txt; }
  }

  function headerHTML() {
    var total = data.reads.filter(counts).length;
    var first = D.years.length ? D.years[D.years.length - 1] : thisYear;
    var yrs = D.years.concat(['All']);
    return '<header class="top"><div class="wrap"><div class="brand"><h1>Bound &amp; Shelved</h1><span>' + total + ' finished reads since ' + esc(first) + '</span></div>' +
      '<div class="years"><span class="lbl">Year</span>' +
      yrs.map(function (y) { return '<button class="pill' + (ui.year === y ? ' on' : '') + '" data-act="year" data-v="' + esc(y) + '">' + (y === 'All' ? 'All years' : esc(y)) + '</button>'; }).join('') +
      '<label class="sr" for="yearSel">Year</label><select id="yearSel" class="yearsel" data-change="year">' +
      yrs.map(function (y) { return '<option value="' + esc(y) + '"' + (ui.year === y ? ' selected' : '') + '>' + (y === 'All' ? 'All years' : esc(y)) + '</option>'; }).join('') + '</select>' +
      '<button class="addbtn" data-act="openAdd">+ Add a book</button></div></div></header>' +
      '<nav class="tabs"><div class="wrap">' +
      [['shelf', 'Bookcase'], ['dash', 'Stats'], ['list', 'All books']].map(function (t) {
        return '<button class="tab' + (ui.tab === t[0] ? ' on' : '') + '" data-act="tab" data-v="' + t[0] + '">' + t[1] + '</button>';
      }).join('') + '<span id="sync" class="sync"></span></div></nav>';
  }

  function searchHTML(id) {
    return '<div class="search"><label for="' + id + '" class="sr">Search by title or author</label>' +
      '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="#8E3B55" stroke-width="2"/><path d="M16.5 16.5L21 21" stroke="#8E3B55" stroke-width="2" stroke-linecap="round"/></svg>' +
      '<input id="' + id + '" type="search" value="' + esc(ui.q) + '" data-input="q" placeholder="Search by title or author" autocomplete="off"></div>';
  }

  function newShelfHTML(who) {
    if (ui.newFor !== who) return '';
    return '<div class="inline"><label for="ns-' + who + '" class="sr">New shelf name</label><input id="ns-' + who + '" placeholder="New shelf name" maxlength="40" data-enter="commitShelf">' +
      '<button class="btn" data-act="commitShelf" data-v="' + who + '">Add</button></div>';
  }

  // ----- Bookcase -----
  function shelfHTML() {
    var list = caseBooks();
    var scope = data.books.filter(function (b) { return inStatus(b.book_id, ui.status); });
    var toScore = walkList('score').length, toSort = walkList('sugg').length;
    var yrTxt = ui.year === 'All' ? '' : ' from ' + ui.year;
    var openFilters = ui.filtersOpen == null ? !isPhone() : ui.filtersOpen;
    var side = '<aside class="side">' +
      '<div class="catch"><b>Catch-up scoring</b><p>' + (toScore ? toScore + ' book' + (toScore > 1 ? 's' : '') + yrTxt + ' still need a rating or peppers.' : 'Every book' + yrTxt + ' is scored.') + '</p>' +
      (toScore || ui.walk && ui.walk.kind === 'score' ? '<button class="btn" data-act="walk" data-v="score">' + (ui.walk && ui.walk.kind === 'score' ? 'Stop scoring' : 'Start scoring') + '</button>' : '') +
      (toSort || (ui.walk && ui.walk.kind === 'sugg') ? '<hr><b>Shelf suggestions</b><p>' + toSort + ' book' + (toSort === 1 ? '' : 's') + yrTxt + ' have shelves suggested from the blurb.</p>' +
        '<button class="btn" data-act="walk" data-v="sugg">' + (ui.walk && ui.walk.kind === 'sugg' ? 'Stop reviewing' : 'Review them') + '</button>' : '') +
      '</div>' +
      '<details class="panel filters"' + (openFilters ? ' open' : '') + ' data-toggle="filters"><summary>Shelves, pepper &amp; sort</summary>' +
      '<h3>Shelves</h3><div class="chips">' +
      ['All'].concat(D.shelfNames).map(function (k) {
        var n = k === 'All' ? scope.length : scope.filter(function (b) { return onShelf(b.book_id, k); }).length;
        return '<button class="chip' + (ui.shelf === k ? ' on' : '') + '" data-act="shelf" data-v="' + esc(k) + '">' + esc(k) + ' <span class="n">' + n + '</span></button>';
      }).join('') +
      '<button class="addshelf" data-act="newShelf" data-v="side" aria-label="Add a shelf">+</button></div>' + newShelfHTML('side') +
      '<h3>Pepper</h3><div class="chips">' +
      ['Any', '1', '2', '3', '4', '5', 'Unrated'].map(function (k) { return '<button class="chip' + (ui.pep === k ? ' on' : '') + '" data-act="pep" data-v="' + k + '">' + k + '</button>'; }).join('') +
      '</div><h3><label for="sortSel">Sort by</label></h3><select id="sortSel" class="field" data-change="sort">' +
      [['new', 'Recently finished'], ['rate', 'Her rating'], ['pep', 'Pepper'], ['pages', 'Longest'], ['title', 'Title A–Z']].map(function (o) {
        return '<option value="' + o[0] + '"' + (ui.sort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select><p class="hint">Spine height follows page count.</p></details></aside>';

    if (ui.status !== 'finished') yrTxt = '';
    var stName = { finished: 'Finished', reading: 'In process', future: 'Future reads' };
    var title = ui.shelf === 'All' ? (ui.status === 'finished' ? 'The whole bookcase' : stName[ui.status]) : ui.shelf + ' shelf';
    var q = ui.q.trim();
    var mid = '<section class="panel case"><div class="casehead"><h2 class="script">' + esc(title) + '</h2><span>' + list.length + ' book' + (list.length === 1 ? '' : 's') + (q ? ' found' : '') + (ui.year === 'All' || (ui.status !== 'finished' && !q) ? '' : ' · ' + esc(ui.year)) + '</span></div>' +
      '<div class="chips status" role="group" aria-label="Reading status">' + ['finished', 'reading', 'future'].map(function (k) {
        var n = data.books.filter(function (b) { return inStatus(b.book_id, k); }).length;
        return '<button class="chip' + (ui.status === k && !q ? ' on' : '') + '" data-act="status" data-v="' + k + '">' + stName[k] + ' <span class="n">' + n + '</span></button>';
      }).join('') + '</div>' +
      searchHTML('qShelf') +
      (list.length ? '<div id="rows" data-count="' + list.length + '"></div>' +
        (list.length > ui.shown ? '<button class="btn ghost round more" data-act="more">Show more (' + (list.length - ui.shown) + ' left)</button>' : '')
        : '<p class="empty">' + (q ? 'No books match “' + esc(q) + '” here.' : ui.shelf !== 'All' ? 'Nothing on this shelf' + yrTxt + ' yet. Open a book and add it from its card.' : ui.status === 'reading' ? 'Nothing in process. Tap “+ Add a book”, or open a future read and change its status.' : ui.status === 'future' ? 'No future reads yet. Tap “+ Add a book” and pick Future read.' : 'No books' + yrTxt + ' yet. Tap “+ Add a book” when she finishes one.') + '</p>') +
      '</section>';
    if (!ui.sel || !D.books[ui.sel]) ui.sel = list.length ? list[0].book_id : (data.books[0] && data.books[0].book_id);
    caseBooks._list = list;
    return '<div class="shelfview">' + side + mid + cardHTML() + '</div>';
  }

  function spineHTML(b) {
    var inf = D.info[b.book_id], c = pal(b.book_id);
    var p = inf.pages;
    if (!p || (p === 100 && b.format === 'Audio')) p = 250; // 100 is Bookmory's placeholder for many audiobooks
    var phone = isPhone();
    var h = (phone ? 104 : 130) + Math.min(p, 700) / 700 * (phone ? 80 : 100);
    var w = (phone ? 26 : 30) + Math.min(p, 600) / 600 * (phone ? 10 : 14);
    var n = inf.done.length;
    var label = (b.title || 'Untitled') + ' by ' + (b.author || 'unknown') + (n > 1 ? ', read ' + n + ' times' : '');
    return '<button class="spine' + (b.book_id === ui.sel ? ' sel' : '') + '" data-act="open" data-v="' + esc(b.book_id) + '" aria-label="' + esc(label) + '" title="' + esc(label) + '" ' +
      'style="width:' + w.toFixed(0) + 'px;height:' + h.toFixed(0) + 'px;background:' + c[0] + ';color:' + c[1] + '">' +
      (n > 1 ? '<span class="x">' + n + '×</span>' : '') + '<span class="t">' + esc(b.title || 'Untitled') + '</span></button>';
  }

  function layoutCase() {
    var host = document.getElementById('rows');
    if (!host) return;
    var list = (caseBooks._list || []).slice(0, ui.shown);
    var W = host.clientWidth - 20, rows = [], cur = [], used = 0, gap = isPhone() ? 3 : 4;
    list.forEach(function (b) {
      var html = spineHTML(b);
      var w = Number(/width:(\d+)px/.exec(html)[1]) + gap;
      if (cur.length && used + w > W) { rows.push(cur); cur = []; used = 0; }
      cur.push(html); used += w;
    });
    if (cur.length) rows.push(cur);
    host.innerHTML = rows.map(function (r) { return '<div class="shelfrow">' + r.join('') + '</div>'; }).join('');
  }

  function starsHTML(v, size, act) {
    var out = '';
    for (var i = 1; i <= 5; i++) {
      var w = Math.max(0, Math.min(1, (v || 0) - (i - 1))) * 100;
      var star = '<span class="star" style="width:' + size + 'px;height:' + size + 'px"><svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true"><path d="' + STAR + '" fill="#EBD3D9"/></svg>' +
        '<span class="fill" style="width:' + w + '%;height:' + size + 'px"><svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" aria-hidden="true" style="display:block"><path d="' + STAR + '" fill="#B5496A"/></svg></span></span>';
      out += act ? '<button data-act="' + act + '" data-v="' + i + '" aria-label="Rate ' + i + ' star' + (i > 1 ? 's' : '') + '">' + star + '</button>' : star;
    }
    return out;
  }
  function pepperSVG(on) {
    return '<svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6.5c.4-2 1.8-3.6 4-4" fill="none" stroke="#3F6B2E" stroke-width="2.2" stroke-linecap="round"/>' +
      '<path d="M11 6.2c1.9-1.2 4.7-.9 6 .7 1.3 1.6 1.2 4-.2 6.6C14.6 17.6 9.8 21 4.2 21.6c-1.1.1-1.6-1.2-.8-1.9 3.1-2.6 4.6-6.2 5.4-9.8.4-1.6 1-2.9 2.2-3.7z" fill="' + (on ? '#C8322F' : '#F6E7EA') + '" stroke="' + (on ? '#8F1F1D' : '#D9B3BE') + '" stroke-width="1.2"/>' +
      '<path d="M12 8.4c1.2-.6 2.6-.4 3.4.4" fill="none" stroke="#FFFFFF" stroke-opacity=".55" stroke-width="1.4" stroke-linecap="round"/></svg>';
  }

  function cardHTML() {
    var b = D.books[ui.sel];
    if (!b) return '<aside class="panel card"><p class="empty">Add her first book to get started.</p></aside>';
    var inf = D.info[b.book_id], c = pal(b.book_id);
    var src = coverSrc(b.cover_url);
    var walking = ui.walk;
    var label = walking ? (walking.kind === 'score' ? 'Scoring · ' + walkList('score').length + ' left' : 'Shelf suggestions · ' + walkList('sugg').length + ' left') : 'Book card';
    var latest = inf.latest;
    var readCount = inf.done.length;
    var shelvesFree = D.shelfNames.filter(function (k) { return inf.shelves.indexOf(k) < 0; });
    var notes = b.notes || '';
    var blurb = String(b.blurb || '').trim();
    var finishedTxt = inf.status === 'reading' ? 'In process · started ' + fmtDate(inf.reading.started) : inf.status === 'future' ? 'Future read' : inf.gaveUp ? 'Did not finish · started ' + fmtDate(latest.started) : (inf.done.length ? 'Finished ' + fmtDate(inf.done[inf.done.length - 1].finished) : 'Not finished yet');
    var html = '<aside class="panel card' + (ui.cardOpen ? ' open' : '') + '" id="card" aria-label="Book card">' +
      '<div class="cardtop"><span class="cardlabel">' + esc(label) + '</span>' +
      (walking ? '<button class="btn round" data-act="nextWalk">Next →</button>' : '') +
      '<span class="sync incard"></span><button class="closecard" data-act="closeCard" aria-label="Close book card">×</button></div>' +
      '<div class="bookhead"><div class="cover" style="background:' + c[0] + ';color:' + c[1] + '"><span>' + esc(b.title) + '</span>' +
      (src ? '<img src="' + esc(src) + '" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" onload="if(this.naturalWidth<5)this.remove();else if(this.naturalWidth/this.naturalHeight>.85)this.parentNode.classList.add(\'square\')">' : '') + '</div>' +
      '<div style="min-width:0;flex:1"><h3>' + esc(b.title || 'Untitled') + '</h3><div class="meta" style="font-size:14px;margin-top:4px">' + esc(b.author || '') + '</div>' +
      (b.series ? '<div class="meta" style="margin-top:4px">' + esc(b.series) + (b.series_no ? ' #' + esc(b.series_no) : '') + '</div>' : '') +
      '<div class="meta" style="margin-top:8px">' + esc(finishedTxt) + '</div>' +
      '<div class="meta">' + (inf.pages ? inf.pages + ' pages' : 'Pages unknown') + (b.format ? ' · ' + esc(b.format) : '') + '</div>' +
      '<button class="btn ghost round covbtn" data-act="cardCover">' + (ui.cov && ui.cov.who === 'card' ? 'Close covers' : src ? 'Change cover' : 'Add a cover') + '</button></div></div>';
    if (ui.cov && ui.cov.who === 'card') html += '<div id="cov" class="cov">' + covHTML() + '</div>';

    // status
    var opts = inf.status === 'future' ? [['', 'Future read'], ['reading', 'In process'], ['finish', 'Finished']]
      : inf.status === 'reading' ? [['', 'In process'], ['finish', 'Finished'], inf.reads.length > 1 ? ['drop', 'Stop this reread'] : ['drop', 'Future read']]
      : inf.gaveUp ? [['', 'Did not finish'], ['reading', 'Reading it again']]
      : [['', 'Finished'], ['reading', 'Reading it again'], ['unfinish', 'Not finished yet']];
    html += '<div class="two"><label>Status<select id="cardStatus" class="field" data-change="cardStatus">' +
      opts.map(function (o) { return '<option value="' + o[0] + '">' + o[1] + '</option>'; }).join('') + '</select></label>' +
      (inf.status === 'reading' ? '<label>Started<input id="readDate" type="date" class="field" data-change="readDate" value="' + esc(inf.reading.started || '') + '" max="' + todayISO() + '"></label>'
        : inf.status === 'finished' && !inf.gaveUp ? '<label>Finished on<input id="readDate" type="date" class="field" data-change="readDate" value="' + esc(latest.finished || '') + '" max="' + todayISO() + '"></label>' : '') + '</div>' +
      (inf.status !== 'finished' ? '<div class="hint" style="margin-top:6px">Counts toward her total once it’s marked Finished.</div>' : '');

    // rating (latest read)
    if (latest) html += '<div class="sect">How much she liked it</div><div class="scale">' + (latest ? starsHTML(inf.rating, 30, 'rate') : '') +
      '<span class="val">' + (inf.rating ? ratingTxt(inf.rating) + ' / 5' : 'Not rated') + '</span></div>' +
      '<div class="hint">Tap a star twice for a half star.' + (readCount > 1 ? ' Stars rate the latest read.' : '') + '</div>';
    // pepper
    if (inf.status !== 'future') html += '<div class="sect">Pepper scale</div><div class="scale">';
    if (inf.status !== 'future') for (var i = 1; i <= 5; i++) html += '<button data-act="pepper" data-v="' + i + '" aria-label="' + i + ' pepper' + (i > 1 ? 's' : '') + '">' + pepperSVG(inf.pepper && i <= inf.pepper) + '</button>';
    if (inf.status !== 'future') html += '<span class="val">' + (inf.pepper ? inf.pepper + ' of 5' : 'Not rated yet') + '</span></div>';

    // reads
    if (inf.reads.length) html += '<div class="sect"><span>Times read</span><span style="color:#8E3B55">' + (readCount === 1 ? 'Once' : readCount ? readCount + ' times' : '—') + '</span></div><div class="reads">' +
      inf.reads.map(function (r, idx) {
        var lab = r.status === 'GIVE_UP' ? 'Did not finish' : r.status === 'READING' ? 'Reading now, started' : idx === 0 ? 'First read' : 'Reread ' + idx;
        return '<div class="readrow"><span>' + lab + ' · ' + esc(fmtDate(r.finished || r.started)) + '</span><span style="display:flex;align-items:center;gap:6px"><b>' +
          (num(r.rating) ? ratingTxt(num(r.rating)) + ' ★' : '—') + '</b>' +
          (inf.reads.length > 1 ? '<button class="rm" data-act="delRead" data-v="' + esc(r.read_id) + '" aria-label="Remove read from ' + esc(fmtDate(r.finished || r.started)) + '">×</button>' : '') + '</span></div>';
      }).join('') + '</div>';
    if (inf.status === 'finished') html += '<div class="inline" style="margin-top:8px"><label for="rereadDate" class="sr">Date she finished the reread</label>' +
      '<input id="rereadDate" type="date" value="' + esc(ui.rereadDate || todayISO()) + '" max="' + todayISO() + '" data-input="rereadDate">' +
      '<button class="btn" data-act="reread">+ Read again</button></div>' +
      '<div class="hint" style="margin-top:4px">Each read counts toward that year’s total.</div>';

    // shelves
    html += '<div class="sect">Shelves</div><div class="chips" style="gap:6px;margin-top:8px">' +
      (inf.shelves.length ? inf.shelves.map(function (k) { return '<button class="shelfchip" data-act="unshelve" data-v="' + esc(k) + '" aria-label="Remove from ' + esc(k) + '">' + esc(k) + ' ×</button>'; }).join('') : '<span class="hint">Not on a shelf yet.</span>') +
      '</div>';
    if (inf.sugg.length) {
      html += '<div class="sugg"><p>Suggested from the blurb. ✓ adds it, × skips it.</p><div class="row">' +
        inf.sugg.map(function (k) {
          return '<span class="s">' + esc(k) + '<button class="yes" data-act="suggYes" data-v="' + esc(k) + '" aria-label="Add to ' + esc(k) + '">✓</button>' +
            '<button class="no" data-act="suggNo" data-v="' + esc(k) + '" aria-label="Skip ' + esc(k) + '">×</button></span>';
        }).join('') +
        (inf.sugg.length > 1 ? '<button class="btn ghost round" style="min-height:34px;font-size:13px" data-act="suggAll">Add all</button>' : '') + '</div></div>';
    }
    html += '<label for="cardShelf" class="sr">Add this book to a shelf</label><select id="cardShelf" class="field" style="margin-top:8px" data-change="cardShelf">' +
      '<option value="">Add to a shelf…</option>' + shelvesFree.map(function (k) { return '<option value="' + esc(k) + '">' + esc(k) + '</option>'; }).join('') +
      '<option value="__new">+ New shelf…</option></select>' + newShelfHTML('card');

    // notes
    html += '<label for="notes" class="sect" style="display:block">Notes</label>' +
      '<textarea id="notes" class="notes" rows="6" data-input="notes" placeholder="Synopsis, favorite quotes, who the book boyfriend was… paste anything here.">' + esc(notes) + '</textarea>' +
      '<div class="hint" id="notesHint">' + (notes ? notes.length + ' characters saved' : 'Saved with the book. Optional.') + '</div>';
    if (blurb && notes.indexOf(blurb.slice(0, 60)) < 0) {
      html += '<button class="btn ghost round blurbbtn" data-act="useBlurb">Use the book’s blurb</button>' +
        '<details><summary class="hint" style="cursor:pointer;margin-top:6px">Read the blurb</summary><div class="blurb">' + esc(blurb) + '</div></details>';
    }
    return html + '</aside>';
  }

  // ----- Stats -----
  function statsHTML() {
    var reads = data.reads.filter(function (r) {
      return counts(r) && D.books[r.book_id] && (ui.year === 'All' || yearOf(r.finished) === ui.year) && onShelf(r.book_id, ui.statShelf);
    });
    var pages = 0, rated = [], months = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], authors = {}, fmts = {}, dist = [0, 0, 0, 0, 0], unrated = 0, also = {}, bookSet = {};
    reads.forEach(function (r) {
      var b = D.books[r.book_id], inf = D.info[r.book_id];
      pages += inf.pages || 0;
      var rt = num(r.rating);
      if (rt) { rated.push(rt); dist[Math.min(5, Math.max(1, Math.floor(rt))) - 1]++; } else unrated++;
      months[Number(String(r.finished).slice(5, 7)) - 1]++;
      splitAuthors(b.author).forEach(function (a) { authors[a] = (authors[a] || 0) + 1; });
      var f = b.format || 'Other'; fmts[f] = (fmts[f] || 0) + 1;
      inf.shelves.forEach(function (s) { also[s] = (also[s] || 0) + 1; });
      bookSet[r.book_id] = 1;
    });
    var avg = rated.length ? rated.reduce(function (a, b) { return a + b; }, 0) / rated.length : 0;
    var five = rated.filter(function (x) { return x === 5; }).length;
    var scopeLabel = (ui.year === 'All' ? 'all years' : 'in ' + ui.year) + (ui.statShelf === 'All' ? '' : ' · ' + ui.statShelf);
    var maxM = Math.max.apply(null, months.concat([1]));
    var distRows = [['5 stars', dist[4]], ['4 stars', dist[3]], ['3 stars', dist[2]], ['2 stars', dist[1]], ['1 star', dist[0]], ['Unrated', unrated]];
    var maxD = Math.max.apply(null, distRows.map(function (d) { return d[1]; }).concat([1]));
    var genres = D.shelfNames.filter(function (k) { return k !== ui.statShelf; }).map(function (k) { return [k, also[k] || 0]; });
    var maxG = Math.max.apply(null, genres.map(function (g) { return g[1]; }).concat([1]));
    var topAuth = Object.keys(authors).map(function (a) { return [a, authors[a]]; }).sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0]); }).slice(0, 5);
    var fcol = { Audio: '#8E3B55', eBook: '#D9A0AE', Paper: '#5E2236', Other: '#C9718A' };
    var fmtList = Object.keys(fmts).sort(function (a, b) { return fmts[b] - fmts[a]; });
    var fmtTot = reads.length || 1;
    var peps = Object.keys(bookSet).map(function (id) { return D.info[id].pepper; });
    var pepd = peps.filter(Boolean);
    var pepTxt = pepd.length ? pepd.length + ' of ' + peps.length + ' books scored, average ' + (pepd.reduce(function (a, b) { return a + b; }, 0) / pepd.length).toFixed(1) + ' peppers.' +
      (pepd.length < peps.length ? ' ' + (peps.length - pepd.length) + ' still to score.' : '') : (peps.length ? 'No books scored yet. Bookmory never stored this, so it fills in as she scores.' : 'No books here yet.');

    // goal
    var goalYear = ui.year === 'All' ? null : ui.year;
    var goal = goalYear && ui.statShelf === 'All' ? D.goals[goalYear] : null;
    var goalNote = '';
    if (goal) {
      var left = goal - reads.length;
      if (reads.length >= goal) goalNote = 'Goal smashed';
      else if (Number(goalYear) > thisYear) goalNote = 'Starts January 1 · about ' + (goal / 52).toFixed(1) + ' a week';
      else if (Number(goalYear) < thisYear) goalNote = left + ' short';
      else {
        var now = new Date(), end = new Date(thisYear, 11, 31, 23, 59);
        var days = Math.max(1, Math.ceil((end - now) / 864e5));
        goalNote = left + ' to go · about ' + (left / days).toFixed(1) + ' a day for ' + days + ' day' + (days > 1 ? 's' : '');
      }
    } else goalNote = ui.statShelf !== 'All' ? 'The goal counts every shelf' : (ui.year === 'All' ? 'Pick a year to see its goal' : 'No goal set. Tap Edit to add one.');
    var goalYears = []; for (var y = thisYear + 10; y >= FIRST_YEAR; y--) goalYears.push(String(y));
    var goalSet = Object.keys(D.goals).sort().reverse().map(function (y) { return y + ' → ' + D.goals[y]; }).join(' · ') || 'none';

    return '<div class="chips" style="align-items:center;margin-bottom:16px"><span style="font-size:14px;font-weight:700;color:#5E2236;margin-right:4px">Shelf</span>' +
      ['All'].concat(D.shelfNames).map(function (k) { return '<button class="chip' + (ui.statShelf === k ? ' on' : '') + '" data-act="statShelf" data-v="' + esc(k) + '">' + (k === 'All' ? 'All shelves' : esc(k)) + '</button>'; }).join('') + '</div>' +
      '<div class="tiles">' +
      '<div class="panel tile"><div class="k">Books finished</div><div class="v">' + reads.length + '</div><div class="s">' + esc(scopeLabel) + '</div></div>' +
      '<div class="panel tile"><div class="k">Pages read</div><div class="v">' + pages.toLocaleString() + '</div><div class="s">' + (reads.length ? Math.round(pages / reads.length) : 0) + ' pages per book</div></div>' +
      '<div class="panel tile"><div class="k">Average rating</div><div style="display:flex;align-items:center;gap:10px;margin-top:6px"><span class="v" style="margin:0">' + (avg ? avg.toFixed(2) : '—') + '</span><span style="display:flex;gap:2px">' + starsHTML(avg, 18) + '</span></div><div class="s">' + five + ' five-star read' + (five === 1 ? '' : 's') + '</div></div>' +
      '<div class="panel tile"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><span class="k">Reading goal</span><button class="btn ghost round" style="min-height:32px;font-size:13px" data-act="toggleGoal">' + (ui.goalEditing ? 'Done' : 'Edit') + '</button></div>' +
      (ui.goalEditing
        ? '<div class="goalrow"><label for="goalYear" class="sr">Goal year</label><select id="goalYear" data-change="goalYear">' + goalYears.map(function (y) { return '<option' + (y === ui.goalYear ? ' selected' : '') + '>' + y + '</option>'; }).join('') + '</select>' +
          '<label for="goalNum" class="sr">Books goal</label><input id="goalNum" inputmode="numeric" placeholder="Books" value="' + esc(ui.goalDraft) + '" data-input="goalDraft" data-enter="saveGoal">' +
          '<button class="btn" data-act="saveGoal">Save</button></div><div class="hint" style="margin-top:6px">Set: ' + esc(goalSet) + '</div>'
        : '<div class="v">' + (goal ? reads.length + ' / ' + goal : '—') + '</div><div class="bar"><div style="width:' + (goal ? Math.min(100, reads.length / goal * 100) : 0) + '%"></div></div><div class="s" style="margin-top:6px">' + esc(goalNote) + '</div>') +
      '</div></div>' +
      '<div class="grid2"><section class="panel wide"><h2>Books finished by month' + (ui.year === 'All' ? ' (all years together)' : '') + '</h2><div class="months">' +
      months.map(function (n, i) { return '<div><span class="n">' + n + '</span><div class="b" style="height:' + Math.max(4, n / maxM * 160) + 'px"></div><span class="l">' + MON[i] + '</span></div>'; }).join('') +
      '</div></section><section class="panel narrow"><h2>How she rated them</h2><div class="hbars">' +
      distRows.map(function (d) { return '<div class="hbar"><span>' + d[0] + '</span><div class="tr"><div style="width:' + (d[1] / maxD * 100) + '%"></div></div><span>' + d[1] + '</span></div>'; }).join('') +
      '</div><p class="hint" style="margin-top:12px">Half stars count with the star below: 4½ sits in 4 stars.</p></section></div>' +
      '<div class="grid3"><section class="panel"><h2>' + (ui.statShelf === 'All' ? 'What she reads' : 'Also on these shelves') + '</h2><div class="hbars">' +
      genres.map(function (g) { return '<div class="hbar alt"><span>' + esc(g[0]) + '</span><div class="tr"><div style="width:' + (g[1] / maxG * 100) + '%"></div></div><span>' + g[1] + '</span></div>'; }).join('') +
      '</div></section><section class="panel authors"><h2>Top authors</h2>' +
      (topAuth.length ? topAuth.map(function (a) { return '<div><span>' + esc(a[0]) + '</span><b>' + a[1] + ' book' + (a[1] > 1 ? 's' : '') + '</b></div>'; }).join('') : '<p class="hint">No books here yet.</p>') +
      '</section><section class="panel"><h2>Listening vs. reading</h2><div class="fmtbar">' +
      fmtList.map(function (f) { return '<div style="width:' + (fmts[f] / fmtTot * 100) + '%;background:' + (fcol[f] || '#C9718A') + '"></div>'; }).join('') +
      '</div><div class="legend">' + fmtList.map(function (f) { return '<span><i style="background:' + (fcol[f] || '#C9718A') + '"></i>' + esc(f) + ' · ' + fmts[f] + '</span>'; }).join('') + '</div>' +
      '<h2 style="margin-top:20px">Pepper scale</h2><p style="margin:0;font-size:14px;line-height:1.5">' + esc(pepTxt) + '</p></section></div>' +
      '<p class="hint" style="margin-top:14px">Every finished read counts toward its year, rereads included.</p>';
  }
  function splitAuthors(a) {
    return String(a || 'Unknown').split(/\s*,\s*|\s+&\s+|\s+and\s+/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  // ----- All books -----
  function listHTML() {
    var list = data.books.filter(function (b) { return inList(b.book_id) && matchQ(b); }).sort(sorter(ui.listSort));
    var open = list.filter(function (b) { return !D.info[b.book_id].latest; }).length;
    var th = function (key, label, w, hp) {
      return '<th scope="col" style="width:' + w + '"' + (hp ? ' class="hp"' : '') + '>' + (key ? '<button class="' + (ui.listSort === key ? 'on' : '') + '" data-act="listSort" data-v="' + key + '">' + label + '</button>' : label) + '</th>';
    };
    return '<section class="panel"><div class="casehead" style="margin-bottom:8px"><h2 class="script">All books</h2><span>' + (list.length - open) + ' books' + (ui.year === 'All' ? '' : ' · ' + esc(ui.year)) + (open ? ' · plus ' + open + ' not finished yet' : '') + ' · tap a column to sort, a title to open it</span></div>' +
      searchHTML('qList') + '<div class="tablewrap"><table class="t"><thead><tr>' +
      th('title', 'Title', '30%') + th('author', 'Author', '17%') + th('new', 'Finished', '13%') + th('pages', 'Pages', '8%', 1) + th('format', 'Format', '8%', 1) + th('reads', 'Reads', '7%', 1) + th('rate', 'Rating', '9%') + th('pep', 'Pepper', '8%') +
      '</tr></thead><tbody>' +
      list.map(function (b) {
        var inf = D.info[b.book_id];
        return '<tr><td><button class="open" data-act="openFromList" data-v="' + esc(b.book_id) + '">' + esc(b.title || 'Untitled') + '</button></td><td>' + esc(b.author || '') + '</td>' +
          '<td>' + (!inf.latest ? (inf.reading ? 'In process' : 'Future read') : inf.gaveUp && !inf.done.length ? 'Did not finish' : esc(fmtDate(lastIn(b.book_id)))) + '</td><td class="hp">' + (inf.pages || '—') + '</td><td class="hp">' + esc(b.format || '') + '</td><td class="hp">' + inf.done.length + '</td>' +
          '<td class="r">' + (inf.rating ? ratingTxt(inf.rating) + ' ★' : '—') + '</td><td>' + (inf.pepper ? inf.pepper + ' / 5' : '—') + '</td></tr>';
      }).join('') + '</tbody></table></div>' + (list.length ? '' : '<p class="empty">No books match.</p>') + '</section>';
  }

  // ----- Add a book -----
  function addHTML() {
    if (!ui.addOpen) return '';
    var d = ui.draft;
    var free = D.shelfNames.filter(function (k) { return d.shelves.indexOf(k) < 0; });
    return '<div class="scrim" data-act="scrim"><div class="dialog" role="dialog" aria-modal="true" aria-label="Add a book">' +
      '<h2 class="script">Add a book</h2><div class="form">' +
      '<label class="full">Title<input id="addT" class="field" data-change="draft.title" data-input="draft.title" value="' + esc(d.title) + '" placeholder="Book title" autocomplete="off"></label>' +
      '<label class="full">Author<input id="addA" class="field" data-change="draft.author" data-input="draft.author" value="' + esc(d.author) + '" placeholder="Author" autocomplete="off"></label>' +
      '<label>Pages<input id="addP" class="field" data-input="draft.pages" value="' + esc(d.pages) + '" inputmode="numeric" placeholder="350"></label>' +
      '<label>Format<select id="addF" class="field" data-change="draft.format">' + ['Audio', 'eBook', 'Paper'].map(function (f) { return '<option' + (d.format === f ? ' selected' : '') + '>' + f + '</option>'; }).join('') + '</select></label>' +
      '<label' + (d.status === 'future' ? ' class="full"' : '') + '>Status<select id="addS" class="field" data-change="draft.status">' + [['future', 'Future read'], ['reading', 'In process'], ['finished', 'Finished']].map(function (o) { return '<option value="' + o[0] + '"' + (d.status === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></label>' +
      (d.status === 'future' ? '' : '<label>' + (d.status === 'reading' ? 'Started' : 'Finished') + '<input id="addD" type="date" class="field" data-input="draft.finished" value="' + esc(d.finished) + '" max="' + todayISO() + '"></label>') +
      '<div class="full"><b class="lab">Cover</b><div id="cov" class="cov">' + covHTML() + '</div></div>' +
      '<div class="full"><label for="addShelf">Shelves</label><select id="addShelf" class="field" style="margin-top:6px" data-change="draftShelf"><option value="">Choose a shelf…</option>' +
      free.map(function (k) { return '<option value="' + esc(k) + '">' + esc(k) + '</option>'; }).join('') + '<option value="__new">+ New shelf…</option></select>' + newShelfHTML('add') +
      '<div class="chips" style="gap:6px;margin-top:8px">' + d.shelves.map(function (k) { return '<button class="shelfchip" data-act="draftUnshelf" data-v="' + esc(k) + '" aria-label="Remove ' + esc(k) + '">' + esc(k) + ' ×</button>'; }).join('') + '</div></div>' +
      '</div><p class="hint" style="margin-top:14px;font-size:13px">' + (d.status === 'finished' ? 'Counts as finished on that date. She scores it on the card that opens next.' : 'Not counted until it’s marked Finished. Change the status any time on the book’s card.') + '</p>' +
      (ui.addErr ? '<p class="err">' + esc(ui.addErr) + '</p>' : '') +
      '<div class="actions"><button class="btn ghost round" data-act="closeAdd">Cancel</button><button class="btn round" data-act="saveAdd">Save book</button></div></div></div>';
  }

  // ----- Cover picker (in the add form and on the book card) -----
  function covHTML() {
    var c = ui.cov;
    if (!c) return '';
    var cur = c.who === 'add' ? coverSrc(ui.draft.cover) : '';
    var out = '';
    if (cur) out += '<div class="covcur"><img src="' + esc(cur) + '" alt="Chosen cover" referrerpolicy="no-referrer"><div><b>Cover chosen</b><button class="btn ghost round" data-act="covClear">Remove it</button></div></div>';
    if (c.busy) out += '<p class="hint">Looking for covers…</p>';
    else if (c.found && c.found.length) {
      out += '<p class="hint">' + (cur ? 'Or tap a different one:' : 'Tap the right one:') + '</p><div class="covs">' + c.found.map(function (x, i) {
        var lab = x.title + (x.author ? ' by ' + x.author : '');
        return '<button class="covopt' + (x.url === cur ? ' on' : '') + '" data-act="covPick" data-v="' + i + '" title="' + esc(lab) + '" aria-label="Use the cover of ' + esc(lab) + '"><img src="' + esc(x.url) + '" alt="" referrerpolicy="no-referrer"><span>' + esc(x.title) + '</span></button>';
      }).join('') + '</div>';
    } else if (c.found) out += '<p class="hint">' + (c.failed ? 'The cover lookup didn’t answer. Try again in a minute, or paste a link below.' : 'No covers found. Check the spelling, or paste a link below.') + '</p>';
    else out += '<p class="hint">Type the title and author, and covers show up here.</p>';
    if (!c.busy) out += '<button class="btn ghost round" data-act="covFind">' + (c.found ? 'Look again' : 'Find covers') + '</button>';
    out += '<label for="covLink" class="hint covlab">Not there? Snip the cover, click in this box and press Ctrl+V. A link works too:</label><div class="inline"><input id="covLink" inputmode="url" autocomplete="off" placeholder="Paste a snip or a link" value="' + esc(c.link) + '" data-input="covLink" data-enter="covUse">' +
      '<button class="btn" data-act="covUse"' + (c.testing ? ' disabled' : '') + '>' + (c.testing ? 'Checking…' : 'Use') + '</button></div>' +
      '<button class="btn ghost round" data-act="covFile">Choose a photo or screenshot</button>' + (c.err ? '<p class="err">' + esc(c.err) + '</p>' : '');
    if (c.who === 'card' && coverSrc((selBook() || {}).cover_url)) out += '<button class="btn ghost round" data-act="covClear">Remove this cover</button>';
    return out;
  }
  /** Redraw only the picker, so looking up covers never disturbs what she is typing. */
  function paintCov() {
    var el = document.getElementById('cov');
    if (!el || !ui.cov) return;
    var foc = document.activeElement && document.activeElement.id === 'covLink', at = foc && document.activeElement.selectionStart;
    el.innerHTML = covHTML();
    if (foc) { var i = document.getElementById('covLink'); i.focus({ preventScroll: true }); i.setSelectionRange(at, at); }
  }
  function newCov(who) { return { who: who, busy: false, found: null, failed: false, key: '', link: '', err: '', testing: false }; }
  function lookCovers(force) {
    var c = ui.cov; if (!c) return;
    var src = c.who === 'add' ? ui.draft : selBook();
    var title = String(src.title || '').trim(), author = String(src.author || '').trim(), key = title + '|' + author;
    if (!title) { if (force) { c.err = 'Type the title first.'; paintCov(); } return; }
    if (!force && (!author || key === c.key)) return;
    c.key = key; c.busy = true; c.err = ''; paintCov();
    findCovers(title, author).then(function (r) {
      if (ui.cov !== c || c.key !== key) return; // she moved on or changed the title
      c.busy = false; c.found = r.found; c.failed = r.failed; paintCov();
    });
  }
  function useFile(file) {
    var c = ui.cov;
    if (!c || !file || c.testing) return;
    c.testing = true; c.err = ''; paintCov();
    shrinkPicture(file).then(function (url) {
      c.testing = false;
      if (ui.cov === c) setCover(url);
    }).catch(function (e) {
      console.warn('picture failed', e);
      c.testing = false;
      if (ui.cov === c) { c.err = 'That didn’t open as a picture. Try snipping it again.'; paintCov(); }
    });
  }
  /** Wait for a pause in typing. Also lets a tap on another button land before the picker changes height. */
  function soonCovers(ms) { clearTimeout(soonCovers._t); soonCovers._t = setTimeout(function () { lookCovers(false); }, ms); }
  function setCover(url) {
    var c = ui.cov;
    if (c.who === 'add') { ui.draft.cover = url; c.link = ''; c.err = ''; paintCov(); return; }
    change({ op: 'updateBook', book_id: ui.sel, fields: { cover_url: url } });
    ui.cov = null; toast(url ? 'Cover saved' : 'Cover removed'); render();
  }

  // ---------- actions ----------
  function selBook() { return D.books[ui.sel]; }

  function openBook(id) {
    ui.sel = id; ui.newFor = null; ui.rereadDate = ''; ui.cov = null;
    if (isPhone()) ui.cardOpen = true;
    render();
    if (!isPhone()) { var c = document.getElementById('card'); if (c) { c.scrollTop = 0; if (c.getBoundingClientRect().top > window.innerHeight || c.getBoundingClientRect().bottom < 0) c.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }
    else { var c2 = document.getElementById('card'); if (c2) c2.scrollTop = 0; }
  }

  function addShelfName(name, who) {
    name = String(name || '').trim().replace(/,/g, ' ').replace(/\s+/g, ' ');
    if (!name) return;
    var existing = D.shelfNames.filter(function (k) { return k.toLowerCase() === name.toLowerCase(); })[0];
    if (!existing) change({ op: 'addShelf', shelf: name });
    name = existing || name;
    if (who === 'card') putOnShelf(name);
    if (who === 'add' && ui.draft.shelves.indexOf(name) < 0) ui.draft.shelves.push(name);
    if (who === 'side') toast('Added the ' + name + ' shelf');
  }
  function putOnShelf(name) {
    var b = selBook(), inf = D.info[b.book_id];
    if (inf.shelves.indexOf(name) >= 0) return;
    var fields = { shelves: joinShelves(inf.shelves.concat([name])) };
    if (inf.sugg.indexOf(name) >= 0) fields.suggested_shelves = joinShelves(inf.sugg.filter(function (k) { return k !== name; }));
    change({ op: 'updateBook', book_id: b.book_id, fields: fields });
  }

  /** Start a read. The Sheet's script fills in today as the finish date of any new read, so it is cleared right after. */
  function startRead(bookId, day) {
    var r = newTmp('R');
    change({ op: 'addRead', tmp: r, book_id: bookId, finished: day, started: day, status: 'READING' });
    change({ op: 'updateRead', read_id: r, fields: { finished: '' } });
  }
  function okDate(v) { return /^\d{4}-\d\d-\d\d$/.test(v) && v >= '1990-01-01' && v <= todayISO(); }

  function nextWalk() {
    var kind = ui.walk.kind;
    ui.walk.done.push(ui.sel);
    var list = walkList(kind);
    var next = list.filter(function (b) { return ui.walk.done.indexOf(b.book_id) < 0; })[0];
    if (!next) {
      toast(kind === 'score' ? 'That’s every book left to score for now.' : 'That’s every suggestion for now.');
      ui.walk = null; render(); return;
    }
    openBook(next.book_id);
  }

  var ACT = {
    year: function (v) { ui.year = v; ui.shown = SPINE_PAGE; ui.walk = null; render(); },
    tab: function (v) { ui.tab = v; ui.cardOpen = false; ui.cov = null; render(); window.scrollTo(0, 0); },
    status: function (v) { ui.status = v; ui.q = ''; ui.shown = SPINE_PAGE; ui.walk = null; render(); },
    shelf: function (v) { ui.shelf = v; ui.shown = SPINE_PAGE; render(); },
    statShelf: function (v) { ui.statShelf = v; render(); },
    pep: function (v) { ui.pep = v; ui.shown = SPINE_PAGE; render(); },
    more: function () { ui.shown += SPINE_PAGE; render(); },
    open: function (v) { openBook(v); },
    openFromList: function (v) { ui.tab = 'shelf'; ui.status = D.info[v].latest ? 'finished' : D.info[v].status; ui.shelf = 'All'; ui.pep = 'Any'; ui.q = ''; openBook(v); if (!isPhone()) { var c = document.getElementById('card'); if (c) c.scrollIntoView({ block: 'start' }); } },
    closeCard: function () { ui.cardOpen = false; ui.cov = null; render(); },
    walk: function (v) {
      if (ui.walk && ui.walk.kind === v) { ui.walk = null; render(); return; }
      var list = walkList(v);
      if (!list.length) { toast('Nothing left here.'); return; }
      ui.walk = { kind: v, done: [] };
      openBook(list[0].book_id);
    },
    nextWalk: nextWalk,
    cardCover: function () {
      if (ui.cov) { ui.cov = null; render(); return; }
      ui.cov = newCov('card'); render(); lookCovers(true);
    },
    covFind: function () { lookCovers(true); },
    covPick: function (v) { var x = ui.cov.found[Number(v)]; if (x) setCover(x.url); },
    covClear: function () { setCover(''); },
    covFile: function () {
      // Kept outside the picker: a redraw while the phone's photo chooser is open must not lose the choice.
      var f = ACT._file = document.createElement('input');
      f.type = 'file'; f.accept = 'image/*';
      f.onchange = function () { useFile(f.files[0]); };
      f.click();
    },
    covUse: function () {
      var c = ui.cov, url = pictureLink(c.link), amazonPage = /\/images\/P\//.test(url) && !/\/images\/P\//.test(c.link);
      if (c.testing) return;
      if (!url) { c.err = 'That isn’t a web link. It should start with https://'; paintCov(); return; }
      c.testing = true; c.err = ''; paintCov();
      isPicture(url).then(function (ok) {
        c.testing = false;
        if (ui.cov !== c) return;
        if (ok) { setCover(url); return; }
        c.err = amazonPage ? 'Amazon has no cover for that edition this way. Try the paperback’s page, or the link to the picture itself.'
          : 'That link doesn’t open as a picture. It has to be the link to the cover picture itself, not the page it’s on.';
        paintCov();
      });
    },
    rate: function (v) {
      var b = selBook(), inf = D.info[b.book_id], n = Number(v);
      if (!inf.latest) return;
      var val = inf.rating === n ? n - 0.5 : n;
      change({ op: 'updateRead', read_id: inf.latest.read_id, fields: { rating: val } });
      render();
    },
    pepper: function (v) {
      var b = selBook(), n = Number(v), cur = D.info[b.book_id].pepper;
      change({ op: 'updateBook', book_id: b.book_id, fields: { pepper: cur === n ? '' : n } });
      render();
    },
    reread: function () {
      var b = selBook(), d = ui.rereadDate || todayISO();
      change({ op: 'addRead', tmp: newTmp('R'), book_id: b.book_id, finished: d, started: d, status: 'DONE' });
      ui.rereadDate = '';
      toast('Logged another read on ' + fmtDate(d));
      render();
    },
    delRead: function (v) {
      var inf = D.info[ui.sel];
      if (inf.reads.length < 2) return;
      var r = inf.reads.filter(function (x) { return x.read_id === v; })[0];
      if (!r) return;
      // Two taps: the first arms the button, so a stray tap can't delete a read.
      if (ACT._armed !== v) { ACT._armed = v; toast('Tap × again to remove the read from ' + fmtDate(r.finished || r.started)); setTimeout(function () { if (ACT._armed === v) ACT._armed = null; }, 4000); return; }
      ACT._armed = null;
      change({ op: 'deleteRead', read_id: v });
      render();
    },
    unshelve: function (v) {
      var b = selBook(), inf = D.info[b.book_id];
      change({ op: 'updateBook', book_id: b.book_id, fields: { shelves: joinShelves(inf.shelves.filter(function (k) { return k !== v; })) } });
      render();
    },
    suggYes: function (v) { putOnShelf(v); render(); },
    suggNo: function (v) {
      var b = selBook(), inf = D.info[b.book_id];
      change({ op: 'updateBook', book_id: b.book_id, fields: { suggested_shelves: joinShelves(inf.sugg.filter(function (k) { return k !== v; })) } });
      render();
    },
    suggAll: function () {
      var b = selBook(), inf = D.info[b.book_id];
      var all = inf.shelves.slice();
      inf.sugg.forEach(function (k) { if (all.indexOf(k) < 0) all.push(k); });
      change({ op: 'updateBook', book_id: b.book_id, fields: { shelves: joinShelves(all), suggested_shelves: '' } });
      render();
    },
    newShelf: function (v) { ui.newFor = ui.newFor === v ? null : v; render(); var el = document.getElementById('ns-' + v); if (el) el.focus(); },
    commitShelf: function (v) {
      var who = v || ui.newFor, el = document.getElementById('ns-' + who);
      var name = el ? el.value : '';
      if (!name.trim()) return;
      ui.newFor = null;
      addShelfName(name, who);
      render();
    },
    useBlurb: function () {
      var b = selBook(), cur = String(b.notes || '').trim(), blurb = String(b.blurb || '').trim();
      change({ op: 'updateBook', book_id: b.book_id, fields: { notes: cur ? cur + '\n\n' + blurb : blurb } });
      render();
    },
    toggleGoal: function () {
      if (ui.goalEditing) { ui.goalEditing = false; render(); return; }
      var y = ui.year === 'All' ? String(thisYear) : ui.year;
      ui.goalEditing = true; ui.goalYear = y; ui.goalDraft = D.goals[y] ? String(D.goals[y]) : '';
      render();
    },
    saveGoal: function () {
      var n = parseInt(ui.goalDraft, 10);
      if (!(n >= 0)) { toast('Type how many books, like 215.'); return; }
      change({ op: 'setGoal', year: Number(ui.goalYear), goal: n });
      ui.goalEditing = false;
      toast(n ? 'Goal for ' + ui.goalYear + ' set to ' + n : 'Goal for ' + ui.goalYear + ' cleared');
      render();
    },
    listSort: function (v) { ui.listSort = v; render(); },
    openAdd: function () {
      ui.addOpen = true; ui.newFor = null; ui.addErr = '';
      ui.draft = { title: '', author: '', pages: '', format: 'Audio', status: ui.tab === 'shelf' ? ui.status : 'finished', finished: todayISO(), shelves: [], cover: '' };
      ui.cov = newCov('add');
      render();
      var t = document.getElementById('addT'); if (t) t.focus();
    },
    closeAdd: function () { ui.addOpen = false; ui.cov = null; ui.newFor = null; render(); },
    scrim: function (v, ev) { if (ev.target === ev.currentTarget || ev.target.classList.contains('scrim')) ACT.closeAdd(); },
    draftUnshelf: function (v) { ui.draft.shelves = ui.draft.shelves.filter(function (k) { return k !== v; }); render(); },
    saveAdd: function () {
      var d = ui.draft;
      var title = d.title.trim();
      if (!title) { ui.addErr = 'The book needs a title.'; render(); return; }
      var dup = data.books.filter(function (b) { return String(b.title || '').trim().toLowerCase() === title.toLowerCase(); })[0];
      if (dup && ui.addErr.indexOf('already') < 0) {
        ui.addErr = '“' + dup.title + '” is already on the bookcase. To log a reread, open it and use “+ Read again”. Tap Save again to add it as a separate book.';
        render(); return;
      }
      var id = newTmp('B');
      var fields = { title: title, author: d.author.trim(), format: d.format, shelves: joinShelves(d.shelves) };
      var p = parseInt(d.pages, 10); if (p > 0) fields.pages = p;
      if (d.cover) fields.cover_url = d.cover;
      change({ op: 'addBook', tmp: id, fields: fields });
      var day = d.finished || todayISO();
      if (d.status === 'finished') change({ op: 'addRead', tmp: newTmp('R'), book_id: id, finished: day, started: day, status: 'DONE' });
      if (d.status === 'reading') startRead(id, day);
      ui.addOpen = false; ui.tab = 'shelf'; ui.shelf = 'All'; ui.pep = 'Any'; ui.q = ''; ui.status = d.status;
      if (d.status === 'finished' && ui.year !== 'All' && ui.year !== yearOf(day)) ui.year = yearOf(day);
      ui.walk = null;
      toast('Added “' + title + '”' + (d.status === 'finished' ? '. Give it stars and peppers.' : d.status === 'reading' ? ' as in process.' : ' to future reads.'));
      openBook(id);
    }
  };

  var INPUT = {
    q: function (v) { ui.q = v; ui.shown = SPINE_PAGE; clearTimeout(INPUT._qt); INPUT._qt = setTimeout(render, 120); },
    rereadDate: function (v) { ui.rereadDate = v; },
    covLink: function (v) { if (ui.cov) ui.cov.link = v; },
    goalDraft: function (v) { ui.goalDraft = v; },
    notes: function (v) {
      var b = selBook(); if (!b) return;
      var id = b.book_id;
      b.notes = v; // show it now; send after a pause in typing
      var h = document.getElementById('notesHint'); if (h) h.textContent = 'Saving…';
      clearTimeout(INPUT._nt);
      INPUT._nt = setTimeout(function () {
        change({ op: 'updateBook', book_id: id, fields: { notes: v } });
        var h2 = document.getElementById('notesHint'); if (h2) h2.textContent = v ? v.length + ' characters saved' : 'Saved with the book. Optional.';
      }, 900);
    },
    'draft.title': function (v) { ui.draft.title = v; soonCovers(1200); },
    'draft.author': function (v) { ui.draft.author = v; soonCovers(1200); },
    'draft.pages': function (v) { ui.draft.pages = v; },
    'draft.finished': function (v) { ui.draft.finished = v; }
  };
  var CHANGE = {
    year: function (v) { ACT.year(v); },
    sort: function (v) { ui.sort = v; render(); },
    cardShelf: function (v) { if (v === '__new') { ACT.newShelf('card'); return; } if (v) { putOnShelf(v); render(); } },
    draftShelf: function (v) { if (v === '__new') { ui.newFor = 'add'; render(); var el = document.getElementById('ns-add'); if (el) el.focus(); return; } if (v && ui.draft.shelves.indexOf(v) < 0) { ui.draft.shelves.push(v); render(); } },
    'draft.format': function (v) { ui.draft.format = v; },
    'draft.status': function (v) { ui.draft.status = v; render(); },
    'draft.title': function () { soonCovers(300); },
    'draft.author': function () { soonCovers(300); },
    cardStatus: function (v) {
      var b = selBook(), inf = D.info[b.book_id], today = todayISO();
      if (v === 'reading') { startRead(b.book_id, today); toast('Marked in process'); }
      if (v === 'finish') {
        if (inf.reading) change({ op: 'updateRead', read_id: inf.reading.read_id, fields: { status: 'DONE', finished: today } });
        else change({ op: 'addRead', tmp: newTmp('R'), book_id: b.book_id, finished: today, started: today, status: 'DONE' });
        toast('Finished! Give it stars and peppers.');
      }
      if (v === 'unfinish') { change({ op: 'updateRead', read_id: inf.latest.read_id, fields: { status: 'READING', finished: '' } }); toast('Back to in process'); }
      if (v === 'drop') { change({ op: 'deleteRead', read_id: inf.reading.read_id }); toast(inf.reads.length > 1 ? 'Reread removed' : 'Moved to future reads'); }
      render();
    },
    readDate: function (v) {
      var inf = D.info[ui.sel];
      if (!okDate(v)) return; // half-typed dates
      if (inf.reading) change({ op: 'updateRead', read_id: inf.reading.read_id, fields: { started: v } });
      else if (inf.latest) change({ op: 'updateRead', read_id: inf.latest.read_id, fields: { finished: v } });
      render();
    },
    goalYear: function (v) { ui.goalYear = v; ui.goalDraft = D.goals[v] ? String(D.goals[v]) : ''; render(); }
  };

  function flushNotes() {
    // Leaving a book or the app mid-typing still saves the note.
    if (INPUT._nt) {
      clearTimeout(INPUT._nt); INPUT._nt = null;
      var el = document.getElementById('notes'), b = selBook();
      if (el && b) change({ op: 'updateBook', book_id: b.book_id, fields: { notes: el.value } });
    }
  }

  function bind() {
    root.addEventListener('click', function (ev) {
      var t = ev.target.closest('[data-act]');
      if (!t || !root.contains(t)) return;
      var act = t.getAttribute('data-act');
      if (act === 'scrim' && ev.target !== t) return;
      if (act !== 'closeAdd' && act !== 'scrim') flushNotes();
      if (ACT[act]) { ev.preventDefault(); ACT[act](t.getAttribute('data-v'), ev); }
    });
    root.addEventListener('input', function (ev) {
      var k = ev.target.getAttribute('data-input');
      if (k && INPUT[k]) INPUT[k](ev.target.value);
    });
    root.addEventListener('change', function (ev) {
      var k = ev.target.getAttribute('data-change');
      if (k && CHANGE[k]) { flushNotes(); CHANGE[k](ev.target.value); }
    });
    root.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        var k = ev.target.getAttribute('data-enter');
        if (k && ACT[k]) { ev.preventDefault(); ACT[k](k === 'commitShelf' ? ev.target.id.replace('ns-', '') : null); }
      }
      if (ev.key === 'Escape') { if (ui.addOpen) ACT.closeAdd(); else if (ui.cardOpen) ACT.closeCard(); }
    });
    // A snip pasted while the cover picker is open, in the box or not
    document.addEventListener('paste', function (ev) {
      if (!ui.cov || !ev.clipboardData) return;
      var f = Array.from(ev.clipboardData.files || []).filter(function (x) { return /^image\//.test(x.type); })[0];
      if (f) { ev.preventDefault(); useFile(f); }
    });
    // A found cover whose picture won't load (or is a 1-pixel blank) is dropped from the choices.
    function dropDead(ev) {
      var t = ev.target;
      if (!t.matches || !t.matches('.covopt img') || !ui.cov || !ui.cov.found || (ev.type === 'load' && t.naturalWidth >= 40)) return;
      ui.cov.found = ui.cov.found.filter(function (x) { return x.url !== t.getAttribute('src'); });
      paintCov();
    }
    root.addEventListener('error', dropDead, true);
    root.addEventListener('load', dropDead, true);
    root.addEventListener('toggle', function (ev) {
      if (ev.target.getAttribute && ev.target.getAttribute('data-toggle') === 'filters') ui.filtersOpen = ev.target.open;
    }, true);
    var lastW = window.innerWidth;
    window.addEventListener('resize', function () {
      clearTimeout(bind._rt);
      bind._rt = setTimeout(function () {
        if (Math.abs(window.innerWidth - lastW) < 10) return; // phone keyboards resize height only
        lastW = window.innerWidth; if (!isPhone()) ui.cardOpen = false; render();
      }, 150);
    });
    window.addEventListener('online', function () { retryDelay = 3000; kick(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') { flushNotes(); return; }
      kick();
      if (Date.now() - lastFetch > REFRESH_MS && !ui.addOpen && document.activeElement && document.activeElement.id !== 'notes') load(true);
    });
    window.addEventListener('pagehide', flushNotes);
  }

  // ---------- setup / error screens ----------
  function renderSetup(msg) {
    root.innerHTML = '<header class="top"><div class="wrap"><div class="brand"><h1>Bound &amp; Shelved</h1></div></div></header>' +
      '<main><div class="panel setup"><h2 class="script">Almost there</h2>' +
      (msg ? '<p class="err">' + esc(msg) + '</p>' : '') +
      '<p>This phone or computer isn’t connected to the bookcase yet. Open the setup link Dan sent you, on this device, and it connects by itself. You only do this once per device.</p>' +
      '<p>Or paste the setup link here:</p><div class="inline"><label for="setupLink" class="sr">Setup link</label><input id="setupLink" placeholder="Paste the setup link" autocomplete="off">' +
      '<button class="btn" id="setupGo">Connect</button></div></div></main>';
    document.getElementById('setupGo').onclick = function () {
      var v = document.getElementById('setupLink').value.trim();
      var i = v.indexOf('#');
      if (i < 0) { renderSetup('That doesn’t look like the setup link. It has #api= in it.'); return; }
      location.hash = v.slice(i + 1);
      location.reload();
    };
  }
  function renderError(msg) {
    root.innerHTML = '<header class="top"><div class="wrap"><div class="brand"><h1>Bound &amp; Shelved</h1></div></div></header>' +
      '<main><div class="panel setup"><h2 class="script">Can’t reach the bookcase</h2><p>Check the internet connection and try again.</p><p class="hint">' + esc(msg) + '</p>' +
      '<button class="btn round" onclick="location.reload()">Try again</button></div></main>';
  }

  // ---------- start ----------
  function start() {
    root = document.getElementById('app');
    readSetup();
    bind();
    try { queue = JSON.parse(localStorage.getItem(LS.queue) || '[]'); } catch (e) { queue = []; }
    if (!API || !KEY) { renderSetup(); return; }
    try { data = JSON.parse(localStorage.getItem(LS.data) || 'null'); } catch (e) { data = null; }
    if (data) { derive(); render(); }
    load(!!data);
    kick();
  }

  // test hook (used by the automated browser tests only)
  window.__bs = { state: function () { return { ui: ui, queue: queue, data: data, sync: syncState }; } };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
