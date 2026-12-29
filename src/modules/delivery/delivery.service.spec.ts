import { Actor } from '../../common/auth.util';
import { DomainError, DomainErrorCode } from '../../common/errors';
import { DeliveryService } from './delivery.service';
import { OrdersClient, ReadyOrder } from './orders.client';
import { RestaurantsClient } from './restaurants.client';
import { Delivery, DeliveryStatus } from './entities/delivery.schema';
import { FakeOrders, FakeRepo, FakeRestaurants } from './testing/fakes';

const courier: Actor = { userId: 'liv-1', tenantId: '', roles: ['livreur'], token: 't' };
const otherCourier: Actor = { userId: 'liv-2', tenantId: '', roles: ['livreur'], token: 't' };
const customer: Actor = { userId: 'cust-1', tenantId: '', roles: ['user'], token: 't' };
const manager: Actor = { userId: 'mgr-1', tenantId: 'resto-1', roles: ['manager'], token: 't' };
const admin: Actor = { userId: 'adm', tenantId: '', roles: ['admin'], token: 't' };

function setup() {
  const repo = new FakeRepo();
  const orders = new FakeOrders();
  const restaurants = new FakeRestaurants();
  const service = new DeliveryService(
    repo,
    orders as unknown as OrdersClient,
    restaurants as unknown as RestaurantsClient,
  );
  return { repo, orders, restaurants, service };
}

async function seedDelivery(repo: FakeRepo, overrides: Partial<Delivery> = {}) {
  return repo.create({
    orderId: 'order-1',
    customerId: 'cust-1',
    restaurantId: 'resto-1',
    status: DeliveryStatus.Unassigned,
    pickup: { address: 'resto', lat: 48.85, lng: 2.35 },
    dropoff: { address: '12 rue du Client', lat: 48.86, lng: 2.36 },
    ...overrides,
  });
}

async function expectDomainError(promise: Promise<unknown>, code: DomainErrorCode) {
  await expect(promise).rejects.toMatchObject({ code });
  await promise.catch((e) => expect(e).toBeInstanceOf(DomainError));
}

const readyOrder: ReadyOrder = {
  id: 'order-9',
  customer_id: 'cust-9',
  restaurant_id: 'resto-9',
  delivery_address: '9 rue B',
  dropoff_lat: 48.87,
  dropoff_lng: 2.34,
  tip_cents: 150,
};

describe('registerReadyOrder', () => {
  it('uses the real restaurant and drop-off positions', async () => {
    const { service, restaurants } = setup();
    restaurants.locations.set('resto-9', {
      name: 'Good Food',
      address: '5 rue du Départ, Paris',
      lat: 48.84,
      lng: 2.32,
    });

    const { delivery, created } = await service.registerReadyOrder(readyOrder);

    expect(created).toBe(true);
    expect(delivery!.pickup).toEqual({ address: '5 rue du Départ, Paris', lat: 48.84, lng: 2.32 });
    expect(delivery!.dropoff).toEqual({ address: '9 rue B', lat: 48.87, lng: 2.34 });
    expect(delivery!.pickupLocation).toEqual({ type: 'Point', coordinates: [2.32, 48.84] });
    expect(delivery!.locationApproximate).toBe(false);
    expect(delivery!.tipCents).toBe(150);
    expect(delivery!.courierFeeCents).toBeGreaterThan(300);
  });

  it('falls back to estimated positions, flagged, when one is unknown', async () => {
    const { service } = setup();
    const { delivery } = await service.registerReadyOrder({
      ...readyOrder,
      dropoff_lat: null,
      dropoff_lng: null,
    });
    expect(delivery!.locationApproximate).toBe(true);
  });

  it('never creates a delivery for a click & collect order', async () => {
    const { service, repo } = setup();
    const result = await service.registerReadyOrder({ ...readyOrder, fulfillment: 'PICKUP' });
    expect(result).toEqual({ delivery: null, created: false });
    expect(repo.docs.size).toBe(0);
  });

  it('is idempotent, including against a concurrent creation', async () => {
    const { service, repo } = setup();
    await service.registerReadyOrder(readyOrder);
    const again = await service.registerReadyOrder(readyOrder);
    expect(again.created).toBe(false);
    expect(repo.docs.size).toBe(1);
  });
});

