/**
 * One-time cleanups. Run each from the Apps Script editor (function dropdown > Run).
 * Each one backs up the Books and Reads tabs first (tabs named "Books backup <date>").
 * Safe to run twice: the second run finds nothing left to do.
 *
 *   mergeDuplicates()       merges the 10 books Bookmory had entered twice
 *   addShelfSuggestions()   fills a new "suggested_shelves" column for untagged books;
 *                           the app shows them for her to accept or reject
 */

// [drop, keep]: the kept entry is the newer one, which has the series info and real page count.
const DUPLICATE_PAIRS = [
  ['B0007', 'B0203'], // Riggs
  ['B0015', 'B0210'], // Pucking Around
  ['B0020', 'B0231'], // Take Me to the River
  ['B0027', 'B0213'], // Ever Mine
  ['B0028', 'B0170'], // The Pucking Wrong Number
  ['B0093', 'B0171'], // The Pucking Wrong Guy
  ['B0110', 'B0173'], // The Pucking Wrong Date
  ['B0126', 'B0175'], // The Pucking Wrong Man
  ['B0141', 'B0395'], // Wild Eyes
  ['B0143', 'B0348']  // Blood of Hercules
];
// Flagged as duplicates of each other, but they are different books.
const NOT_DUPLICATES = ['B0016', 'B0063']; // Pucking Ever After Vol 1 / Vol 2

function mergeDuplicates() {
  backup_();
  const books = sheet_(SHEETS.books), reads = sheet_(SHEETS.reads);
  const bh = header_(books), rh = header_(reads);
  let merged = 0;

  DUPLICATE_PAIRS.forEach(function (pair) {
    const drop = pair[0], keep = pair[1];
    const all = readTable_(SHEETS.books);
    const d = all.find(function (b) { return b.book_id === drop; });
    const k = all.find(function (b) { return b.book_id === keep; });
    if (!d || !k) { Logger.log('Skipped ' + drop + ' -> ' + keep + ' (already merged?)'); return; }

    // Fill the kept book's blanks from the dropped one, combine lists, keep earliest date / most pages.
    const f = {};
    bh.forEach(function (h) {
      if (h === 'book_id') return;
      if (h === 'shelves' || h === 'bookmory_tags') {
        const sep = h === 'shelves' ? ', ' : ' ';
        const parts = [k[h], d[h]].join(sep).split(h === 'shelves' ? /\s*,\s*/ : /\s+/)
          .filter(function (x, i, a) { return x && a.indexOf(x) === i; });
        f[h] = parts.join(sep) || null;
      } else if (h === 'pages') {
        f[h] = Math.max(Number(k.pages) || 0, Number(d.pages) || 0) || null;
      } else if (h === 'added_on') {
        f[h] = [k.added_on, d.added_on].filter(Boolean).sort()[0] || null;
      } else if (h === 'possible_duplicate_of') {
        f[h] = null;
      } else if (k[h] == null && d[h] != null) {
        f[h] = d[h];
      }
    });
    updateRow_(SHEETS.books, 'book_id', keep, f);

    // Move the reads, then renumber read_no for this book by finish date.
    const rb = rh.indexOf('book_id') + 1;
    const ids = reads.getRange(2, rb, reads.getLastRow() - 1, 1).getValues();
    ids.forEach(function (r, i) { if (r[0] === drop) reads.getRange(i + 2, rb).setValue(keep); });
    readTable_(SHEETS.reads)
      .filter(function (r) { return r.book_id === keep; })
      .sort(function (a, b) { return String(a.finished).localeCompare(String(b.finished)); })
      .forEach(function (r, i) { updateRow_(SHEETS.reads, 'read_id', r.read_id, { read_no: i + 1 }); });

    books.deleteRow(findRow_(books, bh, 'book_id', drop));
    merged++;
    Logger.log('Merged ' + drop + ' into ' + keep + ' (' + k.title + ')');
  });

  NOT_DUPLICATES.forEach(function (id) {
    try { updateRow_(SHEETS.books, 'book_id', id, { possible_duplicate_of: null }); } catch (e) {}
  });
  SpreadsheetApp.flush();
  Logger.log('Done: ' + merged + ' merged. Books now: ' + (books.getLastRow() - 1));
}

