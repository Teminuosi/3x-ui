import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Form, Input, InputNumber, Modal, Progress, Radio, Typography, message } from 'antd';

import { PRESET_FALLBACK } from '@/lib/xray/inbound-presets';
import {
  applyBatchRelayToTemplate,
  buildSocksOutbounds,
  parseSocksLines,
  pickPorts,
  type SocksLine,
} from '@/lib/xray/batch-relay';
import { RELAY_ENTRY_PRESETS, buildRelayInboundPayload, buildRelayRule } from '@/lib/xray/relay';
import { XrayConfigPayloadSchema } from '@/schemas/xray';
import { HttpUtil, RandomUtil } from '@/utils';

interface BatchSocksRelayModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
  usedPorts: number[];
}

interface Failure {
  lineNo: number;
  raw: string;
  reason: string;
}

// The panel's own default web / subscription ports — never hand them out.
const RESERVED_PORTS = [2053, 2096];

export default function BatchSocksRelayModal({ open, onClose, onCreated, usedPorts }: BatchSocksRelayModalProps) {
  const { t } = useTranslation();
  const [messageApi, messageContextHolder] = message.useMessage();
  const [text, setText] = useState('');
  const [entryPresetId, setEntryPresetId] = useState(RELAY_ENTRY_PRESETS[0]?.id ?? '');
  const [remarkPrefix, setRemarkPrefix] = useState('');
  const [startPort, setStartPort] = useState<number>(() => RandomUtil.randomInteger(20000, 40000));
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ created: number; failures: Failure[]; fatal?: string; warn?: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setText('');
    setEntryPresetId(RELAY_ENTRY_PRESETS[0]?.id ?? '');
    setRemarkPrefix('');
    setStartPort(RandomUtil.randomInteger(20000, 40000));
    setBusy(false);
    setProgress(null);
    setResult(null);
  }, [open]);

  const parsed = useMemo(() => parseSocksLines(text), [text]);
  const entryPreset = RELAY_ENTRY_PRESETS.find((p) => p.id === entryPresetId) ?? RELAY_ENTRY_PRESETS[0];

  const create = async () => {
    if (!entryPreset) return;
    const lines = parsed.ok;
    if (lines.length === 0) {
      messageApi.error(t('pages.inbounds.batchRelay.empty', { defaultValue: '没有可用的 SOCKS5，请每行贴一条' }));
      return;
    }
    const ports = pickPorts(lines.length, startPort, [...usedPorts, ...RESERVED_PORTS]);
    if (!ports) {
      messageApi.error(t('pages.inbounds.batchRelay.noPorts', { defaultValue: '起始端口往后的空闲端口不够，请把起始端口调小' }));
      return;
    }

    setBusy(true);
    setResult(null);
    const failures: Failure[] = parsed.bad.map((b) => ({
      ...b,
      reason: t('pages.inbounds.batchRelay.badLine', { defaultValue: '格式认不出' }),
    }));
    const made: { line: SocksLine; id: number; inboundTag: string }[] = [];
    const prefix = remarkPrefix.trim() || t('pages.inbounds.relay.defaultRemark', { defaultValue: '中转' });

    const readTemplate = async () => {
      const msg = await HttpUtil.post('/panel/xray/', undefined, { silent: true });
      if (!msg?.success || typeof msg.obj !== 'string') return null;
      try {
        const r = XrayConfigPayloadSchema.safeParse(JSON.parse(msg.obj));
        return r.success ? r.data : null;
      } catch {
        return null;
      }
    };
    // Every entry is created DISABLED: a disabled inbound is not in the
    // running Xray config at all, so it can never exit from this server's own
    // IP while its routing rule doesn't exist yet. Only after the rules are
    // saved do we switch them on.
    const removeCreated = async (): Promise<number[]> => {
      const ids = made.map((m) => m.id);
      if (ids.length === 0) return [];
      const msg = await HttpUtil.post('/panel/api/inbounds/delBatch', { ids, purgeClients: true }, {
        silent: true,
        headers: { 'Content-Type': 'application/json' },
      });
      return msg?.success ? [] : ids;
    };
    const leftoverNote = (ids: number[]) =>
      ids.length === 0
        ? ''
        : t('pages.inbounds.batchRelay.leftover', {
            defaultValue: '；另有 {count} 个停用状态的入站没删掉（ID：{ids}），它们是停用的不会出网，可以在列表里手动删。',
            count: ids.length,
            ids: ids.join('、'),
          });

    try {
      // 1) Read the template first, so a broken config stops us before we
      //    create anything.
      if (!(await readTemplate())) {
        setResult({ created: 0, failures, fatal: t('pages.inbounds.batchRelay.readCfgFailed', { defaultValue: '读取 Xray 配置失败，什么都没建' }) });
        return;
      }

      // 2) One disabled entry inbound per SOCKS5 line.
      setProgress({ done: 0, total: lines.length });
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        try {
          const keyMsg = await HttpUtil.get('/panel/api/server/getNewX25519Cert', undefined, { silent: true });
          const keys = keyMsg?.success ? (keyMsg.obj as { privateKey: string; publicKey: string } | null) : null;
          if (!keys) throw new Error(t('pages.inbounds.relay.keyFailed', { defaultValue: '获取 Reality 密钥失败' }));
          const payload = buildRelayInboundPayload(entryPreset, {
            remark: `${prefix}-${line.address}`,
            port: ports[i],
            realityPrivateKey: keys.privateKey,
            realityPublicKey: keys.publicKey,
          });
          const addMsg = await HttpUtil.post('/panel/api/inbounds/add', { ...payload, enable: false }, { silent: true });
          const obj = addMsg?.obj as { id?: number; tag?: string } | null;
          if (addMsg?.success && typeof obj?.id === 'number' && !obj.tag) {
            // Created but can't be routed — it's disabled, just try to remove it.
            await HttpUtil.post(`/panel/api/inbounds/del/${obj.id}`, undefined, { silent: true });
          }
          if (!addMsg?.success || typeof obj?.id !== 'number' || !obj.tag) {
            throw new Error(addMsg?.msg || t('pages.inbounds.relay.entryFailed', { defaultValue: '创建中转入站失败' }));
          }
          made.push({ line, id: obj.id, inboundTag: obj.tag });
        } catch (e) {
          failures.push({ lineNo: line.lineNo, raw: line.raw, reason: e instanceof Error ? e.message : String(e) });
        }
        setProgress({ done: i + 1, total: lines.length });
      }

      if (made.length === 0) {
        setResult({ created: 0, failures });
        return;
      }

      // 3) Re-read the template NOW (it may have changed during the loop) and
      //    splice every SOCKS5 outbound + its rule into it at once.
      const cfg = await readTemplate();
      let saveErr: string | null = null;
      if (!cfg) {
        saveErr = t('pages.inbounds.batchRelay.readCfgFailedLater', { defaultValue: '重新读取 Xray 配置失败' });
      } else {
        const existingTags = (cfg.xraySetting.outbounds ?? [])
          .map((o) => (o as { tag?: string }).tag)
          .filter((x): x is string => typeof x === 'string');
        const outbounds = buildSocksOutbounds(made.map((m) => m.line), existingTags);
        const pairs = made.map((m, i) => ({ outbound: outbounds[i], rule: buildRelayRule(m.inboundTag, outbounds[i].tag) }));
        const nextSetting = applyBatchRelayToTemplate(cfg.xraySetting, pairs);
        const saveMsg = await HttpUtil.post('/panel/xray/update', {
          xraySetting: JSON.stringify(nextSetting),
          outboundTestUrl: cfg.outboundTestUrl || 'https://www.google.com/generate_204',
        }, { silent: true });
        if (!saveMsg?.success) saveErr = saveMsg?.msg || t('pages.inbounds.relay.saveFailed', { defaultValue: '保存路由失败' });
      }

      if (saveErr !== null) {
        const left = await removeCreated();
        setResult({
          created: 0,
          failures,
          fatal:
            t('pages.inbounds.batchRelay.saveFailedRolledBack', {
              defaultValue: '保存路由失败，刚建的入站已删掉。原因：{reason}',
              reason: saveErr,
            }) + leftoverNote(left),
        });
        return;
      }

      // 4) Saving the template does NOT reload Xray, while enabling an inbound
      //    hot-adds it to the running Xray at once. So restart first (the
      //    entries are still disabled, not in the running config), and only
      //    when the running Xray carries the new rules switch them on.
      const rs = await HttpUtil.post('/panel/api/server/restartXrayService', undefined, { silent: true });
      if (!rs?.success) {
        const left = await removeCreated();
        setResult({
          created: 0,
          failures,
          fatal:
            t('pages.inbounds.batchRelay.restartFailed', {
              defaultValue: '重启 Xray 失败，新路由没生效，刚建的入站已删掉：{reason}',
              reason: rs?.msg || '',
            }) + leftoverNote(left),
        });
        return;
      }

      // 5) Running Xray has the rules — switch the entries on.
      let enabled = 0;
      for (const m of made) {
        const en = await HttpUtil.post(`/panel/api/inbounds/setEnable/${m.id}`, { enable: true }, {
          silent: true,
          headers: { 'Content-Type': 'application/json' },
        });
        if (en?.success) {
          enabled += 1;
        } else {
          failures.push({
            lineNo: m.line.lineNo,
            raw: m.line.raw,
            reason: t('pages.inbounds.batchRelay.enableFailed', { defaultValue: '已建好但没能启用，请在列表里手动打开（路由已配好）' }),
          });
        }
      }
      setResult({ created: enabled, failures });
    } catch (e) {
      // Unexpected error: whatever was created is still disabled; clean up.
      const left = await removeCreated().catch(() => made.map((m) => m.id));
      setResult({
        created: 0,
        failures,
        fatal:
          t('pages.inbounds.batchRelay.unexpected', { defaultValue: '出错中止，刚建的入站已删掉：{reason}', reason: e instanceof Error ? e.message : String(e) }) +
          leftoverNote(left),
      });
    } finally {
      setBusy(false);
      if (made.length > 0) onCreated();
    }
  };

  const done = result != null && !busy;

  return (
    <>
      {messageContextHolder}
      <Modal
        open={open}
        title={t('pages.inbounds.batchRelay.title', { defaultValue: '批量中转 SOCKS5' })}
        okText={done ? t('close', { defaultValue: '关闭' }) : t('pages.inbounds.batchRelay.create', { defaultValue: '批量创建' })}
        cancelText={t('close', { defaultValue: '关闭' })}
        cancelButtonProps={{ style: done ? { display: 'none' } : undefined }}
        confirmLoading={busy}
        maskClosable={!busy}
        closable={!busy}
        width={680}
        onOk={done ? onClose : create}
        onCancel={busy ? undefined : onClose}
        destroyOnHidden
      >
        <Alert
          type="info"
          style={{ marginBottom: 16 }}
          message={t('pages.inbounds.batchRelay.intro', {
            defaultValue: '每行一条 SOCKS5，每条自动建一个入口协议，用户连这个入口，出网 IP 就是这条 SOCKS5 的 IP。',
          })}
        />
        <Form colon={false} labelCol={{ span: 5 }} wrapperCol={{ span: 19 }} disabled={busy || done}>
          <Form.Item
            label="SOCKS5"
            extra={t('pages.inbounds.batchRelay.formatHint', {
              defaultValue: '支持 IP:端口、IP:端口:用户名:密码、用户名:密码@IP:端口、socks5://用户名:密码@IP:端口；# 开头的行忽略',
            })}
          >
            <Input.TextArea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={8}
              placeholder={'1.2.3.4:1080:user:pass\nuser:pass@5.6.7.8:1080'}
              style={{ fontFamily: 'monospace' }}
            />
          </Form.Item>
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
          <Form.Item
            label={t('pages.inbounds.batchRelay.remarkPrefix', { defaultValue: '备注前缀' })}
            extra={t('pages.inbounds.batchRelay.remarkHint', { defaultValue: '每条入站的备注是「前缀-SOCKS5 的 IP」' })}
          >
            <Input value={remarkPrefix} onChange={(e) => setRemarkPrefix(e.target.value)} placeholder={t('pages.inbounds.relay.defaultRemark', { defaultValue: '中转' })} />
          </Form.Item>
          <Form.Item
            label={t('pages.inbounds.batchRelay.startPort', { defaultValue: '起始端口' })}
            extra={t('pages.inbounds.batchRelay.startPortHint', { defaultValue: '从这里往上依次分配，已被占用的端口自动跳过' })}
          >
            <InputNumber min={1} max={65535} value={startPort} onChange={(v) => setStartPort(Number(v) || 1)} style={{ width: 160 }} />
          </Form.Item>
        </Form>

        {!done && text.trim() !== '' && (
          <Typography.Paragraph type={parsed.bad.length > 0 ? 'warning' : 'secondary'}>
            {t('pages.inbounds.batchRelay.parsedOk', { defaultValue: '认出 {ok} 条', ok: parsed.ok.length })}
            {parsed.bad.length > 0 &&
              t('pages.inbounds.batchRelay.parsedBad', {
                defaultValue: '，{bad} 行格式不对（第 {lines} 行），会跳过',
                bad: parsed.bad.length,
                lines: parsed.bad.map((b) => b.lineNo).slice(0, 10).join('、') + (parsed.bad.length > 10 ? '…' : ''),
              })}
          </Typography.Paragraph>
        )}

        {progress && busy && (
          <Progress percent={Math.round((progress.done / Math.max(progress.total, 1)) * 100)} format={() => `${progress.done}/${progress.total}`} />
        )}

        {done && result && (
          <>
            {result.fatal ? (
              <Alert type="error" showIcon style={{ marginBottom: 12 }} message={result.fatal} />
            ) : (
              <Alert
                type={result.failures.length > 0 ? 'warning' : 'success'}
                showIcon
                style={{ marginBottom: 12 }}
                message={
                  t('pages.inbounds.batchRelay.doneOk', { defaultValue: '建好 {created} 条中转', created: result.created }) +
                  (result.failures.length > 0
                    ? t('pages.inbounds.batchRelay.doneFailed', { defaultValue: '，{failed} 条没建', failed: result.failures.length })
                    : '')
                }
              />
            )}
            {result.warn && <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={result.warn} />}
            {result.failures.length > 0 && (
              <div style={{ maxHeight: 200, overflow: 'auto', fontSize: 12 }}>
                {result.failures.map((f) => (
                  <div key={`${f.lineNo}-${f.raw}`}>
                    <Typography.Text type="danger">
                      {t('pages.inbounds.batchRelay.lineN', { defaultValue: '第 {n} 行', n: f.lineNo })}
                    </Typography.Text>{' '}
                    <Typography.Text code>{f.raw}</Typography.Text>{' '}
                    {f.reason}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </Modal>
    </>
  );
}
