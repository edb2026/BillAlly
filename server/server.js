// BillAlly public server. No dependencies: needs Node.js 20 or newer.
// Nothing a visitor sends is saved: the bill, the letters and the answers
// live only in memory for the length of one request.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.MODEL || 'claude-sonnet-5-5';
const LOOKUP_MODEL = process.env.LOOKUP_MODEL || MODEL;
const PER_IP_PER_DAY = +(process.env.PER_IP_PER_DAY || 5);
const GLOBAL_PER_DAY = +(process.env.GLOBAL_PER_DAY || 500);
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || '';
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || '';
const MAX_BODY = 15 * 1024 * 1024; // 15 MB: up to 6 compressed photos
const MAX_IMAGES = 6;

if (!API_KEY) {
  console.error('Set ANTHROPIC_API_KEY before starting.');
  process.exit(1);
}

// ---------- rate limits (in memory, reset daily) ----------
let day = new Date().toDateString();
let perIp = new Map();
let total = 0;
function allow(ip) {
  const today = new Date().toDateString();
  if (today !== day) { day = today; perIp = new Map(); total = 0; }
  const n = perIp.get(ip) || 0;
  if (n >= PER_IP_PER_DAY) return 'You have used today\'s free reviews. Please come back tomorrow.';
  if (total >= GLOBAL_PER_DAY) return 'BillAlly is very busy today. Please try again tomorrow.';
  perIp.set(ip, n + 1); total++;
  return null;
}
function clientIp(req) {
  const f = req.headers['x-forwarded-for'];
  return (f ? f.split(',')[0] : req.socket.remoteAddress || '').trim();
}

// ---------- helpers ----------
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Upload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Bad request'), { status: 400 })); } });
    req.on('error', reject);
  });
}
function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const str = (v, max = 2000) => String(v ?? '').slice(0, max);
function parseJsonText(t) {
  const m = t.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : t);
}

async function verifyTurnstile(token, ip) {
  if (!TURNSTILE_SECRET) return true;
  if (!token) return false;
  const body = new URLSearchParams({ secret: TURNSTILE_SECRET, response: token, remoteip: ip });
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
  const j = await r.json().catch(() => ({}));
  return !!j.success;
}

async function claude({ model, content, tools, maxTokens = 8000 }) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'user', content }], ...(tools ? { tools } : {}) }),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    console.error('Anthropic API error', r.status, detail.slice(0, 300));
    throw Object.assign(new Error('AI service error'), { status: 502 });
  }
  const j = await r.json();
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  const sources = [];
  for (const b of j.content || []) for (const c of b.citations || []) if (c.url && !sources.some(s => s.url === c.url)) sources.push({ title: c.title || c.url, url: c.url });
  return { text, sources };
}

// ---------- prompts (kept on the server so the key can't be used for anything else) ----------
const LANGS = ['English', 'Español', 'Русский', '中文', 'Tiếng Việt'];

function analysisPrompt(c, lang) {
  return `You are BillAlly, an expert US patient advocate and medical billing specialist. Review this patient's case and any attached images. Images may include the hospital bill, an itemized statement, an Explanation of Benefits, an insurance denial letter or a collections notice: identify each one, read its key facts (amounts, dates, denial reason, codes, deadlines, return addresses, email addresses) and use them.

Do all of this:
1. Look for billing problems: duplicate charges, upcoding, unbundling, charges for care not received, observation vs inpatient status issues, wrong insurance processing, missing insurance payments, No Surprises Act violations, balance billing, charges sent to collections before a financial assistance notice (IRS 501(r) requires nonprofit hospitals to wait 120 days and notify about the FAP before extraordinary collection actions). Only report problems supported by the bill or story; say what to verify if unsure.
2. Estimate eligibility for the hospital's financial assistance / charity care program. Compute household income as a percent of the current Federal Poverty Level for this household size. Typical policies: full write-off up to 200-250% FPL, discounts up to 300-400% FPL. Note state laws (e.g. California AB 1020 / Hospital Fair Pricing Act covers up to 400% FPL; NY, WA, IL, MD, etc. have their own rules).
3. If insurance denied the claim, explain the internal appeal and external review route and deadlines.
4. Give a clear step-by-step action plan in order.
5. Draft ready-to-send emails: (a) request for financial assistance / charity care and a hold on collections, (b) request for an itemized bill with CPT/HCPCS codes, (c) insurance appeal if a denial is involved, (d) dispute if billing errors were found. Every letter is sent by EMAIL only, never by mail or fax. For each, "to" names the department and "email" is the exact address if it appears in the images or story, otherwise empty. Write each as an email body and tell the patient to attach photos of the bill and letters. Use [BRACKETED BLANKS] for name, address, account number, member ID, dates of birth. Emails are always in English (US hospitals need English). Be firm, polite and cite the relevant law.
6. A short phone script for calling the hospital financial assistance / patient financial services office, including asking for the email address to send documents to.

Write every explanation field in ${lang}. Emails stay in English.

Return ONLY JSON in this exact shape:
{"headline":"one-sentence verdict","summary":"2-3 sentences","potential_savings":"e.g. Up to $14,820 (100%) if approved","fpl_percent":"e.g. about 196% of FPL","eligibility":{"level":"likely full|likely partial|possible|unlikely","reason":"..."},"issues":[{"title":"...","detail":"...","severity":"high|medium|low","action":"..."}],"plan":[{"step":"...","detail":"...","when":"..."}],"deadlines":["..."],"letters":[{"title":"...","to":"department","email":"address or empty","subject":"...","body":"..."}],"phone_script":"..."}

Patient case:
Hospital: ${c.hosp} (${c.city})
Date of service: ${c.dos}
Care received: ${c.svc}
Insurance situation: ${c.ins}
Insurer: ${c.insname || 'none'}
Amount hospital is asking: $${c.billed}
Amount already paid: $${c.paid}
Household size: ${c.hh}
Household annual income: $${c.inc}
Patient's story: ${c.story}`;
}

