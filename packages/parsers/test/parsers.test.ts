// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  detectKind,
  guessCsvMapping,
  isSecretLine,
  parseCdp,
  parseCsv,
  parseCsvRows,
  parseEtherchannelSummary,
  parseInterfacesStatus,
  parseLldp,
  parseRunningConfig,
  parseText,
  parseVlanBrief,
  type ParseResult,
} from '../src/index.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures');
const fixtures = readdirSync(FIX).flatMap((dir) =>
  readdirSync(join(FIX, dir)).map((f) => ({ dir, f, path: join(FIX, dir, f) })),
);
const read = (rel: string) => readFileSync(join(FIX, rel), 'utf8');

function summarize(r: ParseResult) {
  return {
    kind: r.kind,
    local: r.localHostname ?? null,
    devices: r.devices.map((d) => ({ ...d, interfaces: d.interfaces.map((i) => ({ ...i })) })),
    links: r.links,
    vlans: r.vlans,
    vrfs: r.vrfs,
    annotations: r.annotations.length,
    warnings: r.warnings,
    unparsed: r.unparsedLines.length,
  };
}

describe('fixtures: every parser has at least five [FR-IMP-26]', () => {
  it('counts fixtures per parser', () => {
    const counts = new Map<string, number>();
    for (const { dir } of fixtures) counts.set(dir, (counts.get(dir) ?? 0) + 1);
    expect(counts.size).toBe(12);
    for (const [dir, n] of counts) expect(n, dir).toBeGreaterThanOrEqual(5);
    for (const dir of counts.keys())
      expect(
        fixtures.some((f) => f.dir === dir && f.f.includes('malformed')),
        dir,
      ).toBe(true);
  });
});

describe('golden outputs [FR-IMP-26]', () => {
  for (const { dir, f, path } of fixtures) {
    it(`${dir}/${f}`, () => {
      const r = parseText(readFileSync(path, 'utf8'), { fileName: f });
      expect(summarize(r)).toMatchSnapshot();
    });
  }
});

describe('auto-detect [FR-IMP-20]', () => {
  it.each([
    ['cdp/01-ios-two-neighbors.txt', 'cdp'],
    ['lldp/02-nxos.txt', 'lldp'],
    ['lldp/03-lldpctl.txt', 'lldp'],
    ['running-config/03-nxos.txt', 'running-config'],
    ['ip-interface-brief/03-nxos.txt', 'ip-interface-brief'],
    ['interfaces-status/02-nxos.txt', 'interfaces-status'],
    ['vlan-brief/01-ios.txt', 'vlan-brief'],
    ['etherchannel-summary/02-nxos.txt', 'etherchannel-summary'],
    ['drawio/02-compressed.drawio', 'drawio'],
    ['nmap/01-scan.xml', 'nmap'],
  ])('%s → %s', (rel, kind) => {
    expect(detectKind(read(rel))).toBe(kind);
  });

  it('uses file names for CSV, GNS3 and Containerlab', () => {
    expect(detectKind('a;b', 'x.csv')).toBe('csv');
    expect(detectKind('{}', 'lab.gns3')).toBe('gns3');
    expect(detectKind('name: x', 'lab.clab.yml')).toBe('containerlab');
    expect(detectKind('hello world')).toBeNull();
    expect(parseText('hello world').warnings[0]).toMatch(/Could not recognize/);
  });
});