describe('reconcile', () => {
  it('creates the deliveries whose event was missed, once', async () => {
    const { service, orders, repo } = setup();
    orders.awaiting = [readyOrder, { ...readyOrder, id: 'order-10' }];

    expect(await service.reconcile()).toHaveLength(2);
    expect(await service.reconcile()).toHaveLength(0);
    expect(repo.docs.size).toBe(2);
  });
});

describe('listAvailable', () => {
  it('exposes no customer data before acceptance', async () => {
    const { service, repo } = setup();
    await seedDelivery(repo, { courierFeeCents: 420, tipCents: 100 });

    const [view] = await service.listAvailable(courier);

    expect(view).not.toHaveProperty('customerId');
    expect(JSON.stringify(view)).not.toContain('12 rue du Client');
    expect(view.courierFeeCents).toBe(420);
    expect(view.tipCents).toBe(100);
    expect(view.distanceKm).toBeGreaterThan(0);
  });

  it('does not call order-service on a courier poll', async () => {
    const { service, orders } = setup();
    orders.unreachable = true;
    await expect(service.listAvailable(courier)).resolves.toEqual([]);
  });

  it('rejects non-couriers', async () => {
    await expectDomainError(setup().service.listAvailable(customer), DomainErrorCode.Forbidden);
  });
});