function lookupPrompt(hosp, city, lang) {
  return `Find the official financial assistance (charity care) program for this US hospital: "${hosp}" in ${city}. Search the hospital's own website and its financial assistance policy (FAP).

Return ONLY JSON:
{"hospital":"official name","nonprofit":"yes|no|unknown","program_name":"...","policy_summary":"income thresholds and discounts in 1-3 sentences, written in ${lang}","application_url":"https://... or empty","policy_url":"https://... or empty","phone":"financial assistance or patient financial services phone, or empty","email":"email address of financial assistance / patient financial services / billing office. This is the most important field: search hard for it","billing_email":"billing or customer service email if different, or empty","notes":"anything useful, in ${lang}"}
Only give contacts you actually found. Leave a field empty rather than guess.`;
}

// ---------- routes ----------
async function handleAnalyze(req, res) {
  const ip = clientIp(req);
  const body = await readJson(req);
  if (!(await verifyTurnstile(body.turnstile, ip))) return send(res, 403, { error: 'Please complete the check that you are not a robot.' });
  const f = body.case || {};
  const c = Object.fromEntries(['hosp', 'city', 'dos', 'svc', 'ins', 'insname', 'billed', 'paid', 'hh', 'inc'].map(k => [k, str(f[k], 200)]));
  c.story = str(f.story, 4000);
  if (!c.hosp || !c.city) return send(res, 400, { error: 'Please enter the hospital name and city.' });
  const limited = allow(ip);
  if (limited) return send(res, 429, { error: limited });
  const lang = LANGS.includes(body.lang) ? body.lang : 'English';

  const images = (Array.isArray(body.images) ? body.images : []).slice(0, MAX_IMAGES)
    .map(d => /^data:(image\/(jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(d)))
    .filter(Boolean)
    .map(m => ({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[3] } }));

  const analysis = claude({ model: MODEL, maxTokens: 12000, content: [...images, { type: 'text', text: analysisPrompt(c, lang) }] });
  // The lookup only sends the hospital name and city: no personal data goes to web search.
  const lookup = claude({
    model: LOOKUP_MODEL, maxTokens: 3000,
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
    content: [{ type: 'text', text: lookupPrompt(c.hosp, c.city, lang) }],
  }).catch(e => { console.error('lookup failed', e.message); return null; });

  const [a, l] = await Promise.all([analysis, lookup]);
  let result, contacts = null;
  try { result = parseJsonText(a.text); } catch { return send(res, 502, { error: 'The AI answer could not be read. Please try again.' }); }
  if (l) { try { contacts = parseJsonText(l.text); contacts.sources = l.sources.slice(0, 6); } catch { contacts = null; } }
  send(res, 200, { result, contacts });
}

const INDEX = path.join(__dirname, 'public', 'index.html');
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/analyze') return await handleAnalyze(req, res);
    if (req.method === 'GET' && url.pathname === '/api/config') return send(res, 200, { turnstileSiteKey: TURNSTILE_SITE_KEY });
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
      });
      return fs.createReadStream(INDEX).pipe(res);
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong. Please try again.' });
  }
});
server.requestTimeout = 180000;
server.listen(PORT, () => console.log(`BillAlly running on http://localhost:${PORT}`));
