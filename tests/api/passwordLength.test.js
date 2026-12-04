import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Contractor from '../../models/Contractor.js';
import { createContractor } from '../helpers/factories.js';

/**
 * bcrypt only reads the first 72 bytes of a password. Without a maximum, a
 * longer password was accepted and then silently cut — so a different password
 * sharing its first 72 bytes also logged in. The limit applies when a password
 * is SET (register, reset); login itself is unchanged.
 */

const body = (password, email) => ({
  companyName: 'Long Pw Co', email, password, phone: '5550100',
  address: '1 Main St, New York, NY 10001', expertise: '["Residential Construction"]', termsVersion: '2026-10-18',
});
const register = (password, email) => request(app).post('/api/auth/register/contractor').send(body(password, email));
const login    = (email, password) => request(app).post('/api/auth/login/contractor').send({ email, password });

describe('password maximum length', () => {
  it('registration refuses a password over 72 characters and creates no account', async () => {
    const res = await register('Aa!' + 'b'.repeat(80), 'toolong@test.local');

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/at most 72 characters/);
    expect(await Contractor.countDocuments({ email: 'toolong@test.local' })).toBe(0);
  });

  it('a 72-character password registers, and only that exact password logs in', async () => {
    const pw = 'Aa!' + 'b'.repeat(69);                       // exactly 72
    await register(pw, 'max@test.local').expect(201);

    expect((await login('max@test.local', pw)).status).toBe(200);
    expect((await login('max@test.local', pw.slice(0, 71) + 'X')).status).toBe(401);   // last character counts
  });

  it('password reset enforces the same maximum', async () => {
    const crypto = await import('crypto');
    const c = await createContractor({ email: 'reset-long@test.local' });
    const raw = crypto.randomBytes(32).toString('hex');
    await Contractor.findByIdAndUpdate(c._id, {
      passwordResetTokenHash: crypto.createHash('sha256').update(raw).digest('hex'),
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
    });

    const res = await request(app).post('/api/auth/reset-password')
      .send({ token: raw, password: 'Aa!' + 'b'.repeat(80) });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/at most 72 characters/);
  });

  it('login is not length-checked — an account with an older, longer password still gets in', async () => {
    // Created directly (bypassing the policy), as accounts made before the limit were
    const longPw = 'Aa!' + 'b'.repeat(80);
    await createContractor({ email: 'legacy-long@test.local', password: longPw });

    expect((await login('legacy-long@test.local', longPw)).status).toBe(200);
  });
});
