/**
 * WazzOCR — Gmail email channel
 * ---------------------------------------------------------------------------
 * Runs inside the account's own Gmail (e.g. ayuborneowazzocr@gmail.com) on a
 * time trigger. Every PDF *attachment* that arrives is sent to WazzOCR, which
 * reads it with the same AI as WhatsApp and creates the draft bill in Xero.
 *
 * PDF ONLY: pictures (JPG, PNG, … — including the logos and backgrounds of
 * e-bill emails, e.g. TNB's bg.png) and every other file type (ZIP, EXE,
 * Word, …) are never sent. What was ignored, and why, is reported with the
 * email so it shows in WazzOCR's Email tab. Results
 * show in WazzOCR → Email tab. Bills whose Xero organisation is unclear go to
 * Unmatched, and WazzOCR asks the WhatsApp number set in Settings → Email
 * channel to pick one.
 *
 * Same method as Signum Unidash's Gmail intake: this script only delivers files.
 * WazzOCR answers straight away and processes in the background, so a slow AI
 * read never hits Apps Script's time limit.
 *
 * DRIVE COPY: every bill file WazzOCR receives (email or WhatsApp, created,
 * duplicate, needing review or failed) is also saved to THIS Gmail's Drive
 * under WazzOCR Bills / <month> / <result>. WazzOCR keeps each file until this
 * script collects it, a few per run. Needs Drive permission: run `setup` once.
 *
 * NO PDF: an email that arrives with a file but nothing readable in it (e.g. a
 * TNB e-bill with only its bg.png) gets a row in the "WazzOCR - Emails without
 * PDF" Google Sheet (in DRIVE_ROOT) for follow-up. No Gmail label is added.
 * Needs Sheets permission: run `setup` again after updating this script.
 *
 * ANYONE can email the mailbox — there is no sender list. Emails with nothing
 * to send are still reported, so they show in the Email tab as "nothing to bill".
 *
 * GMAIL QUOTA: a free Gmail allows about 20,000 Gmail calls a day and this runs
 * 1,440 times a day, so each run only looks at mail that arrived since the
 * last good run (search "after:<time>") and skips any message already handled
 * (done_<id> in Script Properties) before touching its attachments. A quiet
 * minute costs one Gmail search.
 *
 * DEDUPE: every attachment WazzOCR accepted is recorded in Script Properties by
 * (message id + size + name) and never sent twice. A network or server error is
 * not recorded, so it is retried on the next run. WazzOCR ignores a repeat of
 * the same file too, so a retry can never create a second bill.
 *
 * ONE-TIME SETUP (signed in as the mailbox's Gmail account):
 *   1. script.google.com → New project → paste this whole file → Save.
 *      (Download it from WazzOCR → Settings → Email channel: the address and
 *      API key below are filled in for you.)
 *   2. Run `setup` once and allow the permissions.
 *   3. Run `seedProcessed` once if the mailbox already has old emails you do NOT
 *      want sent (marks them done). Skip it to send everything from the last
 *      SCAN_DAYS days.
 *   4. Run `installTrigger` once (checks the mailbox every minute).
 *   Use `run` to test by hand. Logs: Executions in the left menu.
 */

/**
 * Bumped whenever this file changes in a way that matters. Sent on every
 * heartbeat so WazzOCR's Settings card can say whether the pasted copy is
 * current. Keep identical to EXPECTED_SCRIPT_VERSION in lib/emailIntake.js.
 */
var SCRIPT_VERSION = '2026-12-17';

var CONFIG = {
  WAZZOCR_API_BASE: '__WAZZOCR_API_BASE__',   // e.g. https://wazzocr.fusioneta.com.my (no trailing slash)
  WAZZOCR_API_KEY:  '__WAZZOCR_API_KEY__',    // the account's API key

  // Leave '' to scan the whole inbox (right for a mailbox used only for bills).
  // Set a label name to only send emails a Gmail filter put under that label.
  SOURCE_LABEL:    '',
  PROCESSED_LABEL: 'wazzocr-processed',
  ERROR_LABEL:     'wazzocr-error',
  // An email that arrived with no PDF to read (e.g. a TNB e-bill sent with only
  // its bg.png): logged to a Google Sheet for follow-up. No Gmail label — see
  // the labelling note in the thread loop.
  NO_PDF_SHEET:    'WazzOCR - Emails without PDF',

  // The only files sent: extension -> content types Gmail may report for it.
  // Anything else (jpg, png, zip, exe, docx, …) is ignored.
  ALLOWED: {
    pdf:  ['application/pdf', 'application/octet-stream'],
  },
  // WazzOCR accepts requests up to 20 MB; base64 adds a third, so files above
  // this are reported as too large instead of being sent.
  MAX_BYTES: 14 * 1024 * 1024,
  MAX_THREADS_PER_RUN: 20,
  SCAN_DAYS: 3,               // only threads active in the last N days (Gmail quota saver)

  // Every bill file WazzOCR receives (email or WhatsApp, whatever the result)
  // is saved to this Gmail's Drive under DRIVE_ROOT / <month> / <result>.
  DRIVE_ROOT: 'WazzOCR Bills',
};

