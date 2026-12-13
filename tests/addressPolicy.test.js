import { describe, it, expect } from 'vitest';
import { checkAddress } from '../shared/addressPolicy.js';

describe('checkAddress: IPv4', () => {
  it.each([
    ['0.0.0.0', '"this network" (0.0.0.0/8)'],
    ['0.255.255.255', '"this network" (0.0.0.0/8)'],
    ['10.0.0.0', 'private (10.0.0.0/8)'],
    ['10.255.255.255', 'private (10.0.0.0/8)'],
    ['172.16.0.0', 'private (172.16.0.0/12)'],
    ['172.31.255.255', 'private (172.16.0.0/12)'],
    ['192.168.0.0', 'private (192.168.0.0/16)'],
    ['192.168.255.255', 'private (192.168.0.0/16)'],
    ['100.64.0.0', 'shared address space (CGNAT) (100.64.0.0/10)'],
    ['100.127.255.255', 'shared address space (CGNAT) (100.64.0.0/10)'],
    ['100.100.100.200', 'shared address space (CGNAT) (100.64.0.0/10)'],
    ['127.0.0.1', 'loopback (127.0.0.0/8)'],
    ['127.255.255.255', 'loopback (127.0.0.0/8)'],
    ['169.254.0.0', 'link-local (cloud metadata) (169.254.0.0/16)'],
    ['169.254.169.254', 'link-local (cloud metadata) (169.254.0.0/16)'],
    ['192.0.0.192', 'IETF protocol assignments (192.0.0.0/24)'],
    ['192.0.2.1', 'documentation (192.0.2.0/24)'],
    ['198.51.100.1', 'documentation (198.51.100.0/24)'],
    ['203.0.113.1', 'documentation (203.0.113.0/24)'],
    ['192.88.99.1', '6to4 relay (192.88.99.0/24)'],
    ['198.18.0.0', 'benchmarking (198.18.0.0/15)'],
    ['198.19.255.255', 'benchmarking (198.18.0.0/15)'],
    ['224.0.0.1', 'multicast (224.0.0.0/4)'],
    ['239.255.255.255', 'multicast (224.0.0.0/4)'],
    ['240.0.0.1', 'reserved (240.0.0.0/4)'],
    ['255.255.255.255', 'reserved (240.0.0.0/4)'],
  ])('blocks %s: %s', (ip, reason) => {
    expect(checkAddress(ip)).toBe(reason);
  });

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '1.0.0.1',
    '9.255.255.255',
    '11.0.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '126.255.255.255',
    '128.0.0.0',
    '169.253.255.255',
    '169.255.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '192.167.255.255',
    '192.169.0.0',
    '198.17.255.255',
    '198.20.0.0',
    '223.255.255.255',
  ])('allows the public address %s', (ip) => {
    expect(checkAddress(ip)).toBeNull();
  });
});

describe('checkAddress: IPv6', () => {
  it.each([
    ['::1', 'loopback (::1/128)'],
    ['fc00::1', 'unique local (fc00::/7)'],
    ['fd00:ec2::254', 'unique local (fc00::/7)'],
    ['fe80::1', 'link-local (fe80::/10)'],
    ['FE80::1', 'link-local (fe80::/10)'],
    ['ff02::1', 'multicast (ff00::/8)'],
    ['2001::1', 'IETF protocol assignments (2001::/23)'],
    ['2001:db8::1', 'documentation (2001:db8::/32)'],
    ['3fff:fff:ffff::1', 'documentation (3fff::/20)'],
    ['2002::1', '6to4 (2002::/16)'],
  ])('blocks %s: %s', (ip, reason) => {
    expect(checkAddress(ip)).toBe(reason);
  });

  it.each(['::', '::127.0.0.1', '100::1', 'fec0::1', '64:ff9b::a00:1', '64:ff9b:1::1', '4000::1', 'e000::1'])(
    'blocks %s because it is outside global unicast 2000::/3',
    (ip) => {
      expect(checkAddress(ip)).toBe('not global unicast (outside 2000::/3)');
    },
  );

  it.each(['2606:4700::1111', '2a00:1450:4001::200e', '2001:4860:4860::8888', '2400:cb00::1'])(
    'allows the global unicast address %s',
    (ip) => {
      expect(checkAddress(ip)).toBeNull();
    },
  );
});

describe('checkAddress: IPv4-mapped IPv6', () => {
  it.each([
    ['::ffff:127.0.0.1', 'loopback (127.0.0.0/8)'],
    ['::ffff:7f00:1', 'loopback (127.0.0.0/8)'],
    ['::ffff:10.0.0.1', 'private (10.0.0.0/8)'],
    ['::ffff:a00:1', 'private (10.0.0.0/8)'],
    ['::ffff:169.254.169.254', 'link-local (cloud metadata) (169.254.0.0/16)'],
    ['::ffff:0.0.0.0', '"this network" (0.0.0.0/8)'],
  ])('checks %s with the IPv4 rules: %s', (ip, reason) => {
    expect(checkAddress(ip)).toBe(reason);
  });

  it('allows a mapped public IPv4 address', () => {
    expect(checkAddress('::ffff:8.8.8.8')).toBeNull();
    expect(checkAddress('::ffff:808:808')).toBeNull();
  });
});

describe('checkAddress: allowLoopback (ALLOW_LOCAL_HTTP=true)', () => {
  it.each(['127.0.0.1', '127.255.255.254', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1'])('allows loopback %s', (ip) => {
    expect(checkAddress(ip, { allowLoopback: true })).toBeNull();
  });

  it.each([
    ['10.0.0.1', 'private (10.0.0.0/8)'],
    ['192.168.1.1', 'private (192.168.0.0/16)'],
    ['169.254.169.254', 'link-local (cloud metadata) (169.254.0.0/16)'],
    ['0.0.0.0', '"this network" (0.0.0.0/8)'],
    ['fc00::1', 'unique local (fc00::/7)'],
    ['fe80::1', 'link-local (fe80::/10)'],
    ['::ffff:10.0.0.1', 'private (10.0.0.0/8)'],
    ['::', 'not global unicast (outside 2000::/3)'],
  ])('still blocks %s: %s', (ip, reason) => {
    expect(checkAddress(ip, { allowLoopback: true })).toBe(reason);
  });

  it('blocks loopback without the option, and with allowLoopback false', () => {
    expect(checkAddress('127.0.0.1')).toBe('loopback (127.0.0.0/8)');
    expect(checkAddress('::1', { allowLoopback: false })).toBe('loopback (::1/128)');
  });
});

describe('checkAddress: not an IP address', () => {
  it.each(['', 'abc', 'localhost', '1.2.3', '01.2.3.4', ' 8.8.8.8', '8.8.8.8 ', '256.0.0.1', '[::1]', 'http://8.8.8.8'])(
    'blocks %j',
    (ip) => {
      expect(checkAddress(ip)).toBe('not an IP address');
    },
  );

  it.each([null, undefined, 2130706433, {}])('blocks the non-string %j', (ip) => {
    expect(checkAddress(ip)).toBe('not an IP address');
  });
});
