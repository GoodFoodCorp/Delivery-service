import { DomainErrorCode } from '../../common/errors';
import { Actor } from '../../common/auth.util';
import { CourierProfileController } from './courier-profile.controller';
import { DeliveryController, parseNear } from './delivery.controller';
import { NotificationsController } from './notifications.controller';
import { WithdrawalStatus } from './entities/withdrawal.schema';
import { WithdrawalController } from './withdrawal.controller';

const actor: Actor = { userId: 'u1', tenantId: 't1', roles: ['livreur'], token: 'tok' };

describe('parseNear', () => {
  it('is null without coordinates', () => {
    expect(parseNear()).toBeNull();
  });

  it('parses coordinates with the default radius, capped at 30 km', () => {
    expect(parseNear('48.8', '2.3')).toEqual({ lat: 48.8, lng: 2.3, radiusKm: 5 });
    expect(parseNear('48.8', '2.3', '100')).toEqual({ lat: 48.8, lng: 2.3, radiusKm: 30 });
    expect(parseNear('48.8', '2.3', '2')).toMatchObject({ radiusKm: 2 });
  });

  it.each([
    ['48', undefined, undefined],
    ['abc', '2', undefined],
    ['91', '2', undefined],
    ['0', '181', undefined],
  ])('rejects invalid coordinates %s/%s', (lat, lng, r) => {
    expect(() => parseNear(lat, lng, r)).toThrow('lat and lng must be valid coordinates');
  });

  it.each(['0', '-1', 'x'])('rejects radius %s', (r) => {
    try {
      parseNear('1', '1', r);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toMatchObject({ code: DomainErrorCode.Validation, message: 'radiusKm must be positive' });
    }
  });
});

describe('DeliveryController', () => {
  function setup() {
    const deliveries = {
      listAvailable: jest.fn().mockResolvedValue('avail'),
      listMine: jest.fn().mockResolvedValue('mine'),
      accept: jest.fn().mockResolvedValue({ id: 'd1' }),
      release: jest.fn().mockResolvedValue('rel'),
      pickup: jest.fn().mockResolvedValue('pick'),
      dropoff: jest.fn().mockResolvedValue('drop'),
      rate: jest.fn().mockResolvedValue('rated'),
      routeOf: jest.fn().mockResolvedValue('route'),
      getById: jest.fn().mockResolvedValue('one'),
    };
    const withdrawals = { overview: jest.fn().mockResolvedValue('hist') };
    const notifier = { notifyAssigned: jest.fn() };
    return { deliveries, withdrawals, notifier, ctl: new DeliveryController(deliveries as never, withdrawals as never, notifier as never) };
  }

  it('delegates reads', async () => {
    const { ctl, deliveries } = setup();
    expect(await ctl.listAvailable(actor, '48', '2', '3')).toBe('avail');
    expect(deliveries.listAvailable).toHaveBeenCalledWith(actor, { lat: 48, lng: 2, radiusKm: 3 });
    expect(await ctl.listMine(actor)).toBe('mine');
    expect(await ctl.history(actor)).toBe('hist');
    expect(await ctl.route(actor, 'd1')).toBe('route');
    expect(await ctl.getById(actor, 'd1')).toBe('one');
  });

  it('notifies after a successful accept', async () => {
    const { ctl, notifier, deliveries } = setup();
    expect(await ctl.accept(actor, 'd1', 'rid')).toEqual({ id: 'd1' });
    expect(deliveries.accept).toHaveBeenCalledWith(actor, 'd1', 'rid');
    expect(notifier.notifyAssigned).toHaveBeenCalledWith({ id: 'd1' });
  });

  it('does not notify when accept fails', async () => {
    const { ctl, notifier, deliveries } = setup();
    deliveries.accept.mockRejectedValue(new Error('taken'));
    await expect(ctl.accept(actor, 'd1')).rejects.toThrow('taken');
    expect(notifier.notifyAssigned).not.toHaveBeenCalled();
  });

  it('delegates state changes with the request id', async () => {
    const { ctl, deliveries } = setup();
    await ctl.release(actor, 'd1', 'r');
    await ctl.pickup(actor, 'd1', 'r');
    await ctl.dropoff(actor, 'd1', { code: '1234' }, 'r');
    await ctl.dropoff(actor, 'd1', undefined as never, 'r');
    expect(deliveries.release).toHaveBeenCalledWith(actor, 'd1', 'r');
    expect(deliveries.pickup).toHaveBeenCalledWith(actor, 'd1', 'r');
    expect(deliveries.dropoff).toHaveBeenNthCalledWith(1, actor, 'd1', '1234', 'r');
    expect(deliveries.dropoff).toHaveBeenNthCalledWith(2, actor, 'd1', undefined, 'r');
  });

  it('converts the rating to a number', async () => {
    const { ctl, deliveries } = setup();
    await ctl.rate(actor, 'd1', { rating: '4' as never });
    expect(deliveries.rate).toHaveBeenCalledWith(actor, 'd1', 4);
    await ctl.rate(actor, 'd1', undefined as never);
    expect(deliveries.rate).toHaveBeenLastCalledWith(actor, 'd1', NaN);
  });
});