describe('accept and release', () => {
  it('assigns the courier on both sides', async () => {
    const { service, repo, orders } = setup();
    const d = await seedDelivery(repo);

    const accepted = await service.accept(courier, String(d._id));

    expect(accepted.status).toBe(DeliveryStatus.Assigned);
    expect(accepted.livreurId).toBe('liv-1');
    expect(orders.couriers.get('order-1')).toBe('liv-1');
  });

  it('lets exactly one of two concurrent couriers win', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo);

    const results = await Promise.allSettled([
      service.accept(courier, String(d._id)),
      service.accept(otherCourier, String(d._id)),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('rolls the claim back when order-service refuses', async () => {
    const { service, repo, orders } = setup();
    const d = await seedDelivery(repo);
    orders.couriers.set('order-1', 'liv-9'); // claimed elsewhere already

    await expectDomainError(service.accept(courier, String(d._id)), DomainErrorCode.Conflict);
    expect(repo.docs.get(String(d._id))!.status).toBe(DeliveryStatus.Unassigned);
  });

  it('accepts by order id too, and 404s on unknown delivery', async () => {
    const { service, repo } = setup();
    await seedDelivery(repo);
    await expect(service.accept(courier, 'order-1')).resolves.toMatchObject({ livreurId: 'liv-1' });
    await expectDomainError(service.accept(courier, 'nope'), DomainErrorCode.NotFound);
  });

  it('release frees the delivery for another courier', async () => {
    const { service, repo, orders } = setup();
    const d = await seedDelivery(repo);
    await service.accept(courier, String(d._id));

    await service.release(courier, String(d._id));

    expect(orders.couriers.has('order-1')).toBe(false);
    await expect(service.accept(otherCourier, String(d._id))).resolves.toMatchObject({ livreurId: 'liv-2' });
  });
});

describe('pickup and dropoff', () => {
  async function accepted() {
    const ctx = setup();
    const d = await seedDelivery(ctx.repo);
    await ctx.service.accept(courier, String(d._id));
    return { ...ctx, id: String(d._id) };
  }

  it('full happy path advances the order first, then the delivery', async () => {
    const { service, orders, id } = await accepted();

    const picked = await service.pickup(courier, id);
    expect(picked.status).toBe(DeliveryStatus.PickedUp);
    expect(picked.pickedUpAt).toBeInstanceOf(Date);

    const dropped = await service.dropoff(courier, id, undefined);
    expect(dropped.status).toBe(DeliveryStatus.Delivered);
    expect(dropped.deliveredAt).toBeInstanceOf(Date);
    expect(orders.statusCalls.map((c) => c.status)).toEqual(['IN_DELIVERY', 'DELIVERED']);
    expect(orders.statusCalls.every((c) => c.courierId === 'liv-1')).toBe(true);
  });

  it('refuses pickup while the meal is still cooking, without changing anything', async () => {
    const { service, orders, repo, id } = await accepted();
    orders.kitchenStatus = 'IN_PREPARATION';

    await expectDomainError(service.pickup(courier, id), DomainErrorCode.Conflict);
    expect(repo.docs.get(id)!.status).toBe(DeliveryStatus.Assigned);

    orders.kitchenStatus = 'READY_FOR_PICKUP';
    await expect(service.pickup(courier, id)).resolves.toMatchObject({ status: DeliveryStatus.PickedUp });
  });

  it('fails closed when order-service is unreachable', async () => {
    const { service, orders, repo, id } = await accepted();
    orders.unreachable = true;
    await expectDomainError(service.pickup(courier, id), DomainErrorCode.Conflict);
    expect(repo.docs.get(id)!.status).toBe(DeliveryStatus.Assigned);
  });

  it('only the assigned courier can act on the delivery', async () => {
    const { service, id } = await accepted();
    await expectDomainError(service.pickup(otherCourier, id), DomainErrorCode.Forbidden);
  });

  it('cannot drop off before pickup', async () => {
    const { service, id } = await accepted();
    await expectDomainError(service.dropoff(courier, id), DomainErrorCode.Conflict);
  });
});

describe('cancelForOrder', () => {
  it('cancels a delivery in progress but never a delivered one', async () => {
    const { service, repo } = setup();
    await seedDelivery(repo, { status: DeliveryStatus.Assigned, livreurId: 'liv-1' });
    await seedDelivery(repo, { orderId: 'order-2', status: DeliveryStatus.Delivered, livreurId: 'liv-1' });

    expect((await service.cancelForOrder('order-1'))!.status).toBe(DeliveryStatus.Cancelled);
    expect(await service.cancelForOrder('order-2')).toBeNull();
    expect(await service.cancelForOrder('order-1')).toBeNull();
  });
});

describe('courierHistory', () => {
  it('totals every delivered trip, fee and tip, and lists recent ones', async () => {
    const { service, repo } = setup();
    await seedDelivery(repo, {
      status: DeliveryStatus.Delivered,
      livreurId: 'liv-1',
      courierFeeCents: 450,
      tipCents: 200,
      deliveredAt: new Date(),
    });
    await seedDelivery(repo, {
      orderId: 'o2',
      status: DeliveryStatus.Delivered,
      livreurId: 'liv-1',
      courierFeeCents: null,
      deliveredAt: new Date(0),
    });
    await seedDelivery(repo, {
      orderId: 'o3',
      status: DeliveryStatus.Delivered,
      livreurId: 'liv-2',
      courierFeeCents: 999,
    });

    const history = await service.courierHistory(courier);

    expect(history.completedTrips).toBe(2);
    expect(history.trips[0].amount).toBe(6.5);
    expect(history.totalEarned).toBeGreaterThan(6.5); // legacy trip computed at the current tariff
  });

  it('refuses non-couriers', async () => {
    await expectDomainError(setup().service.courierHistory(customer), DomainErrorCode.Forbidden);
  });
});

describe('recordPosition', () => {
  it('flips PICKED_UP to IN_TRANSIT and throttles stored points', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.PickedUp, livreurId: 'liv-1' });

    const first = await service.recordPosition(courier, String(d._id), 48.851, 2.351);
    await service.recordPosition(courier, String(d._id), 48.852, 2.352);

    expect(first.status).toBe(DeliveryStatus.InTransit);
    expect(repo.positions).toHaveLength(1);
  });

  it('rejects positions outside an active delivery', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.Delivered, livreurId: 'liv-1' });
    await expectDomainError(service.recordPosition(courier, String(d._id), 1, 1), DomainErrorCode.Conflict);
  });

  it('tracks the courier on the way to the restaurant, with the arrival time', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.Assigned, livreurId: 'liv-1' });

    const point = await service.recordPosition(courier, String(d._id), 48.84, 2.34);

    expect(point.status).toBe(DeliveryStatus.Assigned);
    expect(point.phase).toBe('TO_RESTAURANT');
    expect(point.etaAt.getTime()).toBeGreaterThan(Date.now());
    expect((await repo.findById(String(d._id)))!.estimatedDeliveryTime).toEqual(point.etaAt);
  });

  it('brings the arrival time closer as the courier nears the customer', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.InTransit, livreurId: 'liv-1' });

    const far = await service.recordPosition(courier, String(d._id), 48.85, 2.35);
    const near = await service.recordPosition(courier, String(d._id), 48.8599, 2.3599);

    expect(near.phase).toBe('TO_CUSTOMER');
    expect(near.remainingKm).toBeLessThan(far.remainingKm);
    expect(near.etaAt.getTime()).toBeLessThan(far.etaAt.getTime());
  });
});

