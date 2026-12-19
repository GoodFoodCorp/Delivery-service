import { Logger } from '@nestjs/common';
import * as amqp from 'amqplib';
import { OrderNotificationsConsumer } from './order-notifications.consumer';
import { ORDER_EVENTS_EXCHANGE, ORDER_READY_DLQ, ORDER_READY_QUEUE, ORDER_ROUTING_KEYS } from './order-ready.event';
import { OrderReadyConsumer } from './order-ready.consumer';

jest.mock('amqplib', () => ({ connect: jest.fn() }));
jest.mock('./order-notifications', () => ({ orderNotifications: jest.fn() }));
import { orderNotifications } from './order-notifications';

function broker() {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const channel = {
    on: jest.fn(),
    assertExchange: jest.fn().mockResolvedValue(undefined),
    assertQueue: jest.fn().mockResolvedValue(undefined),
    bindQueue: jest.fn().mockResolvedValue(undefined),
    prefetch: jest.fn().mockResolvedValue(undefined),
    consume: jest.fn().mockResolvedValue(undefined),
    ack: jest.fn(),
    nack: jest.fn(),
  };
  const connection = {
    on: jest.fn((evt: string, cb: (...a: unknown[]) => void) => (handlers[evt] = cb)),
    createChannel: jest.fn().mockResolvedValue(channel),
    close: jest.fn().mockResolvedValue(undefined),
  };
  (amqp.connect as jest.Mock).mockResolvedValue(connection);
  return { channel, connection, handlers };
}

const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  process.env.RABBITMQ_URL = 'amqp://test';
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  (amqp.connect as jest.Mock).mockReset();
  (orderNotifications as jest.Mock).mockReset();
  delete process.env.RABBITMQ_URL;
});

describe('OrderReadyConsumer', () => {
  it('stays disabled without RABBITMQ_URL', () => {
    delete process.env.RABBITMQ_URL;
    new OrderReadyConsumer({} as never).onModuleInit();
    expect(amqp.connect).not.toHaveBeenCalled();
  });

  it('declares the topology with a dead-letter queue and binds every routing key', async () => {
    const { channel } = broker();
    const consumer = new OrderReadyConsumer({ handle: jest.fn() } as never);
    consumer.onModuleInit();
    await flush();
    expect(channel.assertExchange).toHaveBeenCalledWith(ORDER_EVENTS_EXCHANGE, 'topic', { durable: true });
    expect(channel.assertQueue).toHaveBeenCalledWith(ORDER_READY_DLQ, { durable: true });
    expect(channel.assertQueue).toHaveBeenCalledWith(ORDER_READY_QUEUE, {
      durable: true,
      arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': ORDER_READY_DLQ },
    });
    expect(channel.bindQueue).toHaveBeenCalledTimes(ORDER_ROUTING_KEYS.length);
    expect(channel.prefetch).toHaveBeenCalledWith(10);
    await consumer.onModuleDestroy();
  });

  it('acks handled messages and rejects failed ones without requeue', async () => {
    const { channel } = broker();
    const handle = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('bad payload'));
    const consumer = new OrderReadyConsumer({ handle } as never);
    consumer.onModuleInit();
    await flush();
    const onMessage = channel.consume.mock.calls[0][1];
    const ok = { content: Buffer.from('1') };
    const ko = { content: Buffer.from('2') };
    await onMessage(null);
    await onMessage(ok);
    await onMessage(ko);
    expect(channel.ack).toHaveBeenCalledWith(ok);
    expect(channel.nack).toHaveBeenCalledWith(ko, false, false);
    expect(channel.ack).toHaveBeenCalledTimes(1);
    await consumer.onModuleDestroy();
  });

  it('logs channel/connection errors, reconnects after a close, and stops on destroy', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const { channel, handlers, connection } = broker();
    const consumer = new OrderReadyConsumer({ handle: jest.fn() } as never);
    consumer.onModuleInit();
    await flush();
    channel.on.mock.calls[0][1](new Error('chan'));
    handlers.error(new Error('conn'));
    handlers.close();
    handlers.close();
    jest.advanceTimersByTime(5000);
    await flush();
    expect(amqp.connect).toHaveBeenCalledTimes(2);
    await consumer.onModuleDestroy();
    expect(connection.close).toHaveBeenCalled();
    handlers.close();
    jest.advanceTimersByTime(10_000);
    expect(amqp.connect).toHaveBeenCalledTimes(2);
  });

  it('retries when the broker is unreachable', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    (amqp.connect as jest.Mock).mockRejectedValueOnce(new Error('refused'));
    const consumer = new OrderReadyConsumer({ handle: jest.fn() } as never);
    consumer.onModuleInit();
    await flush();
    broker();
    jest.advanceTimersByTime(5000);
    await flush();
    expect(amqp.connect).toHaveBeenCalledTimes(2);
    await consumer.onModuleDestroy();
  });
});

