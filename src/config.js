import { createHash } from 'node:crypto';
import 'dotenv/config';

/*
 * ChatApp M-Pesa (Daraja) configuration.
 *
 *   STK push   customer → ChatApp paybill   (wallet top-up)
 *   B2C        ChatApp paybill → customer   (withdrawals, commission withdrawals)
 *   Account balance / transaction status queries (reconciliation, stuck payouts)
 *
 * Pasting a value into a hosting dashboard easily carries a space or a line break with it, and
 * Safaricom then rejects the request with something that looks nothing like "your credential
 * has a space in it" (B2C answers "The initiator information is invalid", 2001). So every value
 * is trimmed.
 */
const clean = (value) => (typeof value === 'string' ? value.trim().replace(/^"(.*)"$/s, '$1').trim() : value);
const env = (name) => clean(process.env[name]) || undefined;

const live = (env('MPESA_ENV') || 'sandbox') === 'production';
const base = live ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';

// This server's own public address (Render URL): Safaricom sends its results here. The secret
// token in every callback path stops anyone else from posting fake results.
const publicUrl = (env('MPESA_PUBLIC_URL') || '').replace(/\/+$/, '');
const token = env('MPESA_CALLBACK_TOKEN') || '';
const hook = (path) => (publicUrl && token ? `${publicUrl}/api/webhooks/mpesa/${path}/${token}` : '');

export const config = {
  port: Number(env('PORT') || 5160),
  mongoUri: env('MONGO_URI'),
  live,
  // Simulated Safaricom for local tests: no request leaves this machine. Refused in production.
  mock: env('MPESA_MOCK') === '1',

  // ChatApp API: told about every result (and the only caller of /internal).
  apiUrl: (env('API_INTERNAL_URL') || 'http://localhost:5050').replace(/\/+$/, ''),
  internalSecret: env('MPESA_INTERNAL_SECRET'),

  consumerKey: env('MPESA_CONSUMER_KEY'),
  consumerSecret: env('MPESA_CONSUMER_SECRET'),

  // STK push (C2B)
  shortCode: env('MPESA_SHORTCODE'),
  passKey: env('MPESA_PASSKEY'),
  // 'CustomerPayBillOnline' for a paybill, 'CustomerBuyGoodsOnline' for a till
  stkTransactionType: env('MPESA_STK_TRANSACTION_TYPE') || 'CustomerPayBillOnline',

  oauthUrl: env('MPESA_OAUTH_URL') || `${base}/oauth/v1/generate?grant_type=client_credentials`,
  stkPushUrl: env('MPESA_STK_PUSH_URL') || `${base}/mpesa/stkpush/v1/processrequest`,
  stkQueryUrl: env('MPESA_STK_QUERY_URL') || `${base}/mpesa/stkpushquery/v1/query`,
  b2cUrl: env('MPESA_B2C_URL') || `${base}/mpesa/b2c/v1/paymentrequest`,
  balanceUrl: env('MPESA_BALANCE_URL') || `${base}/mpesa/accountbalance/v1/query`,
  statusUrl: env('MPESA_STATUS_URL') || `${base}/mpesa/transactionstatus/v1/query`,

  // B2C: usually the same shortcode as the STK one, kept separate so it can change later.
  b2cShortCode: env('MPESA_B2C_SHORTCODE') || env('MPESA_SHORTCODE'),
  initiatorName: env('MPESA_B2C_INITIATOR_NAME'),
  // The encrypted initiator credential. Never sent to the app.
  // Base64 never contains spaces or line breaks; a paste that wrapped the value does.
  securityCredential: (env('MPESA_B2C_SECURITY_CREDENTIAL') || '').replace(/\s+/g, '') || undefined,
  b2cCommand: env('MPESA_B2C_COMMAND') || 'BusinessPayment',

  // Where Safaricom sends results (overridable one by one, as in the old config).
  callbackUrl: env('MPESA_STK_CALLBACK_URL') || hook('stk'),
  b2cResultUrl: env('MPESA_B2C_RESULT_URL_OVERRIDE') || hook('b2c'),
  b2cTimeoutUrl: env('MPESA_B2C_TIMEOUT_URL_OVERRIDE') || hook('b2c-timeout'),
  balanceResultUrl: hook('balance'),
  balanceTimeoutUrl: hook('balance-timeout'),
  statusResultUrl: hook('status'),
  statusTimeoutUrl: hook('status-timeout'),
  callbackToken: token,
};

const isMissing = (value) => !value || String(value).includes('undefined');
const check = (required, what) => {
  const missing = Object.entries(required)
    .filter(([, v]) => isMissing(v))
    .map(([k]) => k);
  if (missing.length) throw new Error(`Missing M-Pesa ${what} configuration: ${missing.join(', ')}`);
};

/** What the server needs to start and take STK top-ups. */
export function validateConfig() {
  if (config.mock && config.live && process.env.NODE_ENV === 'production') {
    throw new Error('MPESA_MOCK can not be used in production');
  }
  check({ MONGO_URI: config.mongoUri, MPESA_INTERNAL_SECRET: config.internalSecret }, 'server');
  if (config.mock) return;
  check(
    {
      MPESA_CONSUMER_KEY: config.consumerKey,
      MPESA_CONSUMER_SECRET: config.consumerSecret,
      MPESA_SHORTCODE: config.shortCode,
      MPESA_PASSKEY: config.passKey,
    },
    'STK'
  );
}

/**
 * Not part of validateConfig(): an STK-only setup should still start. Checked when a payout is
 * actually made. (A missing public URL gives empty callback URLs, caught here too.)
 */
export function validateB2CConfig() {
  if (config.mock) return true;
  check(
    {
      MPESA_B2C_SHORTCODE: config.b2cShortCode,
      MPESA_B2C_INITIATOR_NAME: config.initiatorName,
      MPESA_B2C_SECURITY_CREDENTIAL: config.securityCredential,
      'MPESA_PUBLIC_URL + MPESA_CALLBACK_TOKEN (result URL)': config.b2cResultUrl,
      'MPESA_PUBLIC_URL + MPESA_CALLBACK_TOKEN (timeout URL)': config.b2cTimeoutUrl,
    },
    'B2C'
  );
  return true;
}

export function validateCallbackConfig() {
  if (config.mock) return true;
  check({ 'MPESA_PUBLIC_URL + MPESA_CALLBACK_TOKEN (STK callback URL)': config.callbackUrl }, 'callback');
  return true;
}

/**
 * A safe fingerprint of the payout login, for the logs: lengths and a short hash, never the values.
 * Compare it with the same line from a setup that works (node scripts/b2c-fingerprint.js there).
 */
export function b2cFingerprint(name = config.initiatorName, credential = config.securityCredential) {
  const hash = (v) => (v ? createHash('sha256').update(v).digest('hex').slice(0, 10) : '-');
  const bytes = credential ? Buffer.from(credential, 'base64').length : 0;
  return [
    `initiator "${name ? name[0] + '…' : '-'}" len ${name?.length || 0} #${hash(name)}${/\s{2}/.test(name || '') ? ' (double space!)' : ''}`,
    `credential len ${credential?.length || 0} (${bytes} bytes${bytes && bytes !== 256 && bytes !== 512 ? ', not a valid credential size!' : ''}) #${hash(credential)}`,
    `shortcode ${config.b2cShortCode || '-'} · ${config.b2cCommand} · ${config.live ? 'production' : 'sandbox'}`,
  ].join(' · ');
}
