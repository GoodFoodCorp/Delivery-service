/**
 * Consumer side of the order-service -> delivery-service event contract.
 *
 * test/contracts/order-events.contract.json is a copy of contracts/order-events/
 * at the root of the workspace; order-service builds the same messages
 * (internal/adapter/postgres/event_contract_test.go). Here every message of the
 * contract is fed to what delivery-service does with it: the delivery parser and
 * the live notifications.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { orderNotifications } from './order-notifications';
import {
  ORDER_CANCELLED_ROUTING_KEY,
  ORDER_PREPARING_ROUTING_KEY,
  ORDER_READY_ROUTING_KEY,
  ORDER_ROUTING_KEYS,
  parseOrderEvent,
} from './order-ready.event';

interface ContractMessage {
  name: string;
  routingKey: string;
  body: { eventId: string; type: string; data: Record<string, unknown> };
}

const contract: { messages: ContractMessage[] } = JSON.parse(
  readFileSync(join(__dirname, '../../../../test/contracts/order-events.contract.json'), 'utf8'),
);
const message = (name: string) => {
  const found = contract.messages.find((m) => m.name === name);
  if (!found) throw new Error(`not in the contract: ${name}`);
  return found;
};
const raw = (m: ContractMessage) => Buffer.from(JSON.stringify(m.body));
const targets = (m: ContractMessage) => orderNotifications(raw(m)).map((n) => `${n.target.kind}:${n.target.id}`);

describe('order events contract (consumer: delivery-service)', () => {
  it('binds its queue to the routing keys the contract publishes for deliveries', () => {
    for (const name of ['delivery order in preparation', 'delivery order ready', 'order cancelled by the restaurant']) {
      expect(ORDER_ROUTING_KEYS).toContain(message(name).routingKey);
    }
  });

  it.each(['delivery order in preparation', 'delivery order ready'])('opens a delivery from "%s"', (name) => {
    const event = parseOrderEvent(raw(message(name)));
    expect(event.type === ORDER_PREPARING_ROUTING_KEY || event.type === ORDER_READY_ROUTING_KEY).toBe(true);
    if (event.type === ORDER_CANCELLED_ROUTING_KEY) throw new Error('unexpected');
    expect(event.order).toEqual({
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      customer_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      restaurant_id: '11111111-1111-1111-1111-111111111111',
      delivery_address: '10 rue de Rivoli, Paris',
      fulfillment: 'DELIVERY',
      dropoff_lat: 48.8782228,
      dropoff_lng: 2.3638221,
      tip_cents: 100,
    });
  });

  it('reads a pickup as a pickup (no address, no delivery to create)', () => {
    const event = parseOrderEvent(raw(message('pickup order ready')));
    if (event.type === ORDER_CANCELLED_ROUTING_KEY) throw new Error('unexpected');
    expect(event.order.fulfillment).toBe('PICKUP');
  });

  it('cancels the delivery of a cancelled order', () => {
    expect(parseOrderEvent(raw(message('order cancelled by the restaurant')))).toEqual({
      type: ORDER_CANCELLED_ROUTING_KEY,
      orderId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });
  });

  it('notifies the customer and the restaurant of a confirmed order', () => {
    expect(targets(message('delivery order confirmed'))).toEqual([
      'user:cccccccc-cccc-cccc-cccc-cccccccccccc',
      'restaurant:11111111-1111-1111-1111-111111111111',
    ]);
  });

  it('does not tell the restaurant about the cancellation it made itself', () => {
    expect(targets(message('order cancelled by the restaurant'))).toEqual([
      'user:cccccccc-cccc-cccc-cccc-cccccccccccc',
    ]);
  });

  it('identifies each notification by the id of the event that caused it', () => {
    const m = message('delivery order confirmed');
    const ids = orderNotifications(raw(m)).map((n) => n.notification.id);
    expect(ids).toEqual([`${m.body.eventId}:user`, `${m.body.eventId}:restaurant`]);
  });

  it('has a consumer test for every message', () => {
    expect(contract.messages.map((m) => m.name).sort()).toEqual(
      [
        'delivery order confirmed',
        'delivery order in preparation',
        'delivery order ready',
        'order cancelled by the restaurant',
        'pickup order ready',
      ].sort(),
    );
  });
});
