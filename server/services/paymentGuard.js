const Product = require('../models/Product');
const PromoCode = require('../models/PromoCode');
const ApiError = require('../utils/ApiError');
const { roundMoney, toPesewas, fromPesewas } = require('../utils/money');

function recomputedTotal(order) {
  const subtotal = roundMoney(
    (order.items || []).reduce((sum, item) => sum + roundMoney(item.unitPrice) * Number(item.quantity), 0)
  );
  const discount = roundMoney(order.discount || 0);
  const deliveryFee = roundMoney(order.deliveryFee || 0);
  const payOnDeliveryFee = roundMoney(order.payOnDeliveryFee || 0);
  const total = roundMoney(Math.max(0, subtotal - discount + deliveryFee + payOnDeliveryFee));
  return { subtotal, discount, deliveryFee, payOnDeliveryFee, total };
}

function assertStoredTotals(order) {
  const math = recomputedTotal(order);
  if (math.subtotal !== roundMoney(order.subtotal) || math.total !== roundMoney(order.total)) {
    throw new ApiError(409, 'This order total does not match its items');
  }
  if (math.discount > math.subtotal) throw new ApiError(409, 'This order discount is not valid');
  return math;
}

function chargeAmount(order) {
  const math = assertStoredTotals(order);
  const amountPesewas = toPesewas(math.total);
  if (!Number.isInteger(amountPesewas) || amountPesewas < 1) {
    throw new ApiError(400, 'This order cannot be charged');
  }
  return amountPesewas;
}

/**
 * Paystack reports the captured amount in pesewas. It must match the order
 * total stored in the database. A success status alone is not enough.
 */
function paidAmountMatches(order, data) {
  const math = assertStoredTotals(order);
  const expected = toPesewas(math.total);
  const currency = String((data && data.currency) || '').toUpperCase();
  const paid = Number(data && data.amount);
  if (currency !== 'GHS' || !Number.isInteger(paid) || paid !== expected) {
    return {
      ok: false,
      expected,
      paid,
      reason: `Payment does not match the order total of GHS ${fromPesewas(expected).toFixed(2)}`,
    };
  }
  return { ok: true, expected, paid };
}

function sameMoney(sent, expected) {
  return roundMoney(sent) === roundMoney(expected);
}

/**
 * Checkout totals are computed from the product documents. If a request also
 * sends a price, it has to match that quote or the order is rejected.
 */
function rejectClientPrices(body, priced) {
  const source = body || {};
  const checks = [
    ['total', priced.total],
    ['subtotal', priced.subtotal],
    ['discount', priced.discount],
    ['deliveryFee', priced.deliveryFee],
    ['payOnDeliveryFee', priced.payOnDeliveryFee],
    ['amount', priced.total],
  ];
  for (const [key, expected] of checks) {
    if (source[key] == null || source[key] === '') continue;
    if (!sameMoney(source[key], expected)) {
      throw new ApiError(400, 'The total changed. Refresh checkout and try again.');
    }
  }
  if (source.amountPesewas != null && source.amountPesewas !== '') {
    const sent = Number(source.amountPesewas);
    if (!Number.isInteger(sent) || sent !== toPesewas(priced.total)) {
      throw new ApiError(400, 'The total changed. Refresh checkout and try again.');
    }
  }
  if (!Array.isArray(source.items)) return;
  source.items.forEach((item, index) => {
    const snapshot = priced.items[index];
    if (!item || !snapshot) return;
    if (item.unitPrice != null && item.unitPrice !== '' && !sameMoney(item.unitPrice, snapshot.unitPrice)) {
      throw new ApiError(400, 'A price in your bag is out of date. Refresh and try again.');
    }
    if (item.lineTotal != null && item.lineTotal !== '' && !sameMoney(item.lineTotal, snapshot.lineTotal)) {
      throw new ApiError(400, 'A price in your bag is out of date. Refresh and try again.');
    }
  });
}

async function assertCatalogPrices(order) {
  for (const item of order.items || []) {
    const product = await Product.findOne({ _id: item.product, isActive: true });
    if (!product) {
      const error = new ApiError(409, `${item.name} is no longer available`);
      error.priceChanged = true;
      throw error;
    }
    const variant = product.variants.id(item.variantId);
    if (!variant || roundMoney(variant.price) !== roundMoney(item.unitPrice)) {
      const error = new ApiError(409, `The price of ${item.name} changed. Go back and check out again.`);
      error.priceChanged = true;
      throw error;
    }
  }
}

async function releasePricedOrder(order, reason) {
  if (order.promo) {
    await PromoCode.releaseUsage(order.promo);
  }
  if (order.paymentStatus !== 'paid' && order.paymentStatus !== 'refunded') {
    await order.releaseReservation({
      reason: reason || 'The price changed before payment',
      cancel: true,
      force: true,
    });
  }
}

module.exports = {
  recomputedTotal,
  assertStoredTotals,
  chargeAmount,
  paidAmountMatches,
  rejectClientPrices,
  assertCatalogPrices,
  releasePricedOrder,
};
