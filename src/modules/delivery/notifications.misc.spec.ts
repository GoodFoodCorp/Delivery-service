import { Logger } from '@nestjs/common';
import { AvailabilityNotifier } from './availability.notifier';
import { NotificationsService, targetsOf } from './notifications.service';
import { ReconcileJob } from './reconcile.job';
import { query } from './testing/query-mock';

const livreur = { userId: 'c1', tenantId: '', roles: ['livreur'], token: 't' };
const manager = { userId: 'm1', tenantId: 'r1', roles: ['manager'], token: 't' };

describe('targetsOf', () => {
  it('gives a customer only their own notifications', () => {
    expect(targetsOf({ userId: 'u', tenantId: '', roles: ['user'], token: '' })).toEqual([{ kind: 'user', id: 'u' }]);
  });
  it('adds the restaurant for a manager with a tenant, not without', () => {
    expect(targetsOf(manager)).toEqual([{ kind: 'user', id: 'm1' }, { kind: 'restaurant', id: 'r1' }]);
    expect(targetsOf({ ...manager, tenantId: '' })).toEqual([{ kind: 'user', id: 'm1' }]);
  });
  it('adds the courier channels for a livreur', () => {
    expect(targetsOf(livreur)).toEqual([
      { kind: 'user', id: 'c1' },
      { kind: 'courier', id: 'c1' },
      { kind: 'couriers', id: 'all' },
    ]);
  });
});

describe('NotificationsService', () => {
  const notification = { id: 'n1', title: 'T', body: 'B', orderId: 'o1', status: 'S', link: '/l', at: '2026-01-01T00:00:00.000Z' };

  function setup() {
    const notifications = { updateOne: jest.fn(), find: jest.fn() };
    const reads = { findOne: jest.fn(), updateOne: jest.fn() };
    const gateway = { emitNotification: jest.fn() };
    return { notifications, reads, gateway, service: new NotificationsService(notifications as never, reads as never, gateway as never) };
  }

  it('stores once (upsert, $setOnInsert) with a retention by target and emits live', async () => {
    const { notifications, gateway, service } = setup();
    notifications.updateOne.mockReturnValue(query({}));
    await service.publish({ kind: 'couriers', id: 'all' }, notification);
    const [filter, update, options] = notifications.updateOne.mock.calls[0];
    expect(filter).toEqual({ targetKind: 'couriers', targetId: 'all', nid: 'n1' });
    expect(options).toEqual({ upsert: true });
    expect(update.$setOnInsert.expiresAt.getTime() - new Date(notification.at).getTime()).toBe(86_400_000);
    await service.publish({ kind: 'user', id: 'u1' }, notification);
    const user = notifications.updateOne.mock.calls[1][1].$setOnInsert;
    expect(user.expiresAt.getTime() - user.at.getTime()).toBe(30 * 86_400_000);
    expect(gateway.emitNotification).toHaveBeenCalledWith({ kind: 'user', id: 'u1' }, notification);
  });

  it('still emits live when storage fails', async () => {
    const { notifications, gateway, service } = setup();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    notifications.updateOne.mockReturnValue({ exec: () => Promise.reject(new Error('db down')) });
    await service.publish({ kind: 'user', id: 'u1' }, notification);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('db down'));
    expect(gateway.emitNotification).toHaveBeenCalledTimes(1);
  });

  it('lists newest first and flags what is read', async () => {
    const { notifications, reads, service } = setup();
    const q = query([
      { nid: 'a', title: 'A', body: 'b', orderId: 'o', status: 's', link: '/x', at: new Date('2026-01-02T00:00:00Z') },
      { nid: 'b', title: 'B', body: 'b', at: new Date('2026-01-01T00:00:00Z') },
    ]);
    notifications.find.mockReturnValue(q);
    reads.findOne.mockReturnValue(query({ lastReadAt: new Date('2026-01-01T12:00:00Z') }));
    const res = await service.list(livreur);
    expect(notifications.find.mock.calls[0][0].$or).toHaveLength(3);
    expect(res.unread).toBe(1);
    expect(res.items.map((i) => [i.id, i.read])).toEqual([['a', false], ['b', true]]);
    expect(res.items[1]).toMatchObject({ orderId: '', status: '' });
  });

  it('treats everything as unread without a read marker', async () => {
    const { notifications, reads, service } = setup();
    notifications.find.mockReturnValue(query([{ nid: 'a', title: 'A', body: 'b', at: new Date('2026-01-01T00:00:00Z') }]));
    reads.findOne.mockReturnValue(query(null));
    expect((await service.list(livreur)).unread).toBe(1);
  });

  it('marks read by upserting the timestamp', async () => {
    const { reads, service } = setup();
    reads.updateOne.mockReturnValue(query({}));
    await service.markRead(livreur);
    const [filter, update, options] = reads.updateOne.mock.calls[0];
    expect(filter).toEqual({ userId: 'c1' });
    expect(update.$set.lastReadAt).toBeInstanceOf(Date);
    expect(options).toEqual({ upsert: true });
  });
});