describe('CDP [FR-IMP-01]', () => {
  it('builds devices and links from IOS output with a prompt', () => {
    const r = parseCdp(read('cdp/01-ios-two-neighbors.txt'));
    expect(r.localHostname).toBe('R1');
    expect(r.devices.find((d) => d.hostname === 'SW1')).toMatchObject({
      role: 'l3-switch',
      mgmtIp: '10.10.0.2',
      model: 'WS-C3850-24P',
      vendor: 'Cisco',
      osVersion: '16.12.4',
    });
    expect(r.devices.find((d) => d.hostname === 'R2')?.role).toBe('router');
    expect(r.links).toContainEqual({
      a: { hostname: 'R1', iface: 'GigabitEthernet0/1' },
      b: { hostname: 'SW1', iface: 'GigabitEthernet1/0/24' },
    });
  });

  it('handles NX-OS serial suffixes and System Name', () => {
    const r = parseCdp(read('cdp/02-nxos.txt'));
    expect(r.devices.map((d) => d.hostname)).toEqual(['N9K-1', 'N9K-2']);
    expect(r.links).toHaveLength(2);
  });

  it('needs the local device when there is no prompt', () => {
    const noPrompt = read('cdp/03-no-prompt-ap-and-phone.txt');
    expect(parseCdp(noPrompt).links).toHaveLength(0);
    const r = parseCdp(noPrompt, { localHostname: 'ACCESS-1' });
    expect(r.links).toHaveLength(2);
    expect(r.devices.find((d) => d.hostname === 'AP-FLOOR2')?.role).toBe('access-point');
    expect(r.devices.find((d) => d.hostname.startsWith('SEP'))?.role).toBe('ip-phone');
    expect(r.links.find((l) => l.b.hostname.startsWith('SEP'))?.b.iface).toBe('Port 1');
  });
});

describe('LLDP [FR-IMP-02]', () => {
  it('uses the Port Description when the Port ID is an ifIndex or a MAC address', () => {
    const text = [
      'SW1#show lldp neighbors detail',
      '------------------------------------------------',
      'Local Intf: Gi1/0/48',
      'Chassis id: 2c6b.f5aa.0001',
      'Port id: 527',
      'Port Description: ge-0/0/1',
      'System Name: EX1',
      '',
      '------------------------------------------------',
      'Local Intf: Gi1/0/47',
      'Chassis id: 2c6b.f5aa.0002',
      'Port id: 2c6b.f5aa.0002',
      'Port Description: Uplink to core',
      'System Name: HOST2',
    ].join('\n');
    const r = parseLldp(text);
    expect(r.links.map((l) => [l.b.hostname, l.b.iface])).toEqual([
      ['EX1', 'ge-0/0/1'],
      ['HOST2', undefined],
    ]);
  });

  it('parses IOS, NX-OS and lldpctl', () => {
    expect(parseLldp(read('lldp/01-ios.txt')).links).toEqual([
      {
        a: { hostname: 'SW1', iface: 'GigabitEthernet1/0/48' },
        b: { hostname: 'ACCESS-2', iface: 'GigabitEthernet1/0/1' },
      },
      {
        a: { hostname: 'SW1', iface: 'TenGigabitEthernet1/1/1' },
        b: { hostname: 'CORE1', iface: 'TenGigabitEthernet1/0/1' },
      },
    ]);
    expect(parseLldp(read('lldp/02-nxos.txt')).links[0]).toEqual({
      a: { hostname: 'N9K-1', iface: 'Ethernet1/1' },
      b: { hostname: 'LEAF-1', iface: 'Ethernet1/1' },
    });
    const ctl = parseLldp(read('lldp/03-lldpctl.txt'), { localHostname: 'srv17' });
    expect(ctl.links[0]).toEqual({
      a: { hostname: 'srv17', iface: 'eth0' },
      b: { hostname: 'tor-sw1', iface: 'Ethernet12' },
    });
    expect(ctl.devices.find((d) => d.hostname === 'tor-sw1')).toMatchObject({
      mgmtIp: '10.1.1.1',
      role: 'l3-switch',
    });
  });
});