/**
 * Entry point for the time trigger. Times itself so WazzOCR can show how much of
 * Google's daily trigger allowance (90 min/day on a free Gmail) is being used:
 * each run reports the PREVIOUS run's duration on its heartbeat.
 */
function run() {
  var started = Date.now();
  try {
    run_();
  } finally {
    var props = PropertiesService.getScriptProperties();
    props.setProperty('lastRunMs', String(Date.now() - started));
    props.setProperty('lastRunAt', new Date(started).toISOString());
  }
}

function run_() {
  var props = PropertiesService.getScriptProperties();

  var hb = heartbeat_();                 // liveness, even on quiet minutes
  if (hb && hb.enabled === false) {      // turned off in WazzOCR Settings
    Logger.log('Email channel is switched off in WazzOCR — nothing sent.');
    return;
  }

  // Only mail since the last good run (2 minutes of overlap so nothing falls
  // between runs). Messages already handled are skipped below, so the overlap
  // costs nothing.
  var scanStart = Math.floor(Date.now() / 1000);
  var since = Number(props.getProperty('lastScanAt') || 0);
  var threads = GmailApp.search(searchQuery_(since), 0, CONFIG.MAX_THREADS_PER_RUN);
  if (threads.length) Logger.log('Scanning %s thread(s)', threads.length);

  var runFailed = false;
  var labels = null;                     // fetched only when a thread needs labelling
  threads.forEach(function (thread) {
    var anyFailed = false, anyNew = false, anySent = false;
    thread.getMessages().forEach(function (msg) {
      var doneKey = 'done_' + msg.getId();
      if (props.getProperty(doneKey)) return;          // handled on an earlier run
      anyNew = true;
      var msgFailed = false;
      var pick = pickAttachments_(msg);
      var sendable = pick.send;
      var ignoredNote = pick.ignored.length ? 'Ignored: ' + pick.ignored.join('; ') : '';

      if (!sendable.length) {
        var mkey = 'msg_' + msg.getId();
        if (!props.getProperty(mkey)) {
          var reason = ignoredNote ? 'Nothing to process. ' + ignoredNote + '.' : 'No attachment.';
          var r0 = post_('/api/email/intake', meta_(msg, { skipped: true, reason: reason }));
          if (r0.code === 200) {
            props.setProperty(mkey, String(Date.now()));
            // Once per email: a follow-up never stops intake if it fails.
            try { logNoPdf_(msg, reason); } catch (err) { Logger.log('No-PDF follow-up failed: %s', err); }
          } else msgFailed = true;
        }
      } else {
        var bodyText = plainBody_(msg);
        sendable.forEach(function (att) {
          var key = 'att_' + msg.getId() + '_' + att.getSize() + '_' + (att.getName() || '');
          if (props.getProperty(key)) return;
          try {
            var r = post_('/api/email/intake', meta_(msg, {
              fileName:   att.getName() || 'attachment',
              mimeType:   att.getContentType(),
              fileBase64: Utilities.base64Encode(att.getBytes()),
              ignored:    ignoredNote,
              bodyText:   bodyText,
            }));
            // 200/202 = WazzOCR has it (queued, already received, or refused with a reason).
            if (r.code === 200 || r.code === 202) { props.setProperty(key, String(Date.now())); anySent = true; }
            else { msgFailed = true; Logger.log('"%s" → HTTP %s %s', att.getName(), r.code, r.raw.slice(0, 200)); }
          } catch (err) {
            msgFailed = true;
            Logger.log('Send failed for "%s": %s', att.getName(), err);
          }
        });
      }
      if (msgFailed) anyFailed = true;
      else props.setProperty(doneKey, String(Date.now()));
    });

    // Labels only change when something new was handled in this thread, and
    // only when a file was actually taken from it. A thread WazzOCR looked at
    // and had nothing to bill is left exactly as it was found: labelling those
    // put WazzOCR's name on people's own mail, which is what it reads as to
    // whoever is looking at the mailbox. The Email tab still records it.
    if (!anyNew) return;
    if (!anyFailed && !anySent) return;
    if (!labels) labels = ensureLabels_();
    if (anyFailed) {
      runFailed = true;
      thread.addLabel(labels.errored);
    } else {
      thread.addLabel(labels.processed);
      if (thread.getLabels().some(function (l) { return l.getName() === CONFIG.ERROR_LABEL; })) thread.removeLabel(labels.errored);
    }
  });

  // Move the window on only after a clean run that saw everything; a failure
  // or a full page means the same window is searched again next time.
  if (!runFailed && threads.length < CONFIG.MAX_THREADS_PER_RUN) {
    props.setProperty('lastScanAt', String(scanStart - 120));
  }
  pruneRecords_(props);

  // Save waiting bill files to Drive. A Drive problem never stops intake.
  if (hb && hb.archiveWaiting > 0) {
    try { archiveToDrive_(); }
    catch (err) { Logger.log('Drive archive failed: %s', err); }
  }
}

