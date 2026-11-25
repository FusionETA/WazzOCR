// Tests for choosing the Xero organisation from the name on a bill.
// No network, no DB — the org list below mirrors the Ayu Borneo group.
// Run: node scripts/test-org-matching.js
const assert = require('assert');
const { matchTenantByName, scoreMatch, isUtilitySupplier, careOfParty, isCareOfPayer, crossCheckVerbatim, billedToName } = require('../server');

const ORGS = [
  'Ayu Borneo Sdn Bhd', 'Ayu Borneo Nova Sdn Bhd', 'Ayu Borneo (KK) Sdn Bhd',
  'Ayu Borneo (KJ) Sdn Bhd', 'Ayu Borneo (KJ TTDI) Sdn. Bhd.', 'Ayu Borneo (SP) Sdn Bhd',
  'Ayu Borneo (Management) Sdn Bhd', 'Ayu Borneo (Sabah) Sdn Bhd', 'Ayu Borneo (Bangi) Sdn Bhd',
  'Ayu Borneo (Setapak) Sdn Bhd',
  'EMJ Renovation Sdn Bhd', 'EM J Design & Build Sdn Bhd', 'Universe Wellness (HQ) Sdn Bhd'
].map((tenantName) => ({ tenantName, tenantId: tenantName }));

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`  FAIL ${name}\n       ${err.message}`); process.exitCode = 1; }
}
const match = (s) => { const m = matchTenantByName(s, ORGS); return m ? m.tenantName : null; };

console.log('branch codes');

// The bug this suite exists for: (MK) is not a connected org, but
// "Ayu Borneo Nova" is "Ayu Borneo" plus a word, so prefix matching scored it
// 95 and every unconnected branch was filed into Nova.
test('a branch that is not connected goes to a human, not to Nova', () => {
  for (const s of ['AYU BORNEO (MK) SDN BHD', 'Ayu Borneo (XYZ) Sdn Bhd', 'Ayu Borneo (VC99) Sdn Bhd'])
    assert.strictEqual(match(s), null, `${s} should not match anything`);
});

test('a branch bill never falls back to the plain parent company', () => {
  assert.strictEqual(scoreMatch('Ayu Borneo (MK) Sdn Bhd', 'Ayu Borneo Sdn Bhd').reason, 'branch-missing');
  assert.ok(scoreMatch('Ayu Borneo (MK) Sdn Bhd', 'Ayu Borneo Sdn Bhd').score < 70);
});

test('a connected branch still matches itself', () => {
  for (const o of ORGS) assert.strictEqual(match(o.tenantName), o.tenantName);
});

test('branch codes are not interchangeable', () => {
  assert.strictEqual(match('Ayu Borneo (KJ) Sdn Bhd'), 'Ayu Borneo (KJ) Sdn Bhd');
  assert.strictEqual(match('Ayu Borneo (KJ TTDI) Sdn Bhd'), 'Ayu Borneo (KJ TTDI) Sdn. Bhd.');
});

// Suppliers write the branch however they like; all three forms are one company.
test('a branch spelled out, abbreviated or bracketed all reach the same org', () => {
  assert.strictEqual(match('Ayu Borneo Sri Petaling Sdn Bhd'), 'Ayu Borneo (SP) Sdn Bhd');
  assert.strictEqual(match('Ayu Borneo SP'), 'Ayu Borneo (SP) Sdn Bhd');
  assert.strictEqual(match('AYU BORNEO (SP) SDN.BHD'), 'Ayu Borneo (SP) Sdn Bhd');
  assert.strictEqual(match('Ayu Borneo KK Sdn Bhd'), 'Ayu Borneo (KK) Sdn Bhd');
  assert.strictEqual(match('AYU BORNEO MANAGEMENT SDN BHD'), 'Ayu Borneo (Management) Sdn Bhd');
});

test('a plain name matches the plain entity, not a branch', () => {
  assert.strictEqual(match('AYU BORNEO SDN.BHD'), 'Ayu Borneo Sdn Bhd');
});

test('a dead former name is not matched to the live lookalike', () => {
  // "Universe Wellness (HQ)" is a different, active company; the plain former
  // name belongs to Ayu Borneo Sdn Bhd and only the AI knows that mapping.
  assert.strictEqual(match('Universe Wellness Sdn Bhd'), null);
});

console.log('\nprefix collisions and typos');

test('EMJ Renovation and EM J Design & Build stay apart', () => {
  assert.strictEqual(match('EMJ Renovation Sdn Bhd'), 'EMJ Renovation Sdn Bhd');
  assert.strictEqual(match('EM J Design & Build Sdn Bhd'), 'EM J Design & Build Sdn Bhd');
});