describe('running-config [FR-IMP-03, FR-IMP-25]', () => {
  it('parses an access switch', () => {
    const r = parseRunningConfig(read('running-config/01-ios-access.txt'));
    const d = r.devices[0];
    expect(d).toMatchObject({
      hostname: 'ACCESS-1',
      role: 'l2-switch',
      mgmtIp: '10.99.0.11',
      vendor: 'Cisco',
      osVersion: '15.2',
    });
    const gi49 = d?.interfaces.find((i) => i.name === 'GigabitEthernet1/0/49');
    expect(gi49).toMatchObject({
      mode: 'trunk',
      nativeVlan: 99,
      allowedVlans: '10,20,99',
      channelGroup: { number: 1, mode: 'lacp-active' },
    });
    expect(d?.interfaces.find((i) => i.name === 'GigabitEthernet1/0/2')?.enabled).toBe(false);
    expect(r.vlans).toEqual([
      { number: 10, name: 'USERS' },
      { number: 20, name: 'VOICE' },
      { number: 99, name: 'MGMT' },
    ]);
  });

  it('parses a router with VRFs, secondaries, HSRP, sub-interfaces and routing', () => {
    const r = parseRunningConfig(read('running-config/02-ios-router.txt'));
    const d = r.devices[0];
    expect(d?.role).toBe('router');
    expect(d?.mgmtIp).toBe('10.255.0.1');
    const lan = d?.interfaces.find((i) => i.name === 'GigabitEthernet0/0/1');
    expect(lan?.ipv4).toEqual([
      { address: '10.0.0.2', prefix: 24, secondary: false },
      { address: '10.0.1.2', prefix: 24, secondary: true },
    ]);
    expect(lan?.fhrp).toEqual({ protocol: 'hsrp', group: 1, vip: '10.0.0.1' });
    expect(lan?.ipv6?.[0]).toMatchObject({ address: '2001:DB8:0:1::2', prefix: 64 });
    expect(d?.interfaces.find((i) => i.name === 'GigabitEthernet0/0/1.200')).toMatchObject({
      dot1q: 200,
      vrf: 'CUSTOMER-A',
    });
    expect(r.vrfs).toEqual([{ name: 'CUSTOMER-A', rd: '65000:100' }]);
    expect(d?.routing).toEqual([
      { protocol: 'ospf', value: '1' },
      { protocol: 'bgp', value: '65000' },
      { protocol: 'static', value: '' },
    ]);
  });

  it('parses NX-OS (switchname, CIDR addresses, vrf member, hsrp blocks)', () => {
    const d = parseRunningConfig(read('running-config/03-nxos.txt')).devices[0];
    expect(d).toMatchObject({ hostname: 'LEAF-1', role: 'l3-switch', mgmtIp: '192.168.100.11' });
    expect(d?.interfaces.find((i) => i.name === 'Vlan10')).toMatchObject({
      vrf: 'PROD',
      fhrp: { protocol: 'hsrp', group: 10, vip: '10.1.10.1' },
    });
    expect(d?.interfaces.find((i) => i.name === 'Ethernet1/1')).toMatchObject({
      mode: 'access',
      accessVlan: 10,
      speedMbps: 10000,
      duplex: 'full',
    });
  });

  it('handles allowed-VLAN add/remove/except', () => {
    const d = parseRunningConfig(read('running-config/04-trunk-add-remove.txt')).devices[0];
    expect(d?.interfaces.find((i) => i.name === 'TenGigabitEthernet1/1/1')?.allowedVlans).toBe('10,12,20,30');
    expect(d?.interfaces.find((i) => i.name === 'TenGigabitEthernet1/1/2')?.allowedVlans).toBe('100-4094');
    expect(d?.interfaces.find((i) => i.name === 'TenGigabitEthernet1/1/3')).toMatchObject({
      mode: 'routed',
      mtu: 9100,
    });
    expect(d?.interfaces.find((i) => i.name === 'Vlan10')?.fhrp).toEqual({
      protocol: 'vrrp',
      group: 10,
      vip: '10.10.0.254',
    });
  });

  it('never keeps secrets anywhere in the result', () => {
    for (const rel of ['running-config/01-ios-access.txt', 'running-config/02-ios-router.txt']) {
      const json = JSON.stringify(parseRunningConfig(read(rel)));
      for (const secret of ['$9$', 's3cr3t', '0822455D0A16', 'supersecret', 'mykey'])
        expect(json, `${rel}: ${secret}`).not.toContain(secret);
    }
    expect(parseRunningConfig(read('running-config/01-ios-access.txt')).warnings[0]).toMatch(
      /4 line\(s\) containing secrets/,
    );
    expect(isSecretLine(' neighbor 1.1.1.1 password x')).toBe(true);
    expect(isSecretLine(' description uplink')).toBe(false);
  });

  it('drops plain-text HSRP, VRRP and GLBP keys, and keeps the rest of the group', () => {
    const cfg = [
      'hostname R1',
      'interface Vlan10',
      ' ip address 10.0.10.2 255.255.255.0',
      ' standby 10 ip 10.0.10.1',
      ' standby 10 authentication HsrpPlain1',
      ' standby 2 authentication text HsrpText4',
      ' vrrp 5 authentication text VrrpPlain2',
      ' glbp 1 authentication text GlbpPlain3',
      'interface Vlan20',
      ' hsrp 20',
      '  authentication text NxosPlain5',
      '  ip 10.0.20.1',
      ' authentication port-control auto',
    ].join('\n');
    const r = parseRunningConfig(cfg);
    const json = JSON.stringify(r);
    for (const secret of ['HsrpPlain1', 'HsrpText4', 'VrrpPlain2', 'GlbpPlain3', 'NxosPlain5'])
      expect(json, secret).not.toContain(secret);
    expect(r.warnings.join(' ')).toMatch(/5 line\(s\) containing secrets/);
    const d = r.devices[0];
    expect(d?.interfaces.find((i) => i.name === 'Vlan10')?.fhrp).toMatchObject({
      group: 10,
      vip: '10.0.10.1',
    });
    expect(d?.interfaces.find((i) => i.name === 'Vlan20')?.fhrp).toMatchObject({
      group: 20,
      vip: '10.0.20.1',
    });
  });

  it('skips banner text, which can look like configuration', () => {
    const cfg = [
      'hostname SW1',
      'banner motd ^C',
      'interface Gi9/9/9',
      'Authorized access only',
      '^C',
      'banner login #Welcome#',
      'interface Gi1/0/1',
      ' description real',
    ].join('\n');
    const r = parseRunningConfig(cfg);
    expect(r.devices[0]?.interfaces.map((i) => i.name)).toEqual(['GigabitEthernet1/0/1']);
    expect(r.unparsedLines).toEqual([]);
  });

  it('keeps an empty allowed list empty, and reads NX-OS "force mode active" as LACP', () => {
    const cfg = [
      'hostname SW1',
      'interface Gi1/0/1',
      ' switchport mode trunk',
      ' switchport trunk allowed vlan none',
      'interface Gi1/0/2',
      ' switchport mode trunk',
      ' switchport trunk allowed vlan none',
      ' switchport trunk allowed vlan add 50',
      'interface Ethernet1/1',
      ' channel-group 10 force mode active',
    ].join('\n');
    const d = parseRunningConfig(cfg).devices[0];
    expect(d?.interfaces.find((i) => i.name === 'GigabitEthernet1/0/1')?.allowedVlans).toBe('none');
    expect(d?.interfaces.find((i) => i.name === 'GigabitEthernet1/0/2')?.allowedVlans).toBe('50');
    expect(d?.interfaces.find((i) => i.name === 'Ethernet1/1')?.channelGroup).toEqual({
      number: 10,
      mode: 'lacp-active',
    });
  });

  it('FR-IMP-22 reports unknown lines instead of failing', () => {
    const r = parseRunningConfig(read('running-config/05-malformed.txt'));
    expect(r.devices[0]?.hostname).toBe('BROKEN');
    expect(r.unparsedLines.map((u) => u.text)).toEqual(
      expect.arrayContaining([
        'ip address 10.0.0.1 999.255.255.0',
        'ip address banana',
        'frobnicate the widgets',
        'switchport access vlan abc',
      ]),
    );
  });
});

