// test/support/paystackRefunds.js
//
// Paystack's side of refunds, for the tests' stand-ins. It takes a refund for a
// payment, never more than was paid, and lists it with the note it came with.
// Like Paystack it can refuse one, or give up on one later (a status of
// 'failed'). Requests and answers can also get lost on the way.

export const noRefunds = () => ({
  refunds: [],          // the refunds it took, as they were asked for
  refundList: [],       // the same ones, as it lists them
  refuseRefund: null,   // its reason for turning every refund away
  refundArrives: true,  // false: a refund the store asks for never gets there
  refundAnswer: 'comes', // or 'is lost', or 'is held' until letGo() is called
  refundListDown: false, // true: nor can it be asked what became of one
  held: [],
  onRefund: null,       // called with each refund it takes, before it answers
  onLook: null,         // called when it's asked for its refunds, before it answers
});

/** Whoever was held up finds that no answer came. */
export const letGo = (paystack) => paystack.held.splice(0).forEach((giveUp) => giveUp());

// What went back on a payment, in pesewas.
export const givenBack = (paystack, reference) => paystack.refundList
  .filter((r) => r.transaction_reference === reference && r.status !== 'failed')
  .reduce((sum, r) => sum + r.amount, 0);

const refuse = (message, status = 400) => Response.json({ status: false, message }, { status });

const tooLate = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

// Giving up on an answer, without the wait. A caller that set no time limit
// would wait for good.
const noAnswer = ({ signal }) => (signal ? Promise.reject(tooLate()) : new Promise(() => {}));

/**
 * Answers a call about refunds; anything else gets null. `paystack` holds what
 * noRefunds() returns, and `paidOn(reference)` is what was paid, in pesewas.
 */
export async function answerAboutRefunds(paystack, url, options, paidOn) {
  if (!url.startsWith('https://api.paystack.co/refund')) return null;
  if (options.method !== 'POST') {
    if (paystack.refundListDown) return noAnswer(options);
    await paystack.onLook?.();
    const { searchParams: asked } = new URL(url);
    const [size, page] = [Number(asked.get('perPage')), Number(asked.get('page') ?? 1)];
    const made = paystack.refundList.filter((r) => new Date(r.createdAt) >= new Date(asked.get('from') ?? 0)).reverse();
    return Response.json({ status: true, data: made.slice((page - 1) * size, page * size), meta: { total: made.length, page, perPage: size } });
  }

  const { transaction, amount: asked, merchant_note: note } = JSON.parse(options.body);
  await new Promise((resolve) => setTimeout(resolve, 60)); // so two clicks overlap, as they would live
  const answer = (given) => {
    if (paystack.refundAnswer === 'is lost') return noAnswer(options);
    if (paystack.refundAnswer === 'is held') return new Promise((_, reject) => { paystack.held.push(() => reject(tooLate())); });
    return given;
  };
  if (!paystack.refundArrives) return answer();
  if (paystack.refuseRefund) return refuse(paystack.refuseRefund);

  const paid = paidOn(transaction);
  if (paid === undefined) return refuse('Transaction not found', 404);
  const amount = asked ?? paid; // no amount means all of it
  const back = givenBack(paystack, transaction);
  if (back >= paid) return refuse('Transaction has been fully reversed');
  if (back + amount > paid) return refuse('Refund amount is more than the transaction amount');

  const refund = {
    id: 9000 + paystack.refundList.length, status: 'pending', transaction_reference: transaction, amount, currency: 'GHS',
    merchant_note: note ?? `Refund for transaction ${transaction} by shop@example.test`, createdAt: new Date().toISOString(),
  };
  const taken = Response.json({ status: true, message: 'Refund has been queued for processing', data: refund });
  paystack.refunds.push({ transaction, amount });
  paystack.refundList.push(refund);
  await paystack.onRefund?.(refund);
  return answer(taken);
}