test("the supplier's typo still resolves", () => {
  assert.strictEqual(match('EMJ Renovaton Sdn Bhd'), 'EMJ Renovation Sdn Bhd');
});

test('each half of a c/o bill matches its own company', () => {
  assert.strictEqual(match('Ayu Borneo ( KJ TTDI ) Sdn Bhd'), 'Ayu Borneo (KJ TTDI) Sdn. Bhd.');
  assert.strictEqual(match('EMJ Renovaton Sdn Bhd'), 'EMJ Renovation Sdn Bhd');
});

console.log('\nutility suppliers');

// These four bill by premises. Name matching runs for them like any other
// supplier — a utility bill addressed to a connected company files to it.
// isUtilitySupplier decides one narrower thing: the printed BILL TO text may
// not move the bill to a DIFFERENT company, because on these bills that text
// is usually the landlord's and the account-number table outranks it. It may
// still correct the branch within the same company (see crossCheckVerbatim).
test('the four premises-billed utilities are recognised', () => {
  for (const s of ['Tenaga Nasional Berhad', 'TENAGA NASIONAL BERHAD - WM 1-1',
                   'Pengurusan Air Selangor Sdn. Bhd.', 'Air Selangor',
                   'RANHILL SAJ SDN. BHD.', 'INDAH WATER KONSORTIUM SDN BHD'])
    assert.strictEqual(isUtilitySupplier(s), true, s);
});

test('ordinary suppliers are not treated as utilities', () => {
  for (const s of ['J & L ELECTRICAL ENTERPRISE', 'CUZCO WATER SDN. BHD.',
                   'FEEL COOL AIR-CONDITIONING & ELECTRICAL', 'EPITRONIC SDN BHD',
                   'GENTING UTILITIES & SERVICES SDN. BHD', ''])
    assert.strictEqual(isUtilitySupplier(s), false, s);
});

console.log('\nc/o bills (site + payer)');

// A c/o bill is split into a site copy and a payer copy that share the same
// verbatim text. The verbatim cross-check used to pull the payer copy back onto
// the site company, so the EMJ bill was dropped as a duplicate (inv 207058).
const CO_TEXTS = [
  'Ayu Borneo (KK) Sdn Bhd C/O EMJ Renovation Sdn Bhd',
  'Ayu Borneo (KW) SDN BHD C/O\nEMJ Renovation SDN BHD',
  'AYU BORNEO (KD) SDN. BHD. c\\o EMJ Renovaton Sdn Bhd',
  'Ayu Borneo (KK) Sdn Bhd care of EMJ Renovation Sdn Bhd'
];
test('the company after c/o is extracted', () => {
  assert.strictEqual(careOfParty('Ayu Borneo (KK) Sdn Bhd C/O EMJ Renovation Sdn Bhd'), 'EMJ Renovation Sdn Bhd');
  assert.strictEqual(careOfParty('Ayu Borneo (KW) SDN BHD C/O\nEMJ Renovation SDN BHD'), 'EMJ Renovation SDN BHD');
  assert.strictEqual(careOfParty('Ayu Borneo (KK) Sdn Bhd'), '');
  assert.strictEqual(careOfParty(''), '');
});
test('the payer copy of a c/o bill is kept on EMJ', () => {
  for (const s of CO_TEXTS)
    assert.strictEqual(isCareOfPayer(s, 'EMJ Renovation Sdn Bhd'), true, s);
});
test('the site copy is not treated as the payer', () => {
  for (const s of CO_TEXTS) {
    assert.strictEqual(isCareOfPayer(s, 'Ayu Borneo (KK) Sdn Bhd'), false, s);
    assert.strictEqual(isCareOfPayer(s, 'Ayu Borneo Sdn Bhd'), false, s);
  }
});
test('EM J Design & Build is not mistaken for the EMJ Renovation payer', () => {
  for (const s of CO_TEXTS)
    assert.strictEqual(isCareOfPayer(s, 'EM J Design & Build Sdn Bhd'), false, s);
});
test('no c/o means no payer exemption', () => {
  assert.strictEqual(isCareOfPayer('EMJ Renovation Sdn Bhd', 'EMJ Renovation Sdn Bhd'), false);
});

console.log('\nthe printed name vs the org the AI chose');

const org = (name) => ORGS.find((o) => o.tenantName === name) || null;
const cross = (verbatim, supplier, chosen) => {
  const r = crossCheckVerbatim({ verbatim, supplier, matchedTenant: org(chosen), connections: ORGS });
  return r.tenant ? r.tenant.tenantName : null;
};