describe('show commands [FR-IMP-04]', () => {
  it('treats ports listed under several VLANs as trunks', () => {
    const d = parseVlanBrief(read('vlan-brief/02-nxos.txt')).devices[0];
    expect(d?.interfaces.find((i) => i.name === 'Ethernet1/49')).toMatchObject({
      mode: 'trunk',
      allowedVlans: '1,10,20',
    });
    expect(d?.interfaces.find((i) => i.name === 'Ethernet1/1')).toMatchObject({
      mode: 'access',
      accessVlan: 10,
    });
  });

  it('reads an IOS port under two VLANs as access with a voice VLAN, not a trunk', () => {
    const text = [
      'SW1#show vlan brief',
      '',
      'VLAN Name                             Status    Ports',
      '---- -------------------------------- --------- -------------------------------',
      '1    default                          active    Gi1/0/2',
      '10   DATA                             active    Gi1/0/1',
      '20   VOICE                            active    Gi1/0/1',
    ].join('\n');
    const r = parseVlanBrief(text);
    const port = r.devices[0]?.interfaces.find((i) => i.name === 'GigabitEthernet1/0/1');
    expect(port?.mode).toBe('access');
    expect(port?.allowedVlans).toBeUndefined();
    expect(r.warnings.join(' ')).toMatch(/GigabitEthernet1\/0\/1 is in VLANs 10 and 20/);
  });

  it('reads right-aligned "a-full a-1000" in show interfaces status', () => {
    const d = parseInterfacesStatus(read('interfaces-status/01-ios.txt')).devices[0];
    expect(d?.interfaces.find((i) => i.name === 'GigabitEthernet1/0/1')).toMatchObject({
      duplex: 'full',
      speedMbps: 1000,
    });
  });

  it('keeps port-channel members that wrap onto the next line', () => {
    const text = [
      'SW1#show etherchannel summary',
      'Group  Port-channel  Protocol    Ports',
      '------+-------------+-----------+-----------------------------------------------',
      '1      Po1(SU)         LACP      Gi1/0/1(P)  Gi1/0/2(P)  Gi1/0/3(P)',
      '                                 Gi2/0/1(P)  Gi2/0/2(P)',
      '2      Po2(SU)         -         Gi1/0/5(P)',
    ].join('\n');
    const r = parseEtherchannelSummary(text);
    const members = (n: number) =>
      r.devices[0]?.interfaces.filter((i) => i.channelGroup?.number === n).map((i) => i.name);
    expect(members(1)).toEqual([
      'GigabitEthernet1/0/1',
      'GigabitEthernet1/0/2',
      'GigabitEthernet1/0/3',
      'GigabitEthernet2/0/1',
      'GigabitEthernet2/0/2',
    ]);
    expect(members(2)).toEqual(['GigabitEthernet1/0/5']);
    expect(r.unparsedLines).toEqual([]);
  });
});

