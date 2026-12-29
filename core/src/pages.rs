/// Server-rendered pairing/error pages for the Rust core.

pub fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub const LANG_ZH: &str = "zh-CN";
pub const LANG_EN: &str = "en";

fn is_en(lang: &str) -> bool {
    lang.trim().to_ascii_lowercase().starts_with("en")
}

/// Resolve an `Accept-Language` header to the page language tag: `"zh-CN"` or
/// `"en"`. q-values are honoured and the highest-weighted supported language
/// wins (header order breaks ties). `zh*` maps to `zh-CN`, `en*` maps to `en`,
/// and unsupported languages fall back to English, matching the settings panel.
/// A malformed, NaN/infinite or out-of-range q-value excludes that entry (the
/// same effect as `q=0`) instead of letting a bad weight win.
pub fn negotiate_lang(accept_language: &str) -> &'static str {
    let mut best: Option<(f32, &'static str)> = None;
    for part in accept_language.split(',') {
        let mut pieces = part.split(';');
        let tag = pieces.next().unwrap_or("").trim().to_ascii_lowercase();
        if tag.is_empty() {
            continue;
        }
        let mut q = 1.0_f32;
        let mut valid_q = true;
        for piece in pieces {
            let piece = piece.trim();
            let Some((name, value)) = piece.split_once('=') else {
                continue;
            };
            if name.trim().eq_ignore_ascii_case("q") {
                match value.trim().parse::<f32>() {
                    Ok(parsed) if parsed.is_finite() && (0.0..=1.0).contains(&parsed) => {
                        q = parsed;
                    }
                    _ => {
                        // Skip malformed/NaN/out-of-range weights: same effect as q=0.
                        valid_q = false;
                        break;
                    }
                }
            }
        }
        if !valid_q || q <= 0.0 {
            continue;
        }
        let lang = if tag == "zh" || tag.starts_with("zh-") {
            LANG_ZH
        } else if tag == "en" || tag.starts_with("en-") {
            LANG_EN
        } else {
            // `*` and all unsupported languages are skipped; the final fallback is `en`.
            continue;
        };
        let better = match best {
            None => true,
            Some((best_q, _)) => q > best_q,
        };
        if better {
            best = Some((q, lang));
        }
    }
    best.map(|(_, lang)| lang).unwrap_or(LANG_EN)
}

