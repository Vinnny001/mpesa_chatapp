// Prints the safe payout-login fingerprint (lengths and short hashes, never the values) for this
// folder's .env. Run it here and in a setup that works; the two lines should match.
//   node scripts/b2c-fingerprint.js
import { b2cFingerprint } from '../src/config.js';
console.log(b2cFingerprint());