describe('CSV [FR-IMP-05]', () => {
  it('tokenizes quotes, BOM and separators', () => {
    expect(parseCsvRows('﻿a,"b ""c""","d,e"\n1;2\t3\r\n')).toEqual([
      ['a', 'b "c"', 'd,e'],
      ['1', '2', '3'],
    ]);
  });

  it('guesses column mappings and honors overrides', () => {
    expect(guessCsvMapping(['Hostname', 'Type', 'Management IP', 'Notes'])).toEqual([
      'hostname',
      'role',
      'mgmtIp',
      'ignore',
    ]);
    const r = parseCsv('Name,Kind\nX1,router\n', { mapping: ['hostname', 'ignore'] });
    expect(r.devices[0]).toEqual({ hostname: 'X1', interfaces: [] });
  });
});

describe('robustness [NFR-SEC-05]', () => {
  // Per-parser fuzzing lives in fuzz.test.ts.
  it('rejects oversized input with a warning', () => {
    const r = parseText('x'.repeat(21 * 1024 * 1024), {}, 'running-config');
    expect(r.warnings[0]).toMatch(/too large/);
  });

  it('parses a pathological line in linear time', () => {
    // Compare against a quarter of the input rather than a wall-clock limit, so a slow runner
    // (or coverage instrumentation) cannot fail it: linear work grows ~4×, quadratic ~16×.
    const run = (n: number) => {
      const t0 = performance.now();
      parseText(`${'interface '.repeat(n)}\n${'Device ID: '.repeat(n)}`, {}, 'running-config');
      parseText(`${'a,'.repeat(n * 10)}`, {}, 'csv');
      return performance.now() - t0;
    };
    run(5000); // warm up
    const small = Math.max(run(5000), 1);
    const big = run(20000);
    expect(big / small).toBeLessThan(10);
  });
});

