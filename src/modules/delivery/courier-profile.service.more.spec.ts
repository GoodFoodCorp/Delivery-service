import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CourierProfileInput, CourierProfileService } from './courier-profile.service';
import { CourierVehicleType } from './entities/courier-profile.schema';
import { argsOf, query } from './testing/query-mock';

const IBAN = 'FR14 2004 1010 0505 0001 3M02 606';
const valid: CourierProfileInput = {
  vehicleType: CourierVehicleType.Bike,
  siret: '123456789',
  city: ' Paris ',
  iban: IBAN,
  hasBagEquipped: true,
};

function setup() {
  const model = { findOne: jest.fn(), findOneAndUpdate: jest.fn(), find: jest.fn(), updateMany: jest.fn() };
  return { model, service: new CourierProfileService(model as never) };
}

describe('CourierProfileService.get', () => {
  it('returns the profile view', async () => {
    const { model, service } = setup();
    model.findOne.mockReturnValue(
      query({ _id: 'p1', userId: 'u1', vehicleType: 'bike', siret: 's', city: 'c', hasBagEquipped: true, isAvailable: false }),
    );
    expect(await service.get('u1')).toEqual({
      id: 'p1', userId: 'u1', vehicleType: 'bike', siret: 's', city: 'c', hasBagEquipped: true, isAvailable: false,
    });
  });

  it('404s without profile', async () => {
    const { model, service } = setup();
    model.findOne.mockReturnValue(query(null));
    await expect(service.get('u1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('CourierProfileService.apply validation', () => {
  it.each([
    ['unknown vehicle', { vehicleType: 'boat' as never }],
    ['bad siret', { siret: '12' }],
    ['missing siret', { siret: undefined as never }],
    ['blank city', { city: '  ' }],
    ['blank iban', { iban: ' ' }],
    ['invalid iban', { iban: 'FR00 1234' }],
    ['no bag', { hasBagEquipped: false }],
    ['car without licence', { vehicleType: CourierVehicleType.Car }],
    ['scooter with blank licence', { vehicleType: CourierVehicleType.Scooter, drivingLicenseNumber: ' ' }],
  ])('rejects %s', async (_n, patch) => {
    const { model, service } = setup();
    await expect(service.apply('u1', { ...valid, ...patch })).rejects.toBeInstanceOf(BadRequestException);
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('upserts a valid profile with trimmed city and normalized IBAN', async () => {
    const { model, service } = setup();
    model.findOneAndUpdate.mockReturnValue(
      query({ _id: 'p1', userId: 'u1', vehicleType: 'car', siret: '123456789', city: 'Paris', hasBagEquipped: true, isAvailable: false }),
    );
    const res = await service.apply('u1', { ...valid, vehicleType: CourierVehicleType.Car, drivingLicenseNumber: 'L1' });
    const [filter, update, options] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ userId: 'u1' });
    expect(update).toMatchObject({ userId: 'u1', city: 'Paris', iban: 'FR1420041010050500013M02606' });
    expect(options).toMatchObject({ upsert: true, new: true });
    expect(res.id).toBe('p1');
  });
});

describe('CourierProfileService misc', () => {
  it('404s when the profile vanished (availability, iban, token, location)', async () => {
    const { model, service } = setup();
    model.findOneAndUpdate.mockReturnValue(query(null));
    await expect(service.setIban('u1', IBAN)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.setPushToken('u1', 'ExponentPushToken[abc]')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.setLocation('u1', 1, 2)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects an invalid push token and accepts Expo ones', async () => {
    const { model, service } = setup();
    await expect(service.setPushToken('u1', 'nope')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.setPushToken('u1', undefined as never)).rejects.toBeInstanceOf(BadRequestException);
    model.findOneAndUpdate.mockReturnValue(query({}));
    expect(await service.setPushToken('u1', 'ExpoPushToken[abc]')).toEqual({ ok: true });
    expect(model.findOneAndUpdate).toHaveBeenCalledWith({ userId: 'u1' }, { pushToken: 'ExpoPushToken[abc]' }, { new: true });
  });

  it('validates and stores the location as a GeoJSON point (lng, lat)', async () => {
    const { model, service } = setup();
    for (const [lat, lng] of [[NaN, 0], [91, 0], [0, 181], [0, Infinity]]) {
      await expect(service.setLocation('u1', lat, lng)).rejects.toBeInstanceOf(BadRequestException);
    }
    model.findOneAndUpdate.mockReturnValue(query({}));
    expect(await service.setLocation('u1', 48.8, 2.3)).toEqual({ ok: true });
    expect(model.findOneAndUpdate.mock.calls[0][1].lastLocation).toEqual({ type: 'Point', coordinates: [2.3, 48.8] });
  });

  it('creates a minimal profile on setAvailability/setIban for livreurs only', async () => {
    const { model, service } = setup();
    model.findOneAndUpdate.mockReturnValue(query({ _id: 'p', userId: 'u1' }));
    await service.setIban('u1', IBAN, true);
    expect(model.findOneAndUpdate.mock.calls[0][1].$setOnInsert).toEqual({ siret: '', city: '' });
    await service.setIban('u1', IBAN, false);
    expect(model.findOneAndUpdate.mock.calls[1][1].$setOnInsert).toBeUndefined();
    await service.setAvailability('u1', true, true);
    expect(model.findOneAndUpdate.mock.calls[2][1].$setOnInsert).toEqual({ siret: '', city: '', iban: '' });
  });

  it('reads the vehicle, null without profile', async () => {
    const { model, service } = setup();
    model.findOne.mockReturnValueOnce(query({ vehicleType: 'ebike' })).mockReturnValueOnce(query(null));
    expect(await service.vehicleOf('u1')).toBe('ebike');
    expect(await service.vehicleOf('u2')).toBeNull();
  });

  it('lists every available courier with a token when there is no pickup point', async () => {
    const { model, service } = setup();
    model.find.mockReturnValue(query([{ userId: 'u1', pushToken: 'T1' }]));
    expect(await service.listPushTargets()).toEqual([{ userId: 'u1', pushToken: 'T1' }]);
    expect(model.find).toHaveBeenCalledWith({ isAvailable: true, pushToken: { $ne: null } });
  });

  it('targets nearby couriers plus those without a recent position', async () => {
    const { model, service } = setup();
    model.find
      .mockReturnValueOnce(query([{ userId: 'near', pushToken: 'T1' }]))
      .mockReturnValueOnce(query([{ userId: 'unknown', pushToken: 'T2' }]));
    const targets = await service.listPushTargets({ lat: 48, lng: 2, radiusKm: 6378.1 });
    expect(targets.map((t) => t.userId)).toEqual(['near', 'unknown']);
    const nearFilter = model.find.mock.calls[0][0];
    expect(nearFilter.lastLocation.$geoWithin.$centerSphere).toEqual([[2, 48], 1]);
    expect(model.find.mock.calls[1][0].$or).toHaveLength(2);
  });

  it('clears push tokens, doing nothing for an empty list', async () => {
    const { model, service } = setup();
    await service.clearPushTokens([]);
    expect(model.updateMany).not.toHaveBeenCalled();
    model.updateMany.mockReturnValue(query({}));
    await service.clearPushTokens(['T1']);
    expect(model.updateMany).toHaveBeenCalledWith({ pushToken: { $in: ['T1'] } }, { pushToken: null });
    expect(argsOf(query(1), 'x')).toBeUndefined();
  });
});
