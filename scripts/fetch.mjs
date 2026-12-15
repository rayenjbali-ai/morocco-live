// Pulls AIESEC in Morocco sign-ups (SUs) and approvals (APDs) from the GIS API
// and writes ONLY daily counts to site/data.json. No personal data is written.
// Needs the EXPA access token in the EXPA_TOKEN environment variable (GitHub secret).

import { writeFile, mkdir } from 'node:fs/promises';

const TOKEN = process.env.EXPA_TOKEN;
if (!TOKEN) { console.error('Missing EXPA_TOKEN secret'); process.exit(1); }

const API = 'https://gis-api.aiesec.org/graphql';
const MC = Number(process.env.MC_ID || 1552);          // AIESEC in Morocco
const START = process.env.START_DATE || '2026-08-01';

async function gq(query, variables) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    if (r.status === 401) throw new Error('Token rejected (401): create a new access token and update the EXPA_TOKEN secret');
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.data) return j;
    console.warn(`Attempt ${attempt} failed: HTTP ${r.status} ${JSON.stringify(j.errors || '').slice(0, 200)}`);
    await new Promise((res) => setTimeout(res, 2000 * attempt));
  }
  throw new Error('GIS API kept failing');
}

async function pull(query, root, filters) {
  let page = 1, pages = 1;
  const out = [];
  do {
    const j = await gq(query, { p: page, f: filters });
    const d = j.data[root];
    pages = d.paging.total_pages;
    out.push(...d.data);
    page++;
  } while (page <= pages);
  return out;
}

const SQ = `query($p:Int,$f:PeopleFilter){ allPeople(per_page:500,page:$p,filters:$f){ paging{ total_pages } data { created_at } } }`;
const AQ = `query($p:Int,$f:ApplicationFilter){ allOpportunityApplication(per_page:200,page:$p,filters:$f){ paging{ total_pages } data { date_approved opportunity { programme { short_name_display } } } } }`;

const day = (s) => new Date(s).toISOString().slice(0, 10);

const [su, og, ig] = await Promise.all([
  pull(SQ, 'allPeople', { home_committee: MC, registered: { from: START } }),
  pull(AQ, 'allOpportunityApplication', { person_home_mc: MC, date_approved: { from: START } }),
  pull(AQ, 'allOpportunityApplication', { opportunity_home_mc: MC, date_approved: { from: START } }),
]);

const days = [];
for (let d = new Date(START + 'T00:00:00Z'); d <= new Date(); d = new Date(d.getTime() + 864e5)) days.push(d.toISOString().slice(0, 10));
const m = Object.fromEntries(days.map((d) => [d, { d, su: 0, og: 0, ig: 0, gv: 0, gta: 0, gte: 0 }]));

for (const p of su) { const k = day(p.created_at); if (m[k]) m[k].su++; }
for (const a of og) {
  if (!a.date_approved) continue;
  const k = day(a.date_approved); if (!m[k]) continue;
  m[k].og++;
  const prog = (a.opportunity?.programme?.short_name_display || '').toLowerCase();
  if (prog.includes('gv')) m[k].gv++; else if (prog.includes('gta')) m[k].gta++; else if (prog.includes('gte')) m[k].gte++;
}
for (const a of ig) { if (!a.date_approved) continue; const k = day(a.date_approved); if (m[k]) m[k].ig++; }

const data = { updated_at: new Date().toISOString(), start: START, rows: days.map((d) => m[d]) };
await mkdir('site', { recursive: true });
await writeFile('site/data.json', JSON.stringify(data));
console.log(`OK: ${su.length} SUs, ${og.length} oGX APDs, ${ig.length} iGX APDs, ${days.length} days`);

// ---------- Partner entities (partners.html) ----------
// One line per exchange: direction, product, partner entity, approval date, realization date.
// No names, no ids, no personal data.
const P_START = process.env.PARTNERS_START || '2023-01-01';
const PQ = `query($p:Int,$f:ApplicationFilter){ allOpportunityApplication(per_page:200,page:$p,filters:$f){ paging{ total_pages } data { id date_approved date_realized opportunity { home_mc { name } programme { short_name_display } } person { home_mc { name } } } } }`;
const nice = (s) => {
  if (!s) return 'Unknown';
  const fix = { 'Turkiye': 'Türkiye', 'Mainland of China': 'China (Mainland)', 'Cote D\'Ivoire': 'Côte d\'Ivoire' };
  if (fix[s]) return fix[s];
  return s === s.toUpperCase() ? s.charAt(0) + s.slice(1).toLowerCase() : s;
};
const [oA, oR, iA, iR] = await Promise.all([
  pull(PQ, 'allOpportunityApplication', { person_home_mc: MC, date_approved: { from: P_START } }),
  pull(PQ, 'allOpportunityApplication', { person_home_mc: MC, date_realized: { from: P_START } }),
  pull(PQ, 'allOpportunityApplication', { opportunity_home_mc: MC, date_approved: { from: P_START } }),
  pull(PQ, 'allOpportunityApplication', { opportunity_home_mc: MC, date_realized: { from: P_START } }),
]);
const ex = new Map();
[[oA, 'o'], [oR, 'o'], [iA, 'i'], [iR, 'i']].forEach(([arr, t]) => arr.forEach((x) => {
  const partner = t === 'o' ? x.opportunity?.home_mc?.name : x.person?.home_mc?.name;
  ex.set(t + x.id, [t, x.opportunity?.programme?.short_name_display || '?', nice(partner),
    x.date_approved ? x.date_approved.slice(0, 10) : null, x.date_realized ? x.date_realized.slice(0, 10) : null]);
}));
const partners = { updated_at: new Date().toISOString(), start: P_START,
  fields: ['dir', 'product', 'entity', 'approved', 'realized'], rows: [...ex.values()] };
await writeFile('site/partners.json', JSON.stringify(partners));
console.log(`OK: ${ex.size} exchanges with partner entities since ${P_START}`);

// ---------- Whole network (global.html) ----------
// EXPA office stats: approvals and realizations of every national entity for the current term.
const PROG = { GV: 7, GTa: 8, GTe: 9 };
const DIRS = { o: 'outgoing', i: 'incoming' };
const net = new Map();
for (const [d, dname] of Object.entries(DIRS)) {
  for (const [p, pid] of Object.entries(PROG)) {
    const j = await gq(`{ officeStats(tag:"MC", direction:"${dname}", programme_id:${pid}, ranking_parameter:approved_count) { approved_count realized_count office { id name } } }`, {});
    for (const x of j.data.officeStats || []) {
      if (!x.office) continue;
      const o = net.get(x.office.id) || { id: x.office.id, name: nice(x.office.name.trim()) };
      o[d + p] = [x.approved_count || 0, x.realized_count || 0];
      net.set(x.office.id, o);
    }
  }
}
const NKEYS = ['oGV', 'oGTa', 'oGTe', 'iGV', 'iGTa', 'iGTe'];
const global = { updated_at: new Date().toISOString(), period_from: process.env.TERM_START || '2026-08-01', my_id: String(MC),
  fields: ['id', 'entity', ...NKEYS.flatMap((k) => [k + '_apd', k + '_re'])],
  rows: [...net.values()].map((o) => [o.id, o.name, ...NKEYS.flatMap((k) => o[k] || [0, 0])]) };
await writeFile('site/global.json', JSON.stringify(global));
console.log(`OK: network stats for ${net.size} entities`);