// Printed "AYU BORNEO SDN. BHD." at an address in a district called Setapak.
// The account number was not in the utilities table, so the printed name
// decides — the AI took the branch from the address instead, and the bill was
// created in the wrong company.
test('a branch the printed name does not name is dropped, even on a utility bill', () => {
  assert.strictEqual(
    cross('AYU BORNEO SDN. BHD.', 'Tenaga Nasional Berhad', 'Ayu Borneo (Setapak) Sdn Bhd'),
    'Ayu Borneo Sdn Bhd');
});

test('the same correction applies to an ordinary supplier', () => {
  assert.strictEqual(
    cross('AYU BORNEO SDN. BHD.', 'EPITRONIC SDN BHD', 'Ayu Borneo (Setapak) Sdn Bhd'),
    'Ayu Borneo Sdn Bhd');
});

// The reason the cross-check is held back on these four: the printed name is
// usually the landlord's, and where it names one of ours the account-number
// table outranks it. It may move the bill between branches, never between
// companies.
test('on a utility bill the printed name cannot move the bill to another company', () => {
  assert.strictEqual(
    cross('EMJ Renovation Sdn Bhd', 'Pengurusan Air Selangor Sdn. Bhd.', 'Ayu Borneo (KJ) Sdn Bhd'),
    'Ayu Borneo (KJ) Sdn Bhd');
});

test('a utility bill with no org chosen is not rescued by the printed name', () => {
  const r = crossCheckVerbatim({
    verbatim: 'Ayu Borneo (KK) Sdn Bhd', supplier: 'INDAH WATER KONSORTIUM SDN BHD',
    matchedTenant: null, connections: ORGS
  });
  assert.strictEqual(r.tenant, null);
  assert.match(r.reason, /bills by premises/);
});

test('an ordinary bill with no org chosen still takes the printed name', () => {
  assert.strictEqual(
    cross('EMJ Renovation Sdn Bhd', 'J & L ELECTRICAL ENTERPRISE', null),
    'EMJ Renovation Sdn Bhd');
});

test('a branch the printed name does name is kept', () => {
  assert.strictEqual(
    cross('AYU BORNEO (KJ TTDI) SDN BHD', 'Tenaga Nasional Berhad', 'Ayu Borneo (KJ TTDI) Sdn. Bhd.'),
    'Ayu Borneo (KJ TTDI) Sdn. Bhd.');
});

test('the payer copy of a c/o bill is still kept on EMJ', () => {
  assert.strictEqual(
    cross('Ayu Borneo (KK) Sdn Bhd C/O EMJ Renovation Sdn Bhd', 'KUAN HOI TRADING SDN. BHD.', 'EMJ Renovation Sdn Bhd'),
    'EMJ Renovation Sdn Bhd');
});

test('a prefix confusion is still corrected', () => {
  assert.strictEqual(
    cross('EMJ Renovation Sdn Bhd', 'FLOORLAB SYSTEM SDN BHD', 'EM J Design & Build Sdn Bhd'),
    'EMJ Renovation Sdn Bhd');
});

// A BILL TO block in the shape the AI returns it: the company name, then the
// premises address underneath. Scored whole it matches nothing (the address
// drowns the name), which is why the cross-check used to stay silent while the
// branch the AI read off the address went through unopposed.
const TNB_BLOCK = 'AYU BORNEO SDN. BHD.\nNO. 1,\nJALAN SETAPAK\n53300 KUALA LUMPUR';

test('the address under the name is not part of the name', () => {
  assert.strictEqual(billedToName(TNB_BLOCK), 'AYU BORNEO SDN. BHD.');
  assert.strictEqual(billedToName('EMJ Renovation Sdn Bhd, No 12, Jalan Besar, 50100 Kuala Lumpur'), 'EMJ Renovation Sdn Bhd');
  assert.strictEqual(billedToName(''), '');
});

test('a c/o line survives the address trim', () => {
  assert.strictEqual(
    billedToName('Ayu Borneo (KW) SDN BHD C/O\nEMJ Renovation SDN BHD'),
    'Ayu Borneo (KW) SDN BHD C/O EMJ Renovation SDN BHD');
});

test('a block that is nothing but address is left alone, not emptied', () => {
  const onlyAddress = 'No 5, Jalan Teratai\n53300 Kuala Lumpur';
  assert.strictEqual(billedToName(onlyAddress), onlyAddress);
});

test('a name-plus-address block files to the company the bill names', () => {
  assert.strictEqual(
    cross(TNB_BLOCK, 'Tenaga Nasional Berhad', 'Ayu Borneo (Setapak) Sdn Bhd'),
    'Ayu Borneo Sdn Bhd');
});

test('nothing moves when there is no printed text', () => {
  assert.strictEqual(cross('', 'Tenaga Nasional Berhad', 'Ayu Borneo (KK) Sdn Bhd'), 'Ayu Borneo (KK) Sdn Bhd');
});

console.log(`\n${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
process.exit(process.exitCode || 0);
