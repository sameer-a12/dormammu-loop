import net from 'node:net';

const IPV4_RANGES = [
  { range: '127.0.0.0/8', label: 'loopback', loopback: true },
  { range: '0.0.0.0/8', label: '"this network"' },
  { range: '10.0.0.0/8', label: 'private' },
  { range: '172.16.0.0/12', label: 'private' },
  { range: '192.168.0.0/16', label: 'private' },
  { range: '100.64.0.0/10', label: 'shared address space (CGNAT)' },
  { range: '169.254.0.0/16', label: 'link-local (cloud metadata)' },
  { range: '192.0.0.0/24', label: 'IETF protocol assignments' },
  { range: '192.0.2.0/24', label: 'documentation' },
  { range: '198.51.100.0/24', label: 'documentation' },
  { range: '203.0.113.0/24', label: 'documentation' },
  { range: '192.88.99.0/24', label: '6to4 relay' },
  { range: '198.18.0.0/15', label: 'benchmarking' },
  { range: '224.0.0.0/4', label: 'multicast' },
  { range: '240.0.0.0/4', label: 'reserved' },
];

const IPV6_RANGES = [
  { range: '::1/128', label: 'loopback', loopback: true },
  { range: 'fc00::/7', label: 'unique local' },
  { range: 'fe80::/10', label: 'link-local' },
  { range: 'ff00::/8', label: 'multicast' },
  { range: '2001::/23', label: 'IETF protocol assignments' },
  { range: '2001:db8::/32', label: 'documentation' },
  { range: '3fff::/20', label: 'documentation' },
  { range: '2002::/16', label: '6to4' },
];

function withBlockList(rows, type) {
  return Object.freeze(
    rows.map((row) => {
      const [network, prefix] = row.range.split('/');
      const list = new net.BlockList();
      list.addSubnet(network, Number(prefix), type);
      return Object.freeze({ ...row, list });
    }),
  );
}

const IPV4_TABLE = withBlockList(IPV4_RANGES, 'ipv4');
const IPV6_TABLE = withBlockList(IPV6_RANGES, 'ipv6');
const [IPV4_MAPPED] = withBlockList([{ range: '::ffff:0:0/96' }], 'ipv6');
const [GLOBAL_UNICAST] = withBlockList([{ range: '2000::/3' }], 'ipv6');

function findRange(table, ip, type) {
  return table.find((row) => row.list.check(ip, type)) ?? null;
}

export function checkAddress(ip, { allowLoopback = false } = {}) {
  const family = typeof ip === 'string' ? net.isIP(ip) : 0;
  if (family === 0) return 'not an IP address';

  const type = family === 4 ? 'ipv4' : 'ipv6';
  const isIPv4 = family === 4 || IPV4_MAPPED.list.check(ip, 'ipv6');
  const row = findRange(isIPv4 ? IPV4_TABLE : IPV6_TABLE, ip, type);

  if (row) {
    if (row.loopback && allowLoopback) return null;
    return `${row.label} (${row.range})`;
  }
  if (!isIPv4 && !GLOBAL_UNICAST.list.check(ip, 'ipv6')) {
    return 'not global unicast (outside 2000::/3)';
  }
  return null;
}