/**
 * Collect up to 5 waiting bill files from WazzOCR and save each to
 * DRIVE_ROOT / 2026-11 / Created | Needs review | Duplicate | Failed.
 * WazzOCR deletes its copy once told the file is in Drive; anything not
 * confirmed is offered again next run.
 */
function archiveToDrive_() {
  var list = get_('/api/email/archive');
  if (list.code !== 200) { Logger.log('Archive list → HTTP %s', list.code); return; }
  var items = (JSON.parse(list.raw) || {}).items || [];
  items.forEach(function (it) {
    var file = get_('/api/email/archive/' + it.id + '/file');
    if (file.code !== 200) { Logger.log('Archive file %s → HTTP %s', it.id, file.code); return; }
    var folder = folderPath_([CONFIG.DRIVE_ROOT, it.month, it.folder]);
    var saved = folder.createFile(file.blob.setName(it.name).setContentType(it.mime));
    var done = post_('/api/email/archive/' + it.id + '/done', { driveFileId: saved.getId() });
    Logger.log('Saved to Drive: %s/%s/%s → HTTP %s', it.month, it.folder, it.name, done.code);
  });
}

/** GET with the API key. Returns { code, raw, blob }. */
function get_(path) {
  var res = UrlFetchApp.fetch(CONFIG.WAZZOCR_API_BASE + path, {
    method: 'get', muteHttpExceptions: true, headers: { 'X-Api-Key': CONFIG.WAZZOCR_API_KEY },
  });
  return { code: res.getResponseCode(), raw: res.getContentText(), blob: res.getBlob() };
}

/**
 * Find or create nested folders from My Drive. The root folder's id is kept so
 * renaming or moving it in Drive does not create a second one.
 */
function folderPath_(names) {
  var props = PropertiesService.getScriptProperties();
  var root = null;
  var rootId = props.getProperty('driveRootId');
  if (rootId) { try { root = DriveApp.getFolderById(rootId); if (root.isTrashed()) root = null; } catch (e) { root = null; } }
  if (!root) {
    var found = DriveApp.getRootFolder().getFoldersByName(names[0]);
    root = found.hasNext() ? found.next() : DriveApp.getRootFolder().createFolder(names[0]);
    props.setProperty('driveRootId', root.getId());
  }
  var folder = root;
  for (var i = 1; i < names.length; i++) {
    var sub = folder.getFoldersByName(names[i]);
    folder = sub.hasNext() ? sub.next() : folder.createFolder(names[i]);
  }
  return folder;
}

/**
 * Only threads that carry a file. An email with no attachment at all has no bill
 * in it — a notification, a reply, an internal note — and picking those up put
 * WazzOCR's labels on mail that had nothing to do with it.
 *
 * This does NOT lose the follow-up case the no-PDF sheet exists for: an e-bill
 * that arrives with only its logo attached still matches has:attachment, is
 * still read, and is still logged for someone to chase.
 *
 * A later reply in a processed thread is still picked up, because the
 * per-message records — not the label — decide what was already sent.
 */
function searchQuery_(since) {
  var scope = CONFIG.SOURCE_LABEL ? 'label:' + CONFIG.SOURCE_LABEL : 'in:inbox';
  return scope + ' has:attachment' + (since ? ' after:' + since : ' newer_than:' + CONFIG.SCAN_DAYS + 'd');
}

