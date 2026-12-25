/// Server-rendered pairing/error pages for the Rust core.

pub fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

const PAGE_CSS: &str = r#"
:root{color-scheme:light dark;--bg:#f6f7f9;--panel:#fff;--text:#17181c;--muted:#6b7280;--line:rgba(127,127,127,.22);--accent:#2f6fed;--accent-ink:#fff;--danger:#c62828;--ok:#1b7f3b;--radius:14px}
@media (prefers-color-scheme:dark){:root{--bg:#131417;--panel:#1c1e23;--text:#f2f3f5;--muted:#9aa1ad;--line:rgba(255,255,255,.14);--accent:#5b8cff;--danger:#ff6b6b;--ok:#51cf7a}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px 16px;background:var(--bg);color:var(--text);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
.card{width:100%;max-width:430px;background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:22px 18px;box-shadow:0 8px 28px rgba(0,0,0,.06)}
h1{margin:0 0 8px;font-size:20px;line-height:1.3}
p{margin:0 0 10px}
.muted{color:var(--muted)}
.foot{max-width:430px;font-size:12.5px;text-align:center;color:var(--muted);margin:0}
.msg{padding:9px 11px;border-radius:10px;font-size:13.5px}
.msg.bad{background:rgba(198,40,40,.12);color:var(--danger)}
.msg.good{background:rgba(27,127,59,.12);color:var(--ok)}
label{display:block;font-size:13px;margin-bottom:2px}
.row{display:flex;gap:8px}
.grow{flex:1;min-width:0}
.input{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--text);font-size:16px}
button{padding:11px 16px;border:0;border-radius:10px;background:var(--accent);color:var(--accent-ink);font-size:15px;font-weight:600;white-space:nowrap}
button:disabled{opacity:.5}
a.button{display:inline-block;margin-top:8px;text-decoration:none}
"#;

/// The pairing links put the one-time token in location.hash. Submit it as a
/// POST so it never reaches nginx / tunnel access logs or the Referer.
const TOKEN_SCRIPT: &str = r#"<script>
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
</script>"#;

pub struct PairPageOptions {
    pub access_code_enabled: bool,
    pub public_only: bool,
    pub message: String,
    pub message_kind: String,
    pub locked: bool,
    /// BCP-47 tag for the few server-rendered strings ("zh-CN" or "en").
    pub lang: String,
}

impl Default for PairPageOptions {
    fn default() -> Self {
        Self {
            access_code_enabled: true,
            public_only: false,
            message: String::new(),
            message_kind: "bad".to_string(),
            locked: false,
            lang: "zh-CN".to_string(),
        }
    }
}

pub fn pair_page(opts: &PairPageOptions) -> String {
    let en = opts.lang.starts_with("en");
    let msg = if opts.message.is_empty() {
        String::new()
    } else {
        let kind = if opts.message_kind == "good" { "good" } else { "bad" };
        format!(r#"<p class="msg {kind}" role="alert">{}</p>"#, escape_html(&opts.message))
    };
    // The pairing page is the first thing a phone sees, often before the user
    // knows which language this plugin speaks; honour the browser language for
    // the handful of strings rendered here.
    let (label_code, placeholder, submit) = if en {
        (
            "Access code (local / same Wi-Fi entries only; shown in DSH on the computer under Settings → Remote control)",
            "6-digit code",
            "Connect",
        )
    } else {
        (
            "访问码（仅本机 / 同一 Wi-Fi 入口可用；在电脑的 DSH「设置 → 远程控制」里查看）",
            "6 位访问码",
            "连接",
        )
    };
    let form = if opts.access_code_enabled {
        let disabled = if opts.locked { "disabled" } else { "" };
        let autofocus = if opts.locked { "" } else { "autofocus" };
        format!(
            r#"<form method="post" action="/__remote_control__/pair" style="margin-top:14px">
        <label class="muted" for="code">{label_code}</label>
        <div class="row" style="margin-top:8px">
          <input class="input grow" id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" placeholder="{placeholder}" {autofocus} {disabled} required>
          <button type="submit" {disabled}>{submit}</button>
        </div>
        {msg}
      </form>"#
        )
    } else if opts.public_only {
        format!(
            r#"{msg}<p class="muted" style="margin-top:14px">{}</p>"#,
            if en {
                "Public entries only accept a one-time pairing link or QR code. Open the link with its pairing token, or refresh the code in DSH → Settings → Remote control and scan it again."
            } else {
                "公网入口只接受一次性配对链接/二维码。请使用带配对 token 的链接，或在电脑的 DSH「设置 → 远程控制」里刷新二维码后重新扫描。"
            }
        )
    } else {
        format!(
            r#"{msg}<p class="muted" style="margin-top:14px">{}</p>"#,
            if en {
                "Access-code sign-in is turned off. Refresh the QR code in DSH → Settings → Remote control on the computer, then scan it with the phone camera."
            } else {
                "访问码登录已关闭。请在电脑的 DSH「设置 → 远程控制」里刷新二维码，然后用手机相机扫码。"
            }
        )
    };
    let intro = if opts.public_only {
        if en {
            "This phone is not paired yet. Public entries require a one-time pairing link or QR code."
        } else {
            "这台手机还没有获得访问权限。公网入口请使用一次性配对链接或二维码。"
        }
    } else if en {
        "This phone is not paired yet. Enter the access code shown on the computer, or scan its QR code."
    } else {
        "这台手机还没有获得访问权限。输入电脑上显示的访问码，或者扫电脑上的二维码。"
    };
    let (title, foot, lang) = if en {
        (
            "DSH phone remote control",
            "Works over the same Wi-Fi, Tailscale, or any public entry configured on the computer; the page is the DSH web UI from that computer.",
            "en",
        )
    } else {
        (
            "DSH 手机远程控制",
            "同一 Wi-Fi、Tailscale，或电脑已配置的外网入口都可以访问；页面内容与电脑上的 DSH 网页端相同。",
            "zh-CN",
        )
    };
    format!(
        r#"<!doctype html><html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title><style>{PAGE_CSS}</style></head><body>
    <main class="card">
      <h1>{title}</h1>
      <p class="muted">{intro}</p>
      {form}
    </main>
    <p class="foot">{foot}</p>
    {TOKEN_SCRIPT}</body></html>"#
    )
}

pub fn error_page(title: &str, message: &str, hint: &str) -> String {
    let hint_html = if hint.is_empty() {
        String::new()
    } else {
        format!(r#"<p class="muted">{}</p>"#, escape_html(hint))
    };
    format!(
        r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{}</title><style>{PAGE_CSS}</style></head><body>
    <main class="card">
      <h1>{}</h1>
      <p class="muted">{}</p>
      {}
      <a class="button" href="/__remote_control__/"><button class="secondary" type="button">返回配对页</button></a>
    </main>
    </body></html>"#,
        escape_html(title),
        escape_html(title),
        escape_html(message),
        hint_html
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_page_escapes_messages_and_embeds_script() {
        let html = pair_page(&PairPageOptions {
            message: "<b>x</b>".to_string(),
            ..Default::default()
        });
        assert!(html.contains("&lt;b&gt;x&lt;/b&gt;"));
        assert!(html.contains("location.hash"));
        assert!(html.contains("input.name = 't'"));
        assert!(html.contains("name=\"code\""));
    }

    #[test]
    fn pair_page_follows_accept_language() {
        let html = pair_page(&PairPageOptions {
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(html.contains("lang=\"en\""));
        assert!(html.contains("Access code"));
        assert!(html.contains("Connect"));
        assert!(!html.contains("访问码"));
    }

    #[test]
    fn public_only_page_hides_code_form() {
        let html = pair_page(&PairPageOptions {
            access_code_enabled: false,
            public_only: true,
            ..Default::default()
        });
        assert!(!html.contains("name=\"code\""));
        assert!(html.contains("公网入口只接受一次性"));
    }
}
