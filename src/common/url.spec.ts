import { trimTrailingSlashes } from './url';

describe('trimTrailingSlashes', () => {
  it.each([
    ['http://a:1', 'http://a:1'],
    ['http://a:1/', 'http://a:1'],
    ['http://a:1///', 'http://a:1'],
    ['http://a/b/', 'http://a/b'],
    ['///', ''],
    ['', ''],
  ])('%j -> %j', (input, expected) => {
    expect(trimTrailingSlashes(input)).toBe(expected);
  });
});