/**
 * Forget handled-message records older than 30 days, once a day, so Script
 * Properties (500 KB limit) never fill up. Uses no Gmail calls.
 */
function pruneRecords_(props) {
  var day = 24 * 60 * 60 * 1000;
  if (Date.now() - Number(props.getProperty('lastPruneAt') || 0) < day) return;
  var cutoff = Date.now() - 30 * day;
  var all = props.getProperties();
  Object.keys(all).forEach(function (k) {
    if (/^(done|att|msg)_/.test(k) && Number(all[k]) && Number(all[k]) < cutoff) props.deleteProperty(k);
  });
  props.setProperty('lastPruneAt', String(Date.now()));
}

/**
 * The attachments to send, and what was left out and why. A file is sent only
 * when its extension AND content type say PDF and it is not too large.
 * @return {{send: GmailAttachment[], ignored: string[]}}
 */
function pickAttachments_(msg) {
  var atts = msg.getAttachments({ includeInlineImages: false });
  var send = [], ignored = [];
  atts.forEach(function (a) {
    var name = a.getName() || '(unnamed file)';
    if (a.getSize() <= 0) return;
    if (!isPdf_(a)) { ignored.push(name + ' (only PDF is accepted)'); return; }
    if (a.getSize() > CONFIG.MAX_BYTES) { ignored.push(name + ' (over 14 MB)'); return; }
    send.push(a);
  });
  return { send: send, ignored: ignored };
}

/** True when both the extension and the content type say PDF. */
function isPdf_(att) {
  var name = (att.getName() || '').toLowerCase();
  var ext  = name.indexOf('.') >= 0 ? name.split('.').pop() : '';
  var type = String(att.getContentType() || '').toLowerCase().split(';')[0].trim();
  var ok = CONFIG.ALLOWED[ext];
  return Boolean(ok && ok.indexOf(type) >= 0);
}

function names_(atts) {
  return atts.map(function (a) { return a.getName() || '(unnamed file)'; }).join(', ');
}

/**
 * The start of the email's plain-text body. WazzOCR reads the greeting line
 * (e.g. "Hi ASCENT BLOOM SDN. BHD.") to work out the password of a
 * password-protected PDF — no AI, done on WazzOCR's server. Nothing else here
 * uses it, and a quiet run never fetches it.
 */
function plainBody_(msg) {
  try { return String(msg.getPlainBody() || '').slice(0, 2000); } catch (e) { return ''; }
}

/** The fields WazzOCR files every report under. */
function meta_(msg, extra) {
  var body = {
    gmailMessageId: msg.getId(),
    from:           msg.getFrom(),
    subject:        msg.getSubject(),
    receivedAt:     msg.getDate().toISOString(),
  };
  for (var k in extra) body[k] = extra[k];
  return body;
}

/** POST JSON to WazzOCR with the API key. Returns { code, json, raw }. */
function post_(path, body) {
  var res = UrlFetchApp.fetch(CONFIG.WAZZOCR_API_BASE + path, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: { 'X-Api-Key': CONFIG.WAZZOCR_API_KEY },
    payload: JSON.stringify(body),
  });
  var raw = res.getContentText();
  var json = {};
  try { json = JSON.parse(raw) || {}; } catch (e) { json = {}; }
  return { code: res.getResponseCode(), json: json, raw: raw };
}

/**
 * Tell WazzOCR the script ran, which version it is, and how long the previous
 * run took. Returns its reply, or null.
 */
function heartbeat_() {
  try {
    var props = PropertiesService.getScriptProperties();
    var r = post_('/api/email/heartbeat', {
      version:   SCRIPT_VERSION,
      lastRunMs: Number(props.getProperty('lastRunMs') || 0),
      lastRunAt: props.getProperty('lastRunAt') || '',
    });
    if (r.code !== 200) Logger.log('Heartbeat → HTTP %s %s', r.code, r.raw.slice(0, 200));
    return r.code === 200 ? r.json : null;
  } catch (e) {
    Logger.log('Heartbeat failed: %s', e);
    return null;
  }
}

/**
 * Run ONCE if the mailbox already holds emails you do not want sent: records
 * every current attachment and email as done WITHOUT sending. New emails after
 * this are processed normally.
 */
