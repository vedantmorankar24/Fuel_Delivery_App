// Stand-in for the Razorpay library, so the tests never call the real Razorpay.
// A payment id "pay_fail" makes Razorpay refuse a refund, to test that case.
let n = 0;
const run = Date.now().toString(36);

class Razorpay {
  constructor(options) { this.options = options; }
  get orders() {
    return { create: async (p) => ({ id: `order_mock${run}_${++n}`, amount: p.amount, currency: p.currency, receipt: p.receipt, status: 'created' }) };
  }
  get payments() {
    return {
      refund: async (id, p) => {
        if (id === 'pay_fail') throw { statusCode: 400, error: { description: 'The payment has not been captured yet' } };
        return { id: `rfnd_mock${run}_${++n}`, payment_id: id, amount: p.amount, status: 'processed' };
      },
    };
  }
}
module.exports = Razorpay;
