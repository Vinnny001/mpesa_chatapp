import { config, validateB2CConfig, validateCallbackConfig } from './config.js';

// Safaricom Daraja API calls. Every call goes through here, so test mode (MPESA_MOCK=1) can
// answer instead of Safaricom: nothing leaves the machine and no money moves.

export class DarajaError extends Error {
  constructor(message, { status, code, body } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** "07..", "+2547..", "2547..", "7.." → "2547XXXXXXXX" (also 1XX numbers), or null. */
export function msisdn(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const local = digits.startsWith('254') ? digits.slice(3) : digits.startsWith('0') ? digits.slice(1) : digits;
  return /^[17]\d{8}$/.test(local) ? `254${local}` : null;
}

/** Safaricom's timestamp: yyyyMMddHHmmss in Nairobi time. */
function timestamp() {
  const eat = new Date(Date.now() + 3 * 3600 * 1000);
  return eat.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

const stkPassword = (ts) => Buffer.from(`${config.shortCode}${config.passKey}${ts}`).toString('base64');

// ---------------------------------------------------------------------------- OAuth token

let token = null; // { value, expiresAt }

export async function accessToken({ fresh = false } = {}) {
  if (config.mock) return 'mock-token';
  if (!fresh && token && token.expiresAt > Date.now() + 60_000) return token.value;
  const auth = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString('base64');
  const res = await fetch(config.oauthUrl, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!res.ok || !body.access_token) {
    throw new DarajaError(`M-Pesa sign-in failed (${res.status}): ${body.errorMessage || text.slice(0, 120) || 'no answer'}`, { status: res.status, body });
  }
  token = { value: body.access_token, expiresAt: Date.now() + Number(body.expires_in || 3599) * 1000 };
  return token.value;
}

async function post(url, payload) {
  const send = async (fresh) =>
    fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken({ fresh })}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
  let res = await send(false);
  if (res.status === 401) res = await send(true); // token revoked early
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    throw new DarajaError(body.errorMessage || body.ResponseDescription || `M-Pesa answered ${res.status}`, { status: res.status, code: body.errorCode, body });
  }
  return body;
}

// ---------------------------------------------------------------------------- test mode

let onMockResult = null; // set by the webhook module: handles simulated results like real ones
export const setMockHandler = (fn) => (onMockResult = fn);
const later = (ms, fn) => setTimeout(() => Promise.resolve(fn()).catch((e) => console.error('[mock]', e)), ms);
const mockId = (p) => `${p}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
// In test mode a number ending in 000 behaves like a customer who cancels / an invalid number.
const mockFails = (phone) => /000$/.test(phone);

// ---------------------------------------------------------------------------- STK push

/** Asks the customer's phone for their M-Pesa PIN. → { merchantRequestId, checkoutRequestId, customerMessage } */
export async function stkPush({ phone, amount, accountReference, description }) {
  validateCallbackConfig();
  const ts = timestamp();
  const payload = {
    BusinessShortCode: config.shortCode,
    Password: stkPassword(ts),
    Timestamp: ts,
    TransactionType: config.stkTransactionType,
    Amount: Math.round(amount),
    PartyA: phone,
    PartyB: config.shortCode,
    PhoneNumber: phone,
    CallBackURL: config.callbackUrl,
    AccountReference: String(accountReference).slice(0, 12),
    TransactionDesc: String(description).slice(0, 13),
  };
  if (config.mock) {
    const ids = { merchantRequestId: mockId('mr'), checkoutRequestId: mockId('ws_CO') };
    later(1500, () =>
      onMockResult?.('stk', {
        Body: {
          stkCallback: {
            MerchantRequestID: ids.merchantRequestId,
            CheckoutRequestID: ids.checkoutRequestId,
            ...(mockFails(phone)
              ? { ResultCode: 1032, ResultDesc: 'Request cancelled by user' }
              : {
                  ResultCode: 0,
                  ResultDesc: 'The service request is processed successfully.',
                  CallbackMetadata: {
                    Item: [
                      { Name: 'Amount', Value: payload.Amount },
                      { Name: 'MpesaReceiptNumber', Value: `TST${Date.now().toString(36).toUpperCase()}` },
                      { Name: 'TransactionDate', Value: Number(timestamp()) },
                      { Name: 'PhoneNumber', Value: Number(phone) },
                    ],
                  },
                }),
          },
        },
      })
    );
    return { ...ids, customerMessage: 'Success. Request accepted for processing (test mode)' };
  }
  const body = await post(config.stkPushUrl, payload);
  if (String(body.ResponseCode) !== '0') throw new DarajaError(body.ResponseDescription || 'M-Pesa did not accept the request', { body });
  return { merchantRequestId: body.MerchantRequestID, checkoutRequestId: body.CheckoutRequestID, customerMessage: body.CustomerMessage };
}

/**
 * Where an STK push stands, asked directly (when its callback is late or lost).
 * → { done: false } while the customer hasn't answered, else { done: true, resultCode, resultDesc }
 */
export async function stkQuery(checkoutRequestId) {
  if (config.mock) return { done: false };
  const ts = timestamp();
  try {
    const body = await post(config.stkQueryUrl, { BusinessShortCode: config.shortCode, Password: stkPassword(ts), Timestamp: ts, CheckoutRequestID: checkoutRequestId });
    if (body.ResultCode === undefined) return { done: false };
    return { done: true, resultCode: Number(body.ResultCode), resultDesc: body.ResultDesc };
  } catch (e) {
    // "The transaction is being processed": not answered yet.
    if (/being processed/i.test(e.message) || e.code === '500.001.1001') return { done: false };
    throw e;
  }
}

// ---------------------------------------------------------------------------- B2C payout

/** Sends money to a customer's M-Pesa. → { conversationId, originatorConversationId } */
export async function b2c({ phone, amount, remarks, occasion, originatorConversationId }) {
  validateB2CConfig();
  const payload = {
    OriginatorConversationID: originatorConversationId,
    InitiatorName: config.initiatorName,
    SecurityCredential: config.securityCredential,
    CommandID: config.b2cCommand,
    Amount: Math.round(amount),
    PartyA: config.b2cShortCode,
    PartyB: phone,
    Remarks: String(remarks || 'ChatApp withdrawal').slice(0, 100),
    QueueTimeOutURL: config.b2cTimeoutUrl,
    ResultURL: config.b2cResultUrl,
    Occasion: String(occasion || '').slice(0, 100),
  };
  if (config.mock) {
    const ids = { conversationId: mockId('AG'), originatorConversationId: originatorConversationId || mockId('oc') };
    later(1500, () =>
      onMockResult?.('b2c', {
        Result: {
          ResultType: 0,
          ConversationID: ids.conversationId,
          OriginatorConversationID: ids.originatorConversationId,
          TransactionID: `TSB${Date.now().toString(36).toUpperCase()}`,
          ...(mockFails(phone)
            ? { ResultCode: 2001, ResultDesc: 'The initiator information is invalid. (test mode)' }
            : {
                ResultCode: 0,
                ResultDesc: 'The service request is processed successfully.',
                ResultParameters: {
                  ResultParameter: [
                    { Key: 'TransactionAmount', Value: payload.Amount },
                    { Key: 'TransactionReceipt', Value: `TSB${Date.now().toString(36).toUpperCase()}` },
                    { Key: 'ReceiverPartyPublicName', Value: `${phone} - ${process.env.MPESA_MOCK_NAME || 'TEST CUSTOMER'}` },
                    { Key: 'TransactionCompletedDateTime', Value: new Date().toISOString() },
                  ],
                },
              }),
        },
      })
    );
    return ids;
  }
  const body = await post(config.b2cUrl, payload);
  if (String(body.ResponseCode) !== '0') throw new DarajaError(body.ResponseDescription || 'M-Pesa did not accept the payout', { body });
  return { conversationId: body.ConversationID, originatorConversationId: body.OriginatorConversationID };
}

// ---------------------------------------------------------------------------- queries

/** Asks for the paybill's balance (the answer comes later to the balance callback). */
export async function accountBalance() {
  validateB2CConfig();
  if (config.mock) {
    const ids = { conversationId: mockId('AG'), originatorConversationId: mockId('oc') };
    later(1000, () =>
      onMockResult?.('balance', {
        Result: {
          ResultCode: 0,
          ResultDesc: 'The service request is processed successfully.',
          ConversationID: ids.conversationId,
          OriginatorConversationID: ids.originatorConversationId,
          ResultParameters: { ResultParameter: [{ Key: 'AccountBalance', Value: 'Utility Account|KES|1000000.00|1000000.00|0.00|0.00' }] },
        },
      })
    );
    return ids;
  }
  const body = await post(config.balanceUrl, {
    Initiator: config.initiatorName,
    SecurityCredential: config.securityCredential,
    CommandID: 'AccountBalance',
    PartyA: config.b2cShortCode,
    IdentifierType: '4',
    Remarks: 'ChatApp reconciliation',
    QueueTimeOutURL: config.balanceTimeoutUrl,
    ResultURL: config.balanceResultUrl,
  });
  return { conversationId: body.ConversationID, originatorConversationId: body.OriginatorConversationID };
}

/** Asks what happened to a payout (by its receipt or conversation id); the answer comes later. */
export async function transactionStatus({ transactionId, originalConversationId }) {
  validateB2CConfig();
  if (config.mock) return { conversationId: mockId('AG'), originatorConversationId: mockId('oc') };
  const body = await post(config.statusUrl, {
    Initiator: config.initiatorName,
    SecurityCredential: config.securityCredential,
    CommandID: 'TransactionStatusQuery',
    ...(transactionId ? { TransactionID: transactionId } : { OriginalConversationID: originalConversationId }),
    PartyA: config.b2cShortCode,
    IdentifierType: '4',
    ResultURL: config.statusResultUrl,
    QueueTimeOutURL: config.statusTimeoutUrl,
    Remarks: 'ChatApp payout check',
    Occasion: 'status',
  });
  return { conversationId: body.ConversationID, originatorConversationId: body.OriginatorConversationID };
}
