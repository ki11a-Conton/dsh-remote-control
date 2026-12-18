/**
 * Server-rendered pages for the phone remote control.
 *
 * Three pages:
 *  - pair: shown to an unpaired phone (PIN form) or as an error notice.
 *  - error: small standalone notice.
 *  - admin: loopback-only desktop page that renders QR codes and paired devices.
 *
 * No external assets. The admin page talks to the host routes under
 * /__remote_control__/ (status, refresh, revoke).
 */

const BASE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --panel: #ffffff;
  --text: #17181c;
  --muted: #6b7280;
  --line: rgba(127, 127, 127, 0.22);
  --accent: #2f6fed;
  --accent-ink: #ffffff;
  --danger: #c62828;
  --ok: #1b7f3b;
  --radius: 14px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131417;
    --panel: #1c1e23;
    --text: #eef0f5;
    --muted: #9aa0ad;
    --line: rgba(255, 255, 255, 0.12);
    --accent: #7aa2ff;
    --accent-ink: #0d111a;
    --danger: #ff8a80;
    --ok: #7ddc9a;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  min-height: 100vh;
  background: var(--bg);
  color: var(--text);
  font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  padding: max(18px, env(safe-area-inset-top)) 14px max(24px, env(safe-area-inset-bottom));
}
.wrap { max-width: 720px; margin: 0 auto; }
h1 { font-size: 20px; margin: 0 0 4px; letter-spacing: -0.01em; }
h2 { font-size: 15px; margin: 0 0 10px; }
p { margin: 6px 0; }
.muted { color: var(--muted); font-size: 13px; }
.card {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 16px;
  margin: 12px 0;
}
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.grow { flex: 1 1 auto; min-width: 0; }
.code {
  font: 600 24px/1.2 ui-monospace, SFMono-Regular, Consolas, monospace;
  letter-spacing: 0.18em;
}
.input {
  width: 100%;
  font-size: 18px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: transparent;
  color: inherit;
  outline: none;
}
.input:focus { border-color: var(--accent); }
button {
  font: inherit;
  font-weight: 600;
  border: 0;
  border-radius: 10px;
  padding: 10px 14px;
  background: var(--accent);
  color: var(--accent-ink);
  cursor: pointer;
}
button.secondary { background: transparent; color: inherit; border: 1px solid var(--line); }
button.small { padding: 6px 10px; font-size: 13px; border-radius: 8px; }
button:disabled { opacity: 0.5; cursor: default; }
.msg { font-size: 14px; margin: 8px 0 0; }
.msg.bad { color: var(--danger); }
.msg.good { color: var(--ok); }
.addr { border-top: 1px solid var(--line); padding-top: 14px; margin-top: 14px; }
.addr:first-child { border-top: 0; padding-top: 0; margin-top: 0; }
.qr {
  width: 208px; height: 208px; padding: 8px; border-radius: 12px;
  background: #ffffff; display: flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
}
.qr svg { width: 100%; height: 100%; display: block; }
.url { word-break: break-all; font-size: 13px; }
.device { display: flex; gap: 10px; align-items: center; padding: 8px 0; border-top: 1px solid var(--line); }
.device:first-child { border-top: 0; }
.badge { display: inline-block; font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
a { color: var(--accent); }
code { font: 13px/1.4 ui-monospace, SFMono-Regular, Consolas, monospace; word-break: break-all; }
`;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page({ title, body, extraHead = '' }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<style>${BASE_CSS}</style>
${extraHead}
</head>
<body><div class="wrap">${body}</div></body>
</html>`;
}

/**
 * Unpaired phone landing page (numeric access code form).
 * @param {{ accessCodeEnabled: boolean, message?: string, messageKind?: 'bad'|'good', locked?: boolean }} opts
 */