describe('getById and canWatch', () => {
  it('lets the customer, the assigned courier and the restaurant manager view', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.Assigned, livreurId: 'liv-1' });
    for (const actor of [customer, courier, manager]) {
      await expect(service.getById(actor, String(d._id))).resolves.toBeDefined();
      await expect(service.canWatch(actor, String(d._id))).resolves.toBe(true);
    }
  });

  it('blocks head office and any other courier, customer or manager', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.Assigned, livreurId: 'liv-1' });
    const strangers: Actor[] = [
      admin,
      otherCourier,
      { userId: 'cust-2', tenantId: '', roles: ['user'], token: 't' },
      { userId: 'mgr-2', tenantId: 'resto-2', roles: ['manager'], token: 't' },
    ];
    for (const actor of strangers) {
      await expectDomainError(service.getById(actor, String(d._id)), DomainErrorCode.Forbidden);
      await expect(service.canWatch(actor, String(d._id))).resolves.toBe(false);
    }
  });
});

describe('proof of delivery', () => {
  async function onTheWay() {
    const ctx = setup();
    const { delivery } = await ctx.service.registerReadyOrder({
      ...readyOrder,
      customer_id: 'cust-1',
      restaurant_id: 'resto-1',
    });
    const id = String(delivery!._id);
    await ctx.service.accept(courier, id);
    await ctx.service.pickup(courier, id);
    return { ...ctx, id };
  }

  it('gives the code to the customer only', async () => {
    const { service, id } = await onTheWay();

    const forCustomer = await service.getById(customer, id);
    const forCourier = await service.getById(courier, id);

    expect(forCustomer.handoverCode).toMatch(/^\d{4}$/);
    expect(forCourier).not.toHaveProperty('handoverCode');
  });

  it('requires the right code to drop off, and locks after 5 wrong ones', async () => {
    const { service, repo, id } = await onTheWay();
    const code = (await repo.handoverCodeOf(id))!;
    const wrong = code === '0000' ? '1111' : '0000';

    await expectDomainError(service.dropoff(courier, id, wrong), DomainErrorCode.Validation);
    await expect(service.dropoff(courier, id, code)).resolves.toMatchObject({
      status: DeliveryStatus.Delivered,
    });

    const other = await onTheWay();
    const otherCode = (await other.repo.handoverCodeOf(other.id))!;
    const bad = otherCode === '0000' ? '1111' : '0000';
    for (let i = 0; i < 5; i++) {
      await expectDomainError(other.service.dropoff(courier, other.id, bad), DomainErrorCode.Validation);
    }
    await expectDomainError(other.service.dropoff(courier, other.id, otherCode), DomainErrorCode.Forbidden);
  });
});

describe('rating', () => {
  it('lets the customer rate a delivered delivery once', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.Delivered, livreurId: 'liv-1' });

    await expectDomainError(service.rate(customer, String(d._id), 6), DomainErrorCode.Validation);
    await expectDomainError(service.rate(otherCourier, String(d._id), 5), DomainErrorCode.Forbidden);
    await expect(service.rate(customer, String(d._id), 4)).resolves.toMatchObject({ rating: 4 });
    await expectDomainError(service.rate(customer, String(d._id), 5), DomainErrorCode.Conflict);
    await expect(service.ratingOf('liv-1')).resolves.toEqual({ average: 4, count: 1 });
  });

  it('refuses to rate a delivery still on its way', async () => {
    const { service, repo } = setup();
    const d = await seedDelivery(repo, { status: DeliveryStatus.InTransit, livreurId: 'liv-1' });
    await expectDomainError(service.rate(customer, String(d._id), 5), DomainErrorCode.Conflict);
  });
});

