import { createHash } from 'node:crypto';
import { z } from 'zod';
import { badRequest } from '../../errors.js';
import { LatLng, normalizeLatLng } from '../../geo.js';

const Money = z.number().min(0).max(1_000_000).refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'At most 2 decimal places');

const Item = z.object({
  item_id: z.union([z.string(), z.number()]).optional(),
  name: z.string().min(1).max(200).optional(),
  quantity: z.number().int().min(1).max(1000).default(1),
  price: Money.optional().describe('Unit price'),
});

export const CreateOrder = z
  .object({
    restaurant_id: z.uuid(),
    items: z.array(Item).max(100).default([]),
    total: Money.optional().describe('Only needed when item prices are missing. If both are sent they must agree.'),
    dropoff: LatLng.partial().extend({ address: z.string().max(500).optional() }).optional(),
  })
  .meta({
    description:
      'Accepted variants: restaurantId; items[].qty, unit_price, title, id; totalAmount, total_amount, amount; ' +
      'delivery_location, delivery_address, drop_location, address for dropoff; latitude/longitude/lon.',
    example: {
      restaurant_id: '3f1c1a52-6f0e-4b43-9d55-0d6f3c1d2a10',
      items: [
        { name: 'Paneer Tikka', quantity: 2, price: 180 },
        { name: 'Garlic Naan', quantity: 1, price: 40.5 },
      ],
      dropoff: { lat: 12.9352, lng: 77.6245, address: '12, 5th Block, Koramangala' },
    },
  });
export type CreateOrder = z.infer<typeof CreateOrder>;

/** Maps common field-name variants to the documented names. Anything it does not know is left for Zod to judge. */
export function normalizeOrderBody(b: any): unknown {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  let dropoff =
    b.dropoff ?? b.drop_off ?? b.dropoff_location ?? b.drop_location ?? b.delivery_location ?? b.deliveryLocation ??
    b.delivery_address ?? b.deliveryAddress ?? b.address;
  if (typeof dropoff === 'string') dropoff = { address: dropoff };
  const items = b.items ?? b.order_items;
  return {
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    items: Array.isArray(items)
      ? items.map((i: any) =>
          typeof i === 'string'
            ? { name: i }
            : i && typeof i === 'object'
              ? {
                  item_id: i.item_id ?? i.itemId ?? i.menu_item_id ?? i.id,
                  name: i.name ?? i.title,
                  quantity: i.quantity ?? i.qty,
                  price: i.price ?? i.unit_price ?? i.unitPrice,
                }
              : i,
        )
      : (items ?? undefined),
    total: b.total ?? b.total_amount ?? b.totalAmount ?? b.amount,
    dropoff: normalizeLatLng(dropoff) ?? undefined,
  };
}

const toCents = (n: number) => Math.round(n * 100);

/** Item prices win. A client total is only trusted when item prices are missing. */
export function payableTotal({ items, total }: CreateOrder): number {
  const priced = items.filter((i) => i.price !== undefined);
  const sum = priced.reduce((cents, i) => cents + toCents(i.price!) * i.quantity, 0);
  const complete = items.length > 0 && priced.length === items.length;

  if (!complete && total === undefined) throw badRequest('Send a price for every item, or a total');
  if (complete && total !== undefined && toCents(total) !== sum) {
    throw badRequest('total does not match the item prices', { total, computed: sum / 100 });
  }
  if (!complete && sum > toCents(total!)) throw badRequest('Item prices add up to more than total');
  const cents = complete ? sum : toCents(total!);
  if (cents <= 0) throw badRequest('Order total must be more than 0');
  if (cents > 1e11) throw badRequest('Order total is too large');
  return cents / 100;
}

/** Same meaning, same hash: keys are sorted, so field order in the client's JSON does not matter. */
export function requestHash(body: unknown): string {
  const sorted = JSON.stringify(body, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
  return createHash('sha256').update(sorted).digest('hex');
}
