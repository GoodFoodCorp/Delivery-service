import { MongooseDeliveryRepository } from './delivery.repository';
import { DeliveryStatus } from './entities/delivery.schema';
import { WithdrawalStatus } from './entities/withdrawal.schema';
import { argsOf, query } from './testing/query-mock';
import { MongooseWithdrawalRepository } from './withdrawal.repository';

function deliveryRepo() {
  const deliveries = {
    findById: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
    findOneAndUpdate: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    create: jest.fn(),
    distinct: jest.fn(),
    aggregate: jest.fn(),
  };
  const positions = { create: jest.fn(), findOne: jest.fn() };
  return { deliveries, positions, repo: new MongooseDeliveryRepository(deliveries as never, positions as never) };
}

describe('MongooseDeliveryRepository', () => {
  it('finds by id and by order id', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.findById.mockReturnValue(query({ id: 1 }));
    deliveries.findOne.mockReturnValue(query({ id: 2 }));
    expect(await repo.findById('x')).toEqual({ id: 1 });
    expect(await repo.findByOrderId('o1')).toEqual({ id: 2 });
    expect(deliveries.findOne).toHaveBeenCalledWith({ orderId: 'o1' });
  });

  it('lists available deliveries oldest first without position', async () => {
    const { deliveries, repo } = deliveryRepo();
    const q = query(['a']);
    deliveries.find.mockReturnValue(q);
    expect(await repo.listAvailable(null, 10)).toEqual(['a']);
    expect(deliveries.find).toHaveBeenCalledWith({ status: DeliveryStatus.Unassigned });
    expect(argsOf(q, 'sort')).toEqual([{ createdAt: 1 }]);
    expect(argsOf(q, 'limit')).toEqual([10]);
  });

  it('lists available deliveries by distance around a point', async () => {
    const { deliveries, repo } = deliveryRepo();
    const q = query([]);
    deliveries.find.mockReturnValue(q);
    await repo.listAvailable({ lat: 48, lng: 2, radiusKm: 5 }, 20);
    const filter = deliveries.find.mock.calls[0][0];
    expect(filter.pickupLocation.$near.$geometry.coordinates).toEqual([2, 48]);
    expect(filter.pickupLocation.$near.$maxDistance).toBe(5000);
    expect(argsOf(q, 'sort')).toBeUndefined();
  });

  it('lists by courier and delivered trips', async () => {
    const { deliveries, repo } = deliveryRepo();
    const q = query(['d']);
    deliveries.find.mockReturnValue(q);
    await repo.listByCourier('c1', [DeliveryStatus.Assigned]);
    expect(deliveries.find).toHaveBeenLastCalledWith({ livreurId: 'c1', status: { $in: [DeliveryStatus.Assigned] } });
    await repo.listDeliveredByCourier('c1', 5);
    expect(deliveries.find).toHaveBeenLastCalledWith({ livreurId: 'c1', status: DeliveryStatus.Delivered });
    expect(argsOf(q, 'limit')).toEqual([5]);
    await repo.listLegacyDeliveredByCourier('c1');
    expect(deliveries.find).toHaveBeenLastCalledWith({
      livreurId: 'c1',
      status: DeliveryStatus.Delivered,
      courierFeeCents: null,
    });
  });

  it('creates deliveries and positions', async () => {
    const { deliveries, positions, repo } = deliveryRepo();
    deliveries.create.mockResolvedValue('d');
    positions.create.mockResolvedValue('p');
    expect(await repo.create({ orderId: 'o' })).toBe('d');
    const at = new Date();
    expect(await repo.addPosition('d1', 1, 2, at)).toBe('p');
    expect(positions.create).toHaveBeenCalledWith({ deliveryId: 'd1', lat: 1, lng: 2, timestamp: at });
  });

  it('reads the last position, newest first', async () => {
    const { positions, repo } = deliveryRepo();
    const q = query('last');
    positions.findOne.mockReturnValue(q);
    expect(await repo.lastPosition('d1')).toBe('last');
    expect(argsOf(q, 'sort')).toEqual([{ timestamp: -1 }]);
  });

  it('claims only an UNASSIGNED delivery', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.findOneAndUpdate.mockReturnValue(query(null));
    const at = new Date();
    expect(await repo.claim('d1', 'c1', at)).toBeNull();
    const [filter, update] = deliveries.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'd1', status: DeliveryStatus.Unassigned });
    expect(update.$set).toEqual({ status: DeliveryStatus.Assigned, livreurId: 'c1', assignedAt: at });
  });

  it('releases only a delivery assigned to this courier', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.findOneAndUpdate.mockReturnValue(query('ok'));
    await repo.release('d1', 'c1');
    const [filter, update] = deliveries.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'd1', status: DeliveryStatus.Assigned, livreurId: 'c1' });
    expect(update.$set).toEqual({ status: DeliveryStatus.Unassigned, livreurId: null, assignedAt: null });
  });

  it('transitions with a conditional update, the status winning over set', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.findOneAndUpdate.mockReturnValue(query('ok'));
    await repo.transition('d1', 'c1', [DeliveryStatus.Assigned], DeliveryStatus.PickedUp, { tipCents: 3 });
    await repo.transition('d1', 'c1', [DeliveryStatus.Assigned], DeliveryStatus.PickedUp);
    const [filter, update] = deliveries.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'd1', livreurId: 'c1', status: { $in: [DeliveryStatus.Assigned] } });
    expect(update.$set).toEqual({ tipCents: 3, status: DeliveryStatus.PickedUp });
    expect(deliveries.findOneAndUpdate.mock.calls[1][1].$set).toEqual({ status: DeliveryStatus.PickedUp });
  });

  it('cancels an order unless delivered or already cancelled', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.findOneAndUpdate.mockReturnValue(query('ok'));
    const at = new Date();
    await repo.cancelByOrder('o1', at);
    const [filter, update] = deliveries.findOneAndUpdate.mock.calls[0];
    expect(filter.status.$nin).toEqual([DeliveryStatus.Delivered, DeliveryStatus.Cancelled]);
    expect(update.$set).toEqual({ status: DeliveryStatus.Cancelled, cancelledAt: at });
  });

  it('keeps only string courier ids of active deliveries', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.distinct.mockReturnValue(query(['c1', null, 'c2', undefined]));
    expect(await repo.listActiveCourierIds()).toEqual(['c1', 'c2']);
  });

  it('aggregates earnings, with zeros when there is no trip', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.aggregate.mockReturnValueOnce(query([{ storedCents: 900, completedTrips: 3 }]));
    expect(await repo.earningsOf('c1')).toEqual({ storedCents: 900, completedTrips: 3 });
    deliveries.aggregate.mockReturnValueOnce(query([]));
    expect(await repo.earningsOf('c1')).toEqual({ storedCents: 0, completedTrips: 0 });
  });

  it('reads the handover code and counts attempts', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.findById.mockReturnValueOnce(query({ handoverCode: '1234' })).mockReturnValueOnce(query(null));
    expect(await repo.handoverCodeOf('d1')).toBe('1234');
    expect(await repo.handoverCodeOf('d2')).toBeNull();
    deliveries.findByIdAndUpdate.mockReturnValueOnce(query({ handoverAttempts: 2 })).mockReturnValueOnce(query(null));
    expect(await repo.recordHandoverAttempt('d1')).toBe(2);
    expect(await repo.recordHandoverAttempt('d2')).toBe(0);
  });

  it('rates once, on a delivered delivery of the customer', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.findOneAndUpdate.mockReturnValue(query('rated'));
    const at = new Date();
    expect(await repo.rate('d1', 'u1', 5, at)).toBe('rated');
    const [filter, update] = deliveries.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'd1', customerId: 'u1', status: DeliveryStatus.Delivered, rating: null });
    expect(update.$set).toEqual({ rating: 5, ratedAt: at });
  });

  it('averages ratings to one decimal', async () => {
    const { deliveries, repo } = deliveryRepo();
    deliveries.aggregate.mockReturnValueOnce(query([{ average: 4.666, count: 3 }]));
    expect(await repo.ratingOf('c1')).toEqual({ average: 4.7, count: 3 });
    deliveries.aggregate.mockReturnValueOnce(query([]));
    expect(await repo.ratingOf('c1')).toEqual({ average: null, count: 0 });
  });
});