export function pairPageHtml(opts = {}) {
  const { accessCodeEnabled = true, publicOnly = false, message = '', messageKind = 'bad', locked = false } = opts;
  const msg = message
    ? `<p class="msg ${messageKind === 'good' ? 'good' : 'bad'}" role="alert">${escapeHtml(message)}</p>`
    : '';
  const form = accessCodeEnabled
    ? `<form method="post" action="/__remote_control__/pair" style="margin-top:14px">
        <label class="muted" for="code">访问码（仅本机 / 同一 Wi-Fi 入口可用；在电脑的 DSH「设置 → 远程控制」里查看）</label>
        <div class="row" style="margin-top:8px">
          <input class="input grow" id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" placeholder="6 位访问码" ${locked ? 'disabled' : 'autofocus'} required>
          <button type="submit" ${locked ? 'disabled' : ''}>连接</button>
        </div>
        ${msg}
      </form>`
    : publicOnly
      ? `${msg}<p class="muted" style="margin-top:14px">公网入口只接受一次性配对链接/二维码。请使用带配对 token 的链接，或在电脑的 DSH「设置 → 远程控制」里刷新二维码后重新扫描。</p>`
      : `${msg}<p class="muted" style="margin-top:14px">访问码登录已关闭。请在电脑的 DSH「设置 → 远程控制」里刷新二维码，然后用手机相机扫码。</p>`;
  const intro = publicOnly
    ? '这台手机还没有获得访问权限。公网入口请使用一次性配对链接或二维码。'
    : '这台手机还没有获得访问权限。输入电脑上显示的访问码，或者扫电脑上的二维码。';
  // Pairing links put the one-time token in location.hash. Submit it as a
  // POST so it never reaches nginx / tunnel access logs or the Referer.
  const tokenScript = `<script>
(function () {
  try {
    var raw = String(location.hash || '').replace(/^#/, '');
    if (!raw) return;
    var t = new URLSearchParams(raw).get('t');
    if (!t) return;
    var form = document.createElement('form');
    form.method = 'post';
    form.action = '/__remote_control__/pair';
    form.style.display = 'none';
    var input = document.createElement('input');
    input.type = 'hidden';
    input.name = 't';
    input.value = t;
    form.appendChild(input);
    document.body.appendChild(form);
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    form.submit();
  } catch (e) {}
})();
</script>`;
  return page({
    title: 'DSH 手机远程控制',
    body: `
    <div class="card">
      <h1>DSH 手机远程控制</h1>
      <p class="muted">${intro}</p>
      ${form}
    </div>
    <p class="muted">同一 Wi-Fi、Tailscale，或电脑已配置的外网入口都可以访问；页面内容与电脑上的 DSH 网页端相同。</p>
    ${tokenScript}`,
  });
}

/**
 * Standalone error/notice page.
 */
export function errorPageHtml({ title = '无法连接', message = '', hint = '' } = {}) {
  return page({
    title,
    body: `
    <div class="card">
      <h1>${escapeHtml(title)}</h1>
      ${message ? `<p class="msg bad" role="alert">${escapeHtml(message)}</p>` : ''}
      ${hint ? `<p class="muted">${escapeHtml(hint)}</p>` : ''}
      <div class="row" style="margin-top:14px">
        <a href="/__remote_control__/"><button class="secondary" type="button">返回配对页</button></a>
      </div>
    </div>`,
  });
}