describe('AvailabilityNotifier', () => {
  const delivery = { orderId: 'o1', customerId: 'cu', restaurantId: 'r1' } as never;
  const view = { id: 'd1', orderId: 'o1', pickup: { address: '1 rue X' }, distanceKm: 2.5, courierFeeCents: 400, tipCents: 100 };

  function setup(withNotifications = true) {
    const gateway = { emitAvailable: jest.fn(), emitCancelled: jest.fn(), emitNotification: jest.fn() };
    const push = { notifyNewDelivery: jest.fn().mockResolvedValue(undefined) };
    const deliveries = { toAvailableView: jest.fn().mockReturnValue(view) };
    const notifications = { publish: jest.fn().mockResolvedValue(undefined) };
    const notifier = new AvailabilityNotifier(gateway as never, push as never, deliveries as never, withNotifications ? (notifications as never) : undefined);
    return { gateway, push, notifications, notifier };
  }

  it('emits, stores a formatted notification and pushes on a new delivery', async () => {
    const { gateway, push, notifications, notifier } = setup();
    await notifier.notifyNewDelivery(delivery);
    expect(gateway.emitAvailable).toHaveBeenCalledWith(view);
    const [target, n] = notifications.publish.mock.calls[0];
    expect(target).toEqual({ kind: 'couriers', id: 'all' });
    expect(n).toMatchObject({ id: 'available:d1', status: 'AVAILABLE', body: '1 rue X · 2,5 km · 5,00 €' });
    expect(push.notifyNewDelivery).toHaveBeenCalledWith(delivery);
  });

  it('works without the notifications service', async () => {
    const { gateway, push, notifier } = setup(false);
    await notifier.notifyNewDelivery(delivery);
    expect(gateway.emitAvailable).toHaveBeenCalled();
    expect(push.notifyNewDelivery).toHaveBeenCalled();
  });

  it('relays cancellations', () => {
    const { gateway, notifier } = setup();
    notifier.notifyCancelled(delivery);
    expect(gateway.emitCancelled).toHaveBeenCalledWith(delivery);
  });

  it('publishes assignment notifications, or emits them live without the service', () => {
    const a = setup();
    a.notifier.notifyAssigned(delivery);
    expect(a.notifications.publish.mock.calls.length).toBeGreaterThan(0);
    expect(a.gateway.emitNotification).not.toHaveBeenCalled();
    const b = setup(false);
    b.notifier.notifyAssigned(delivery);
    expect(b.gateway.emitNotification.mock.calls.length).toBe(a.notifications.publish.mock.calls.length);
  });
});

describe('ReconcileJob', () => {
  const saved = process.env.RECONCILE_INTERVAL_MS;
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.RECONCILE_INTERVAL_MS;
    else process.env.RECONCILE_INTERVAL_MS = saved;
  });

  function setup(findOneAndUpdate: jest.Mock) {
    const deliveries = { reconcile: jest.fn().mockResolvedValue([]) };
    const notifier = { notifyNewDelivery: jest.fn().mockResolvedValue(undefined) };
    const connection = { collection: jest.fn().mockReturnValue({ findOneAndUpdate }) };
    const job = new ReconcileJob(deliveries as never, notifier as never, connection as never);
    return { deliveries, notifier, connection, job };
  }
  it('does nothing when the lease is held elsewhere', async () => {
    const { deliveries, job } = setup(jest.fn().mockResolvedValue({ owner: 'someone-else' }));
    expect(await job.runOnce(1000)).toBe(0);
    expect(deliveries.reconcile).not.toHaveBeenCalled();
  });

  it('treats a duplicate key on upsert as a lease held elsewhere, rethrows others', async () => {
    const dup = setup(jest.fn().mockRejectedValue({ code: 11000 }));
    expect(await dup.job.runOnce(1)).toBe(0);
    const other = setup(jest.fn().mockRejectedValue(new Error('boom')));
    await expect(other.job.runOnce(1)).rejects.toThrow('boom');
  });

  it('reconciles and notifies each created delivery, tolerating notifier failures', async () => {
    const find = jest.fn();
    const { deliveries, notifier, job } = setup(find);
    find.mockImplementation(async (_f, u) => ({ owner: u.$set.owner }));
    deliveries.reconcile.mockResolvedValue(['d1', 'd2']);
    notifier.notifyNewDelivery.mockRejectedValueOnce(new Error('push down'));
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    expect(await job.runOnce(1000)).toBe(2);
    expect(notifier.notifyNewDelivery).toHaveBeenCalledTimes(2);
    expect(find.mock.calls[0][0]._id).toBe('delivery-reconcile');
  });

  it('skips the pass when reconciliation fails', async () => {
    const find = jest.fn();
    const { deliveries, job } = setup(find);
    find.mockImplementation(async (_f, u) => ({ owner: u.$set.owner }));
    deliveries.reconcile.mockRejectedValue(new Error('order-service down'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    expect(await job.runOnce(1000)).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('order-service down'));
  });

  it('schedules a periodic run, unless disabled, and stops on destroy', () => {
    jest.useFakeTimers();
    const find = jest.fn().mockImplementation(async (_f, u) => ({ owner: u.$set.owner }));
    process.env.RECONCILE_INTERVAL_MS = '0';
    const off = setup(find);
    off.job.onModuleInit();
    jest.advanceTimersByTime(120_000);
    expect(find).not.toHaveBeenCalled();

    process.env.RECONCILE_INTERVAL_MS = '5000';
    const on = setup(find);
    on.job.onModuleInit();
    jest.advanceTimersByTime(5000);
    expect(find).toHaveBeenCalledTimes(1);
    on.job.onModuleDestroy();
    jest.advanceTimersByTime(20_000);
    expect(find).toHaveBeenCalledTimes(1);
    off.job.onModuleDestroy();
  });
});
