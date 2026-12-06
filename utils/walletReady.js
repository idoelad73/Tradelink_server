import TradePro from '../models/TradePro.js';
import { deliverMail } from './safeMail.js';
import { notifyWallet } from './realtime.js';
import { walletMoneyReadyEmail } from '../email_templates/walletNotice.js';

// "Your money is ready to pay out" — driven by Stripe's balance.available
// event for a trade pro's wallet account (a Connect event: event.account).
//
// Stripe sends it whenever money in that account finishes clearing. We email
// the pro only when the available amount has GROWN past what they were last
// told about (walletNotifiedCents), so a retried or repeated event never sends
// a second email. A payout lowers the mark again (resetWalletNotice), so the
// next job that clears is announced too.

const usdCents = (list) => (list ?? []).filter((b) => b.currency === 'usd').reduce((n, b) => n + (b.amount ?? 0), 0);

export async function handleBalanceAvailable(accountId, balance) {
  if (!accountId) return { notified: false };
  const available = usdCents(balance?.available);

  // Claim the email atomically: only one handler moves the mark up to this amount
  const pro = await TradePro.findOneAndUpdate(
    { stripeAccountId: accountId, walletNotifiedCents: { $lt: available } },
    { walletNotifiedCents: available },
    { new: false },
  ).select('_id email fullName walletNotifiedCents').lean();

  if (!pro) {
    // Not ours, or nothing new: keep the mark in step if the balance went DOWN
    await TradePro.updateOne({ stripeAccountId: accountId, walletNotifiedCents: { $gt: available } }, { walletNotifiedCents: available });
    const known = await TradePro.findOne({ stripeAccountId: accountId }).select('_id').lean();
    if (known) notifyWallet(known._id);
    return { notified: false };
  }

  notifyWallet(pro._id);   // an open wallet page reloads right away
  await deliverMail({
    to:    pro.email,
    stage: 'wallet_money_ready',
    build: () => walletMoneyReadyEmail({
      tradeName: pro.fullName,
      amount:    available / 100,
      walletUrl: process.env.CLIENT_URL ? `${process.env.CLIENT_URL.replace(/\/$/, '')}/dashboard/trade/wallet` : null,
    }),
  });
  console.log(`[wallet] money ready — ${accountId} $${(available / 100).toFixed(2)} available, emailed ${pro.email}`);
  return { notified: true, available };
}

/** After a payout: the pro has been paid what was announced — lower the mark. */
export async function resetWalletNotice(tradeProId, remainingCents = 0) {
  await TradePro.updateOne({ _id: tradeProId }, { walletNotifiedCents: Math.max(0, remainingCents) });
}
