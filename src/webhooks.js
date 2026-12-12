import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from './config.js';
import { setMockHandler, stkQuery } from './daraja.js';
import { MpesaTxn } from './models.js';
import { notifySoon } from './notify.js';

// Results from Safaricom. Daraja doesn't sign its callbacks, so:
//  - every callback URL carries a secret token (a wrong one gets a 404);
//  - a result is matched to a request this server made, never acted on by itself;
//  - an STK success is double-checked with Safaricom (STK query) on the live system;
//  - a request that already has its final answer ignores repeats (Safaricom retries).

const router = Router();

const items = (list = []) => Object.fromEntries(list.map((i) => [i.Name ?? i.Key, i.Value]));
const sameToken = (given) => {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(config.callbackToken || '');
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** Records the raw body and the outcome, once. Returns the updated request or null. */
async function settle(filter, outcome, raw) {
  const t = await MpesaTxn.findOneAndUpdate(
    { ...filter, status: 'pending' },
    { $set: { ...outcome, notified: false, nextNotifyAt: null }, $push: { callbacks: raw } },
    { new: true }
  );
  if (!t) {
    // Already settled (a repeat) or unknown: keep the body for the audit trail only.
    await MpesaTxn.updateOne(filter, { $push: { callbacks: raw } }).catch(() => {});
    return null;
  }
  notifySoon();
  return t;
}

async function onStk(body) {
  const cb = body?.Body?.stkCallback;
  if (!cb?.CheckoutRequestID) return;
  const t = await MpesaTxn.findOne({ checkoutRequestId: cb.CheckoutRequestID });
  if (!t || t.status !== 'pending') return settle({ checkoutRequestId: cb.CheckoutRequestID }, {}, body);
  let code = Number(cb.ResultCode);
  let desc = cb.ResultDesc;
  let confirmed;
  if (code === 0 && config.live && !config.mock) {
    // Ask Safaricom ourselves before anyone's wallet is credited.
    try {
      const q = await stkQuery(cb.CheckoutRequestID);
      if (q.done) {
        confirmed = q.resultCode === 0;
        if (!confirmed) ({ resultCode: code, resultDesc: desc } = { resultCode: q.resultCode, resultDesc: q.resultDesc });
      }
    } catch (e) {
      console.warn('[stk] confirmation query failed:', e.message); // the callback stands; flagged unconfirmed
    }
  }
  const meta = items(cb.CallbackMetadata?.Item);
  const paid = Number(meta.Amount);
  if (code === 0 && paid && paid !== t.amount) {
    // Paid a different amount than asked: never credit silently. The API holds it for review.
    desc = `Amount mismatch: asked ${t.amount}, M-Pesa says ${paid}`;
  }
  await settle(
    { _id: t._id },
    {
      status: code === 0 ? 'success' : 'failed',
      resultCode: code,
      resultDesc: desc,
      receipt: meta.MpesaReceiptNumber ? String(meta.MpesaReceiptNumber) : undefined,
      paidAmount: paid || undefined,
      ...(meta.PhoneNumber && { phone: String(meta.PhoneNumber) }),
      ...(confirmed !== undefined && { confirmedByQuery: confirmed }),
    },
    body
  );
}

const byConversation = (r) =>
  r.OriginatorConversationID ? { originatorConversationId: r.OriginatorConversationID } : { conversationId: r.ConversationID };

async function onB2c(body, { timeout = false } = {}) {
  const r = body?.Result;
  if (!r) return;
  const p = items(r.ResultParameters?.ResultParameter);
  const code = Number(r.ResultCode);
  await settle(
    byConversation(r),
    timeout
      ? { status: 'timeout', resultCode: code || null, resultDesc: r.ResultDesc || 'M-Pesa timed out: the payout may or may not have gone through' }
      : {
          status: code === 0 ? 'success' : 'failed',
          resultCode: code,
          resultDesc: r.ResultDesc,
          receipt: p.TransactionReceipt || r.TransactionID || undefined,
          receiverName: p.ReceiverPartyPublicName || undefined,
          paidAmount: Number(p.TransactionAmount) || undefined,
          // What's left in the account M-Pesa takes its charges from (the admin page tracks the cost).
          chargesPaidFunds: p.B2CChargesPaidAccountAvailableFunds != null ? Number(p.B2CChargesPaidAccountAvailableFunds) : undefined,
          utilityFunds: p.B2CUtilityAccountAvailableFunds != null ? Number(p.B2CUtilityAccountAvailableFunds) : undefined,
        },
    body
  );
}

/** "Working Account|KES|46713.00|46713.00|0.00|0.00&Utility Account|KES|…" → { 'Working Account': 46713, … } */
function parseBalances(value) {
  const out = {};
  for (const part of String(value || '').split('&')) {
    const [name, , available] = part.split('|');
    if (name) out[name] = Number(available);
  }
  return out;
}

async function onBalance(body, { timeout = false } = {}) {
  const r = body?.Result;
  if (!r) return;
  const p = items(r.ResultParameters?.ResultParameter);
  const code = Number(r.ResultCode);
  await settle(
    byConversation(r),
    timeout
      ? { status: 'timeout', resultDesc: 'M-Pesa timed out' }
      : { status: code === 0 ? 'success' : 'failed', resultCode: code, resultDesc: r.ResultDesc, ...(code === 0 && { balances: parseBalances(p.AccountBalance) }) },
    body
  );
}

async function onStatus(body, { timeout = false } = {}) {
  const r = body?.Result;
  if (!r) return;
  const p = items(r.ResultParameters?.ResultParameter);
  const code = Number(r.ResultCode);
  await settle(
    byConversation(r),
    timeout
      ? { status: 'timeout', resultDesc: 'M-Pesa timed out' }
      : {
          status: code === 0 ? 'success' : 'failed',
          resultCode: code,
          resultDesc: [r.ResultDesc, p.TransactionStatus && `status: ${p.TransactionStatus}`].filter(Boolean).join(' · '),
          receipt: p.ReceiptNo || undefined,
          receiverName: p.CreditPartyName || undefined,
          paidAmount: Number(p.Amount) || undefined,
          balances: p.TransactionStatus ? { transactionStatus: p.TransactionStatus } : undefined,
        },
    body
  );
}

const HANDLERS = {
  stk: onStk,
  b2c: onB2c,
  'b2c-timeout': (b) => onB2c(b, { timeout: true }),
  balance: onBalance,
  'balance-timeout': (b) => onBalance(b, { timeout: true }),
  status: onStatus,
  'status-timeout': (b) => onStatus(b, { timeout: true }),
};

router.post('/api/webhooks/mpesa/:kind/:token', (req, res) => {
  const handler = HANDLERS[req.params.kind];
  if (!handler || !sameToken(req.params.token)) return res.status(404).json({ message: 'Not found' });
  // Answer at once (Safaricom retries slow endpoints); the work goes on after.
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  handler(req.body).catch((e) => console.error(`[webhook ${req.params.kind}]`, e));
});

// Test mode: simulated results go through the same handlers as real ones.
setMockHandler((kind, body) => HANDLERS[kind]?.(body));

export default router;
