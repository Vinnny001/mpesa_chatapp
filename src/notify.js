import { config } from './config.js';
import { MpesaTxn } from './models.js';

// Tells the ChatApp API about every finished request (an outbox): kept until the API says OK,
// retried with growing gaps, so a sleeping or restarting API never loses a payment.

export function eventOf(t) {
  return {
    ref: t.forRef && t.kind === 'status' ? t.forRef : t.ref,
    statusRef: t.kind === 'status' ? t.ref : undefined,
    kind: t.kind,
    status: t.status,
    amount: t.paidAmount ?? t.amount,
    phone: t.phone,
    receipt: t.receipt || null,
    receiverName: t.receiverName || null,
    resultCode: t.resultCode ?? null,
    resultDesc: t.resultDesc || null,
    balances: t.balances || undefined,
    chargesPaidFunds: t.chargesPaidFunds ?? undefined,
    utilityFunds: t.utilityFunds ?? undefined,
    at: t.updatedAt,
  };
}

async function deliver(t) {
  const res = await fetch(`${config.apiUrl}/api/internal/mpesa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': config.internalSecret },
    body: JSON.stringify(eventOf(t)),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`API answered ${res.status}`);
}

let running = false;
export async function flush() {
  if (running) return;
  running = true;
  try {
    const due = await MpesaTxn.find({ status: { $ne: 'pending' }, notified: false, $or: [{ nextNotifyAt: null }, { nextNotifyAt: { $lte: new Date() } }] })
      .sort({ updatedAt: 1 })
      .limit(50);
    for (const t of due) {
      try {
        await deliver(t);
        await MpesaTxn.updateOne({ _id: t._id }, { $set: { notified: true } });
      } catch (e) {
        const attempts = t.notifyAttempts + 1;
        const wait = Math.min(15 * 60_000, 5000 * 2 ** Math.min(attempts, 8)); // 10 s … 15 min
        await MpesaTxn.updateOne({ _id: t._id }, { $set: { notifyAttempts: attempts, nextNotifyAt: new Date(Date.now() + wait) } });
        console.warn(`[notify] ${t.ref}: ${e.message} (retry in ${Math.round(wait / 1000)} s)`);
      }
    }
  } finally {
    running = false;
  }
}

/** A result just came in: try at once (the loop retries if the API is away). */
export const notifySoon = () => setTimeout(() => flush().catch(() => {}), 10);

export function startNotifier() {
  setInterval(() => flush().catch((e) => console.error('[notify]', e)), 5000);
}