describe('MongooseWithdrawalRepository', () => {
  function setup() {
    const model = { create: jest.fn(), find: jest.fn(), findById: jest.fn() };
    return { model, repo: new MongooseWithdrawalRepository(model as never) };
  }

  it('creates and saves', async () => {
    const { model, repo } = setup();
    model.create.mockResolvedValue('w');
    expect(await repo.create({ livreurId: 'c1' })).toBe('w');
    const save = jest.fn().mockResolvedValue('saved');
    expect(await repo.save({ save } as never)).toBe('saved');
  });

  it('lists a courier requests newest first', async () => {
    const { model, repo } = setup();
    const q = query(['w']);
    model.find.mockReturnValue(q);
    expect(await repo.listByCourier('c1')).toEqual(['w']);
    expect(model.find).toHaveBeenCalledWith({ livreurId: 'c1' });
    expect(argsOf(q, 'sort')).toEqual([{ requestedAt: -1 }]);
  });

  it('lists by status oldest first, with the IBAN', async () => {
    const { model, repo } = setup();
    const q = query(['w']);
    model.find.mockReturnValue(q);
    await repo.listByStatus(WithdrawalStatus.Pending);
    expect(model.find).toHaveBeenCalledWith({ status: WithdrawalStatus.Pending });
    expect(argsOf(q, 'select')).toEqual(['+iban']);
    expect(argsOf(q, 'sort')).toEqual([{ requestedAt: 1 }]);
  });

  it('finds by id with the IBAN', async () => {
    const { model, repo } = setup();
    const q = query('w');
    model.findById.mockReturnValue(q);
    expect(await repo.findById('w1')).toBe('w');
    expect(argsOf(q, 'select')).toEqual(['+iban']);
  });
});
