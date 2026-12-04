import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Receipt from '../../models/Receipt.js';
import Contractor from '../../models/Contractor.js';
import Site from '../../models/Site.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

/**
 * N28 — the receipt filter treated the chosen name as a search pattern:
 * "A+ Electric" and "Tower (Phase 2)" found nothing, an unclosed "(" was a
 * server error — and because a receipt keeps the name it was issued with,
 * renaming a company or project emptied the filter. The pickers now send ids;
 * free text is matched literally.
 */

let seq = 0;
async function world() {
  const c     = await createContractor({ companyName: 'A+ Builders (NYC)' });
  const tp    = await createTradePro({ fullName: 'A+ Electric' });
  const other = await createTradePro({ fullName: 'AAA Electric' });
  const site  = await createSite(c, { name: 'Tower (Phase 2)' });
  const site2 = await createSite(c, { name: 'Tower Phase 22' });
  const receipt = (type, { trade = tp, on = site, date = '2026-11-20' } = {}) => Receipt.create({
    receipt_number: `${type === 'contractor' ? 'C' : 'T'}${String(++seq).padStart(6, '0')}`, receipt_type: type,
    contractor_id: c._id, trade_id: trade._id, site_id: on._id,
    contractor_name: c.companyName, trade_name: trade.fullName, site_name: on.name,
    date, order_sum: 400, fee_sum: 40, payment_sum: 360,
  });
  await receipt('contractor');                                 // A+ Electric @ Tower (Phase 2)
  await receipt('contractor', { trade: other, on: site2 });    // AAA Electric @ Tower Phase 22
  await receipt('trade');
  await receipt('trade', { on: site2 });
  return { c, tp, other, site, site2 };
}
const asC = (c, query) => request(app).get('/api/contractor/receipts').query(query).set(asContractor(c));
const asT = (tp, query) => request(app).get('/api/trade/receipts').query(query).set(asTrade(tp));
const names = (res, field) => res.body.receipts.map((r) => r[field]).sort();

describe('N28 — contractor receipts filter', () => {
  it('a name with "+" or brackets finds its receipts — and only those', async () => {
    const { c } = await world();

    const byTrade = await asC(c, { tradeName: 'A+ Electric' });
    expect(byTrade.status).toBe(200);
    expect(names(byTrade, 'trade_name')).toEqual(['A+ Electric']);

    const bySite = await asC(c, { siteName: 'Tower (Phase 2)' });
    expect(names(bySite, 'site_name')).toEqual(['Tower (Phase 2)']);
  });

  it.each(['(', '[', '*', 'a{2', '\\', '.*'])('text that is not a valid pattern (%s) is just text: no server error, no wildcard', async (text) => {
    const { c } = await world();
    const res = await asC(c, { tradeName: text, siteName: text });
    expect(res.status).toBe(200);
    expect(res.body.receipts).toEqual([]);
  });

  it('free text is still "contains", in any letter case', async () => {
    const { c } = await world();
    expect(names(await asC(c, { tradeName: 'electric' }), 'trade_name')).toEqual(['A+ Electric', 'AAA Electric']);
    expect(names(await asC(c, { siteName: 'tower (ph' }), 'site_name')).toEqual(['Tower (Phase 2)']);
  });

  it('the pickers filter by id, so a renamed project keeps its receipts', async () => {
    const { c, tp, site } = await world();
    await Site.updateOne({ _id: site._id }, { name: 'Hudson Yards Tower' });

    const bySite = await asC(c, { siteId: String(site._id) });
    expect(names(bySite, 'site_name')).toEqual(['Tower (Phase 2)']);     // the receipt keeps its own name

    const byTrade = await asC(c, { tradeId: String(tp._id) });
    expect(names(byTrade, 'trade_name')).toEqual(['A+ Electric']);

    const both = await asC(c, { tradeId: String(tp._id), siteId: String(site._id), dateFrom: '2026-11-01', dateTo: '2026-11-30' });
    expect(both.body.receipts).toHaveLength(1);
  });

  it('an id that is not an id matches nothing (it is not ignored, and not an error)', async () => {
    const { c } = await world();
    for (const bad of ['abc', '{"$ne":null}', '507f1f77bcf86cd79943901']) {
      const res = await asC(c, { tradeId: bad });
      expect(res.status, bad).toBe(200);
      expect(res.body.receipts, bad).toEqual([]);
    }
  });

  it('no filter → everything; another contractor\'s receipts never show', async () => {
    const { c, site } = await world();
    expect((await asC(c, {})).body.receipts).toHaveLength(2);
    const stranger = await createContractor();
    expect((await asC(stranger, { siteId: String(site._id) })).body.receipts).toEqual([]);
  });
});

describe('N28 — trade pro receipts filter', () => {
  it('a company name with "+" and brackets finds its receipts; "(" and "[" are not errors', async () => {
    const { tp } = await world();
    expect(names(await asT(tp, { contractorName: 'A+ Builders (NYC)' }), 'contractor_name')).toEqual(['A+ Builders (NYC)', 'A+ Builders (NYC)']);
    expect(names(await asT(tp, { siteName: 'Tower (Phase 2)' }), 'site_name')).toEqual(['Tower (Phase 2)']);
    // "(" is ordinary text now: it is IN this company's name, so it matches
    const bracket = await asT(tp, { contractorName: '(' });
    expect(bracket.status).toBe(200);
    expect(bracket.body.receipts).toHaveLength(2);
    const odd = await asT(tp, { contractorName: '[', siteName: '(' });
    expect(odd.status).toBe(200);
    expect(odd.body.receipts).toEqual([]);
  });

  it('a renamed company keeps its receipts in the filter (by id)', async () => {
    const { c, tp, site2 } = await world();
    await Contractor.updateOne({ _id: c._id }, { companyName: 'Apex Construction' });

    const byCompany = await asT(tp, { contractorId: String(c._id) });
    expect(byCompany.body.receipts).toHaveLength(2);

    const bySite = await asT(tp, { contractorId: String(c._id), siteId: String(site2._id) });
    expect(names(bySite, 'site_name')).toEqual(['Tower Phase 22']);

    expect((await asT(tp, { contractorId: 'nope' })).body.receipts).toEqual([]);
  });
});
