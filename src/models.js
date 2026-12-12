import mongoose from 'mongoose';

// One request to Safaricom and what came back. `ref` is ChatApp's own id for the money
// movement (the API's transaction id): the same ref never makes a second request, so a retry
// can't pay twice.
const mpesaTxnSchema = new mongoose.Schema(
  {
    ref: { type: String, required: true, unique: true },
    kind: { type: String, enum: ['stk', 'b2c', 'balance', 'status'], required: true },
    forRef: String, // status query: the payout it asks about
    phone: String, // 2547XXXXXXXX
    amount: Number, // KES, whole shillings
    // pending: waiting for Safaricom · success · failed · timeout (unknown: check before acting)
    status: { type: String, enum: ['pending', 'success', 'failed', 'timeout'], default: 'pending', index: true },
    merchantRequestId: String,
    checkoutRequestId: { type: String, index: { unique: true, sparse: true } },
    conversationId: { type: String, index: { sparse: true } },
    originatorConversationId: { type: String, index: { unique: true, sparse: true } },
    resultCode: Number,
    resultDesc: String,
    receipt: String, // M-Pesa transaction code (e.g. SKD7XXXXXX)
    receiverName: String, // B2C: "2547... - JOHN DOE" as M-Pesa registered it
    paidAmount: Number, // what Safaricom says was paid
    chargesPaidFunds: Number, // B2C: the charges account's balance after this payout
    utilityFunds: Number, // B2C: the utility account's balance after this payout
    balances: { type: mongoose.Schema.Types.Mixed, default: undefined }, // account balance query
    confirmedByQuery: Boolean, // an STK result double-checked with Safaricom
    lastQueryAt: Date,
    callbacks: { type: [mongoose.Schema.Types.Mixed], default: undefined, select: false }, // raw bodies (audit)
    // Telling the ChatApp API (retried until it says OK)
    notified: { type: Boolean, default: false, index: true },
    notifyAttempts: { type: Number, default: 0 },
    nextNotifyAt: { type: Date, default: undefined },
  },
  { timestamps: true }
);

export const MpesaTxn = mongoose.models.MpesaTxn || mongoose.model('MpesaTxn', mpesaTxnSchema);
