import { describe, expect, it } from 'vitest';

import {
  applyBatchRelayToTemplate,
  buildSocksOutbounds,
  parseSocksLines,
  pickPorts,
} from '@/lib/xray/batch-relay';
import { buildRelayRule } from '@/lib/xray/relay';
import { SocksOutboundSettingsSchema } from '@/schemas/protocols/outbound/socks';
import { XraySettingsValueSchema } from '@/schemas/xray';

describe('parseSocksLines', () => {
  it('accepts the common formats and skips blanks / comments', () => {
    const r = parseSocksLines(
      [
        '1.2.3.4:1080',
        '',
        '# 注释',
        '5.6.7.8:1081:u1:p1',
        'u2:p2@9.9.9.9:1082',
        'socks5://u3:p%40ss@10.0.0.1:1083',
        'SOCKS5H://11.0.0.1:1084/',
        'socks://u4:p4@12.0.0.1:1085#备注',
      ].join('\n'),
    );
    expect(r.bad).toEqual([]);
    expect(r.ok.map((l) => [l.address, l.port, l.user, l.pass])).toEqual([
      ['1.2.3.4', 1080, undefined, undefined],
      ['5.6.7.8', 1081, 'u1', 'p1'],
      ['9.9.9.9', 1082, 'u2', 'p2'],
      ['10.0.0.1', 1083, 'u3', 'p@ss'],
      ['11.0.0.1', 1084, undefined, undefined],
      ['12.0.0.1', 1085, 'u4', 'p4'],
    ]);
    expect(r.ok[1].lineNo).toBe(4);
  });

  it('keeps / and # inside a plain-format password', () => {
    const r = parseSocksLines('1.2.3.4:1080:user:a/b#c');
    expect(r.ok[0].pass).toBe('a/b#c');
  });

  it('does not percent-decode plain-format passwords', () => {
    expect(parseSocksLines('1.2.3.4:1080:u:ab%20c').ok[0].pass).toBe('ab%20c');
    expect(parseSocksLines('u:ab%20c@1.2.3.4:1080').ok[0].pass).toBe('ab%20c');
  });

  it('URL form: only the host part is trimmed, userinfo kept intact', () => {
    const r = parseSocksLines('socks5://u:1/x@h.example:1080/\nsocks5://u:p?q@9.9.9.9:1080?x=1#r');
    expect(r.bad).toEqual([]);
    expect(r.ok.map((l) => [l.address, l.port, l.user, l.pass])).toEqual([
      ['h.example', 1080, 'u', '1/x'],
      ['9.9.9.9', 1080, 'u', 'p?q'],
    ]);
  });

  it('reports lines without a port or with a broken format, with line numbers', () => {
    const r = parseSocksLines('1.2.3.4\nhello world\n1.2.3.4:99999\n1.2.3.4:1080:u\nvless://x@y:1');
    expect(r.ok).toEqual([]);
    expect(r.bad.map((b) => b.lineNo)).toEqual([1, 2, 3, 4, 5]);
  });

  it('handles CRLF and 60+ lines', () => {
    const text = Array.from({ length: 65 }, (_, i) => `10.0.${Math.floor(i / 250)}.${i + 1}:1080:u${i}:p${i}`).join('\r\n');
    const r = parseSocksLines(text);
    expect(r.ok).toHaveLength(65);
    expect(r.ok[64].pass).toBe('p64');
  });
});

describe('pickPorts', () => {
  it('counts up from start and skips used ports', () => {
    expect(pickPorts(4, 20000, [20001, 20003])).toEqual([20000, 20002, 20004, 20005]);
  });
  it('returns null when ports run out', () => {
    expect(pickPorts(3, 65534, [])).toBeNull();
  });
});

describe('buildSocksOutbounds + template splice', () => {
  const lines = parseSocksLines('1.1.1.1:1080:a:b\n2.2.2.2:1080\n3.3.3.3:1080:c:d').ok;

  it('gives every outbound a unique tag, also vs existing ones', () => {
    const obs = buildSocksOutbounds(lines, ['direct', 'relay-socks', 'relay-socks-2']);
    expect(obs.map((o) => o.tag)).toEqual(['relay-socks-3', 'relay-socks-4', 'relay-socks-5']);
    expect(obs.every((o) => o.protocol === 'socks')).toBe(true);
  });

  it('builds schema-valid socks settings with optional auth', () => {
    const obs = buildSocksOutbounds(lines, []);
    for (const o of obs) expect(SocksOutboundSettingsSchema.safeParse(o.settings).success).toBe(true);
    expect((obs[0].settings as { servers: { users: unknown[] }[] }).servers[0].users).toEqual([{ user: 'a', pass: 'b' }]);
    expect((obs[1].settings as { servers: { users: unknown[] }[] }).servers[0].users).toEqual([]);
  });

  it('appends outbounds, prepends rules in order, keeps the old ones', () => {
    const template = {
      outbounds: [{ tag: 'direct', protocol: 'freedom', settings: {} }],
      routing: { domainStrategy: 'AsIs', rules: [{ type: 'field', outboundTag: 'blocked', ip: ['geoip:private'] }] },
    } as never;
    const obs = buildSocksOutbounds(lines, ['direct']);
    const pairs = obs.map((o, i) => ({ outbound: o, rule: buildRelayRule(`relay-in-${20000 + i}`, o.tag) }));
    const next = applyBatchRelayToTemplate(template, pairs);
    expect(next.outbounds?.map((o) => (o as { tag: string }).tag)).toEqual(['direct', 'relay-socks', 'relay-socks-2', 'relay-socks-3']);
    const rules = next.routing?.rules ?? [];
    expect(rules).toHaveLength(4);
    expect(rules[0]).toEqual({ type: 'field', inboundTag: ['relay-in-20000'], outboundTag: 'relay-socks' });
    expect(rules[2]).toEqual({ type: 'field', inboundTag: ['relay-in-20002'], outboundTag: 'relay-socks-3' });
    expect((rules[3] as { outboundTag: string }).outboundTag).toBe('blocked');
    expect(XraySettingsValueSchema.safeParse(next).success).toBe(true);
    // input not mutated
    expect((template as { outbounds: unknown[] }).outbounds).toHaveLength(1);
  });
});
