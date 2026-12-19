import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';
import { ROLES_KEY } from '../auth.util';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';

const SECRET = 'guard-secret-long-enough-for-hs256-signing';

function ctx(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => function handler() {},
    getClass: () => class Cls {},
  } as unknown as ExecutionContext;
}

function token(claims: Record<string, unknown> = {}) {
  return jwt.sign(
    { sub: 'u1', typ: 'access', iss: 'goodfood-auth', aud: 'goodfood-api', role_slugs: ['LIVREUR'], ...claims },
    SECRET,
    { algorithm: 'HS256', expiresIn: 60 },
  );
}

describe('JwtAuthGuard', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = SECRET;
  });
  const guard = new JwtAuthGuard();

  it('stores the actor on the request for a valid bearer token', () => {
    const req: { headers: Record<string, string>; actor?: { userId: string; roles: string[] } } = { headers: { authorization: `Bearer ${token()}` } };
    expect(guard.canActivate(ctx(req))).toBe(true);
    expect(req.actor).toMatchObject({ userId: 'u1', roles: ['livreur'] });
  });

  it('accepts the auth_token cookie', () => {
    const req: { headers: Record<string, string>; actor?: { userId: string; roles: string[] } } = { headers: { cookie: `a=b; auth_token=${token()}` } };
    expect(guard.canActivate(ctx(req))).toBe(true);
    expect(req.actor?.userId).toBe('u1');
  });

  it('refuses a request without token', () => {
    expect(() => guard.canActivate(ctx({ headers: {} }))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx({ headers: { cookie: 'a=b' } }))).toThrow('missing authentication token');
  });

  it('refuses an invalid token', () => {
    expect(() => guard.canActivate(ctx({ headers: { authorization: 'Bearer garbage' } }))).toThrow(
      'invalid or expired token',
    );
  });
});

describe('RolesGuard', () => {
  function guardWith(required: string[] | undefined) {
    const reflector = new Reflector();
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(required);
    return { guard: new RolesGuard(reflector), reflector };
  }

  it('lets everything through when no role is required', () => {
    expect(guardWith(undefined).guard.canActivate(ctx({}))).toBe(true);
    expect(guardWith([]).guard.canActivate(ctx({}))).toBe(true);
  });

  it('reads the roles metadata of the handler and the class', () => {
    const { guard, reflector } = guardWith(['livreur']);
    guard.canActivate(ctx({ actor: { roles: ['livreur'] } }));
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(ROLES_KEY, [expect.any(Function), expect.any(Function)]);
  });

  it('allows an actor holding one of the required roles', () => {
    expect(guardWith(['admin', 'livreur']).guard.canActivate(ctx({ actor: { roles: ['livreur'] } }))).toBe(true);
  });

  it('forbids an actor without the role or without actor', () => {
    expect(() => guardWith(['admin']).guard.canActivate(ctx({ actor: { roles: ['livreur'] } }))).toThrow(
      ForbiddenException,
    );
    expect(() => guardWith(['admin']).guard.canActivate(ctx({}))).toThrow('insufficient role');
  });
});
