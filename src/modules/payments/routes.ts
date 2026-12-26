import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { inTx } from '../../db.js';
import { AppError, badRequest, unauthorized } from '../../errors.js';
import { addEvent, loadOrder } from '../orders/service.js';
import { verifySignature } from './signature.js';

const PaymentEvent = z.object({
  id: z.string().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.string(), amount: z.coerce.number() }),
});

export function paymentRoutes(app: App, ctx: Ctx) {
  // A separate scope, so only this route receives the body as untouched bytes. Parsing and
  // re-serialising JSON can change whitespace or key order, and the signature would no longer match.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.withTypeProvider<ZodTypeProvider>().post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['payments'],
          security: [],
          summary: 'Signed webhook from the payment provider',
          description:
            'Body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}. ' +
            'Header X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. ' +
            'Bad or older than 5 minutes: 401. An event id that was already processed: 200 with duplicate: true and no effect.',
        },
      },
      async (req) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (!verifySignature(ctx.cfg.PAYMENT_WEBHOOK_SECRET, req.headers['x-signature'], raw)) {
          throw unauthorized('Invalid or expired signature');
        }
        let json: any;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          throw badRequest('Body is not valid JSON');
        }
        if (typeof json?.type === 'string' && json.type !== 'payment.succeeded') return { received: true, ignored: true };
        const event = PaymentEvent.safeParse(json);
        if (!event.success) throw badRequest('Not a valid payment event', event.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
        return applyPayment(ctx, event.data);
      },
    );
  });
}

async function applyPayment(ctx: Ctx, { id, data }: z.infer<typeof PaymentEvent>) {
  return inTx(ctx.db, async (tx) => {
    const order = await loadOrder(tx, data.order_id, true);
    // Under the order lock, so two copies of one event cannot both pass this check.
    const seen = await tx.query('SELECT order_id FROM payment_events WHERE id = $1', [id]);
    if (seen.rowCount) return { received: true, duplicate: true };
    if (Math.round(data.amount * 100) !== Math.round(order.total * 100)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount does not equal the order total', { expected: order.total });
    }

    const outcome = order.payment_status !== 'pending' ? 'already_paid' : order.status === 'CANCELLED' ? 'refund_due' : 'paid';
    // The primary key is the final guard if one event id is sent for two different orders at once.
    const added = await tx.query('INSERT INTO payment_events (id, order_id, amount, outcome) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [
      id,
      order.id,
      data.amount,
      outcome,
    ]);
    if (!added.rowCount) return { received: true, duplicate: true };
    if (outcome !== 'already_paid') {
      await tx.query('UPDATE orders SET payment_status = $2, paid_at = clock_timestamp() WHERE id = $1', [order.id, outcome]);
      await addEvent(tx, order.id, outcome === 'paid' ? 'PAID' : 'PAID_AFTER_CANCEL', { role: 'payment_provider' }, { event_id: id });
    }
    return { received: true, duplicate: false, payment_status: outcome === 'already_paid' ? order.payment_status : outcome };
  });
}