describe('CourierProfileController', () => {
  it('delegates to the service with the actor id', async () => {
    const profiles = {
      get: jest.fn().mockResolvedValue('p'),
      apply: jest.fn().mockResolvedValue('a'),
      setAvailability: jest.fn().mockResolvedValue('av'),
      setIban: jest.fn().mockResolvedValue('i'),
      setLocation: jest.fn().mockResolvedValue('l'),
      setPushToken: jest.fn().mockResolvedValue('t'),
    };
    const ctl = new CourierProfileController(profiles as never);
    await ctl.get(actor);
    await ctl.apply(actor, { siret: '1' } as never);
    await ctl.availability(actor, { isAvailable: true });
    await ctl.availability({ ...actor, roles: ['user'] }, { isAvailable: false });
    await ctl.iban(actor, { iban: 'X' });
    await ctl.location(actor, { lat: '1' as never, lng: '2' as never });
    await ctl.pushToken(actor, { pushToken: 'T' });
    expect(profiles.get).toHaveBeenCalledWith('u1');
    expect(profiles.apply).toHaveBeenCalledWith('u1', { siret: '1' });
    expect(profiles.setAvailability).toHaveBeenNthCalledWith(1, 'u1', true, true);
    expect(profiles.setAvailability).toHaveBeenNthCalledWith(2, 'u1', false, false);
    expect(profiles.setIban).toHaveBeenCalledWith('u1', 'X', true);
    expect(profiles.setLocation).toHaveBeenCalledWith('u1', 1, 2);
    expect(profiles.setPushToken).toHaveBeenCalledWith('u1', 'T');
  });
});

describe('WithdrawalController', () => {
  it('delegates and maps the admin status filter', async () => {
    const w = {
      request: jest.fn().mockResolvedValue('r'),
      earnings: jest.fn().mockResolvedValue('e'),
      list: jest.fn().mockResolvedValue('l'),
      adminList: jest.fn().mockResolvedValue('al'),
      markPaid: jest.fn().mockResolvedValue('mp'),
    };
    const ctl = new WithdrawalController(w as never);
    expect(await ctl.request(actor)).toBe('r');
    expect(await ctl.earnings(actor)).toBe('e');
    expect(await ctl.list(actor)).toBe('l');
    await ctl.adminList(actor, 'paid');
    await ctl.adminList(actor, 'PAID');
    await ctl.adminList(actor, 'other');
    await ctl.adminList(actor);
    expect(w.adminList.mock.calls.map((c) => c[1])).toEqual([
      WithdrawalStatus.Paid,
      WithdrawalStatus.Paid,
      WithdrawalStatus.Pending,
      WithdrawalStatus.Pending,
    ]);
    expect(await ctl.markPaid(actor, 'w1')).toBe('mp');
    expect(w.markPaid).toHaveBeenCalledWith(actor, 'w1');
  });
});

describe('NotificationsController', () => {
  it('lists and marks read', async () => {
    const n = { list: jest.fn().mockResolvedValue({ items: [], unread: 0 }), markRead: jest.fn().mockResolvedValue(undefined) };
    const ctl = new NotificationsController(n as never);
    expect(await ctl.list(actor)).toEqual({ items: [], unread: 0 });
    expect(await ctl.markRead(actor)).toBeUndefined();
    expect(n.markRead).toHaveBeenCalledWith(actor);
  });
});
