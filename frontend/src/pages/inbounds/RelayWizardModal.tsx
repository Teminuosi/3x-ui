import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Divider, Form, Input, InputNumber, Modal, Radio, Select, Space, Typography, message } from 'antd';

import { PRESET_FALLBACK } from '@/lib/xray/inbound-presets';
import {
  RELAY_ENTRY_PRESETS,
  applyRelayToTemplate,
  buildRelayInboundPayload,
  buildRelayRule,
  isFragileRelayLanding,
  landingOutboundFromLink,
  landingOutboundFromManual,
  parseLandingEndpoint,
  uniqueOutboundTag,
  type LandingManualInput,
  type LandingProtocol,
  type RelayOutbound,
} from '@/lib/xray/relay';
import { XrayConfigPayloadSchema } from '@/schemas/xray';
import { HttpUtil, RandomUtil } from '@/utils';

interface RelayWizardModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}

const LANDING_PROTOCOLS: { value: LandingProtocol; label: string }[] = [
  { value: 'vless', label: 'VLESS' },
  { value: 'vmess', label: 'VMess' },
  { value: 'trojan', label: 'Trojan' },
  { value: 'shadowsocks', label: 'Shadowsocks' },
  { value: 'socks', label: 'SOCKS5' },
  { value: 'http', label: 'HTTP' },
];

const SS_METHODS = [
  '2022-blake3-aes-256-gcm',
  '2022-blake3-aes-128-gcm',
  'aes-256-gcm',
  'aes-128-gcm',
  'chacha20-ietf-poly1305',
];

// Protocols whose landing config can be filled by pasting a share link.
const LINKABLE = new Set<LandingProtocol>(['vless', 'vmess', 'trojan', 'shadowsocks']);

