# Assumptions

Where the brief leaves something open, this is what the API does and why.

## Creating an order

`POST /api/orders` needs a customer token, an `Idempotency-Key` header, a `restaurant_id` and a payable total.

```json
{
  "restaurant_id": "3f1c1a52-6f0e-4b43-9d55-0d6f3c1d2a10",
  "items": [{ "name": "Paneer Tikka", "quantity": 2, "price": 180 }],
  "dropoff": { "lat": 12.9352, "lng": 77.6245, "address": "optional text" }
}
```

| Case | Result |
|---|---|
| Every item has a price | The server computes `total` |
| Prices missing, `total` sent | The client's `total` is used |
| Both sent and they disagree | 400 |
| Some prices missing and the known ones exceed `total` | 400 |
| Neither, or the total is 0 | 400, nothing is created |
| `quantity` missing | Counts as 1 |
| `dropoff` missing | The customer's saved location, if there is one |
| No drop-off known at all, or only an address text | The order works normally; `eta_minutes` is `null` and `eta.notes` says why |

Accepted name variants:

| Documented name | Also accepted |
|---|---|
| `restaurant_id` | `restaurantId` |
| `items` | `order_items`; an item may be a plain string (its name) |
| `name`, `quantity`, `price`, `item_id` | `title`; `qty`; `unit_price`, `unitPrice`; `id`, `itemId`, `menu_item_id` |
| `total` | `total_amount`, `totalAmount`, `amount` |
| `dropoff` | `drop_off`, `dropoff_location`, `drop_location`, `delivery_location`, `deliveryLocation`, `delivery_address`, `deliveryAddress`, `address` (object or text) |
| `lat`, `lng` (also for rider pings and `near`) | `latitude`; `lon`, `long`, `longitude` |

**Known weakness:** the brief has no menu endpoint, so prices come from the client. A real service would look them up in the restaurant's menu.

## Money
`total` and the webhook's `amount` use the same unit, with at most 2 decimals, and must be equal.

## Idempotency
- Keys belong to one customer. Two customers can use the same key.
- Same key and same body: the original response with status 201 and an `Idempotency-Replayed: true` header.
- Same key and a different body: 422. No key: 400.

## Statuses
- Body: `{"status": "ACCEPTED"}`, in any letter case.
- A payment does not accept the order. It stays `PLACED` with `payment_status: "paid"`, and the restaurant then accepts it.
- After a rider accepts, the status stays `READY` and `rider_id` is set, because the brief has no "assigned" status.
- Legality is checked before the role. An illegal move is 409 for everyone; a legal move by the wrong role is 403.

| Move | Who |
|---|---|
| PLACED → ACCEPTED (only when paid) | restaurant, admin |
| ACCEPTED → READY | restaurant, admin |
| READY → PICKED_UP → DELIVERED | the assigned rider, admin |
| Cancel from PLACED or ACCEPTED | customer, restaurant, admin |
| Cancel from READY | restaurant, admin |
| Cancel after pickup | nobody |

Cancelling a paid order sets `payment_status: "refund_due"`. No refund is actually sent.

## Payment webhook
- Bad signature, or a timestamp more than 5 minutes from now: 401.
- An event id that was already processed: 200 with `duplicate: true` and no effect. The brief asks for both "idempotent" and "replays rejected". A 200 stops an honest provider from retrying forever, and the replay still does nothing.
- Wrong amount: 422. Unknown order: 404. Other event types: 200 with `ignored: true`.

## Riders and dispatch
- A rider is online only after a ping, and for 60 seconds after the last one. Riders from `/api/eval/actors` must ping first.
- The radius is 5 km (`DISPATCH_RADIUS_M`).
- A pending offer takes one capacity slot.
- If nobody is free, the order waits and is retried about every 2 seconds. If every rider nearby has let it lapse, a new round starts after 5 seconds.
- If a rider accepts and then goes silent, the order is reported as `RIDER_OFFLINE` but is not reassigned automatically.

## Eval actors
Restaurants are placed exactly at `near`, so tests can predict who is nearest. Customers get `near` as their saved location.

## Tracking
SSE. The token goes in the `Authorization` header or, for a browser's `EventSource`, in `?token=`. Only the order's customer or an admin may subscribe.

## Support
Body: `{"question": "...", "order_id": "optional"}`; `message`, `query`, `text` and `orderId` also work. Without an order id, the latest order is used.

`source` says who wrote the text, `llm` or `template`. `fallback_reason` says why a template was used: `NO_LLM_KEY`, `LLM_RATE_LIMITED`, `LLM_FAILED`, or `REPLY_REJECTED_...` when the reply did not match the order data. The structured fields are the same either way.

## Rate limits
Limits are per user, so any number of riders and customers can share one IP. They are set well above the evaluation load: a rider may send 100 pings at once (normal is one every 5 seconds), and one customer may create 600 orders at once. The payment webhook is never limited. If Redis does not answer within 0.3 seconds, the request is allowed.

## Batching
The brief says the nearest rider gets the offer. Batching may pick a rider up to 300 m further away, and only when that rider can add the order to their route. `BATCHING_ENABLED=false` turns this off. Orders without a known drop-off are never batched.

## Surge
"Surge" is not defined in the brief. Here it means: nobody free within the radius, and at least 5 orders waiting there for less than 30 minutes. Only then may an offer go outside the 5 km radius, up to 8 km. `SURGE_ENABLED=false` turns this off.

## Temporary failures
If PostgreSQL or Redis stays unreachable for several seconds, the answer is `503 SERVICE_UNAVAILABLE` with a `Retry-After` header.