describe('other formats', () => {
  const brief = (rel: string) => {
    const r = parseText(read(rel), { fileName: rel.split('/')[1] });
    return {
      kind: r.kind,
      devices: r.devices.map((d) => [d.hostname, d.role] as const),
      links: r.links.map((l) => [l.a.hostname, l.b.hostname] as const),
      annotations: r.annotations.length,
    };
  };

  it('FR-IMP-06 draw.io (plain and compressed): network shapes become devices, connectors links, the rest annotations', () => {
    expect(brief('drawio/01-uncompressed.drawio')).toEqual({
      kind: 'drawio',
      devices: [
        ['R1', 'router'],
        ['SW1', 'l2-switch'],
      ],
      links: [['R1', 'SW1']],
      annotations: 1,
    });
    expect(brief('drawio/02-compressed.drawio').devices).toEqual([
      ['FW1', 'firewall'],
      ['Internet', 'cloud'],
    ]);
  });

  it('NFR-SEC-03 draw.io HTML labels become plain text, never markup', () => {
    const xml = `<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
      <mxCell id="2" value="&lt;b&gt;R9&lt;/b&gt;&lt;img src=x onerror=alert(1)&gt;" style="shape=mxgraph.cisco.routers.router;html=1" vertex="1" parent="1"><mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell>
      <mxCell id="3" value="&lt;div&gt;Note&lt;script&gt;alert(2)&lt;/script&gt;&lt;/div&gt;" style="text;html=1" vertex="1" parent="1"><mxGeometry x="200" y="0" width="80" height="40" as="geometry"/></mxCell>
    </root></mxGraphModel></diagram></mxfile>`;
    const r = parseText(xml, { fileName: 'x.drawio' });
    expect(r.devices.map((d) => d.hostname)).toEqual(['R9']);
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/<(img|script|div|b)\b/i);
    expect(text).not.toContain('onerror');
  });

  it('FR-IMP-07 GNS3 projects: nodes and links with port names', () => {
    const r = parseText(read('gns3/01-basic.gns3'), { fileName: '01-basic.gns3' });
    expect(r.devices.map((d) => [d.hostname, d.role])).toEqual([
      ['R1', 'router'],
      ['Switch1', 'l2-switch'],
      ['PC1', 'workstation'],
    ]);
    expect(r.links.map((l) => `${l.a.hostname}:${l.a.iface}-${l.b.hostname}:${l.b.iface}`)).toEqual([
      'R1:FastEthernet0/0-Switch1:Ethernet0',
      'Switch1:Ethernet1-PC1:Ethernet0',
    ]);
  });

  it('FR-IMP-08 Containerlab topologies: nodes, management IPs and links', () => {
    const r = parseText(read('containerlab/01-srl.clab.yml'), { fileName: '01-srl.clab.yml' });
    expect(r.devices.map((d) => [d.hostname, d.role, d.mgmtIp])).toEqual([
      ['leaf1', 'l3-switch', '172.20.20.11'],
      ['leaf2', 'l3-switch', undefined],
      ['client1', 'server', undefined],
    ]);
    expect(r.links).toHaveLength(2);
    expect(r.links.every((l) => l.medium === 'virtual')).toBe(true);
  });

  it('FR-IMP-09 Nmap XML: live hosts become devices without links', () => {
    const r = parseText(read('nmap/01-scan.xml'), { fileName: '01-scan.xml' });
    expect(r.devices.map((d) => [d.hostname, d.mgmtIp])).toEqual([
      ['gw', '10.0.0.1'],
      ['10.0.0.5', '10.0.0.5'],
    ]);
    expect(r.links).toEqual([]);
  });
});
