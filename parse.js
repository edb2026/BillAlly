// Reads the text of a US hospital bill (from OCR) and pulls out the fields of the BillAlly form.
// Works in the browser (window.parseBill) and in Node (module.exports) so it can be tested.
(function (root) {
  const MONEY = /\$?\s?(\d{1,3}(?:[,\s]\d{3})+|\d+)(?:\.(\d{2}))?/g;

  function money(str) {
    const out = [];
    for (const m of str.matchAll(MONEY)) {
      const raw = m[0];
      if (!raw.includes('$') && !m[2] && !/,/.test(raw)) continue; // skip bare numbers like codes
      const n = parseFloat(m[1].replace(/[,\s]/g, '') + (m[2] ? '.' + m[2] : ''));
      if (n > 0 && n < 10000000) out.push(n);
    }
    return out;
  }
  const fmt = n => n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });

  // Find a money amount on the line with the label, or on the next two lines.
  function amountAfter(lines, re) {
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      const tail = lines[i].split(re).pop();
      for (const s of [tail, lines[i + 1] || '', lines[i + 2] || '']) {
        const v = money(s);
        if (v.length) return v[v.length - 1];
      }
    }
    return null;
  }

  const INSURERS = ['Blue Shield of California', 'Blue Cross Blue Shield', 'Anthem Blue Cross', 'Blue Shield', 'Blue Cross', 'BCBS', 'Anthem', 'Aetna', 'Cigna', 'UnitedHealthcare', 'United Healthcare', 'Kaiser Permanente', 'Humana', 'Medicare', 'Medi-Cal', 'Medicaid', 'Molina', 'Health Net', 'Ambetter', 'Oscar Health', 'WellCare', 'Tricare', 'Highmark', 'Florida Blue', 'Premera', 'Regence', 'CareFirst', 'Empire', 'Centene', 'Covered California', 'L.A. Care', 'IEHP', 'CalOptima', 'Fidelis', 'Healthfirst', 'EmblemHealth', 'Oxford'];
  const SERVICES = [
    [/emergency|\bER\b|\bED\b/i, 'ER visit'], [/\bCT\b|cat scan|computed tomography/i, 'CT scan'], [/\bMRI\b/i, 'MRI'],
    [/x-?ray|radiology/i, 'X-ray'], [/ultrasound/i, 'ultrasound'], [/observation/i, 'observation stay'],
    [/room (and|&) board|inpatient|semi-?private/i, 'inpatient stay'], [/surgery|operating room|\bOR\b/i, 'surgery'],
    [/anesthesia/i, 'anesthesia'], [/ambulance/i, 'ambulance'], [/laborator|\blab\b/i, 'lab tests'],
    [/pharmacy|drugs?\b/i, 'medications'], [/\blabor\b|obstetric|\bL&D\b/i, 'labor and delivery'], [/ICU|intensive care/i, 'ICU'],
  ];
  const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ');

  function parseBill(text) {
    const lines = text.split(/\r?\n/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const r = {};

    // Hospital: first line in the top part that looks like a facility name.
    const fac = /hospital|medical cent|health ?(care|system|center)|clinic|memorial|regional|infirmary|children'?s|university|kaiser|providence|baptist|methodist|presbyterian|mercy|st\.? [a-z]+/i;
    const head = lines.slice(0, 25);
    const h = head.find(l => fac.test(l) && !/insurance|payment|patient name|guarantor|pay online|www\.|@/i.test(l) && l.length < 70);
    if (h) r.hosp = h.replace(/[|*_#]+/g, '').replace(/\s{2,}/g, ' ').trim();

    // City, ST 12345 — first one found (usually the hospital's own address at the top).
    for (const l of lines) {
      const m = l.match(/([A-Z][A-Za-z .'-]{1,30}),?\s+([A-Z]{2})\s+\d{5}(-\d{4})?/);
      if (m && STATES.includes(m[2])) { r.city = `${m[1].trim().replace(/^.*\d\s+/, '')}, ${m[2]}`; break; }
    }

    // Date of service.
    const D = /(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2},? \d{4})/i;
    for (let i = 0; i < lines.length; i++) {
      if (/(date|dates)\s*of\s*service|service\s*date|\bDOS\b|admi(t|ssion)\s*date|visit\s*date/i.test(lines[i])) {
        const m = (lines[i] + ' ' + (lines[i + 1] || '')).match(new RegExp(D.source + '(\\s*(-|to|thru|through)\\s*' + D.source + ')?', 'i'));
        if (m) { r.dos = m[0]; break; }
      }
    }

    // Amount they want now, and what was already paid.
    const due = amountAfter(lines, /(amount|balance|total)\s*(now\s*)?due|please\s*pay|pay\s*this\s*amount|you\s*owe|amount\s*you\s*owe|patient\s*(balance|responsibility|portion)|balance\s*forward|current\s*balance|account\s*balance/i);
    const total = amountAfter(lines, /total\s*(charges|billed|amount)|gross\s*charges/i);
    if (due != null) r.billed = fmt(due); else if (total != null) r.billed = fmt(total);
    const paid = amountAfter(lines, /patient\s*payments?|payments?\s*received|you\s*paid|patient\s*paid|payment\s*-?\s*thank\s*you|your\s*payments?/i);
    if (paid != null) r.paid = fmt(paid);

    // Insurer.
    const low = text.toLowerCase();
    const ins = INSURERS.find(n => low.includes(n.toLowerCase()));
    if (ins) r.insname = ins;

    // Insurance situation, chosen from what the bill says.
    if (/denied|denial|not\s*covered|not\s*medically\s*necessary|claim\s*rejected/i.test(text)) r.ins = 1;
    else if (/out[- ]of[- ]network|non[- ]?participating/i.test(text)) r.ins = 5;
    else if (/self[- ]?pay|uninsured|no\s*insurance/i.test(text)) r.ins = 2;
    else if (ins) r.ins = 3;

    // Care received.
    const svc = [];
    for (const [re, name] of SERVICES) if (re.test(text) && !svc.includes(name)) svc.push(name);
    if (svc.length) r.svc = svc.slice(0, 5).join(', ');

    // Collections and denial wording worth adding to the story.
    const notes = [];
    if (/collection/i.test(text)) notes.push('The bill mentions collections.');
    if (/final\s*notice|past\s*due|overdue/i.test(text)) notes.push('It says past due / final notice.');
    const reason = lines.find(l => /reason|denied because|not medically necessary/i.test(l) && l.length < 160);
    if (reason) notes.push('From the bill: "' + reason + '"');
    if (notes.length) r.story = notes.join(' ');

    return r;
  }

  // Remove numbers people shouldn't send around: SSNs, account/member numbers, phone-free long digit runs.
  function redact(text) {
    return text
      .replace(/((patient|guarantor|responsible\s*party|bill\s*to)\s*(name)?\s*:)[^\n]*?(?=\s{2,}|\s+(account|acct|mrn|dob|date)\b|$)/gim, '$1 [NAME]')
      .replace(/\b(DOB|date\s*of\s*birth|birth\s*date)\s*:?\s*\S+/gi, '$1: [DOB]')
      .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN]')
      .replace(/\b(?=[A-Z0-9-]*\d{5})[A-Z0-9][A-Z0-9-]{6,}\b/g, m => (/^\d{5}(-\d{4})?$/.test(m) ? m : '[#]'))
      .slice(0, 5000);
  }

  const api = { parseBill, redact };
  if (typeof module !== 'undefined') module.exports = api; else Object.assign(root, api);
})(this);