const PAGE_CSS: &str = r#"
:root{color-scheme:light dark;--bg:#f6f7f9;--panel:#fff;--text:#17181c;--muted:#6b7280;--line:rgba(127,127,127,.22);--accent:#2f6fed;--accent-ink:#fff;--danger:#c62828;--ok:#1b7f3b;--radius:14px}
@media (prefers-color-scheme:dark){:root{--bg:#131417;--panel:#1c1e23;--text:#f2f3f5;--muted:#9aa1ad;--line:rgba(255,255,255,.14);--accent:#7aa2ff;--accent-ink:#0d111a;--danger:#ff6b6b;--ok:#51cf7a}}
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
label{display:block;font-size:13px;font-weight:600;margin:0 0 2px}
.helper{font-size:12.5px;line-height:1.5;margin:0}
.row{display:flex;gap:8px;margin-top:8px}
.grow{flex:1;min-width:0}
.input{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--text);font-size:16px}
button,a.button{display:inline-flex;align-items:center;justify-content:center;padding:11px 16px;border:0;border-radius:10px;background:var(--accent);color:var(--accent-ink);font:inherit;font-size:15px;font-weight:600;line-height:1.25;white-space:nowrap;text-decoration:none;cursor:pointer}
button:disabled{opacity:.5;cursor:not-allowed}
a.button{margin-top:8px}
a.button:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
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

/// A message from the pairing flow. The page owns the wording so the same
/// state is always rendered in the request's negotiated language.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PairMessage {
    None,
    WrongCode { remaining: u32 },
    Locked,
}

pub struct PairPageOptions {
    /// Whether the access-code form may be shown on this entry.
    pub access_code_enabled: bool,
    /// Public entry where the computer refuses access-code sign-in.
    pub public_only: bool,
    /// Computer-wide setting: the access code is also accepted on public entries.
    pub allow_public_access_code: bool,
    pub message: PairMessage,
    pub locked: bool,
    /// BCP-47 tag for the server-rendered strings ("zh-CN" or "en").
    pub lang: String,
}

impl Default for PairPageOptions {
    fn default() -> Self {
        Self {
            access_code_enabled: true,
            public_only: false,
            allow_public_access_code: false,
            message: PairMessage::None,
            locked: false,
            lang: LANG_ZH.to_string(),
        }
    }
}

pub fn pair_page(opts: &PairPageOptions) -> String {
    let en = is_en(&opts.lang);
    let html_lang = if en { LANG_EN } else { LANG_ZH };
    let locked = opts.locked || matches!(opts.message, PairMessage::Locked);
    let msg = match opts.message {
        PairMessage::None => String::new(),
        PairMessage::WrongCode { remaining } => {
            let text = if en {
                format!("Incorrect access code. Attempts remaining: {remaining}.")
            } else {
                format!("访问码不正确。还可尝试 {remaining} 次。")
            };
            format!(r#"<p class="msg bad" role="alert">{}</p>"#, escape_html(&text))
        }
        PairMessage::Locked => {
            let text = if en {
                "Too many attempts. Try again later."
            } else {
                "尝试次数过多，请稍后再试。"
            };
            format!(r#"<p class="msg bad" role="alert">{}</p>"#, escape_html(text))
        }
    };

    // A public entry that refuses the access code is "public only" unless the
    // computer opted into public access codes (pair_page_options clears
    // public_only in that case, so the form wins).
    let public_only = opts.public_only && !opts.allow_public_access_code;

    let (intro, body) = if opts.access_code_enabled {
        let (label, placeholder, submit) = if en {
            ("Access code", "6-digit code", "Connect")
        } else {
            ("访问码", "6 位访问码", "连接")
        };
        let locate = if en {
            "Find it on the computer in DSH settings: Remote Control → Access code."
        } else {
            "在电脑上的 DSH 设置中查看：远程控制 → 访问码。"
        };
        let scope = if opts.allow_public_access_code {
            if en {
                "Works on LAN, Tailscale and public entries."
            } else {
                "局域网、Tailscale 和公网入口均可用。"
            }
        } else if en {
            "Works on LAN and Tailscale entries only."
        } else {
            "仅局域网和 Tailscale 入口可用。"
        };
        let helper = format!("{locate} {scope}");
        let intro = if en {
            if locked {
                "This device isn't paired yet."
            } else {
                "This device isn't paired yet. Enter the access code shown on the computer, or scan its QR code."
            }
        } else if locked {
            "这台设备尚未配对。"
        } else {
            "这台设备尚未配对。输入电脑上显示的访问码，或扫描电脑上的二维码。"
        };
        let disabled = if locked { "disabled" } else { "" };
        let autofocus = if locked { "" } else { "autofocus" };
        let form = format!(
            r#"<form method="post" action="/__remote_control__/pair" style="margin-top:14px">
        <label for="code">{label}</label>
        <p class="helper muted" id="code-help">{helper}</p>
        <div class="row">
          <input class="input grow" id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" placeholder="{placeholder}" aria-describedby="code-help" {autofocus} {disabled} required>
          <button type="submit" {disabled}>{submit}</button>
        </div>
        {msg}
      </form>"#
        );
        (intro, form)
    } else if public_only {
        let intro = if en {
            "This device isn't paired yet. Public entries need a one-time pairing link or QR code. Refresh the QR code or copy a new link on the computer, then try again."
        } else {
            "这台设备尚未配对。公网入口需使用一次性配对链接或二维码。请在电脑上刷新二维码或复制新链接后重试。"
        };
        (intro, msg)
    } else {
        let intro = if en {
            "This device isn't paired yet. Refresh the QR code on the computer, then scan it with this device."
        } else {
            "这台设备尚未配对。请在电脑上刷新二维码，然后用此设备扫码。"
        };
        (intro, msg)
    };

    let (title, foot) = if en {
        (
            "Remote Control",
            "After pairing, connect over the same local network, Tailscale, or a configured public entry. You'll see the DSH web UI running on this computer.",
        )
    } else {
        (
            "远程控制",
            "配对后，可在同一局域网、Tailscale 或已配置的公网入口访问，页面即这台电脑上的 DSH 网页端。",
        )
    };
    format!(
        r#"<!doctype html><html lang="{html_lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title><style>{PAGE_CSS}</style></head><body>
    <main class="card">
      <h1>{title}</h1>
      <p class="muted">{intro}</p>
      {body}
    </main>
    <p class="foot">{foot}</p>
    {TOKEN_SCRIPT}</body></html>"#
    )
}

/// The stable kind of a full-page error. Copy and the actionable button are
/// chosen from this code in the request's negotiated language.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    QrExpired,
    LinkExpired,
    AccessCodeOff,
    PublicEntryNeedsPairing,
    UpstreamUnavailable,
    PdfPreviewReadFailed,
}

impl ErrorCode {
    /// Authentication errors send the user back to the pairing page; upstream
    /// and read failures retry the current URL instead.
    fn needs_pair_again(self) -> bool {
        matches!(
            self,
            ErrorCode::QrExpired
                | ErrorCode::LinkExpired
                | ErrorCode::AccessCodeOff
                | ErrorCode::PublicEntryNeedsPairing
        )
    }
}

struct ErrorCopy {
    title: &'static str,
    message: &'static str,
    hint: &'static str,
}

fn error_copy(code: ErrorCode, en: bool) -> ErrorCopy {
    match (code, en) {
        (ErrorCode::QrExpired, false) => ErrorCopy {
            title: "二维码已失效",
            message: "这张二维码已经过期或已使用。请在电脑上刷新二维码后重新扫码。",
            hint: "",
        },
        (ErrorCode::QrExpired, true) => ErrorCopy {
            title: "QR code expired",
            message: "This QR code has expired or has already been used. Refresh it on the computer, then scan again.",
            hint: "",
        },
        (ErrorCode::LinkExpired, false) => ErrorCopy {
            title: "配对链接已失效",
            message: "这条配对链接已经过期或已使用。请在电脑上刷新二维码，或复制新的配对链接后重试。",
            hint: "",
        },
        (ErrorCode::LinkExpired, true) => ErrorCopy {
            title: "Pairing link expired",
            message: "This pairing link has expired or has already been used. Refresh the QR code or copy a new pairing link on the computer, then try again.",
            hint: "",
        },
        (ErrorCode::AccessCodeOff, false) => ErrorCopy {
            title: "访问码登录已关闭",
            message: "这台电脑当前不接受访问码登录。",
            hint: "请在电脑上刷新二维码，再用此设备扫码。",
        },
        (ErrorCode::AccessCodeOff, true) => ErrorCopy {
            title: "Access-code sign-in is off",
            message: "This computer isn't accepting access-code sign-in right now.",
            hint: "Refresh the QR code on the computer, then scan it with this device.",
        },
        (ErrorCode::PublicEntryNeedsPairing, false) => ErrorCopy {
            title: "请使用配对链接或二维码",
            message: "公网入口不支持访问码登录。",
            hint: "请在电脑上刷新二维码，或复制新的配对链接后重试。",
        },
        (ErrorCode::PublicEntryNeedsPairing, true) => ErrorCopy {
            title: "Use a pairing link or QR code",
            message: "Access codes can't be used through public entries.",
            hint: "Refresh the QR code or copy a new pairing link on the computer, then try again.",
        },
        (ErrorCode::UpstreamUnavailable, false) => ErrorCopy {
            title: "电脑上的 DSH 暂时无法访问",
            message: "电脑上的 DSH 没有响应。请确认它仍在运行后重试。",
            hint: "",
        },
        (ErrorCode::UpstreamUnavailable, true) => ErrorCopy {
            title: "DSH on this computer is unavailable",
            message: "The DSH web service on this computer isn't responding. Make sure it's still running, then try again.",
            hint: "",
        },
        (ErrorCode::PdfPreviewReadFailed, false) => ErrorCopy {
            title: "PDF 预览加载失败",
            message: "PDF 预览资源读取失败，请重试。",
            hint: "",
        },
        (ErrorCode::PdfPreviewReadFailed, true) => ErrorCopy {
            title: "Couldn't load the PDF preview",
            message: "The PDF preview resource couldn't be read. Try again.",
            hint: "",
        },
    }
}

/// Only same-origin absolute paths are allowed as the error page's action link.
/// The path must start with `/`, not `//`, and consist solely of visible ASCII
/// (`0x21..=0x7e`) without backslashes: this rejects control characters
/// (`<= 0x20`, `0x7f`), whitespace, non-ASCII, relative paths and schemes.
fn safe_local_href(href: &str) -> &str {
    let href = href.trim();
    let valid = href.starts_with('/')
        && !href.starts_with("//")
        && href
            .bytes()
            .all(|b| (0x21..=0x7e).contains(&b) && b != b'\\');
    if valid {
        href
    } else {
        "/"
    }
}

pub fn error_page(lang: &str, code: ErrorCode, action_href: &str) -> String {
    let en = is_en(lang);
    let html_lang = if en { LANG_EN } else { LANG_ZH };
    let copy = error_copy(code, en);
    let hint_html = if copy.hint.is_empty() {
        String::new()
    } else {
        format!(r#"<p class="muted">{}</p>"#, escape_html(copy.hint))
    };
    let button = if code.needs_pair_again() {
        if en { "Pair again" } else { "重新配对" }
    } else if en {
        "Try again"
    } else {
        "重试"
    };
    let href = safe_local_href(action_href);
    format!(
        r#"<!doctype html><html lang="{html_lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title><style>{PAGE_CSS}</style></head><body>
    <main class="card">
      <h1>{title}</h1>
      <p class="muted">{message}</p>
      {hint_html}
      <a class="button" href="{href}">{button}</a>
    </main>
    </body></html>"#,
        title = escape_html(copy.title),
        message = escape_html(copy.message),
        href = escape_html(href),
        button = escape_html(button),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn has_cjk(text: &str) -> bool {
        text.chars().any(|c| {
            ('\u{3000}'..='\u{303f}').contains(&c)
                || ('\u{3400}'..='\u{4dbf}').contains(&c)
                || ('\u{4e00}'..='\u{9fff}').contains(&c)
                || ('\u{ff00}'..='\u{ffef}').contains(&c)
        })
    }

    fn count(haystack: &str, needle: &str) -> usize {
        haystack.matches(needle).count()
    }

    #[test]
    fn escape_html_escapes_special_characters() {
        assert_eq!(
            escape_html("<b>\"x\" & 'y'</b>"),
            "&lt;b&gt;&quot;x&quot; &amp; 'y'&lt;/b&gt;"
        );
    }

    #[test]
    fn negotiate_lang_parses_q_values_and_falls_back_to_en() {
        assert_eq!(negotiate_lang("en-US,en;q=0.9"), "en");
        assert_eq!(negotiate_lang("zh-CN,zh;q=0.9,en;q=0.8"), "zh-CN");
        assert_eq!(negotiate_lang("zh"), "zh-CN");
        assert_eq!(negotiate_lang("zh-TW"), "zh-CN");
        assert_eq!(negotiate_lang("en"), "en");
        assert_eq!(negotiate_lang("  EN-GB , fr;q=0.5"), "en");
        // q-values override header order.
        assert_eq!(negotiate_lang("en;q=0.8, zh-CN;q=0.9"), "zh-CN");
        assert_eq!(negotiate_lang("zh;q=0.8, en;q=0.9"), "en");
        assert_eq!(negotiate_lang("fr-FR,fr;q=0.9,en;q=0.8"), "en");
        assert_eq!(negotiate_lang("de,zh;q=0.7,en;q=0.6"), "zh-CN");
        // Unsupported languages, wildcards and missing headers fall back to English.
        assert_eq!(negotiate_lang("ja"), "en");
        assert_eq!(negotiate_lang("fr-FR,fr;q=0.9"), "en");
        assert_eq!(negotiate_lang("*"), "en");
        assert_eq!(negotiate_lang(""), "en");
        // q=0 excludes a language even when it appears first.
        assert_eq!(negotiate_lang("zh-CN;q=0, en;q=0.5"), "en");
        assert_eq!(negotiate_lang("zh;q=0"), "en");
        // q name is case-insensitive and whitespace around `=` is ignored.
        assert_eq!(negotiate_lang("zh;q = 0.8, en;q=0.5"), "zh-CN");
        assert_eq!(negotiate_lang("en;q = 0.9, zh;q=0.8"), "en");
        assert_eq!(negotiate_lang("zh;q=0.8, en;Q=0.9"), "en");
        assert_eq!(negotiate_lang("zh;Q = 0.5, en;q = 0.4"), "zh-CN");
        // Invalid, NaN/infinite or out-of-range q excludes the entry (treated as q=0).
        assert_eq!(negotiate_lang("zh;q=0.9, en;q=abc"), "zh-CN");
        assert_eq!(negotiate_lang("zh;q=0.9, en;q=2"), "zh-CN");
        assert_eq!(negotiate_lang("zh;q=0.9, en;q=-0.1"), "zh-CN");
        assert_eq!(negotiate_lang("zh;q=0.9, en;q=NaN"), "zh-CN");
        assert_eq!(negotiate_lang("zh;q=0.9, en;q=inf"), "zh-CN");
        assert_eq!(negotiate_lang("en;q=abc"), "en");
        // `en;q=0` alone has no eligible language and falls back to English.
        assert_eq!(negotiate_lang("en;q=0"), "en");
        assert_eq!(negotiate_lang("en;q=0, zh;q=0.5"), "zh-CN");
        assert_eq!(negotiate_lang("zh;q=0, en;q=0.5"), "en");
    }

    #[test]
    fn pair_page_embeds_token_script_and_matches_lang() {
        let html = pair_page(&PairPageOptions {
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(html.contains("lang=\"en\""));
        assert!(html.contains("location.hash"));
        assert!(html.contains("input.name = 't'"));
        assert!(html.contains("name=\"code\""));
    }

    #[test]
    fn pair_page_english_is_fully_localized_with_short_label_and_scope() {
        let html = pair_page(&PairPageOptions {
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(html.contains("lang=\"en\""));
        assert!(html.contains("<label for=\"code\">Access code</label>"));
        assert!(html.contains(">Connect</button>"));
        assert!(html.contains("Find it on the computer in DSH settings: Remote Control → Access code."));
        assert!(html.contains("Works on LAN and Tailscale entries only."));
        assert!(html.contains("This device isn't paired yet. Enter the access code shown on the computer, or scan its QR code."));
        assert!(html.contains("After pairing, connect over the same local network, Tailscale, or a configured public entry."));
        assert!(!has_cjk(&html), "English pair page must not contain CJK: {html}");
        assert!(!html.contains("Access code (local"));
        assert!(!html.contains("外网入口"));
        assert!(!html.contains("same Wi-Fi"));
    }

    #[test]
    fn pair_page_chinese_uses_short_label_lan_tailscale_scope_and_new_footer() {
        let html = pair_page(&PairPageOptions {
            lang: "zh-CN".to_string(),
            ..Default::default()
        });
        assert!(html.contains("lang=\"zh-CN\""));
        assert!(html.contains("<label for=\"code\">访问码</label>"));
        assert!(html.contains(">连接</button>"));
        assert!(html.contains("在电脑上的 DSH 设置中查看：远程控制 → 访问码。"));
        assert!(html.contains("仅局域网和 Tailscale 入口可用。"));
        assert!(html.contains("这台设备尚未配对。输入电脑上显示的访问码，或扫描电脑上的二维码。"));
        assert!(html.contains("配对后，可在同一局域网、Tailscale 或已配置的公网入口访问"));
        assert!(!html.contains("获得访问权限"));
        assert!(!html.contains("外网入口"));
        assert!(!html.contains("同一 Wi-Fi"));
    }

    #[test]
    fn pair_page_allow_public_access_code_updates_scope_copy() {
        let en = pair_page(&PairPageOptions {
            allow_public_access_code: true,
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(en.contains("Works on LAN, Tailscale and public entries."));
        assert!(!en.contains("entries only"));
        assert!(!has_cjk(&en));
        let zh = pair_page(&PairPageOptions {
            allow_public_access_code: true,
            lang: "zh-CN".to_string(),
            ..Default::default()
        });
        assert!(zh.contains("局域网、Tailscale 和公网入口均可用。"));
        assert!(!zh.contains("仅局域网和 Tailscale 入口可用"));
    }

    #[test]
    fn pair_page_public_only_hides_form_and_explains_once() {
        let zh = pair_page(&PairPageOptions {
            access_code_enabled: false,
            public_only: true,
            lang: "zh-CN".to_string(),
            ..Default::default()
        });
        assert!(!zh.contains("name=\"code\""));
        assert!(!zh.contains("<form"));
        assert_eq!(count(&zh, "这台设备尚未配对。"), 1);
        assert_eq!(count(&zh, "公网入口需使用一次性配对链接或二维码。"), 1);
        assert!(!zh.contains("公网入口只接受一次性"));
        assert!(!zh.contains("token"));
        assert!(!zh.contains("访问码登录已关闭"));

        let en = pair_page(&PairPageOptions {
            access_code_enabled: false,
            public_only: true,
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(!en.contains("name=\"code\""));
        assert!(en.contains("Public entries need a one-time pairing link or QR code."));
        assert!(!has_cjk(&en));
        assert!(!en.contains("token"));
    }

    #[test]
    fn pair_page_access_code_disabled_does_not_ask_for_code() {
        let zh = pair_page(&PairPageOptions {
            access_code_enabled: false,
            public_only: false,
            lang: "zh-CN".to_string(),
            ..Default::default()
        });
        assert!(!zh.contains("name=\"code\""));
        assert!(zh.contains("请在电脑上刷新二维码，然后用此设备扫码。"));
        assert!(!zh.contains("输入电脑上显示的访问码"));

        let en = pair_page(&PairPageOptions {
            access_code_enabled: false,
            public_only: false,
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(!en.contains("name=\"code\""));
        assert!(en.contains("Refresh the QR code on the computer, then scan it with this device."));
        assert!(!en.contains("Enter the access code"));
        assert!(!has_cjk(&en));
    }

    #[test]
    fn pair_page_wrong_code_message_is_localized() {
        let en = pair_page(&PairPageOptions {
            message: PairMessage::WrongCode { remaining: 4 },
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(en.contains("Incorrect access code. Attempts remaining: 4."));
        assert!(!has_cjk(&en));
        let zh = pair_page(&PairPageOptions {
            message: PairMessage::WrongCode { remaining: 4 },
            lang: "zh-CN".to_string(),
            ..Default::default()
        });
        assert!(zh.contains("访问码不正确。还可尝试 4 次。"));
    }

    #[test]
    fn pair_page_locked_message_is_localized_and_disables_form() {
        let en = pair_page(&PairPageOptions {
            message: PairMessage::Locked,
            locked: true,
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(en.contains("Too many attempts. Try again later."));
        assert!(en.contains("disabled"));
        assert!(en.contains("This device isn't paired yet."));
        assert!(!en.contains("Enter the access code"));
        assert!(!has_cjk(&en));
        let zh = pair_page(&PairPageOptions {
            message: PairMessage::Locked,
            locked: true,
            lang: "zh-CN".to_string(),
            ..Default::default()
        });
        assert!(zh.contains("尝试次数过多，请稍后再试。"));
        assert!(!zh.contains("输入电脑上显示的访问码"));
    }

    #[test]
    fn pages_use_dark_accent_ink_and_accessible_button_styles() {
        let html = pair_page(&PairPageOptions {
            lang: "en".to_string(),
            ..Default::default()
        });
        assert!(html.contains("--accent:#7aa2ff;--accent-ink:#0d111a"));
        assert!(!html.contains("--accent:#5b8cff"));
        assert!(html.contains("button,a.button{"));
        assert!(!html.contains(".secondary"));
        assert!(!html.contains("<a class=\"button\""));
        assert!(!html.contains("<a><button"));
    }

    #[test]
    fn error_page_auth_errors_use_pair_again_button_and_single_anchor() {
        let cases = [
            (ErrorCode::QrExpired, "QR code expired", "This QR code has expired or has already been used.", "二维码已失效", "这张二维码已经过期或已使用。"),
            (ErrorCode::LinkExpired, "Pairing link expired", "This pairing link has expired or has already been used.", "配对链接已失效", "这条配对链接已经过期或已使用。"),
            (ErrorCode::AccessCodeOff, "Access-code sign-in is off", "This computer isn't accepting access-code sign-in right now.", "访问码登录已关闭", "这台电脑当前不接受访问码登录。"),
            (ErrorCode::PublicEntryNeedsPairing, "Use a pairing link or QR code", "Access codes can't be used through public entries.", "请使用配对链接或二维码", "公网入口不支持访问码登录。"),
        ];
        for (code, en_title, en_message, zh_title, zh_message) in cases {
            let en = error_page("en", code, "/__remote_control__/");
            assert!(en.contains("lang=\"en\""));
            assert!(en.contains(en_title), "{code:?}: {en}");
            assert!(en.contains(en_message), "{code:?}: {en}");
            assert!(en.contains(">Pair again</a>"));
            assert!(en.contains("href=\"/__remote_control__/\""));
            assert_eq!(count(&en, "<a class=\"button\""), 1);
            assert!(!en.contains("<button"));
            assert!(!en.contains(".secondary"));
            assert!(!has_cjk(&en), "English error page must not contain CJK: {en}");

            let zh = error_page("zh-CN", code, "/__remote_control__/");
            assert!(zh.contains("lang=\"zh-CN\""));
            assert!(zh.contains(zh_title), "{code:?}: {zh}");
            assert!(zh.contains(zh_message), "{code:?}: {zh}");
            assert!(zh.contains(">重新配对</a>"));
            assert_eq!(count(&zh, "<a class=\"button\""), 1);
            assert!(!zh.contains("<button"));
            assert!(!zh.contains("返回配对页"));
        }
    }

    #[test]
    fn error_page_upstream_and_pdf_errors_retry_the_current_url() {
        let en = error_page("en", ErrorCode::UpstreamUnavailable, "/chat/42?x=1");
        assert!(en.contains("lang=\"en\""));
        assert!(en.contains("DSH on this computer is unavailable"));
        assert!(en.contains("The DSH web service on this computer isn't responding. Make sure it's still running, then try again."));
        assert!(en.contains("href=\"/chat/42?x=1\""));
        assert!(en.contains(">Try again</a>"));
        assert!(!en.contains("Pair again"));
        assert!(!en.contains("/__remote_control__/"));
        assert!(!en.contains("返回配对页"));
        assert!(!has_cjk(&en));

        let zh = error_page("zh-CN", ErrorCode::UpstreamUnavailable, "/chat/42?x=1");
        assert!(zh.contains("电脑上的 DSH 暂时无法访问"));
        assert!(zh.contains("电脑上的 DSH 没有响应。请确认它仍在运行后重试。"));
        assert!(zh.contains("href=\"/chat/42?x=1\""));
        assert!(zh.contains(">重试</a>"));
        assert!(!zh.contains("重新配对"));

        let en_pdf = error_page("en", ErrorCode::PdfPreviewReadFailed, "/assets/pdf.js");
        assert!(en_pdf.contains("Couldn't load the PDF preview"));
        assert!(en_pdf.contains(">Try again</a>"));
        assert!(en_pdf.contains("href=\"/assets/pdf.js\""));
        assert!(!has_cjk(&en_pdf));

        let zh_pdf = error_page("zh-CN", ErrorCode::PdfPreviewReadFailed, "/assets/pdf.js");
        assert!(zh_pdf.contains("PDF 预览加载失败"));
        assert!(zh_pdf.contains(">重试</a>"));
    }

    #[test]
    fn error_page_escapes_href_and_rejects_external_links() {
        let escaped = error_page("en", ErrorCode::UpstreamUnavailable, "/x?a=1&b=\"2\"");
        assert!(escaped.contains("href=\"/x?a=1&amp;b=&quot;2&quot;\""));
        let query = error_page("en", ErrorCode::UpstreamUnavailable, "/ok?a=1&b=2");
        assert!(query.contains("href=\"/ok?a=1&amp;b=2\""));
        for bad in [
            "https://evil.example/",
            "//evil.example/",
            "javascript:alert(1)",
            "relative/path",
            "/\\evil.example",
            "/\tevil",
            "/\nevil",
            "/\revil",
            "/\u{7f}evil",
            "/evil path",
            "/evil/路径",
            "/\\",
        ] {
            let html = error_page("en", ErrorCode::UpstreamUnavailable, bad);
            assert!(html.contains("href=\"/\""), "{bad} must fall back to /");
            assert!(!html.contains("evil.example"));
            assert!(!html.contains("javascript:"));
            assert!(!html.contains("evil path"));
            assert!(!html.contains("路径"));
        }
    }
}
