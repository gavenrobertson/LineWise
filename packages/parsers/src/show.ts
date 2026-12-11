// SPDX-License-Identifier: Apache-2.0
/**
 * Tabular "show" command parsers (FR-IMP-04): `show ip interface brief`,
 * `show interfaces status`, `show vlan brief`, `show etherchannel summary`
 * (IOS and NX-OS `show port-channel summary`).
 */
import { formatVlanList, normalizeInterfaceName } from '@linewise/core';
import {
  emptyResult,
  type ParseOptions,
  type ParseResult,
  type ParsedDevice,
  type SourceKind,
} from './types.ts';
import { getOrAddInterface, hostnameFromPrompt, speedFromText, splitLines } from './util.ts';

function start(kind: SourceKind, lines: string[], opts: ParseOptions): { r: ParseResult; dev: ParsedDevice } {
  const host = opts.localHostname ?? hostnameFromPrompt(lines) ?? '';
  const r = emptyResult(kind, host || undefined);
  const dev: ParsedDevice = { hostname: host, interfaces: [] };
  if (!host) r.warnings.push('The output has no prompt; choose the device it came from.');
  return { r, dev };
}

const looksLikeInterface = (s: string) => normalizeInterfaceName(s).type !== 'other';

export function parseIpInterfaceBrief(text: string, opts: ParseOptions = {}): ParseResult {
  const lines = splitLines(text);
  const { r, dev } = start('ip-interface-brief', lines, opts);
  lines.forEach((raw, idx) => {
    const l = raw.trim();
    if (!l || /^Interface\s+IP-Address/i.test(l) || /^[\w.-]+[#>]/.test(l)) return;
    const m =
      /^(\S+)\s+(\S+)\s+(?:YES|NO)\s+\S+\s+(administratively down|up|down|deleted)\s+(up|down)/i.exec(l) ??
      /^(\S+)\s+(\S+)\s+protocol-(up|down)\/link-(up|down)\/admin-(up|down)/i.exec(l);
    if (!m || !looksLikeInterface(m[1] ?? '')) {
      r.unparsedLines.push({ line: idx + 1, text: l });
      return;
    }
    const i = getOrAddInterface(dev, m[1] ?? '');
    const status = (m[3] ?? '').toLowerCase();
    i.enabled = !(status === 'administratively down' || m[5]?.toLowerCase() === 'down');
  });
  if (dev.interfaces.length)
    r.warnings.push(
      'Interface brief output has no subnet masks; IP addresses were not imported. Import the running-config for addresses.',
    );
  r.devices = dev.hostname ? [dev] : [];
  if (!dev.hostname && dev.interfaces.length) r.devices = [dev];
  return r;
}

/** Column slicing by header positions (the "Name" column may contain spaces). */
function columns(header: string, names: string[]): number[] {
  return names.map((n) => header.search(new RegExp(`\\b${n}\\b`, 'i')));
}

export function parseInterfacesStatus(text: string, opts: ParseOptions = {}): ParseResult {
  const lines = splitLines(text);
  const { r, dev } = start('interfaces-status', lines, opts);
  const hIdx = lines.findIndex((l) => /^\s*Port\s+Name\s+Status\s+Vlan\s+Duplex\s+Speed/i.test(l));
  if (hIdx < 0) {
    r.warnings.push('Could not find the "Port Name Status Vlan Duplex Speed Type" header.');
    return r;
  }
  const header = lines[hIdx] ?? '';
  const [cPort = 0, cName = 0, cStatus = 0] = columns(header, ['Port', 'Name', 'Status']);
  for (let idx = hIdx + 1; idx < lines.length; idx++) {
    const raw = lines[idx] ?? '';
    if (!raw.trim() || /^-+/.test(raw.trim()) || /^[\w.-]+[#>]/.test(raw.trim())) continue;
    const port = raw.slice(cPort, cName).trim();
    if (!looksLikeInterface(port)) {
      r.unparsedLines.push({ line: idx + 1, text: raw.trim() });
      continue;
    }
    const i = getOrAddInterface(dev, port);
    const name = raw.slice(cName, cStatus).trim();
    if (name) i.description = name;
    // Status, Vlan, Duplex and Speed are single words; Duplex and Speed are right-aligned and may
    // start left of their headings ("a-full a-1000"), so they are read as words, not by column.
    const [statusRaw = '', vlanRaw = '', duplexRaw = '', speedRaw = '', ...typeWords] = raw
      .slice(cStatus)
      .trim()
      .split(/\s+/);
    const status = statusRaw.toLowerCase();
    i.enabled = status !== 'disabled' && status !== 'err-disabled' && status !== 'sfpabsent';
    const vlan = vlanRaw.toLowerCase();
    if (/^\d+$/.test(vlan)) {
      i.mode = 'access';
      i.accessVlan = Number(vlan);
    } else if (vlan === 'trunk') i.mode = 'trunk';
    else if (vlan === 'routed') i.mode = 'routed';
    const duplex = duplexRaw.toLowerCase().replace(/^a-/, '');
    if (duplex === 'full' || duplex === 'half') i.duplex = duplex;
    const speed = speedFromText(speedRaw);
    if (speed) i.speedMbps = speed;
    if (typeWords.length) {
      const type = typeWords.join(' ');
      if (/sfp|base-?[slez]x|lr|sr|fiber|lx|sx/i.test(type) && !/basetx|base-t|rj45/i.test(type))
        i.media = 'fiber';
      else if (/base-?t|basetx|rj45|10\/100/i.test(type)) i.media = 'copper';
    }
  }
  r.devices = [dev];
  return r;
}

export function parseVlanBrief(text: string, opts: ParseOptions = {}): ParseResult {
  const lines = splitLines(text);
  const { r, dev } = start('vlan-brief', lines, opts);
  let lastVlan: number | undefined;
  const membership = new Map<string, number[]>();
  const assign = (ports: string, vlan: number) => {
    for (const p of ports.split(/[,\s]+/).filter(Boolean)) {
      if (!looksLikeInterface(p)) continue;
      const name = getOrAddInterface(dev, p).name;
      membership.set(name, [...(membership.get(name) ?? []), vlan]);
    }
  };
  lines.forEach((raw, idx) => {
    const l = raw.trimEnd();
    if (
      !l.trim() ||
      /^VLAN\s+Name/i.test(l.trim()) ||
      /^-{3,}/.test(l.trim()) ||
      /^[\w.-]+[#>]/.test(l.trim())
    )
      return;
    const m =
      /^(\d{1,4})\s+(\S+)\s+(active|act\/lshut|sus\/lshut|suspended|act\/unsup|act\/ishut)\s*(.*)$/i.exec(l);
    if (m && (Number(m[1]) < 1 || Number(m[1]) > 4094)) {
      r.unparsedLines.push({ line: idx + 1, text: l.trim() });
      lastVlan = undefined;
      return;
    }
    if (m) {
      const n = Number(m[1]);
      lastVlan = n;
      if (n >= 1002 && n <= 1005) return; // legacy FDDI/Token Ring defaults
      r.vlans.push({ number: n, name: m[2] ?? '' });
      if (m[4]) assign(m[4], n);
      return;
    }
    if (/^\s+\S/.test(l) && lastVlan !== undefined) {
      if (lastVlan < 1002 || lastVlan > 1005) assign(l, lastVlan);
      return;
    }
    r.unparsedLines.push({ line: idx + 1, text: l.trim() });
  });
  // NX-OS lists trunk members under every VLAN they carry, so there a port under several VLANs is a
  // trunk. IOS leaves trunks out: a port under two VLANs is an access port with a voice VLAN, and the
  // output does not say which is which.
  // NX-OS writes "Eth1/1"; IOS on Unix (IOL, CML) writes "Et0/1".
  const nxos = /\bEth\d+\/\d+/.test(text);
  for (const [name, vlans] of membership) {
    const i = getOrAddInterface(dev, name);
    if (vlans.length > 1 && nxos) {
      i.mode = 'trunk';
      i.allowedVlans = formatVlanList(vlans);
    } else if (vlans.length > 1) {
      i.mode = 'access';
      r.warnings.push(
        `${name} is in VLANs ${vlans.join(' and ')} (data and voice); its access VLAN was not set. Import the running-config for it.`,
      );
    } else {
      i.mode = 'access';
      i.accessVlan = vlans[0] as number;
    }
  }
  r.devices = dev.interfaces.length || dev.hostname ? [dev] : [];
  return r;
}

export function parseEtherchannelSummary(text: string, opts: ParseOptions = {}): ParseResult {
  const lines = splitLines(text);
  const { r, dev } = start('etherchannel-summary', lines, opts);
  const MEMBER = /^([A-Za-z][\w/.-]*\d)\(\w+\)$/;
  let group: { number: number; proto: string } | undefined;
  const addMembers = (words: string[], g: { number: number; proto: string }) => {
    for (const tok of words) {
      const pm = MEMBER.exec(tok);
      if (!pm) continue;
      const i = getOrAddInterface(dev, pm[1] ?? '');
      i.channelGroup = {
        number: g.number,
        mode: g.proto === 'LACP' ? 'lacp-active' : g.proto === 'PAGP' ? 'pagp' : 'on',
      };
    }
  };
  lines.forEach((raw, idx) => {
    const l = raw.trim();
    const words = l.split(/\s+/).filter(Boolean);
    // Members that do not fit on the group's line continue, indented, on the next ones.
    if (group && /^\s/.test(raw) && words.length && words.every((w) => MEMBER.test(w))) {
      addMembers(words, group);
      return;
    }
    const m = /^(\d+)\s+(Po\d+)\(\w+\)\s+(?:Eth\s+)?(LACP|PAgP|NONE|-)\s+(.*)$/i.exec(l);
    if (!m) {
      group = undefined;
      if (
        l &&
        !/^(Flags|Group|Number|-|\+|[A-Z] - |\w+ - |[\w.-]+[#>])/i.test(l) &&
        !/^[A-Za-z]\s+-\s/.test(l)
      )
        r.unparsedLines.push({ line: idx + 1, text: l });
      return;
    }
    const number = Number(m[1]);
    group = { number, proto: (m[3] ?? '').toUpperCase() };
    getOrAddInterface(dev, m[2] ?? `Po${number}`);
    addMembers((m[4] ?? '').split(/\s+/).filter(Boolean), group);
  });
  r.devices = [dev];
  return r;
}
