const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/apiResponse');
const { verifyTransaction, submitOtp } = require('../services/paystack');
const { settle } = require('../services/settlement');
const env = require('../config/env');
const { signaturesMatch } = require('../utils/signature');

function presentPayment(req, result) {
  const body = {
    status: result.status,
    displayText: result.displayText || '',
    alreadyProcessed: Boolean(result.alreadyProcessed),
  };
  if (!result.order) return body;
  const owns = req.user && (
    req.user.role === 'admin' || req.user.email === result.order.customerEmail
  );
  if (owns) body.order = result.order;
  else body.orderNumber = result.order.orderNumber;
  return body;
}

const verify = asyncHandler(async (req, res) => {
  const data = await verifyTransaction(req.params.reference);
  const result = await settle(req.params.reference, data);
  if (result.status === 'missing') throw new ApiError(404, 'Payment not found');
  sendSuccess(res, presentPayment(req, result));
});

const otp = asyncHandler(async (req, res) => {
  const reference = String(req.body.reference || '');
  const code = String(req.body.otp || '').trim();
  if (!reference || !code) throw new ApiError(400, 'Enter the code from your phone');
  await submitOtp({ reference, otp: code });
  const data = await verifyTransaction(reference);
  const result = await settle(reference, data);
  sendSuccess(res, presentPayment(req, result));
});

async function webhook(req, res) {
  if (!signaturesMatch(env.paystack.secretKey, req.rawBody, req.get('x-paystack-signature'))) {
    return res.status(401).json({ success: false, message: 'Invalid signature', errors: [] });
  }
  const event = req.body || {};
  const data = event.data || {};
  const reference = data.reference;
  const chargeEvent = event.event === 'charge.success'
    || event.event === 'charge.failed'
    || data.status === 'success'
    || data.status === 'failed';
  try {
    if (reference && chargeEvent) {
      const verified = await verifyTransaction(reference);
      await settle(reference, verified);
    }
  } catch (err) {
    console.error('Webhook error:', err.message);
    return res.status(500).json({ success: false, message: 'Webhook failed', errors: [] });
  }
  return res.status(200).json({ success: true });
}

module.exports = { verify, otp, webhook };
