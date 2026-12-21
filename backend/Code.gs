/**
 * Bound & Shelved — JSON API for the "Bound & Shelved data" Google Sheet.
 *
 * Paste this whole file into Extensions > Apps Script of the Sheet,
 * run setup() once, then Deploy > New deployment > Web app
 * (Execute as: Me, Who has access: Anyone).
 *
 * GET  <exec url>?key=KEY                 -> all data (books, reads, shelves, goals)
 * GET  <exec url>?key=KEY&action=ping     -> {ok:true} (timing test, no sheet read)
 * POST <exec url>?key=KEY   body (text/plain) = JSON {ops:[{op:..., ...}, ...]}
 *      -> {ok:true, results:[...]} ; all ops in one POST run under one lock.
 *
 * Ops:
 *   {op:'updateBook', book_id, fields:{pepper:3, notes:'...', shelves:'Spicy, Dark', ...}}
 *   {op:'addBook', fields:{title, author, pages, format, shelves}}      -> {book_id}
 *   {op:'addRead', book_id, finished, started?, rating?, status?}       -> {read_id, read_no}
 *   {op:'updateRead', read_id, fields:{rating:4.5, finished:'2026-12-20', ...}}
 *   {op:'deleteRead', read_id}
 *   {op:'addShelf', shelf}
 *   {op:'setGoal', year, goal}
 */

const SHEETS = { books: 'Books', reads: 'Reads', shelves: 'Shelves', goals: 'Goals' };
const DATE_COLS = ['started', 'finished', 'added_on', 'created'];
const NUM_COLS = ['pages', 'pepper', 'read_no', 'rating', 'series_no', 'year', 'goal'];

/** Run once by hand. Creates the secret key (or shows the existing one). */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('API_KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '').slice(0, 20);
    props.setProperty('API_KEY', key);
  }
  // Touch the sheet so Google asks for spreadsheet permission now.
  const n = sheet_(SHEETS.books).getLastRow() - 1;
  Logger.log('Your secret key is: ' + key);
  Logger.log('Books found: ' + n);
}

// ---------- HTTP entry points ----------

function doGet(e) {
  if (e.parameter.action === 'test' && keyOk_(e)) {
    // Phone speed-test page, served from this same script (no hosting needed).
    const t = HtmlService.createTemplateFromFile('Test');
    t.apiUrl = ScriptApp.getService().getUrl();
    t.key = e.parameter.key;
    return t.evaluate().setTitle('Bound & Shelved speed test')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  return handle_(e, function () {
    const action = (e.parameter.action || 'all');
    if (action === 'ping') return { ok: true, time: new Date().toISOString() };
    if (action === 'all') return getAll_();
    throw new Error('Unknown action: ' + action);
  });
}

function doPost(e) {
  return handle_(e, function () {
    const body = JSON.parse((e.postData && e.postData.contents) || '{}');
    const ops = body.ops || [];
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      const results = ops.map(runOp_);
      SpreadsheetApp.flush();
      return { ok: true, results: results };
    } finally {
      lock.releaseLock();
    }
  });
}

function keyOk_(e) {
  const key = PropertiesService.getScriptProperties().getProperty('API_KEY');
  return !!key && e.parameter.key === key;
}

