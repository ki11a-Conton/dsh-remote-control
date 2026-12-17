/**
 * dsh-plugin-phone-remote — browser half.
 *
 * Adds a "Remote Control" settings section on the desktop page. The section
 * reads the host routes under /__remote_control__/ and renders the pairing QR
 * codes, the access code and paired devices. On phone pages (served through
 * the proxy) the section is not registered: the phone does not need the admin
 * surface.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-phone-remote',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const NS = '/__remote_control__';
    const CN = (document.documentElement.lang || '').toLowerCase().startsWith('zh');
    const LABEL = CN ? '远程控制' : 'Remote Control';
    const TEXT = CN ? {
      title: '手机远程控制',
      subtitle: '手机浏览器打开电脑上的 DSH 网页界面，发消息、点审批、看进度。中转服务器就是这台电脑自己。',
      statusOn: '运行中',
      statusOff: '未运行',
      loading: '读取中…',
      retry: '重试',
      refresh: '刷新二维码',
      copied: '已复制',
      copy: '复制链接',
      scanTitle: '扫码连接',
      scanHint: '用手机相机扫码，二维码一次有效，配对后自动换新。',
      waiting: '二维码有效至 ',
      accessTitle: '访问码',
      accessHint: '访问码只在局域网/本机入口可用；公网入口（Tailscale Funnel、自建服务器等）请用二维码或一次性配对链接。',
      devicesTitle: '已配对设备',
      noDevices: '还没有手机配对。',
      remove: '移除',
      removeConfirm: '移除后这台手机需要重新扫码或输入访问码。继续？',
      codeLoginOff: '访问码登录已关闭，只能扫码配对。',
      emptyAddresses: '没有找到手机可达的地址。请把 remote-control-config.json 的 bind 设为电脑的局域网 IP（或 "auto"），或设置 publicBaseUrl 为 Tailscale Funnel/反向代理地址。',
      sameNetwork: '电脑不在身边时，请扫「外网入口」二维码（Tailscale Funnel、自建服务器等）；同一 Wi-Fi 或手机连 Tailscale 时可用「局域网/Tailscale」入口。',
      files: '配置：',
      failed: '读取状态失败：',
      failedRefresh: '刷新失败：',
      failedRemove: '移除失败：',
    } : {
      title: 'Phone remote control',
      subtitle: 'Use the DSH web UI from your phone: send messages, answer approvals, watch progress. The relay is this computer.',
      statusOn: 'Running',
      statusOff: 'Stopped',
      loading: 'Loading…',
      retry: 'Retry',
      refresh: 'New QR',
      copied: 'Copied',
      copy: 'Copy link',
      scanTitle: 'Scan to connect',
      scanHint: 'Scan with your phone camera. Each code is single-use and rotates after pairing.',
      waiting: 'Valid until ',
      accessTitle: 'Access code',
      accessHint: 'The access code only works on the LAN/local entry. Public entries use the QR code or a one-time pairing link.',
      devicesTitle: 'Paired devices',
      noDevices: 'No phone paired yet.',
      remove: 'Remove',
      removeConfirm: 'That phone will need to pair again. Continue?',
      codeLoginOff: 'Access-code login is off; scan the QR code to pair.',
      emptyAddresses: 'No phone-reachable address. Set bind in remote-control-config.json to the LAN IP (or "auto"), or set publicBaseUrl to a Tailscale Funnel / reverse-proxy URL.',
      sameNetwork: 'Away from home, scan the public entry QR (Tailscale Funnel or a reverse proxy). Use the LAN/Tailscale entries on the same Wi-Fi or with the Tailscale app.',
      files: 'Config: ',
      failed: 'Failed to load status: ',
      failedRefresh: 'Refresh failed: ',
      failedRemove: 'Remove failed: ',
    };

    function isLocalPage() {
      try {
        const loc = window.location;
        if (loc.protocol === 'dsh-app:') return true;
        const host = loc.hostname.toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
      } catch {
        return false;
      }
    }

    const btn = {
      font: 'inherit',
      fontSize: 13,
      cursor: 'pointer',
      borderRadius: 8,
      padding: '5px 10px',
      border: '1px solid rgba(127,127,127,0.35)',
      background: 'transparent',
      color: 'inherit',
    };
    const btnPrimary = {
      ...btn,
      background: '#2f6fed',
      borderColor: 'transparent',
      color: '#ffffff',
    };
    const cardStyle = {
      border: '1px solid rgba(127,127,127,0.25)',
      borderRadius: 12,
      padding: 12,
      marginTop: 10,
    };
    const muted = { opacity: 0.72, fontSize: 12, lineHeight: 1.5 };
    const qrBox = {
      width: 208,
      height: 208,
      padding: 8,
      borderRadius: 12,
      background: '#ffffff',
      flex: '0 0 auto',
    };

    function Panel() {
      const [status, setStatus] = useState(null);
      const [error, setError] = useState('');
      const [note, setNote] = useState('');
      const [busy, setBusy] = useState(false);
      const alive = useRef(true);

      const load = useCallback(async () => {
        try {
          const res = await window.fetch(`${NS}/status`, { cache: 'no-store', headers: { accept: 'application/json' } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (alive.current) {
            setStatus(data);
            setError('');
          }
        } catch (err) {
          if (alive.current) setError(String(err && err.message ? err.message : err));
        }
      }, []);

      useEffect(() => {
        alive.current = true;
        load();
        const timer = window.setInterval(load, 5000);
        return () => {
          alive.current = false;
          window.clearInterval(timer);
        };
      }, [load]);

      async function post(path, body) {
        const res = await window.fetch(`${NS}/${path}`, {
          method: 'POST',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-dsh-remote-control': '1',
          },
          body: JSON.stringify(body || {}),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      }

      async function onRefresh() {
        setBusy(true);
        setNote('');
        try {
          const data = await post('refresh');
          setStatus(data);
          setError('');
        } catch (err) {
          setNote(TEXT.failedRefresh + String(err && err.message ? err.message : err));
        } finally {
          setBusy(false);
        }
      }

      async function onRevoke(id) {
        if (!window.confirm(TEXT.removeConfirm)) return;
        setBusy(true);
        setNote('');
        try {
          const data = await post('revoke', { id });
          setStatus(data);
          setError('');
        } catch (err) {
          setNote(TEXT.failedRemove + String(err && err.message ? err.message : err));
        } finally {
          setBusy(false);
        }
      }

      function onCopy(url) {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(url).then(() => setNote(TEXT.copied), () => {});
          }
        } catch { /* ignore */ }
      }

      const header = h('div', {},
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, TEXT.title),
          status ? h('span', {
            style: {
              fontSize: 12,
              padding: '1px 8px',
              borderRadius: 999,
              border: '1px solid rgba(127,127,127,0.35)',
            },
          }, status.running ? TEXT.statusOn : TEXT.statusOff) : null,
        ),
        h('div', { style: { ...muted, marginTop: 4 } }, TEXT.subtitle),
      );

      if (!status && !error) {
        return h('div', { style: { padding: '2px 0' } }, header, h('div', { style: { ...muted, marginTop: 10 } }, TEXT.loading));
      }
      if (!status && error) {
        return h('div', { style: { padding: '2px 0' } }, header,
          h('div', { style: { ...cardStyle, color: '#c62828' } }, TEXT.failed + error),
          h('button', { type: 'button', style: btnPrimary, onClick: load }, TEXT.retry),
        );
      }

      const addresses = status.addresses || [];
      const devices = status.devices || [];
      const warnings = status.errors || [];

      return h('div', { style: { padding: '2px 0' } },
        header,
        warnings.length ? h('div', { style: { ...cardStyle, color: '#c62828', fontSize: 13 } }, warnings.join('；')) : null,
        note ? h('div', { style: { ...muted, marginTop: 6 } }, note) : null,

        addresses.length === 0
          ? h('div', { style: { ...cardStyle, ...muted } }, TEXT.emptyAddresses)
          : h('div', { style: cardStyle },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
              h('div', { style: { fontWeight: 600 } }, TEXT.scanTitle),
              h('div', { style: { ...muted, marginLeft: 'auto' } },
                status.pairExpiresAt ? TEXT.waiting + new Date(status.pairExpiresAt).toLocaleTimeString() : ''),
              h('button', { type: 'button', style: btn, onClick: onRefresh, disabled: busy }, TEXT.refresh),
            ),
            h('div', { style: { ...muted, marginTop: 4 } }, TEXT.scanHint),
            ...addresses.map((a) => h('div', {
              key: a.address,
              style: {
                borderTop: '1px solid rgba(127,127,127,0.2)',
                marginTop: 12,
                paddingTop: 12,
                display: 'flex',
                gap: 12,
                flexWrap: 'wrap',
                alignItems: 'flex-start',
              },
            },
              h('div', { style: qrBox },
                a.qrSvg
                  ? h('div', { style: { width: '100%', height: '100%' }, dangerouslySetInnerHTML: { __html: a.qrSvg } })
                  : h('div', { style: { ...muted, color: '#555' } }, 'QR unavailable'),
              ),
              h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
                h('div', { style: { fontSize: 13, fontWeight: 600 } }, a.label || a.address),
                h('div', { style: { ...muted, wordBreak: 'break-all', marginTop: 4 } }, a.url),
                h('button', { type: 'button', style: { ...btn, marginTop: 8 }, onClick: () => onCopy(a.url) }, TEXT.copy),
              ),
            )),
            h('div', { style: { ...muted, marginTop: 10 } }, TEXT.sameNetwork),
          ),

        status.accessCodeEnabled
          ? h('div', { style: cardStyle },
            h('div', { style: { fontWeight: 600 } }, TEXT.accessTitle),
            h('div', {
              style: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 24, letterSpacing: '0.18em', fontWeight: 600, marginTop: 4 },
            }, status.accessCode),
            h('div', { style: { ...muted, marginTop: 4 } }, TEXT.accessHint),
          )
          : h('div', { style: { ...cardStyle, ...muted } }, TEXT.codeLoginOff),

        h('div', { style: cardStyle },
          h('div', { style: { fontWeight: 600 } }, `${TEXT.devicesTitle} (${devices.length})`),
          devices.length === 0
            ? h('div', { style: { ...muted, marginTop: 4 } }, TEXT.noDevices)
            : devices.map((d) => h('div', {
              key: d.id,
              style: {
                display: 'flex',
                gap: 10,
                alignItems: 'center',
                padding: '8px 0',
                borderTop: '1px solid rgba(127,127,127,0.2)',
              },
            },
              h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                h('div', { style: { fontSize: 13 } }, d.name || '设备'),
                h('div', { style: muted },
                  `配对 ${new Date(d.createdAt).toLocaleString()}${d.lastSeenAt ? ` · 最近 ${new Date(d.lastSeenAt).toLocaleString()}` : ''}`),
              ),
              h('button', { type: 'button', style: btn, disabled: busy, onClick: () => onRevoke(d.id) }, TEXT.remove),
            )),
        ),

        h('div', { style: { ...muted, marginTop: 10 } }, TEXT.files + (status.configPath || '')),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (typeof window === 'undefined' || typeof document === 'undefined') return;
        if (!isLocalPage()) return;
        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'phone-remote-control',
            order: 110,
            label: () => LABEL,
          }, Panel));
        } catch (err) {
          try { console.warn('[phone-remote] register settings section failed', err); } catch { /* ignore */ }
        }
      },
    };
  },
});