const ADMIN_SCRIPT = `
(function () {
  var STATUS = '/__remote_control__/status';
  var REFRESH = '/__remote_control__/refresh';
  var REVOKE = '/__remote_control__/revoke';
  var CSRV = { 'x-dsh-remote-control': '1' };
  var timer = null;
  var root = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function api(path, body) {
    var init = { cache: 'no-store', headers: { accept: 'application/json' } };
    if (body !== undefined) {
      init.method = 'POST';
      init.headers['content-type'] = 'application/json';
      init.headers['x-dsh-remote-control'] = '1';
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error(t || ('HTTP ' + r.status)); });
      return r.json();
    });
  }

  function copy(text, btn) {
    var done = function () { var old = btn.textContent; btn.textContent = '已复制'; setTimeout(function () { btn.textContent = old; }, 1400); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {});
      return;
    }
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) {}
    ta.remove();
  }

  function render(s) {
    root = document.getElementById('root');
    root.textContent = '';
    var head = el('div', 'card');
    var title = el('h1', '', 'DSH 手机远程控制');
    head.appendChild(title);
    var state = el('p');
    state.appendChild(el('span', 'badge', s.running ? '运行中' : '未运行'));
    state.appendChild(document.createTextNode('  上游 ' + (s.upstream || '—')));
    head.appendChild(state);
    if (s.errors && s.errors.length) {
      var errBox = el('p', 'msg bad');
      errBox.textContent = s.errors.join('；');
      head.appendChild(errBox);
    }
    head.appendChild(el('p', 'muted', '手机与电脑在同一 Wi-Fi、手机已连接 Tailscale，或电脑已配置外网入口（如 Tailscale Funnel）时都可访问。手机上的页面就是 DSH 的网页端，可以发消息、审批、看对话。'));
    var bar = el('div', 'row');
    var refresh = el('button', '', '刷新二维码');
    refresh.onclick = function () { refresh.disabled = true; api(REFRESH, {}).then(function (n) { render(n); }, function (e) { refresh.disabled = false; alert('刷新失败：' + e.message); }); };
    bar.appendChild(refresh);
    var reload = el('button', 'secondary', '重新读取');
    reload.onclick = function () { load(); };
    bar.appendChild(reload);
    head.appendChild(bar);
    root.appendChild(head);

    if (!s.running) {
      root.appendChild(el('div', 'card', '插件没有在监听。请检查配置 ' + (s.configPath || '')));
      return;
    }

    if (!s.addresses || s.addresses.length === 0) {
      var none = el('div', 'card');
      none.appendChild(el('h2', '', '没有找到手机可达的地址'));
      none.appendChild(el('p', 'muted', '把 remote-control-config.json 里的 bind 改成电脑的局域网 IPv4 地址（或 "auto"），然后重启 DSH。'));
      root.appendChild(none);
    } else {
      var acard = el('div', 'card');
      var at = el('div', 'row');
      var atitle = el('h2', 'grow', '扫码连接');
      atitle.style.margin = '0';
      at.appendChild(atitle);
      var code = el('span', 'badge', '二维码 ' + (s.pairExpiresAt ? new Date(s.pairExpiresAt).toLocaleTimeString() : '') + ' 过期');
      at.appendChild(code);
      acard.appendChild(at);
      acard.appendChild(el('p', 'muted', '用手机相机扫码。二维码一次有效；手机连接成功后会自动换一张。'));
      s.addresses.forEach(function (a) {
        var box = el('div', 'addr');
        var row = el('div', 'row');
        var qr = el('div', 'qr');
        if (a.qrSvg) qr.innerHTML = a.qrSvg;
        else qr.textContent = '（QR 生成不可用，请复制下方链接）';
        row.appendChild(qr);
        var info = el('div', 'grow');
        info.appendChild(el('div', '', a.label));
        var u = el('div', 'url', a.url);
        u.style.marginTop = '6px';
        info.appendChild(u);
        var cb = el('button', 'secondary small', '复制链接');
        cb.style.marginTop = '8px';
        cb.onclick = function () { copy(a.url, cb); };
        info.appendChild(cb);
        row.appendChild(info);
        box.appendChild(row);
        acard.appendChild(box);
      });
      root.appendChild(acard);
    }

    if (s.accessCodeEnabled && s.accessCode) {
      var pcard = el('div', 'card');
      pcard.appendChild(el('h2', '', '访问码'));
      pcard.appendChild(el('div', 'code', s.accessCode));
      pcard.appendChild(el('p', 'muted', '访问码只在局域网/本机入口有效（错误 5 次锁定该 IP 10 分钟）；公网入口（Tailscale Funnel、自建服务器等）只接受一次性二维码/配对链接。'));
      root.appendChild(pcard);
    }

    var dcard = el('div', 'card');
    dcard.appendChild(el('h2', '', '已配对设备（' + (s.devices ? s.devices.length : 0) + '）'));
    if (!s.devices || s.devices.length === 0) {
      dcard.appendChild(el('p', 'muted', '还没有设备。'));
    } else {
      s.devices.forEach(function (d) {
        var row = el('div', 'device');
        var info = el('div', 'grow');
        info.appendChild(el('div', '', d.name || '手机'));
        var meta = '配对 ' + (d.createdAt ? new Date(d.createdAt).toLocaleString() : '');
        if (d.lastSeenAt) meta += ' · 最近 ' + new Date(d.lastSeenAt).toLocaleString();
        info.appendChild(el('div', 'muted', meta));
        row.appendChild(info);
        var rm = el('button', 'secondary small', '移除');
        rm.onclick = function () {
          if (!confirm('移除后这台手机需要重新扫码或输入访问码，继续？')) return;
          api(REVOKE, { id: d.id }).then(function (n) { render(n); }, function (e) { alert('移除失败：' + e.message); });
        };
        row.appendChild(rm);
        dcard.appendChild(row);
      });
    }
    root.appendChild(dcard);

    var fcard = el('div', 'card');
    fcard.appendChild(el('h2', '', '文件'));
    fcard.appendChild(el('p', 'muted', '配置文件：' + (s.configPath || '')));
    fcard.appendChild(el('p', 'muted', '状态文件：' + (s.statePath || '')));
    fcard.appendChild(el('p', 'muted', '本页面只在电脑本机可访问；手机端不会看到这个管理页。'));
    root.appendChild(fcard);
  }

  function load() {
    api(STATUS).then(function (s) {
      render(s);
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 5000);
    }, function (e) {
      root = document.getElementById('root');
      root.textContent = '';
      var c = el('div', 'card');
      c.appendChild(el('h1', '', '读取状态失败'));
      c.appendChild(el('p', 'msg bad', e.message));
      var b = el('button', '', '重试');
      b.onclick = load;
      c.appendChild(b);
      root.appendChild(c);
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, 10000);
    });
  }

  load();
})();
`;

export function adminPageHtml() {
  return page({
    title: 'DSH 手机远程控制 - 电脑管理页',
    body: '<div id="root"><div class="card"><h1>DSH 手机远程控制</h1><p class="muted">读取中…</p></div></div>',
    extraHead: `<script>${ADMIN_SCRIPT}</script>`,
  });
}
