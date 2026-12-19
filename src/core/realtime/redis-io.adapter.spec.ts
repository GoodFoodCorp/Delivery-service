import { Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createClient } from 'redis';
import { RedisIoAdapter } from './redis-io.adapter';

jest.mock('redis', () => ({ createClient: jest.fn() }));
jest.mock('@socket.io/redis-adapter', () => ({ createAdapter: jest.fn() }));

describe('RedisIoAdapter', () => {
  afterEach(() => jest.restoreAllMocks());

  function clients() {
    const sub = { on: jest.fn(), connect: jest.fn().mockResolvedValue(undefined) };
    const pub = { on: jest.fn(), connect: jest.fn().mockResolvedValue(undefined), duplicate: jest.fn().mockReturnValue(sub) };
    (createClient as jest.Mock).mockReturnValue(pub);
    (createAdapter as jest.Mock).mockReturnValue('ADAPTER');
    return { pub, sub };
  }

  function fakeServer() {
    return { adapter: jest.fn() };
  }

  it('connects two clients and logs their errors', async () => {
    const { pub, sub } = clients();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    await new RedisIoAdapter({} as never).connect('redis://x');
    expect(createClient).toHaveBeenCalledWith({ url: 'redis://x' });
    expect(pub.connect).toHaveBeenCalled();
    expect(sub.connect).toHaveBeenCalled();
    expect(createAdapter).toHaveBeenCalledWith(pub, sub);
    pub.on.mock.calls[0][1](new Error('p'));
    sub.on.mock.calls[0][1](new Error('s'));
    expect(warn).toHaveBeenCalledWith('redis pub error: p');
    expect(warn).toHaveBeenCalledWith('redis sub error: s');
  });

  it('forces websocket only and plugs the redis adapter once connected', async () => {
    clients();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const server = fakeServer();
    const create = jest.spyOn(IoAdapter.prototype, 'createIOServer').mockReturnValue(server as never);
    const adapter = new RedisIoAdapter({} as never);
    adapter.createIOServer(3000, { cors: { origin: 'x' } } as never);
    expect(create).toHaveBeenCalledWith(3000, { cors: { origin: 'x' }, transports: ['websocket'] });
    expect(server.adapter).not.toHaveBeenCalled();
    await adapter.connect('redis://x');
    adapter.createIOServer(3000);
    expect(server.adapter).toHaveBeenCalledWith('ADAPTER');
  });
});
