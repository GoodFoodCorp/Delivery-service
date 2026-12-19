import { Logger } from '@nestjs/common';
import { RestaurantsClient } from './restaurants.client';
import { OsrmRoutePlanner, locateOnRoute, remainingKm } from './routing';

function mockFetch(status: number, body: unknown = {}) {
  return jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
}

describe('OsrmRoutePlanner', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    delete process.env.ROUTING_DISABLED;
    process.env.ROUTING_BIKE_URL = 'http://bike/';
    process.env.ROUTING_CAR_URL = 'http://car';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...saved };
  });
  const pts = [{ lat: 48.1, lng: 2.1 }, { lat: 48.2, lng: 2.2 }];

  it('needs two points and can be disabled', async () => {
    const f = jest.spyOn(global, 'fetch');
    expect(await new OsrmRoutePlanner().route([pts[0]], 'bike')).toBeNull();
    process.env.ROUTING_DISABLED = 'true';
    expect(await new OsrmRoutePlanner().route(pts, 'bike')).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it('converts an OSRM answer to lat/lng, km and minutes, on the bike server by default', async () => {
    const f = mockFetch(200, {
      code: 'Ok',
      routes: [{ distance: 2500, duration: 600, geometry: { coordinates: [[2.1, 48.1], [2.2, 48.2]] } }],
    });
    const r = await new OsrmRoutePlanner().route(pts, null);
    expect(r).toEqual({ path: [[48.1, 2.1], [48.2, 2.2]], distanceKm: 2.5, durationMin: 10 });
    expect(f.mock.calls[0][0]).toBe('http://bike/route/v1/driving/2.100000,48.100000;2.200000,48.200000?overview=full&geometries=geojson');
  });

  it.each(['scooter', 'car'])('uses the car server for a %s', async (vehicle) => {
    const f = mockFetch(200, { code: 'NoRoute' });
    expect(await new OsrmRoutePlanner().route(pts, vehicle)).toBeNull();
    expect(String(f.mock.calls[0][0]).startsWith('http://car/route')).toBe(true);
  });

  it('answers null when there is no route', async () => {
    mockFetch(200, { code: 'Ok', routes: [] });
    expect(await new OsrmRoutePlanner().route(pts, 'bike')).toBeNull();
  });

  it('answers null on an HTTP error or a network failure', async () => {
    mockFetch(500);
    expect(await new OsrmRoutePlanner().route(pts, 'bike')).toBeNull();
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('timeout'));
    expect(await new OsrmRoutePlanner().route(pts, 'bike')).toBeNull();
  });
});

describe('route geometry helpers', () => {
  const path: [number, number][] = [[48, 2], [48.01, 2], [48.02, 2]];

  it('locates the nearest point of the route', () => {
    const { index, offKm } = locateOnRoute(path, { lat: 48.0101, lng: 2 });
    expect(index).toBe(1);
    expect(offKm).toBeLessThan(0.05);
  });

  it('returns index 0 and infinite distance on an empty path', () => {
    expect(locateOnRoute([], { lat: 0, lng: 0 })).toEqual({ index: 0, offKm: Infinity });
  });

  it('sums the remaining length from a point', () => {
    const whole = remainingKm(path, 0);
    expect(whole).toBeCloseTo(2.22, 1);
    expect(remainingKm(path, 1)).toBeCloseTo(whole / 2, 2);
    expect(remainingKm(path, 2)).toBe(0);
  });
});

describe('RestaurantsClient', () => {
  const body = { name: 'Chez Luigi', address: '1 rue X', city: 'Paris', latitude: 48.8, longitude: 2.3 };
  beforeEach(() => {
    process.env.FRANCHISE_SERVICE_URL = 'http://franchise//';
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('fetches and maps a restaurant, then serves it from cache', async () => {
    const f = mockFetch(200, body);
    const client = new RestaurantsClient();
    const expected = { name: 'Chez Luigi', address: '1 rue X, Paris', lat: 48.8, lng: 2.3 };
    expect(await client.get('r 1')).toEqual(expected);
    expect(await client.get('r 1')).toEqual(expected);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe('http://franchise/api/restaurants/r%201');
  });

  it('refetches after the cache expires', async () => {
    const f = mockFetch(200, body);
    const client = new RestaurantsClient();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    await client.get('r1');
    now.mockReturnValue(1_000 + 10 * 60 * 1000 + 1);
    await client.get('r1');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('falls back to the name when there is no address', async () => {
    mockFetch(200, { ...body, address: '', city: '', latitude: null, longitude: null });
    expect(await new RestaurantsClient().get('r1')).toEqual({ name: 'Chez Luigi', address: 'Chez Luigi', lat: null, lng: null });
  });

  it('answers null (and does not cache) on HTTP errors and outages', async () => {
    const client = new RestaurantsClient();
    mockFetch(404);
    expect(await client.get('r1')).toBeNull();
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('down'));
    expect(await client.get('r1')).toBeNull();
    mockFetch(200, body);
    expect(await client.get('r1')).not.toBeNull();
  });
});