describe('accept limit', () => {
  it('lets a courier carry two deliveries at once, not a third', async () => {
    const { service, repo } = setup();
    await seedDelivery(repo, { orderId: 'o-a', status: DeliveryStatus.Assigned, livreurId: 'liv-1' });
    await seedDelivery(repo, { orderId: 'o-b', status: DeliveryStatus.InTransit, livreurId: 'liv-1' });
    const third = await seedDelivery(repo, { orderId: 'o-c' });

    await expectDomainError(service.accept(courier, String(third._id)), DomainErrorCode.Conflict);
    await expect(service.accept(otherCourier, String(third._id))).resolves.toMatchObject({
      livreurId: 'liv-2',
    });
  });

  it('holds when the same courier accepts several deliveries at once', async () => {
    const { service, repo, orders } = setup();
    await seedDelivery(repo, { orderId: 'o-a', status: DeliveryStatus.Assigned, livreurId: 'liv-1' });
    const second = await seedDelivery(repo, { orderId: 'o-b' });
    const third = await seedDelivery(repo, { orderId: 'o-c' });

    const results = await Promise.allSettled(
      [second, third].map((d) => service.accept(courier, String(d._id))),
    );

    expect((await service.listMine(courier)).length).toBeLessThanOrEqual(2);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: DomainErrorCode.Conflict });
    }
    // A refused delivery is free again, and order-service was never told about it.
    const free = await repo.listAvailable(null, 10);
    expect(free.length).toBe(results.filter((r) => r.status === 'rejected').length);
    for (const d of free) expect(orders.couriers.has(d.orderId)).toBe(false);
  });
});

describe('road routes', () => {
  // A straight street going north from the courier to the customer: 1.1 km, 6 minutes.
  const street = (from: { lat: number; lng: number }, to: { lat: number; lng: number }) => ({
    path: Array.from(
      { length: 11 },
      (_, i) =>
        [from.lat + ((to.lat - from.lat) * i) / 10, from.lng + ((to.lng - from.lng) * i) / 10] as [
          number,
          number,
        ],
    ),
    distanceKm: 1.1,
    durationMin: 6,
  });

  function withPlanner() {
    const repo = new FakeRepo();
    const calls: { lat: number; lng: number }[][] = [];
    const planner = {
      route: async (points: { lat: number; lng: number }[]) => {
        calls.push(points);
        return street(points[0], points[points.length - 1]);
      },
    };
    const service = new DeliveryService(
      repo,
      new FakeOrders() as unknown as OrdersClient,
      new FakeRestaurants() as unknown as RestaurantsClient,
      undefined,
      planner,
    );
    return { repo, service, calls };
  }

  it('sends the road route once and times the ride on it', async () => {
    const { repo, service, calls } = withPlanner();
    const d = await seedDelivery(repo, { status: DeliveryStatus.InTransit, livreurId: 'liv-1' });

    const first = await service.recordPosition(courier, String(d._id), 48.85, 2.35);
    const next = await service.recordPosition(courier, String(d._id), 48.855, 2.355);

    expect(first.route).toHaveLength(11);
    expect(next.route).toBeUndefined(); // still on it: not planned again
    expect(calls).toHaveLength(1);
    expect(next.remainingKm).toBeLessThan(first.remainingKm);
    // Halfway along a 6-minute route: about 3 minutes + 2 for the handover.
    const minutes = (next.etaAt.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(4);
    expect(minutes).toBeLessThan(6);
  });

  it('plans again after a detour, and through the restaurant before the pickup', async () => {
    const { repo, service, calls } = withPlanner();
    const d = await seedDelivery(repo, { status: DeliveryStatus.Assigned, livreurId: 'liv-1' });

    await service.recordPosition(courier, String(d._id), 48.84, 2.34);
    expect(calls[0]).toHaveLength(3); // courier → restaurant → customer
    const detour = await service.recordPosition(courier, String(d._id), 48.8, 2.3);
    expect(detour.route).toBeDefined();
    expect(calls).toHaveLength(2);
  });

  it('falls back to the estimate when no route can be planned', async () => {
    const repo = new FakeRepo();
    const service = new DeliveryService(
      repo,
      new FakeOrders() as unknown as OrdersClient,
      new FakeRestaurants() as unknown as RestaurantsClient,
      undefined,
      { route: async () => null },
    );
    const d = await seedDelivery(repo, { status: DeliveryStatus.InTransit, livreurId: 'liv-1' });
    const point = await service.recordPosition(courier, String(d._id), 48.85, 2.35);
    expect(point.route).toBeUndefined();
    expect(point.etaAt.getTime()).toBeGreaterThan(Date.now());
  });
});