function handle_(e, fn) {
  let out;
  try {
    if (!keyOk_(e)) {
      out = { ok: false, error: 'bad key' };
    } else {
      out = fn();
    }
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------- Reads ----------

function getAll_() {
  return {
    ok: true,
    books: readTable_(SHEETS.books),
    reads: readTable_(SHEETS.reads),
    shelves: readTable_(SHEETS.shelves),
    goals: readTable_(SHEETS.goals),
    serverTime: new Date().toISOString()
  };
}

/** Whole tab as an array of objects keyed by header name. */
function readTable_(name) {
  const values = sheet_(name).getDataRange().getValues();
  const head = values.shift().map(String);
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
  return values
    .filter(function (r) { return r.some(function (v) { return v !== ''; }); })
    .map(function (r) {
      const o = {};
      head.forEach(function (h, i) { o[h] = clean_(h, r[i], tz); });
      return o;
    });
}

function clean_(col, v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  if (v === '' || v === null) return null;
  if (NUM_COLS.indexOf(col) >= 0 && v !== '' && !isNaN(Number(v))) return Number(v);
  return v;
}

// ---------- Writes ----------

function runOp_(op) {
  switch (op.op) {
    case 'updateBook': return updateRow_(SHEETS.books, 'book_id', op.book_id, op.fields);
    case 'addBook': return addBook_(op.fields || {});
    case 'addRead': return addRead_(op);
    case 'updateRead': return updateRow_(SHEETS.reads, 'read_id', op.read_id, op.fields);
    case 'deleteRead': return deleteRow_(SHEETS.reads, 'read_id', op.read_id);
    case 'addShelf': return addShelf_(op.shelf);
    case 'setGoal': return setGoal_(op.year, op.goal);
    default: throw new Error('Unknown op: ' + op.op);
  }
}

function updateRow_(name, idCol, id, fields) {
  const sh = sheet_(name);
  const head = header_(sh);
  const row = findRow_(sh, head, idCol, id);
  Object.keys(fields || {}).forEach(function (k) {
    if (k === idCol) return;              // ids never change
    const c = head.indexOf(k);
    if (c < 0) throw new Error('Unknown column ' + k + ' in ' + name);
    writeCell_(sh.getRange(row, c + 1), k, fields[k]);
  });
  return { ok: true };
}

function deleteRow_(name, idCol, id) {
  const sh = sheet_(name);
  sh.deleteRow(findRow_(sh, header_(sh), idCol, id));
  return { ok: true };
}

function addBook_(fields) {
  if (!fields.title) throw new Error('A book needs a title');
  const sh = sheet_(SHEETS.books);
  const head = header_(sh);
  const id = nextId_(sh, head, 'book_id', 'B');
  const today = today_();
  const rec = Object.assign({ added_on: today }, fields, { book_id: id });
  appendRecord_(sh, head, rec);
  return { ok: true, book_id: id };
}

function addRead_(op) {
  const sh = sheet_(SHEETS.reads);
  const head = header_(sh);
  const books = sheet_(SHEETS.books);
  findRow_(books, header_(books), 'book_id', op.book_id); // throws if book is missing
  const id = nextId_(sh, head, 'read_id', 'R');
  // read_no = how many reads this book already has + 1
  const bCol = head.indexOf('book_id');
  const n = sh.getRange(2, bCol + 1, Math.max(sh.getLastRow() - 1, 1), 1).getValues()
    .filter(function (r) { return r[0] === op.book_id; }).length;
  const finished = op.finished || today_();
  appendRecord_(sh, head, {
    read_id: id, book_id: op.book_id, read_no: n + 1,
    started: op.started || finished, finished: finished,
    rating: op.rating == null ? '' : op.rating, status: op.status || 'DONE'
  });
  return { ok: true, read_id: id, read_no: n + 1 };
}

function addShelf_(shelf) {
  shelf = String(shelf || '').trim();
  if (!shelf) throw new Error('Shelf name is empty');
  const sh = sheet_(SHEETS.shelves);
  const head = header_(sh);
  const existing = readTable_(SHEETS.shelves).map(function (s) { return String(s.shelf).toLowerCase(); });
  if (existing.indexOf(shelf.toLowerCase()) >= 0) return { ok: true, existed: true };
  appendRecord_(sh, head, { shelf: shelf, created: today_() });
  return { ok: true };
}

function setGoal_(year, goal) {
  const sh = sheet_(SHEETS.goals);
  const head = header_(sh);
  const yCol = head.indexOf('year');
  const gCol = head.indexOf('goal');
  const ys = sh.getLastRow() > 1 ? sh.getRange(2, yCol + 1, sh.getLastRow() - 1, 1).getValues() : [];
  for (let i = 0; i < ys.length; i++) {
    if (Number(ys[i][0]) === Number(year)) {
      sh.getRange(i + 2, gCol + 1).setValue(Number(goal));
      return { ok: true };
    }
  }
  appendRecord_(sh, head, { year: Number(year), goal: Number(goal) });
  return { ok: true };
}

// ---------- Helpers ----------

function sheet_(name) {
  const sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('Missing tab: ' + name);
  return sh;
}

function header_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
}

function findRow_(sh, head, idCol, id) {
  const c = head.indexOf(idCol);
  const hit = sh.getRange(2, c + 1, Math.max(sh.getLastRow() - 1, 1), 1)
    .createTextFinder(String(id)).matchEntireCell(true).findNext();
  if (!hit) throw new Error('Not found: ' + id);
  return hit.getRow();
}

function nextId_(sh, head, idCol, prefix) {
  const c = head.indexOf(idCol);
  const ids = sh.getLastRow() > 1 ? sh.getRange(2, c + 1, sh.getLastRow() - 1, 1).getValues() : [];
  let max = 0;
  ids.forEach(function (r) {
    const m = String(r[0]).match(/^\w(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  });
  return prefix + String(max + 1).padStart(4, '0');
}

function appendRecord_(sh, head, rec) {
  const row = sh.getLastRow() + 1;
  head.forEach(function (h, i) {
    if (rec[h] !== undefined && rec[h] !== null && rec[h] !== '') writeCell_(sh.getRange(row, i + 1), h, rec[h]);
  });
}

/** Dates are kept as plain text (yyyy-MM-dd), like the imported data. */
function writeCell_(range, col, value) {
  if (value === null || value === undefined || value === '') { range.clearContent(); return; }
  if (DATE_COLS.indexOf(col) >= 0) { range.setNumberFormat('@').setValue(String(value)); return; }
  if (NUM_COLS.indexOf(col) >= 0) { range.setValue(Number(value)); return; }
  // Leading "=" "+" "-" "@" would be read as a formula: keep notes etc. as text.
  if (typeof value === 'string' && /^[=+\-@]/.test(value)) value = "'" + value;
  range.setValue(value);
}

function today_() {
  return Utilities.formatDate(new Date(), SpreadsheetApp.getActive().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
}