function seedProcessed() {
  var processed = ensureLabels_().processed;
  var props = PropertiesService.getScriptProperties();
  var now = String(Date.now());
  var n = 0;
  GmailApp.search(searchQuery_(0), 0, 200).forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      props.setProperty('done_' + msg.getId(), now);
      props.setProperty('msg_' + msg.getId(), now);
      msg.getAttachments({ includeInlineImages: false }).forEach(function (att) {
        props.setProperty('att_' + msg.getId() + '_' + att.getSize() + '_' + (att.getName() || ''), now);
        n++;
      });
    });
    thread.addLabel(processed);
  });
  props.setProperty('lastScanAt', String(Math.floor(Date.now() / 1000)));
  Logger.log('Marked %s existing attachment(s) as done. Send a NEW email to test.', n);
}

/** Forget what was sent, so the next run sends everything it sees again. */
function resetProcessed() {
  var props = PropertiesService.getScriptProperties();
  var n = 0;
  props.getKeys().forEach(function (k) {
    if (/^(att|msg|done)_/.test(k) || k === 'lastScanAt') { props.deleteProperty(k); n++; }
  });
  Logger.log('Cleared %s record(s). WazzOCR still ignores files it already received.', n);
}

/** Create the labels and grant permissions. Run once. */
function setup() {
  ensureLabels_();
  DriveApp.getRootFolder();              // asks for Drive permission (bill archive)
  Logger.log('No-PDF follow-up sheet: %s', noPdfSheet_().getParent().getUrl());   // asks for Sheets permission
  var hb = heartbeat_();
  Logger.log(hb ? 'Connected to WazzOCR. Now run installTrigger.'
                : 'Labels ready, but WazzOCR did not answer — check WAZZOCR_API_BASE and WAZZOCR_API_KEY.');
}

/** Make sure the labels exist; returns { processed, errored }. */
function ensureLabels_() {
  var out = {};
  [CONFIG.SOURCE_LABEL, CONFIG.PROCESSED_LABEL, CONFIG.ERROR_LABEL].forEach(function (n) {
    if (!n) return;
    var l = GmailApp.getUserLabelByName(n) || GmailApp.createLabel(n);
    if (n === CONFIG.PROCESSED_LABEL) out.processed = l;
    if (n === CONFIG.ERROR_LABEL) out.errored = l;
  });
  return out;
}

/**
 * An email with no PDF to read: add a row to the follow-up sheet, so someone can
 * get the bill another way (e.g. download it from myTNB) and record what they
 * did. The thread itself is left unlabelled — WazzOCR took nothing from it.
 */
function logNoPdf_(msg, reason) {
  var thread = msg.getThread();
  var account = (String(msg.getSubject() || '').match(/\d{6,}/) || [''])[0];
  var link = 'https://mail.google.com/mail/?authuser=' + encodeURIComponent(Session.getEffectiveUser().getEmail())
           + '#all/' + thread.getId();
  noPdfSheet_().appendRow([
    msg.getDate(), msg.getFrom(), msg.getSubject(), account, reason,
    '=HYPERLINK("' + link + '","Open email")', 'Open', '', '',
  ]);
}

/**
 * The follow-up sheet (first tab), created once in DRIVE_ROOT and found again by
 * the id kept in Script Properties. Status is a dropdown: Open / Done.
 */
function noPdfSheet_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('noPdfSheetId');
  if (id) {
    try { if (!DriveApp.getFileById(id).isTrashed()) return SpreadsheetApp.openById(id).getSheets()[0]; }
    catch (e) { /* deleted or no access: make a new one */ }
  }
  var ss = SpreadsheetApp.create(CONFIG.NO_PDF_SHEET);
  var sh = ss.getSheets()[0];
  sh.setName('Emails without PDF');
  sh.appendRow(['Received', 'From', 'Subject', 'Account no.', 'What arrived', 'Email', 'Status', 'Action taken', 'Updated by']);
  sh.setFrozenRows(1);
  sh.getRange(1, 1, 1, 9).setFontWeight('bold');
  sh.getRange('G2:G').setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(['Open', 'Done'], true).build());
  props.setProperty('noPdfSheetId', ss.getId());
  try { DriveApp.getFileById(ss.getId()).moveTo(folderPath_([CONFIG.DRIVE_ROOT])); }
  catch (e) { Logger.log('Sheet left in My Drive: %s', e); }
  return sh;
}

/** Check the mailbox every minute (the fastest Apps Script allows). Run once. */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'run') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('run').timeBased().everyMinutes(1).create();
  Logger.log('Trigger installed: run() every minute.');
}
