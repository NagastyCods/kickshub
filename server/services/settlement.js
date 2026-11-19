const Order = require('../models/Order');
const Transaction = require('../models/Transaction');
const { publicOrder } = require('../utils/serialize');
const { toPesewas } = require('../utils/money');
const { paidAmountMatches } = require('./paymentGuard');

async function noteAmountMismatch(order, data, reason) {
  const reference = (data && data.reference) || order.paymentReference || '';
  order.needsRefundReview = true;
  order.gatewayResponse = String(reason).slice(0, 500);
  order.timeline.push({
    status: 'note',
    note: `Payment ${reference} was not applied. ${reason}`.slice(0, 500),
    at: new Date(),
  });
  await order.save();
  return order;
}

function storedStatus(claim, order) {
  if (order.paymentStatus === 'paid') return 'success';
  if (order.needsRefundReview) return 'review';
  const status = claim.transaction && claim.transaction.status;
  if (status === 'success') return 'review';
  return status || 'pending';
}

/**
 * Mark an order paid only after Paystack's verified charge matches the total
 * saved on the order. The order total was priced from the product documents.
 */
async function settle(reference, data) {
  const order = await Order.findOne({ paymentReference: reference });
  if (!order) return { status: 'missing' };
  const payload = data || {};
  const channel = payload.channel === 'mobile_money'
    ? 'mobile_money'
    : (payload.channel === 'card' ? 'card' : order.paymentChannel);
  const claim = await Transaction.beginProcessing({
    reference,
    order: order._id,
    user: order.user,
    email: order.customerEmail,
    amount: order.total,
    amountPesewas: toPesewas(order.total),
    channel,
    status: 'pending',
    event: payload.status,
    gatewayResponse: payload.gateway_response || '',
  });
  if (order.paymentStatus === 'paid') {
    return { status: 'success', order: publicOrder(order), alreadyProcessed: true };
  }
  if (claim.alreadyProcessed) {
    return {
      status: storedStatus(claim, order),
      displayText: order.gatewayResponse || 'This payment was already checked',
      order: publicOrder(order),
      alreadyProcessed: true,
    };
  }
  if (payload.status === 'success') {
    const check = paidAmountMatches(order, payload);
    if (!check.ok) {
      const held = await noteAmountMismatch(order, payload, check.reason);
      await Transaction.markProcessed(reference, {
        status: 'failed',
        event: 'amount.mismatch',
        channel,
        gatewayResponse: check.reason,
      });
      return { status: 'review', order: publicOrder(held), displayText: check.reason };
    }
    const result = await order.markPaid({
      reference,
      channel,
      network: order.mobileNetwork,
      gatewayResponse: payload.gateway_response || 'Payment confirmed',
      paidAt: payload.paid_at,
    });
    await Transaction.markProcessed(reference, {
      status: 'success',
      event: 'charge.success',
      channel,
      gatewayResponse: payload.gateway_response || '',
      paidAt: payload.paid_at ? new Date(payload.paid_at) : new Date(),
    });
    if (!result.needsRefundReview) {
      const { emailOnce } = require('../controllers/orderController');
      await emailOnce(result.order);
    }
    return {
      status: result.needsRefundReview ? 'review' : 'success',
      order: publicOrder(result.order),
      alreadyProcessed: result.alreadyProcessed,
    };
  }
  if (payload.status === 'failed' || payload.status === 'abandoned') {
    const failed = await order.markPaymentFailed({
      reference,
      reason: payload.gateway_response || 'Payment was not completed',
    });
    const doc = failed.order || failed;
    await Transaction.markProcessed(reference, {
      status: 'failed',
      event: `charge.${payload.status}`,
      gatewayResponse: payload.gateway_response || '',
    });
    return { status: payload.status, order: publicOrder(doc) };
  }
  return {
    status: payload.status || 'pending',
    displayText: payload.display_text || payload.gateway_response || order.gatewayResponse || 'Approve the prompt on your phone',
    order: publicOrder(order),
  };
}

module.exports = { settle };
