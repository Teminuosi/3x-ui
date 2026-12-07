import {
  landingOutboundFromManual,
  parseLandingEndpoint,
  uniqueOutboundTag,
  type RelayOutbound,
  type RelayRule,
} from '@/lib/xray/relay';
import type { XraySettingsValue } from '@/schemas/xray';

// Batch SOCKS5 relay (批量中转 SOCKS5): paste many SOCKS5 endpoints, one per
// line; each becomes its own relay entry inbound whose traffic exits through
// that SOCKS5 (so every entry's exit IP is that proxy's IP). Pure helpers
// here; BatchSocksRelayModal does the API orchestration.

export interface SocksLine {
  lineNo: number; // 1-based line number in the pasted text
  raw: string;
  address: string;
  port: number;
  user?: string;
  pass?: string;
}

export interface SocksParseResult {
  ok: SocksLine[];
  bad: { lineNo: number; raw: string }[];
}

// Accepts per line (blank lines and lines starting with # are skipped):
//   host:port
//   host:port:user:pass
//   user:pass@host:port
//   socks5://user:pass@host:port   (also socks:// / socks5h://)
// A port is required — a SOCKS5 without a port is reported as bad.
export function parseSocksLines(text: string): SocksParseResult {
  const ok: SocksLine[] = [];
  const bad: { lineNo: number; raw: string }[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const raw = line.trim();
    if (raw === '' || raw.startsWith('#')) return;
    const isUrl = /^socks(5h?)?:\/\//i.test(raw);
    let s = raw.replace(/^socks(5h?)?:\/\//i, '');
    // URL-style only: drop a trailing /path, ?query or #remark — from the host
    // part (after the last @) only, so userinfo is never cut. Plain lines keep
    // '/', '#', '%' as-is since they can be part of a password.
    if (isUrl) {
      const at = s.lastIndexOf('@');
      s = s.slice(0, at + 1) + s.slice(at + 1).replace(/[/#?].*$/, '');
    }
    let parsed = parseLandingEndpoint(s);
    if (isUrl && parsed && parsed.user !== undefined) {
      parsed = { ...parsed, user: safeDecode(parsed.user), pass: parsed.pass === undefined ? undefined : safeDecode(parsed.pass) };
    }
    if (!parsed || !parsed.port || !parsed.address) {
      bad.push({ lineNo: i + 1, raw });
      return;
    }
    ok.push({ lineNo: i + 1, raw, address: parsed.address, port: parsed.port, user: parsed.user, pass: parsed.pass });
  });
  return { ok, bad };
}

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

// Pick `count` entry ports counting up from `start`, skipping ports already
// used by existing inbounds (and any extra reserved ones). Returns null when
// there aren't enough ports left below 65536.
export function pickPorts(count: number, start: number, used: Iterable<number>): number[] | null {
  const taken = new Set(used);
  const out: number[] = [];
  let p = Math.max(1, Math.floor(start));
  while (out.length < count && p <= 65535) {
    if (!taken.has(p)) out.push(p);
    p += 1;
  }
  return out.length === count ? out : null;
}

// Build one SOCKS5 landing outbound per line with tags unique against the
// template and against each other.
export function buildSocksOutbounds(lines: SocksLine[], existingTags: Iterable<string>): RelayOutbound[] {
  const taken = new Set(existingTags);
  return lines.map((l) => {
    const tag = uniqueOutboundTag(taken, 'relay-socks');
    taken.add(tag);
    return landingOutboundFromManual(
      { protocol: 'socks', address: l.address, port: l.port, user: l.user, pass: l.pass },
      tag,
    );
  });
}

// Splice many (outbound, rule) pairs into the template in one go. Rules are
// prepended (in the given order) so they win over any catch-all rule.
export function applyBatchRelayToTemplate(
  template: XraySettingsValue,
  pairs: { outbound: RelayOutbound; rule: RelayRule }[],
): XraySettingsValue {
  const outbounds = [...(template.outbounds ?? []), ...pairs.map((p) => p.outbound)];
  const prevRouting = template.routing ?? {};
  const rules = [...pairs.map((p) => p.rule), ...(prevRouting.rules ?? [])];
  return {
    ...template,
    outbounds,
    routing: { ...prevRouting, rules },
  } as XraySettingsValue;
}