/** Claude's drafts from the blurbs, titles and series. Books it could not place are left out. */
const SHELF_SUGGESTIONS = {
  B0001: 'Small Town', B0003: 'Dark', B0012: 'Small Town', B0016: 'Sports, Why Choose, Spicy',
  B0017: 'Sports, Why Choose, Spicy', B0021: 'Small Town', B0022: 'Dark, Spicy', B0024: 'Small Town, Spicy',
  B0032: 'Dark', B0033: 'Sports', B0037: 'Small Town, Spicy', B0039: 'Dark', B0043: 'Small Town, Spicy',
  B0045: 'Small Town', B0047: 'Why Choose', B0048: 'Why Choose', B0049: 'Why Choose', B0050: 'Why Choose',
  B0051: 'Sports', B0052: 'Small Town', B0053: 'Sports', B0054: 'Small Town, Spicy', B0055: 'Sports',
  B0056: 'Dark', B0058: 'Small Town, Spicy', B0059: 'Small Town', B0060: 'Small Town', B0061: 'Small Town',
  B0062: 'Small Town, Spicy', B0063: 'Sports, Why Choose, Spicy', B0065: 'Sports, Spicy', B0068: 'Sports',
  B0071: 'Dark', B0072: 'Sports', B0073: 'Sports', B0074: 'Sports, Small Town',
  B0075: 'Sports, Why Choose, Spicy', B0076: 'Sports', B0077: 'Holiday', B0079: 'Sports', B0081: 'Sports',
  B0082: 'Sports', B0084: 'Holiday, Small Town', B0085: 'Sports', B0087: 'Holiday', B0088: 'Sports',
  B0090: 'Sports', B0091: 'Sports, Holiday', B0092: 'Holiday', B0094: 'Holiday', B0095: 'Sports',
  B0096: 'Fantasy, Why Choose', B0097: 'Fantasy, Why Choose', B0098: 'Holiday', B0099: 'Holiday, Spicy',
  B0100: 'Holiday', B0101: 'Holiday, Small Town', B0102: 'Sports, Holiday', B0103: 'Sports, Holiday',
  B0104: 'Holiday, Small Town', B0105: 'Sports, Holiday, Dark', B0106: 'Holiday, Small Town',
  B0107: 'Holiday', B0108: 'Fantasy', B0111: 'Dark, Spicy', B0113: 'Sports', B0114: 'Spicy',
  B0136: 'Sports', B0163: 'Spicy', B0187: 'Sports', B0223: 'Sports',
  B0225: 'Why Choose, Small Town, Spicy', B0226: 'Small Town', B0231: 'Small Town, Spicy',
  B0241: 'Small Town', B0267: 'Why Choose, Small Town, Spicy', B0278: 'Sports, Holiday',
  B0282: 'Holiday', B0283: 'Holiday, Spicy', B0286: 'Holiday', B0295: 'Holiday, Dark', B0305: 'Dark',
  B0325: 'Sports, Small Town', B0343: 'Sports', B0389: 'Dark', B0391: 'Small Town', B0394: 'Small Town',
  B0404: 'Fantasy', B0405: 'Small Town', B0414: 'Small Town', B0427: 'Dark, Spicy', B0437: 'Dark',
  B0443: 'Holiday, Dark, Fantasy', B0446: 'Fantasy', B0448: 'Fantasy', B0453: 'Small Town',
  B0458: 'Small Town', B0460: 'Holiday'
};

function addShelfSuggestions() {
  backup_();
  const books = sheet_(SHEETS.books);
  let head = header_(books);
  if (head.indexOf('suggested_shelves') < 0) {
    books.getRange(1, head.length + 1).setValue('suggested_shelves');
    head = header_(books);
  }
  let n = 0;
  readTable_(SHEETS.books).forEach(function (b) {
    const s = SHELF_SUGGESTIONS[b.book_id];
    if (s && !b.shelves && !b.suggested_shelves) {
      updateRow_(SHEETS.books, 'book_id', b.book_id, { suggested_shelves: s });
      n++;
    }
  });
  SpreadsheetApp.flush();
  Logger.log('Suggestions written for ' + n + ' books.');
}

function backup_() {
  const ss = SpreadsheetApp.getActive();
  const stamp = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HHmm');
  [SHEETS.books, SHEETS.reads].forEach(function (name) {
    const copyName = name + ' backup ' + stamp;
    if (ss.getSheetByName(copyName)) return;
    sheet_(name).copyTo(ss).setName(copyName);
  });
}
