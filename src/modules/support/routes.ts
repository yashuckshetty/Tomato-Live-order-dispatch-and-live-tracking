import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Ctx } from '../../context.js';
import { requireRole, type Actor } from '../auth/tokens.js';
import { assertOwner, loadOrder, ORDER_SELECT, rowToOrder } from '../orders/service.js';
import { contradicts, makeTools, templateAnswer, type Facts } from './answer.js';
import { classifyDelay, DELAY_REASONS, type DelayReason } from './delay.js';
import { askLlm } from './llm.js';

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

export function supportRoutes(app: App, ctx: Ctx) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/api/support/ask',
    {
      onRequest: requireRole(ctx.cfg.JWT_SECRET, 'customer', 'admin'),
      preValidation: async (req) => {
        const b = req.body as any;
        if (b && typeof b === 'object') {
          req.body = { question: b.question ?? b.message ?? b.query ?? b.text, order_id: b.order_id ?? b.orderId ?? undefined } as any;
        }
      },
      schema: {
        tags: ['support'],
        summary: 'Ask about your order',
        description:
          'Uses order_id, or an order id written in the question, or else your latest order. ' +
          'The structured fields always come straight from the order data; source says whether an LLM or a template wrote the text.',
        body: z
          .object({ question: z.string().trim().min(1).max(1000), order_id: z.string().optional() })
          .meta({ example: { question: 'Where is my order?', order_id: '3f1c1a52-6f0e-4b43-9d55-0d6f3c1d2a10' } }),
      },
    },
    async (req) => {
      const { question, order_id } = req.body;
      const id = order_id ?? UUID.exec(question)?.[0] ?? (await latestOrderId(ctx, req.actor));
      if (!id) {
        return { answer: 'I could not find any orders on your account.', order_id: null, status: null, delay_reason: null, source: 'template' };
      }
      const order = await loadOrder(ctx.db, id);
      assertOwner(order, req.actor);
      const tools = makeTools(ctx, order);

      const facts: Facts = {};
      let answer: string | undefined;
      let fallback_reason: 'NO_LLM_KEY' | 'LLM_FAILED' | 'REPLY_NOT_GROUNDED' | null = ctx.cfg.LLM_API_KEY ? null : 'NO_LLM_KEY';
      if (ctx.cfg.LLM_API_KEY) {
        try {
          answer = await askLlm(ctx, question, tools, facts);
        } catch (err) {
          fallback_reason = 'LLM_FAILED';
          req.log.warn({ err: (err as Error).message }, 'LLM failed, using the template');
        }
      }
      // A reply written without calling the tools cannot be grounded, so it is not used.
      const calledTools = Boolean(facts.status);
      facts.status ??= await tools.get_order_status.run(facts);
      facts.delay ??= await tools.get_delay_reason.run(facts);
      const known = facts as Required<Facts>;
      if (answer !== undefined && (!calledTools || contradicts(answer, known))) {
        req.log.warn('LLM reply did not match the order data, using the template');
        answer = undefined;
        fallback_reason = 'REPLY_NOT_GROUNDED';
      }

      return {
        answer: answer ?? templateAnswer(known),
        order_id: order.id,
        status: known.status.status,
        payment_status: known.status.payment_status,
        eta: known.status.eta,
        delay_reason: known.delay.reason,
        is_late: known.delay.is_late,
        late_by_seconds: known.delay.late_by_seconds,
        tools_used: Object.keys(tools),
        source: answer === undefined ? 'template' : 'llm',
        fallback_reason,
      };
    },
  );

  r.get(
    '/api/admin/delays',
    {
      onRequest: requireRole(ctx.cfg.JWT_SECRET, 'admin'),
      schema: { tags: ['support'], summary: 'Delay reasons across active orders, for ops (oldest 500)' },
    },
    async () => {
      const { rows } = await ctx.db.query(
        `${ORDER_SELECT} WHERE o.status NOT IN ('DELIVERED','CANCELLED') ORDER BY o.created_at LIMIT 500`,
      );
      const summary = Object.fromEntries(DELAY_REASONS.map((x) => [x, 0])) as Record<DelayReason, number>;
      const orders = [];
      for (const order of rows.map(rowToOrder)) {
        const delay = await classifyDelay(ctx, order);
        summary[delay.reason]++;
        orders.push({ order_id: order.id, status: order.status, ...delay });
      }
      return { total: orders.length, summary, orders };
    },
  );
}

async function latestOrderId(ctx: Ctx, actor: Actor): Promise<string | undefined> {
  const { rows } = await ctx.db.query('SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [actor.id]);
  return rows[0]?.id;
}
