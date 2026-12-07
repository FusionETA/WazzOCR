// Unlock password-protected PDFs whose password follows a known pattern, so the
// AI can read them (Claude refuses an encrypted PDF: "The PDF specified is
// password protected").
//
// Unifi e-bills (Ayu Borneo, WZ-8HJSFJ, 2026-12-05): the first three letters
// of the registered name, lowercase, letters and digits only, then "@", then
// the last four digits of the billing account number — e.g. "ayu@9909". The
// registered name is one of the account's Xero organisations and the account
// number is in the email subject ("Account No: 7042409909"), so every
// combination is tried.
//
// Uses the qpdf binary (apt install qpdf). Without it, a locked PDF is simply
// reported as locked.

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function qpdf(args) {
  return new Promise((resolve) => {
    execFile('qpdf', args, { timeout: 30000 }, (err) => {
      resolve(err ? (typeof err.code === 'number' ? err.code : -1) : 0);
    });
  });
}

// First three letters (alnum only, lowercase) of a company name, or ''.
function prefixOf(name) {
  const p = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 3);
  return p.length === 3 ? p : '';
}

// Company names the email itself names, chiefly the greeting line the e-bill
// opens with — "Hi ASCENT BLOOM SDN. BHD." / "Hello <name>". This is the name
// the password is built from, and it is right even for a company that is not a
// connected Xero org.
function namesFromText(text) {
  const out = [];
  const re = /\b(?:hi|hello|dear)\b[\s:]+([^\n\r<,;]{2,80})/gi;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[1].trim());
  return out;
}

// "<abc>@<1234>" for every name prefix × every 6+ digit number in the texts.
// Prefixes come from the explicit names (connected Xero orgs) AND from any
// greeting in the texts, so a non-org company's own bill still unlocks.
function candidatePasswords(names, texts) {
  const prefixes = new Set();
  for (const n of names || []) { const p = prefixOf(n); if (p) prefixes.add(p); }
  const suffixes = new Set();
  for (const t of texts || []) {
    for (const n of namesFromText(t)) { const p = prefixOf(n); if (p) prefixes.add(p); }
    for (const d of String(t || '').match(/\d{6,}/g) || []) suffixes.add(d.slice(-4));
  }
  const out = [];
  for (const p of prefixes) for (const s of suffixes) out.push(`${p}@${s}`);
  return out;
}

// { locked: false } — not encrypted (or no qpdf), use as is.
// { locked: true, buffer } — unlocked copy.
// { locked: true, buffer: null } — encrypted and no candidate opened it.
async function unlockPdf(buffer, { names = [], texts = [] } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wazz-pdf-'));
  try {
    const src = path.join(dir, 'in.pdf');
    await fsp.writeFile(src, buffer);
    // 0 = a password is required; anything else = open as is (or qpdf missing).
    if (await qpdf(['--requires-password', src]) !== 0) return { locked: false };

    const out = path.join(dir, 'out.pdf');
    const pwFile = path.join(dir, 'pw');
    for (const pw of candidatePasswords(names, texts)) {
      await fsp.writeFile(pwFile, pw + '\n', { mode: 0o600 });
      // 0 = ok, 3 = ok with warnings.
      const code = await qpdf([`--password-file=${pwFile}`, '--decrypt', src, out]);
      if (code === 0 || code === 3) return { locked: true, buffer: await fsp.readFile(out) };
    }
    return { locked: true, buffer: null };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { unlockPdf, candidatePasswords, namesFromText };
