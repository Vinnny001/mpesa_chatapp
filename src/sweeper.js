import { config } from './config.js';
import { stkQuery } from './daraja.js';
import { MpesaTxn } from './models.js';
import { notifySoon } from './notify.js';

// Requests whose answer is late:
//  - an STK push with no callback after a minute is asked about directly (STK query); one with
//    no answer at all after 10 minutes failed (the customer never entered their PIN);
//  - a payout with no result after 30 minutes is marked timeout: unknown, so the API holds the
//    money and an admin checks it (a transaction status query) before refunding anyone.

const MIN = 60_000;

async function sweep() {
  const now = Date.now();
  const stks = await MpesaTxn.find({
    kind: 'stk',
    status: 'pending',
    checkoutRequestId: { $exists: true },
    createdAt: { $lte: new Date(now - MIN) },
    $or: [{ lastQueryAt: null }, { lastQueryAt: { $lte: new Date(now - 30_000) } }],
  }).limit(20);
  for (const t of stks) {
    let q = { done: false };
    try {
      q = await stkQuery(t.checkoutRequestId);
    } catch (e) {
      console.warn('[sweep] stk query', t.ref, e.message);
    }
    const expired = now - t.createdAt.getTime() > 10 * MIN;
    const update = q.done
      ? { status: q.resultCode === 0 ? 'success' : 'failed', resultCode: q.resultCode, resultDesc: q.resultDesc, confirmedByQuery: q.resultCode === 0 }
      : expired
        ? { status: 'failed', resultDesc: 'No answer from the phone (the M-Pesa prompt expired)' }
        : null;
    if (update && update.status === 'success' && !t.receipt) {
      // Paid, but the receipt comes only with the callback: wait a little longer for it.
      if (!expired) {
        await MpesaTxn.updateOne({ _id: t._id }, { $set: { lastQueryAt: new Date() } });
        continue;
      }
    }
    await MpesaTxn.updateOne({ _id: t._id, status: 'pending' }, update ? { $set: { ...update, lastQueryAt: new Date(), notified: false } } : { $set: { lastQueryAt: new Date() } });
    if (update) notifySoon();
  }

  const late = await MpesaTxn.updateMany(
    { kind: { $in: ['b2c', 'balance', 'status'] }, status: 'pending', createdAt: { $lte: new Date(now - 30 * MIN) } },
    { $set: { status: 'timeout', resultDesc: 'No result from M-Pesa after 30 minutes', notified: false } }
  );
  if (late.modifiedCount) notifySoon();
}

export function startSweeper() {
  if (config.mock) return; // (test mode answers by itself)
  setInterval(() => sweep().catch((e) => console.error('[sweep]', e)), 30_000);
}
