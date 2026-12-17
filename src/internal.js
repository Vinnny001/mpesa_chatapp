import crypto from 'node:crypto';
import { Router } from 'express';
import { config, b2cFingerprint } from './config.js';
import { DarajaError, accessToken, accountBalance, b2c, msisdn, stkPush, transactionStatus } from './daraja.js';
import { MpesaTxn } from './models.js';
import { eventOf, notifySoon } from './notify.js';

// Called only by the ChatApp API (shared secret). Every request carries the API's own reference
// for the money movement; asking again with the same ref returns the first request instead of
// making a new one, so a retry never charges or pays twice.

const router = Router();

router.use((req, res, next) => {
  const given = Buffer.from(String(req.headers['x-internal-secret'] || ''));
  const expected = Buffer.from(config.internalSecret || '');
  if (!expected.length || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  next();
});

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    const status = e instanceof DarajaError ? 502 : e.status || 500;
    if (status >= 500) console.error('[internal]', e.message, e.body ? JSON.stringify(e.body).slice(0, 300) : '');
    res.status(status).json({ message: e.message, code: e.code });
  });

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const ref = (v) => {
  if (typeof v !== 'string' || !/^[\w:-]{6,64}$/.test(v)) throw bad('Invalid ref');
  return v;
};
const amountOf = (v, min) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > 250_000) throw bad(`Amount must be a whole number of shillings, ${min} to 250,000`);
  return n;
};
const out = (t) => ({ ...eventOf(t), ref: t.ref, checkoutRequestId: t.checkoutRequestId, conversationId: t.conversationId });

/** Is it set up? (and, with ?check=1, do the credentials work: an OAuth token, nothing else) */
router.get(
  '/internal/health',
  wrap(async (req, res) => {
    let credentials = 'not checked';
    if (req.query.check) {
      try {
        await accessToken({ fresh: true });
        credentials = 'ok';
      } catch (e) {
        credentials = e.message;
      }
    }
    res.json({ live: config.live, mock: config.mock, payoutLogin: b2cFingerprint(), callbacks: !!config.callbackUrl, b2c: !!(config.initiatorName && config.securityCredential && config.b2cResultUrl), credentials });
  })
);

/** Top-up: an STK push to the customer's phone. */
router.post(
  '/internal/stk',
  wrap(async (req, res) => {
    const r = ref(req.body.ref);
    const phone = msisdn(req.body.phone);
    if (!phone) throw bad('Enter a valid Safaricom number');
    const amount = amountOf(req.body.amount, 1);
    const existing = await MpesaTxn.findOne({ ref: r });
    if (existing) return res.json(out(existing));
    const t = await MpesaTxn.create({ ref: r, kind: 'stk', phone, amount });
    try {
      const ids = await stkPush({ phone, amount, accountReference: req.body.accountReference || 'ChatApp', description: req.body.description || 'Wallet top-up' });
      t.merchantRequestId = ids.merchantRequestId;
      t.checkoutRequestId = ids.checkoutRequestId;
      await t.save();
      res.json({ ...out(t), customerMessage: ids.customerMessage });
    } catch (e) {
      // Not accepted by Safaricom: nothing was asked of the customer.
      await MpesaTxn.updateOne({ _id: t._id }, { $set: { status: 'failed', resultDesc: e.message, notified: true } });
      throw e;
    }
  })
);

/** Payout: B2C to the customer's M-Pesa. */
router.post(
  '/internal/b2c',
  wrap(async (req, res) => {
    const r = ref(req.body.ref);
    const phone = msisdn(req.body.phone);
    if (!phone) throw bad('Enter a valid Safaricom number');
    const amount = amountOf(req.body.amount, 10);
    const existing = await MpesaTxn.findOne({ ref: r });
    if (existing) return res.json(out(existing)); // never a second payout for the same ref
    const originatorConversationId = `chatapp-${r}`.slice(0, 64);
    const t = await MpesaTxn.create({ ref: r, kind: 'b2c', phone, amount, originatorConversationId });
    try {
      const ids = await b2c({ phone, amount, remarks: req.body.remarks, occasion: req.body.occasion, originatorConversationId });
      t.conversationId = ids.conversationId;
      if (ids.originatorConversationId && ids.originatorConversationId !== t.originatorConversationId) t.originatorConversationId = ids.originatorConversationId;
      await t.save();
      res.json(out(t));
    } catch (e) {
      // A refused request (bad credentials, invalid number) paid nothing. A network failure is
      // uncertain: it might have reached Safaricom, so it's left for a status check.
      const refused = e instanceof DarajaError && e.status && e.status < 500;
      await MpesaTxn.updateOne(
        { _id: t._id },
        refused
          ? { $set: { status: 'failed', resultDesc: e.message, notified: true } }
          : { $set: { status: 'timeout', resultDesc: `No clear answer from M-Pesa: ${e.message}`, notified: false } }
      );
      if (!refused) notifySoon();
      throw Object.assign(e, { status: refused ? 400 : 502, code: refused ? 'refused' : 'uncertain' });
    }
  })
);

/** The paybill's balance (answer arrives later and is sent to the API). */
router.post(
  '/internal/balance',
  wrap(async (req, res) => {
    const r = ref(req.body.ref);
    const t = await MpesaTxn.create({ ref: r, kind: 'balance' });
    const ids = await accountBalance();
    await MpesaTxn.updateOne({ _id: t._id }, { $set: { conversationId: ids.conversationId, originatorConversationId: ids.originatorConversationId } });
    res.json({ ref: r, status: 'pending' });
  })
);

/** What happened to a payout? (answer arrives later and is sent to the API) */
router.post(
  '/internal/status',
  wrap(async (req, res) => {
    const forRef = ref(req.body.forRef);
    const payout = await MpesaTxn.findOne({ ref: forRef, kind: 'b2c' });
    if (!payout) throw Object.assign(new Error('No payout with that reference'), { status: 404 });
    const r = `st-${crypto.randomBytes(6).toString('hex')}`;
    const t = await MpesaTxn.create({ ref: r, kind: 'status', forRef });
    const ids = await transactionStatus({ transactionId: payout.receipt, originalConversationId: payout.originatorConversationId });
    await MpesaTxn.updateOne({ _id: t._id }, { $set: { conversationId: ids.conversationId, originatorConversationId: ids.originatorConversationId } });
    res.json({ ref: r, status: 'pending' });
  })
);

router.get(
  '/internal/txn/:ref',
  wrap(async (req, res) => {
    const t = await MpesaTxn.findOne({ ref: ref(req.params.ref) });
    if (!t) return res.status(404).json({ message: 'Not found' });
    res.json(out(t));
  })
);

export default router;