export default function RelayWizardModal({ open, onClose, onCreated }: RelayWizardModalProps) {
  const { t } = useTranslation();
  const [messageApi, messageContextHolder] = message.useMessage();
  const [busy, setBusy] = useState(false);

  // Entry (the relay inbound users connect to).
  const [entryPresetId, setEntryPresetId] = useState(RELAY_ENTRY_PRESETS[0]?.id ?? '');
  const [remark, setRemark] = useState('');
  const [port, setPort] = useState<number>(() => RandomUtil.randomInteger(10000, 60000));

  // Landing (where traffic exits).
  const [landingProtocol, setLandingProtocol] = useState<LandingProtocol>('vless');
  const [inputMode, setInputMode] = useState<'link' | 'manual'>('link');
  const [link, setLink] = useState('');
  const [address, setAddress] = useState('');
  const [landingPort, setLandingPort] = useState<number>(443);
  const [uuid, setUuid] = useState('');
  const [password, setPassword] = useState('');
  const [ssMethod, setSsMethod] = useState(SS_METHODS[0]);
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  // Landing reachability test (relay host → landing IP:port).
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; delay?: number; error?: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setBusy(false);
    setTesting(false);
    setTestResult(null);
    setEntryPresetId(RELAY_ENTRY_PRESETS[0]?.id ?? '');
    setRemark('');
    setPort(RandomUtil.randomInteger(10000, 60000));
    setLandingProtocol('vless');
    setInputMode('link');
    setLink('');
    setAddress('');
    setLandingPort(443);
    setUuid('');
    setPassword('');
    setSsMethod(SS_METHODS[0]);
    setUser('');
    setPass('');
  }, [open]);

  const canLink = LINKABLE.has(landingProtocol);
  const effectiveMode = canLink ? inputMode : 'manual';

  const entryPreset = useMemo(
    () => RELAY_ENTRY_PRESETS.find((p) => p.id === entryPresetId) ?? RELAY_ENTRY_PRESETS[0],
    [entryPresetId],
  );

  // Legacy SS (non-2022) / VMess landing → non-blocking stability hint.
  // Link mode judges the pasted link; before a link parses, fall back to the
  // selected protocol (SS cipher unknown yet → no hint).
  const landingFragile = useMemo(() => {
    const fromLink = effectiveMode === 'link' ? landingOutboundFromLink(link, 'relay-check') : null;
    return isFragileRelayLanding(
      fromLink ??
        landingOutboundFromManual(
          {
            protocol: landingProtocol,
            address: '',
            port: 0,
            method: effectiveMode === 'manual' ? ssMethod : undefined,
          },
          'relay-check',
        ),
    );
  }, [effectiveMode, link, landingProtocol, ssMethod]);

  // When the user pastes into the landing-address box, try to auto-split a
  // host:port[:user:pass] or user:pass@host:port endpoint into the separate
  // fields. A plain hostname just sets the address. Recognized creds also
  // fill user/pass (for SOCKS/HTTP landings).
  // Split only on blur (and again in buildLanding), never per keystroke:
  // splitting while typing turned "127.0.0.1:10808" into address
  // "127.0.0.10808" + port 1 as soon as "127.0.0.1:1" was typed.
  const splitLandingAddress = (value: string) => {
    const parsed = parseLandingEndpoint(value);
    if (!parsed) return;
    setAddress(parsed.address);
    if (parsed.port) setLandingPort(parsed.port);
    if (parsed.user !== undefined) setUser(parsed.user);
    if (parsed.pass !== undefined) setPass(parsed.pass);
  };

  // Build the landing outbound (with a finalized unique tag) from the current
  // inputs. Returns an error key when the inputs are incomplete/unparseable.
  function buildLanding(existingTags: string[]): { outbound: RelayOutbound } | { error: string } {
    const tag = uniqueOutboundTag(existingTags, `relay-${landingProtocol}`);
    if (effectiveMode === 'link') {
      const ob = landingOutboundFromLink(link, tag);
      if (!ob) return { error: t('pages.inbounds.relay.badLink', { defaultValue: '落地分享链接无法解析' }) };
      return { outbound: ob };
    }
    if (!address.trim()) return { error: t('pages.inbounds.relay.needAddress', { defaultValue: '请填写落地地址' }) };
    // The address box may still hold an unsplit "host:port[:user:pass]" (e.g.
    // pasted and then "create" clicked straight away) — split it here too.
    const ep = parseLandingEndpoint(address);
    const input: LandingManualInput = {
      protocol: landingProtocol,
      address: (ep?.address ?? address).trim(),
      port: ep?.port ?? landingPort,
      id: uuid,
      password,
      method: ssMethod,
      user: ep?.user ?? user,
      pass: ep?.pass ?? pass,
    };
    return { outbound: landingOutboundFromManual(input, tag) };
  }

  // Probe whether the relay host can actually reach the landing server. Uses
  // the panel's TCP dial-probe (mode=tcp) on the built landing outbound — a
  // delay means relay → landing IP:port is reachable.
  const testLanding = async () => {
    const built = buildLanding([]);
    if ('error' in built) {
      setTestResult({ ok: false, error: built.error });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const fd = new FormData();
      fd.append('outbound', JSON.stringify(built.outbound));
      fd.append('mode', 'tcp');
      const msg = await HttpUtil.post('/panel/xray/testOutbound', fd);
      const obj = msg?.obj as { success?: boolean; delay?: number; error?: string } | undefined;
      if (msg?.success && obj?.success) {
        setTestResult({ ok: true, delay: obj.delay });
      } else {
        setTestResult({ ok: false, error: obj?.error || msg?.msg || t('pages.nodes.connectionFailed', { defaultValue: '连接失败' }) });
      }
    } catch (e) {
      setTestResult({ ok: false, error: String(e) });
    } finally {
      setTesting(false);
    }
  };

  const create = async () => {
    if (!entryPreset) return;
    setBusy(true);
    try {
      // 0) Validate the landing inputs BEFORE creating anything.
      const pre = buildLanding([]);
      if ('error' in pre) {
        messageApi.error(pre.error);
        return;
      }

      // 1) Reality keys for the entry inbound.
      let priv = '';
      let pub = '';
      const keyMsg = await HttpUtil.get('/panel/api/server/getNewX25519Cert');
      if (keyMsg?.success && keyMsg.obj) {
        const obj = keyMsg.obj as { privateKey: string; publicKey: string };
        priv = obj.privateKey;
        pub = obj.publicKey;
      } else {
        messageApi.error(t('pages.inbounds.relay.keyFailed', { defaultValue: '获取 Reality 密钥失败' }));
        return;
      }

      // 2) Create the entry inbound, read back its server-generated tag.
      const payload = buildRelayInboundPayload(entryPreset, {
        remark: remark.trim() || t('pages.inbounds.relay.defaultRemark', { defaultValue: '中转' }),
        port,
        realityPrivateKey: priv,
        realityPublicKey: pub,
      });
      // Created DISABLED: an enabled inbound is hot-added to the running Xray
      // at once, before its routing rule exists, and would exit from this
      // server's own IP until the restart below. Enabled after the restart.
      const addMsg = await HttpUtil.post('/panel/api/inbounds/add', { ...payload, enable: false });
      if (!addMsg?.success) {
        messageApi.error(addMsg?.msg || t('pages.inbounds.relay.entryFailed', { defaultValue: '创建中转入站失败' }));
        return;
      }
      const relayId = (addMsg.obj as { id?: number } | null)?.id;
      // Any failure from here on: remove the (still disabled) entry so it
      // neither holds the port nor can be switched on later without a rule.
      const discard = async (msg: string) => {
        let gone = typeof relayId !== 'number';
        if (typeof relayId === 'number') {
          const del = await HttpUtil.post(`/panel/api/inbounds/del/${relayId}`, undefined, { silent: true });
          gone = !!del?.success;
        }
        messageApi.error(
          msg +
            (gone
              ? t('pages.inbounds.relay.rolledBack', { defaultValue: '，刚建的中转入站已删掉' })
              : t('pages.inbounds.relay.rollbackFailed', { defaultValue: '，刚建的中转入站没删掉（停用状态），请在列表里删掉它，别直接打开' })),
        );
        onCreated();
      };
      const relayTag = (addMsg.obj as { tag?: string } | null)?.tag;
      if (!relayTag) {
        await discard(t('pages.inbounds.relay.noTag', { defaultValue: '未能获取中转入站标签' }));
        return;
      }

      // 3) Load the xray template, splice in the landing outbound + routing rule.
      const cfgMsg = await HttpUtil.post('/panel/xray/', undefined, { silent: true });
      if (!cfgMsg?.success || typeof cfgMsg.obj !== 'string') {
        await discard(t('pages.inbounds.relay.loadCfgFailedShort', { defaultValue: '读取 Xray 配置失败' }));
        return;
      }
      const parsedCfg = XrayConfigPayloadSchema.safeParse(JSON.parse(cfgMsg.obj));
      if (!parsedCfg.success) {
        await discard(t('pages.inbounds.relay.loadCfgFailedShort', { defaultValue: '读取 Xray 配置失败' }));
        return;
      }
      const cfg = parsedCfg.data;
      const existingTags = (cfg.xraySetting.outbounds ?? [])
        .map((o) => (o as { tag?: string }).tag)
        .filter((x): x is string => typeof x === 'string');

      const built = buildLanding(existingTags);
      if ('error' in built) {
        await discard(built.error);
        return;
      }
      const rule = buildRelayRule(relayTag, built.outbound.tag);
      const nextSetting = applyRelayToTemplate(cfg.xraySetting, built.outbound, rule);

      // 4) Save the template and restart xray to apply.
      const saveMsg = await HttpUtil.post('/panel/xray/update', {
        xraySetting: JSON.stringify(nextSetting),
        outboundTestUrl: cfg.outboundTestUrl || 'https://www.google.com/generate_204',
      });
      if (!saveMsg?.success) {
        await discard(saveMsg?.msg || t('pages.inbounds.relay.saveFailed', { defaultValue: '保存路由失败' }));
        return;
      }
      const rsMsg = await HttpUtil.post('/panel/api/server/restartXrayService');
      if (!rsMsg?.success) {
        await discard(t('pages.inbounds.relay.restartFailedShort', { defaultValue: '重启 Xray 失败，新路由没生效' }));
        return;
      }
      if (typeof relayId === 'number') {
        const enMsg = await HttpUtil.post(`/panel/api/inbounds/setEnable/${relayId}`, { enable: true }, {
          headers: { 'Content-Type': 'application/json' },
        });
        if (!enMsg?.success) {
          messageApi.warning(t('pages.inbounds.relay.enableFailed', { defaultValue: '中转已配好，但入站没能自动启用，请到列表里手动打开' }));
          onCreated();
          onClose();
          return;
        }
      }

      messageApi.success(t('pages.inbounds.relay.created', { defaultValue: '中转已创建' }));
      onCreated();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {messageContextHolder}
      <Modal
        open={open}
        title={t('pages.inbounds.relay.title', { defaultValue: '新建中转' })}
        okText={t('pages.inbounds.relay.create', { defaultValue: '创建中转' })}
        cancelText={t('close', { defaultValue: '关闭' })}
        confirmLoading={busy}
        width={640}
        onOk={create}
        onCancel={onClose}
        destroyOnHidden
      >
        <Alert
          type="info"
          message={t('pages.inbounds.relay.intro', {
            defaultValue: '用户连接「中转入口」，流量经本机转发到「落地出口」后出网。',
          })}
          style={{ marginBottom: 16 }}
        />

        <Divider titlePlacement="start" style={{ marginTop: 0 }}>
          {t('pages.inbounds.relay.entrySection', { defaultValue: '中转入口（用户连这台）' })}
        </Divider>
        <Form colon={false} labelCol={{ span: 6 }} wrapperCol={{ span: 18 }}>
          <Form.Item label={t('pages.inbounds.relay.entryProtocol', { defaultValue: '入口协议' })}>
            <Radio.Group
              value={entryPresetId}
              onChange={(e) => setEntryPresetId(e.target.value)}
              optionType="button"
              buttonStyle="solid"
              options={RELAY_ENTRY_PRESETS.map((p) => ({
                value: p.id,
                label: t(p.titleKey, { defaultValue: PRESET_FALLBACK[p.id].title }),
              }))}
            />
          </Form.Item>
          <Form.Item label={t('pages.inbounds.remark', { defaultValue: '备注' })}>
            <Input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder={t('pages.inbounds.relay.defaultRemark', { defaultValue: '中转' })} />
          </Form.Item>
          <Form.Item label={t('pages.inbounds.relay.entryPort', { defaultValue: '入口端口' })}>
            <InputNumber min={1} max={65535} value={port} onChange={(v) => setPort(Number(v) || 0)} style={{ width: 160 }} />
          </Form.Item>
        </Form>

        <Divider titlePlacement="start">
          {t('pages.inbounds.relay.landingSection', { defaultValue: '落地出口（流量从这出网）' })}
        </Divider>
        <Form colon={false} labelCol={{ span: 6 }} wrapperCol={{ span: 18 }}>
          <Form.Item label={t('pages.inbounds.relay.landingProtocol', { defaultValue: '落地协议' })}>
            <Select
              value={landingProtocol}
              onChange={(v) => setLandingProtocol(v)}
              options={LANDING_PROTOCOLS}
              style={{ width: 220 }}
            />
          </Form.Item>

          {canLink && (
            <Form.Item label={t('pages.inbounds.relay.inputMode', { defaultValue: '填写方式' })}>
              <Radio.Group value={inputMode} onChange={(e) => setInputMode(e.target.value)}>
                <Radio value="link">{t('pages.inbounds.relay.pasteLink', { defaultValue: '粘贴分享链接' })}</Radio>
                <Radio value="manual">{t('pages.inbounds.relay.manual', { defaultValue: '手动填写' })}</Radio>
              </Radio.Group>
            </Form.Item>
          )}

          {effectiveMode === 'link' ? (
            <Form.Item label={t('pages.inbounds.relay.landingLink', { defaultValue: '落地链接' })}>
              <Input.TextArea
                value={link}
                onChange={(e) => setLink(e.target.value)}
                rows={3}
                placeholder="vless:// / vmess:// / trojan:// / ss://"
              />
            </Form.Item>
          ) : (
            <>
              <Form.Item
                label={t('pages.inbounds.relay.landingAddress', { defaultValue: '落地地址' })}
                extra={t('pages.inbounds.relay.landingAddressHint', { defaultValue: '可直接粘 host:port 或 host:port:用户名:密码，自动拆分' })}
              >
                <Input
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  onBlur={(e) => splitLandingAddress(e.target.value)}
                  placeholder="1.2.3.4  或  1.2.3.4:1080:user:pass"
                />
              </Form.Item>
              <Form.Item label={t('pages.inbounds.relay.landingPort', { defaultValue: '落地端口' })}>
                <InputNumber min={1} max={65535} value={landingPort} onChange={(v) => setLandingPort(Number(v) || 0)} style={{ width: 160 }} />
              </Form.Item>
              {(landingProtocol === 'vless' || landingProtocol === 'vmess') && (
                <Form.Item label="UUID">
                  <Input value={uuid} onChange={(e) => setUuid(e.target.value)} placeholder="客户端 UUID" />
                </Form.Item>
              )}
              {landingProtocol === 'trojan' && (
                <Form.Item label={t('pages.inbounds.relay.passwordLabel', { defaultValue: '密码' })}>
                  <Input value={password} onChange={(e) => setPassword(e.target.value)} />
                </Form.Item>
              )}
              {landingProtocol === 'shadowsocks' && (
                <>
                  <Form.Item label={t('pages.inbounds.relay.method', { defaultValue: '加密方式' })}>
                    <Select value={ssMethod} onChange={setSsMethod} options={SS_METHODS.map((m) => ({ value: m, label: m }))} style={{ width: 260 }} />
                  </Form.Item>
                  <Form.Item label={t('pages.inbounds.relay.passwordLabel', { defaultValue: '密码' })}>
                    <Input value={password} onChange={(e) => setPassword(e.target.value)} />
                  </Form.Item>
                </>
              )}
              {(landingProtocol === 'socks' || landingProtocol === 'http') && (
                <>
                  <Form.Item label={t('pages.inbounds.relay.usernameOptional', { defaultValue: '用户名（可选）' })}>
                    <Input value={user} onChange={(e) => setUser(e.target.value)} />
                  </Form.Item>
                  <Form.Item label={t('pages.inbounds.relay.passwordOptional', { defaultValue: '密码（可选）' })}>
                    <Input value={pass} onChange={(e) => setPass(e.target.value)} />
                  </Form.Item>
                </>
              )}
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginInlineStart: '25%' }}>
                {t('pages.inbounds.relay.manualHint', {
                  defaultValue: '手动模式建立不带 TLS 的直连；落地是带 TLS/Reality 的节点时请改用「粘贴分享链接」。',
                })}
              </Typography.Paragraph>
            </>
          )}

          {landingFragile && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 16 }}
              message={t('pages.inbounds.relay.fragileLandingHint', {
                defaultValue:
                  '这类落地如果是 xray/v2ray 实现，个别连接可能不稳；推荐用 VLESS / Trojan / SS-2022 / Hy2 / SOCKS5；入口已开嗅探，大多数情况能用。',
              })}
            />
          )}

          <Form.Item label={t('pages.inbounds.relay.testLanding', { defaultValue: '连通测试' })}>
            <Space wrap>
              <Button loading={testing} onClick={testLanding}>
                {t('pages.inbounds.relay.testLandingBtn', { defaultValue: '测试落地连通' })}
              </Button>
              {testResult?.ok && (
                <Typography.Text type="success">
                  {t('pages.nodes.connectionOk', { ms: testResult.delay, defaultValue: `连通正常 ({ms} ms)` })}
                </Typography.Text>
              )}
              {testResult && !testResult.ok && (
                <Typography.Text type="danger">
                  {t('pages.nodes.connectionFailed', { defaultValue: '连接失败' })}
                  {testResult.error ? `: ${testResult.error}` : ''}
                </Typography.Text>
              )}
            </Space>
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