describe('OrderNotificationsConsumer', () => {
  it('stays disabled without RABBITMQ_URL', () => {
    delete process.env.RABBITMQ_URL;
    new OrderNotificationsConsumer({} as never).onModuleInit();
    expect(amqp.connect).not.toHaveBeenCalled();
  });

  it('binds order.* on a queue whose messages expire after an hour', async () => {
    const { channel } = broker();
    const consumer = new OrderNotificationsConsumer({ publish: jest.fn() } as never);
    consumer.onModuleInit();
    await flush();
    expect(channel.assertQueue).toHaveBeenCalledWith('delivery.notifications', {
      durable: true,
      arguments: { 'x-message-ttl': 3_600_000 },
    });
    expect(channel.bindQueue).toHaveBeenCalledWith('delivery.notifications', ORDER_EVENTS_EXCHANGE, 'order.*');
    expect(channel.prefetch).toHaveBeenCalledWith(50);
    await consumer.onModuleDestroy();
  });

  it('publishes every notification then acks; a failing message is dropped but acked', async () => {
    const { channel } = broker();
    const publish = jest.fn().mockResolvedValue(undefined);
    (orderNotifications as jest.Mock)
      .mockReturnValueOnce([{ target: { kind: 'user', id: 'u1' }, notification: { id: 'n1' } }, { target: { kind: 'restaurant', id: 'r1' }, notification: { id: 'n2' } }])
      .mockImplementationOnce(() => {
        throw new Error('malformed');
      });
    const consumer = new OrderNotificationsConsumer({ publish } as never);
    consumer.onModuleInit();
    await flush();
    const onMessage = channel.consume.mock.calls[0][1];
    const a = { content: Buffer.from('a') };
    const b = { content: Buffer.from('b') };
    await onMessage(null);
    await onMessage(a);
    await onMessage(b);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledWith({ kind: 'user', id: 'u1' }, { id: 'n1' });
    expect(channel.ack).toHaveBeenCalledWith(a);
    expect(channel.ack).toHaveBeenCalledWith(b);
    expect(channel.nack).not.toHaveBeenCalled();
    await consumer.onModuleDestroy();
  });

  it('reconnects after the connection closes or the broker is down, and stops on destroy', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    (amqp.connect as jest.Mock).mockRejectedValueOnce(new Error('refused'));
    const consumer = new OrderNotificationsConsumer({ publish: jest.fn() } as never);
    consumer.onModuleInit();
    await flush();
    const { handlers, channel, connection } = broker();
    jest.advanceTimersByTime(5000);
    await flush();
    expect(amqp.connect).toHaveBeenCalledTimes(2);
    channel.on.mock.calls[0][1](new Error('chan'));
    handlers.error(new Error('conn'));
    handlers.close();
    jest.advanceTimersByTime(5000);
    await flush();
    expect(amqp.connect).toHaveBeenCalledTimes(3);
    await consumer.onModuleDestroy();
    expect(connection.close).toHaveBeenCalled();
  });
});
