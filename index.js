import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { config, validateConfig, b2cFingerprint } from './src/config.js';
import internal from './src/internal.js';
import webhooks from './src/webhooks.js';
import { startNotifier } from './src/notify.js';
import { startSweeper } from './src/sweeper.js';

// ChatApp M-Pesa server: the only place that talks to Safaricom. The ChatApp API asks it for
// top-ups (STK push) and payouts (B2C); Safaricom's results come back here and are passed on.

validateConfig();
await mongoose.connect(config.mongoUri);

const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(express.json({ limit: '200kb' }));
app.get('/health', (_req, res) => res.json({ ok: true }));
app.use(webhooks);
app.use(internal);
app.use((_req, res) => res.status(404).json({ message: 'Not found' }));

startNotifier();
startSweeper();

app.listen(config.port, () => {
  const mode = config.mock ? 'TEST MODE (simulated M-Pesa, no money moves)' : config.live ? 'LIVE M-Pesa' : 'M-Pesa sandbox';
  console.log(`[mpesa] listening on http://localhost:${config.port} · ${mode}`);
  console.log('[mpesa] B2C: ' + b2cFingerprint());
  if (!config.mock && !config.callbackUrl) console.warn('[mpesa] MPESA_PUBLIC_URL / MPESA_CALLBACK_TOKEN not set: top-ups and payouts are refused until they are');
});
