import { ArgumentsHost, ExecutionContext, ForbiddenException, HttpException, Logger } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { of } from 'rxjs';
import { loadConfig } from '../core/config/configuration';
import { DbService } from '../core/db/db.service';
import { HealthController } from '../modules/health/health.controller';
import { ROLES_KEY, extractToken } from './auth.util';
import { CurrentActor } from './decorators/current-actor.decorator';
import { Roles } from './decorators/roles.decorator';
import { DomainError } from './errors';
import { GlobalExceptionFilter } from './filters/global-exception.filter';
import { RequestIdInterceptor } from './interceptors/request-id.interceptor';

describe('GlobalExceptionFilter', () => {
  function run(exception: unknown) {
    const res = {
      getHeader: jest.fn().mockReturnValue('rid-1'),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ method: 'GET', url: '/x' }) }),
    } as unknown as ArgumentsHost;
    new GlobalExceptionFilter().catch(exception, host);
    return res;
  }

  it.each([
    [DomainError.validation('bad'), 400],
    [DomainError.notFound('missing'), 404],
    [DomainError.forbidden('no'), 403],
    [DomainError.conflict('clash'), 409],
  ])('maps domain error %#', (error, status) => {
    const res = run(error);
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith({ error: error.message, request_id: 'rid-1' });
  });

  it('keeps the message of an HttpException (object or string body)', () => {
    const forbidden = run(new ForbiddenException('insufficient role'));
    expect(forbidden.status).toHaveBeenCalledWith(403);
    expect(forbidden.json).toHaveBeenCalledWith({ error: 'insufficient role', request_id: 'rid-1' });

    const plain = run(new HttpException('teapot', 418));
    expect(plain.status).toHaveBeenCalledWith(418);
    expect(plain.json).toHaveBeenCalledWith({ error: 'teapot', request_id: 'rid-1' });
  });

  it('falls back to the exception message when the body has none', () => {
    const res = run(new HttpException({ foo: 'bar' }, 400));
    expect(res.json).toHaveBeenCalledWith({ error: 'Http Exception', request_id: 'rid-1' });
  });

  it('hides the details of unexpected errors', () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const res = run(new Error('db password leaked'));
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'internal server error', request_id: 'rid-1' });
  });

  it('survives a non-error throw', () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    expect(run(undefined).status).toHaveBeenCalledWith(500);
  });
});

describe('RequestIdInterceptor', () => {
  function run(headers: Record<string, string>) {
    const req = { headers };
    const res = { setHeader: jest.fn() };
    const context = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as ExecutionContext;
    const next = { handle: jest.fn().mockReturnValue(of('done')) };
    const out = new RequestIdInterceptor().intercept(context, next);
    return { req, res, next, out };
  }

  it('propagates an incoming request id', () => {
    const { req, res, next } = run({ 'x-request-id': 'abc' });
    expect(req.headers['x-request-id']).toBe('abc');
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', 'abc');
    expect(next.handle).toHaveBeenCalled();
  });

  it('creates one when absent', () => {
    const { req, res } = run({});
    expect(req.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', req.headers['x-request-id']);
  });
});

describe('decorators', () => {
  it('Roles stores the role slugs under ROLES_KEY', () => {
    class Ctl {
      @Roles('a', 'b')
      m() {}
    }
    expect(Reflect.getMetadata(ROLES_KEY, Ctl.prototype.m)).toEqual(['a', 'b']);
  });

  it('CurrentActor returns the actor set on the request', () => {
    class Ctl {
      m(@CurrentActor() actorArg: unknown) {
        return actorArg;
      }
    }
    const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, Ctl, 'm');
    const factory = Object.values<{ factory: (d: unknown, c: unknown) => unknown }>(meta)[0].factory;
    const actor = { userId: 'u1' };
    expect(factory(undefined, { switchToHttp: () => ({ getRequest: () => ({ actor }) }) })).toBe(actor);
  });
});

describe('extractToken', () => {
  it('prefers the bearer header, then the cookie', () => {
    expect(extractToken({ headers: { authorization: 'Bearer t1', cookie: 'auth_token=t2' } } as never)).toBe('t1');
    expect(extractToken({ headers: { cookie: 'x=1; auth_token=t2' } } as never)).toBe('t2');
    expect(extractToken({ headers: {} } as never)).toBeUndefined();
  });
});

describe('loadConfig', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('requires JWT_SECRET', () => {
    delete process.env.JWT_SECRET;
    expect(() => loadConfig()).toThrow('JWT_SECRET is required');
  });

  it('applies defaults', () => {
    process.env.JWT_SECRET = 's';
    for (const k of ['PORT', 'LOG_LEVEL', 'MONGODB_URI', 'ORDER_SERVICE_URL', 'RABBITMQ_URL']) delete process.env[k];
    expect(loadConfig()).toEqual({
      port: 8084,
      logLevel: 'info',
      mongoUri: 'mongodb://localhost:27017/delivery_db',
      jwtSecret: 's',
      orderServiceUrl: 'http://order-service:8082',
      rabbitmqUrl: '',
    });
  });

  it('reads the environment', () => {
    process.env.JWT_SECRET = 's';
    process.env.PORT = '9000';
    process.env.RABBITMQ_URL = 'amqp://x';
    expect(loadConfig()).toMatchObject({ port: 9000, rabbitmqUrl: 'amqp://x' });
  });
});

describe('DbService and HealthController', () => {
  it('reports the connection state', () => {
    expect(new DbService({ readyState: 1 } as never).isConnected()).toBe(true);
    expect(new DbService({ readyState: 0 } as never).isConnected()).toBe(false);
  });

  it('is alive, and ready only when MongoDB is connected', () => {
    const db = { isConnected: jest.fn().mockReturnValue(true) };
    const ctl = new HealthController(db as never);
    expect(ctl.healthz()).toEqual({ status: 'ok' });
    expect(ctl.readyz()).toEqual({ status: 'ready' });
    db.isConnected.mockReturnValue(false);
    expect(() => ctl.readyz()).toThrow('mongodb unavailable');
  });
});
