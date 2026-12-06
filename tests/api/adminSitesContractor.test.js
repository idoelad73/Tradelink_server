import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { createAdmin, createContractor, createSite, asContractor } from '../helpers/factories.js';

// The admin Sites tab shows which contractor each project belongs to.
describe('GET /api/admin/sites — contractor', () => {
  it("gives each project its contractor's company name", async () => {
    const admin = await createAdmin();
    const contractor = await createContractor({ companyName: 'Ido solutions' });
    await createSite(contractor, { name: 'Church of the Heavenly Rest' });

    const res = await request(app).get('/api/admin/sites').set(asContractor(admin));
    expect(res.status).toBe(200);
    const site = res.body.sites.find((s) => s.name === 'Church of the Heavenly Rest');
    expect(site).toMatchObject({ contractor_name: 'Ido solutions', contractorId: String(contractor._id) });
    expect(site.contractor).toBeUndefined();   // only the name and id, not the contractor record
  });
});
