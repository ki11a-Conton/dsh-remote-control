/**
 * dsh-remote-control — browser half.
 *
 * Adds a "Remote Control" settings section on the desktop page. The section
 * reads the host routes under /__remote_control__/ and renders, per entry, the
 * pairing QR code, the full pairing link with a copy button and its expiry,
 * then the access code, paired devices (each with a panel switch; removal asks
 * for confirmation in a host Modal) and the on-disk config/state paths. Copy
 * follows the host's locale (zh / en, tracking <html lang>).
 *
 * A remote page mounts the same section only after /__remote_control__/whoami
 * says the device may open the panel (panelAccess); everyone else keeps the
 * page DSH rendered.
 *
 * The module itself IS served to remote pages (it ships as top-level code in
 * the host's /plugins/?? combo), which is what lets the file-preview
 * compatibility layer below run there. Only the settings section is
 * desktop-only.
 */

/*
 * Legacy-browser compatibility for DSH's file previews.
 *
 * Two gaps in older WebViews (for example HarmonyOS ArkWeb) break previews
 * that work fine in current Chromium:
 *
 *  1. `new URL('dsh-resource://file/...')` does not parse the authority, so
 *     `hostname` is '' and DSH's resource registry cannot pick a provider.
 *     Text, image and Markdown previews then report the file resource service
 *     as unavailable.
 *  2. DSH's PDF viewer (pdf.js 6.x) runs in a module Worker and calls ES2025 /
 *     ES2026 built-ins that these engines do not ship yet. The first missing
 *     one throws inside the Worker and shows up as
 *     "Cannot display PDF: ... getOrInsertComputed is not a function".
 *
 * Everything here is installed from this plugin's own browser module, only
 * when feature detection finds a gap, and never replaces a native
 * implementation. Current browsers execute the checks and change nothing.
 * The API polyfills follow the standard algorithms so they can be dropped as
 * soon as the WebView catches up; nothing in DSH is patched or modified.
 *
 * `installDshLegacyApis` is deliberately self-contained: its source text is
 * also prepended to module Workers on affected engines, because the PDF
 * viewer's code runs off the main thread where page-level globals cannot
 * reach it. `installDshWorkerCompat` does that wrapping, and only on engines
 * that were missing at least one API above.
 */
(function installDshRemoteControlBrowserCompat() {
  'use strict';

  /**
   * Install the missing ECMAScript built-ins used by DSH's PDF viewer (and a
   * few nearby standard ones other preview code may reach for). Runs on the
   * main thread and, through its own source text, inside module Workers.
   * Returns true when at least one API was installed.
   */
  function installDshLegacyApis(g) {
    'use strict';
    var installed = 0;
    function define(target, name, value) {
      try {
        if (typeof target[name] === 'function') return false;
        Object.defineProperty(target, name, {
          value: value,
          writable: true,
          enumerable: false,
          configurable: true,
        });
        return true;
      } catch (err) {
        return false;
      }
    }
    function typeError(message) {
      return new TypeError(message);
    }
    function syntaxError(message) {
      return new SyntaxError(message || 'Invalid character');
    }

    // --- Map / WeakMap: getOrInsert / getOrInsertComputed (upsert) ---------
    function installUpsert(Ctor, label) {
      if (typeof Ctor !== 'function' || !Ctor.prototype) return;
      var proto = Ctor.prototype;
      var has = proto.has;
      var get = proto.get;
      var set = proto.set;
      if (define(proto, 'getOrInsert', function getOrInsert(key, value) {
        if (has.call(this, key)) return get.call(this, key);
        set.call(this, key, value);
        return value;
      })) installed++;
      if (define(proto, 'getOrInsertComputed', function getOrInsertComputed(key, callbackfn) {
        // Standard order: brand check, then the callback must be callable,
        // then lookup; an existing key returns without calling it, and a
        // throwing callback inserts nothing.
        has.call(this, key);
        if (typeof callbackfn !== 'function') throw typeError(label + '.prototype.getOrInsertComputed: callbackfn is not a function');
        // Canonicalize -0 to +0 before lookup and callback.
        if (key === 0) key = 0;
        if (has.call(this, key)) return get.call(this, key);
        var value = callbackfn(key);
        set.call(this, key, value);
        return value;
      })) installed++;
    }
    try { installUpsert(g.Map, 'Map'); installUpsert(g.WeakMap, 'WeakMap'); } catch (err) { /* ignore */ }

    // --- Math.sumPrecise: exact sum, single correctly-rounded result -------
    if (typeof g.Math.sumPrecise !== 'function') try {
      var precise = (function () {
        var buffer = new g.ArrayBuffer(8);
        var view = new g.DataView(buffer);
        var TWO52 = BigInt(1) << BigInt(52);
        var TWO53 = BigInt(1) << BigInt(53);
        var ZERO = BigInt(0);
        var ONE = BigInt(1);

        function bitLength(value) {
          return value.toString(2).length;
        }
        function toBits(total, exponent, negative) {
          // total > 0; value = total * 2^exponent
          var bits = bitLength(total);
          var q, shift = 0;
          if (bits + exponent >= -1021) {
            // Normal (or overflow): round to 53 significant bits, ties to even.
            if (bits > 53) {
              shift = bits - 53;
              var sh = BigInt(shift);
              q = total >> sh;
              var rem = total - (q << sh);
              var half = ONE << BigInt(shift - 1);
              if (rem > half || (rem === half && (q & ONE) === ONE)) q += ONE;
              if (q === TWO53) { q >>= ONE; shift += 1; }
            } else {
              q = total << BigInt(53 - bits);
              shift = bits - 53;
            }
            var field = exponent + shift + 1075;
            if (field >= 2047) return negative ? -Infinity : Infinity;
            view.setUint32(0, ((negative ? 0x80000000 : 0) | (field << 20) | Number((q >> BigInt(32)) & BigInt(0xfffff))) >>> 0);
            view.setUint32(4, Number(q & BigInt(0xffffffff)) >>> 0);
            return view.getFloat64(0);
          }
          // Subnormal: the exact sum is representable with no rounding.
          var frac = total << BigInt(exponent + 1074);
          view.setUint32(0, ((negative ? 0x80000000 : 0) | Number((frac >> BigInt(32)) & BigInt(0xfffff))) >>> 0);
          view.setUint32(4, Number(frac & BigInt(0xffffffff)) >>> 0);
          return view.getFloat64(0);
        }

        return function sumPrecise(items) {
          var mantissas = [];
          var exponents = [];
          var minExponent = Infinity;
          var sawNaN = false;
          var posInfinity = 0;
          var negInfinity = 0;
          var allNegZero = true;
          for (var value of items) {
            if (typeof value !== 'number') throw typeError('Math.sumPrecise: item is not a number');
            if (value !== value) { sawNaN = true; continue; }
            if (value === Infinity) { posInfinity++; allNegZero = false; continue; }
            if (value === -Infinity) { negInfinity++; allNegZero = false; continue; }
            if (value === 0) {
              if (!(value < 0 || (value === 0 && 1 / value < 0))) allNegZero = false;
              continue;
            }
            allNegZero = false;
            view.setFloat64(0, value);
            var hi = view.getUint32(0);
            var lo = view.getUint32(4);
            var negative = (hi >>> 31) === 1;
            var expBits = (hi >>> 20) & 0x7ff;
            var fraction = (BigInt(hi & 0xfffff) << BigInt(32)) | BigInt(lo);
            var mantissa, exponent;
            if (expBits === 0) { mantissa = fraction; exponent = -1074; }
            else { mantissa = fraction | TWO52; exponent = expBits - 1075; }
            mantissas.push(negative ? -mantissa : mantissa);
            exponents.push(exponent);
            if (exponent < minExponent) minExponent = exponent;
          }
          if (sawNaN) return NaN;
          if (posInfinity > 0 && negInfinity > 0) return NaN;
          if (posInfinity > 0) return Infinity;
          if (negInfinity > 0) return -Infinity;
          if (mantissas.length === 0) return allNegZero ? -0 : 0;
          var total = ZERO;
          var shiftBase = BigInt(minExponent);
          for (var i = 0; i < mantissas.length; i++) {
            total += mantissas[i] << (BigInt(exponents[i]) - shiftBase);
          }
          if (total === ZERO) return 0;
          if (total < ZERO) return toBits(-total, minExponent, true);
          return toBits(total, minExponent, false);
        };
      })();
      if (define(g.Math, 'sumPrecise', precise)) installed++;
    } catch (err) { /* ignore */ }

    // --- RegExp.escape (TC39 RegExp escaping, stage 4) ---------------------
    if (typeof g.RegExp.escape !== 'function') try {
      var regexpEscape = (function () {
        var SYNTAX = '^$\\.*+?()[]{}|/';
        var OTHER_PUNCTUATORS = ',-=<>#&!%:;@~\'`"';
        var CONTROL_ESCAPES = { 9: '\\t', 10: '\\n', 11: '\\v', 12: '\\f', 13: '\\r' };
        function isAsciiAlnum(cp) {
          return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122);
        }
        function isWhiteSpace(cp) {
          return cp === 0x20 || cp === 0xa0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a)
            || cp === 0x2028 || cp === 0x2029 || cp === 0x202f || cp === 0x205f || cp === 0x3000 || cp === 0xfeff;
        }
        function hex(cp, width) {
          var s = cp.toString(16);
          while (s.length < width) s = '0' + s;
          return s;
        }
        return function escape(S) {
          if (typeof S !== 'string') throw typeError('RegExp.escape: argument is not a string');
          var out = '';
          var first = true;
          for (var ch of S) {
            var cp = ch.codePointAt(0);
            if (first && isAsciiAlnum(cp)) {
              out += '\\x' + hex(cp, 2);
            } else if (cp < 0x80 && SYNTAX.indexOf(ch) !== -1) {
              out += '\\' + ch;
            } else if (cp >= 9 && cp <= 13) {
              out += CONTROL_ESCAPES[cp];
            } else if (cp >= 0xd800 && cp <= 0xdfff) {
              // Iteration yields lone surrogates as single code units; pairs are code points > 0xffff.
              out += '\\u' + hex(cp, 4);
            } else if (cp < 0x80 && OTHER_PUNCTUATORS.indexOf(ch) !== -1) {
              out += '\\x' + hex(cp, 2);
            } else if (isWhiteSpace(cp)) {
              out += cp <= 0xff ? '\\x' + hex(cp, 2) : '\\u' + hex(cp, 4);
            } else {
              out += ch;
            }
            first = false;
          }
          return out;
        };
      })();
      if (define(g.RegExp, 'escape', regexpEscape)) installed++;
    } catch (err) { /* ignore */ }

    // --- Promise.try / Promise.withResolvers -------------------------------
    if (typeof g.Promise === 'function') try {
      if (define(g.Promise, 'try', function (callbackfn) {
        var C = this;
        var args = Array.prototype.slice.call(arguments, 1);
        return new C(function (resolve, reject) {
          var result;
          try {
            result = callbackfn.apply(undefined, args);
          } catch (err) {
            reject(err);
            return;
          }
          resolve(result);
        });
      })) installed++;
      if (define(g.Promise, 'withResolvers', function withResolvers() {
        var resolve, reject;
        var promise = new this(function (res, rej) { resolve = res; reject = rej; });
        return { promise: promise, resolve: resolve, reject: reject };
      })) installed++;
    } catch (err) { /* ignore */ }

    // --- Array.prototype.toReversed ---------------------------------------
    if (g.Array && g.Array.prototype) try {
      if (define(g.Array.prototype, 'toReversed', function toReversed() {
        if (this === null || this === undefined) throw typeError('Array.prototype.toReversed called on null or undefined');
        var o = Object(this);
        var len = o.length >>> 0;
        var out = new Array(len);
        for (var i = 0; i < len; i++) {
          var value = o[len - 1 - i];
          out[i] = value;
        }
        return out;
      })) installed++;
    } catch (err) { /* ignore */ }

    // --- AbortSignal.any ----------------------------------------------------
    if (typeof g.AbortSignal === 'function' && typeof g.AbortController === 'function'
      && typeof g.AbortSignal.prototype.addEventListener === 'function') try {
      if (define(g.AbortSignal, 'any', function any(signals) {
        var list = [];
        var firstReason;
        var alreadyAborted = false;
        var abortedGetter = Object.getOwnPropertyDescriptor(g.AbortSignal.prototype, 'aborted').get;
        var reasonGetter = Object.getOwnPropertyDescriptor(g.AbortSignal.prototype, 'reason').get;
        for (var signal of signals) {
          if (abortedGetter.call(signal) === true) {
            if (!alreadyAborted) {
              alreadyAborted = true;
              firstReason = reasonGetter.call(signal);
            }
          }
          list.push(signal);
        }
        var controller = new g.AbortController();
        if (alreadyAborted) {
          controller.abort(firstReason);
          return controller.signal;
        }
        var listeners = [];
        for (var i = 0; i < list.length; i++) {
          (function (sig) {
            var onAbort = function () {
              for (var j = 0; j < listeners.length; j++) {
                var pair = listeners[j];
                try { pair[0].removeEventListener('abort', pair[1]); } catch (err) { /* ignore */ }
              }
              controller.abort(sig.reason);
            };
            listeners.push([sig, onAbort]);
            sig.addEventListener('abort', onAbort);
          })(list[i]);
        }
        return controller.signal;
      })) installed++;
    } catch (err) { /* ignore */ }

    // --- Uint8Array base64 / hex codecs (Stage 4 uint8array-base64) --------
    if (typeof g.Uint8Array === 'function') try {
      (function installTypedArrayCodecs() {
        var U8 = g.Uint8Array;
        var proto = U8.prototype;
        var tagGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(proto), Symbol.toStringTag).get;
        function requireUint8(value, method) {
          var tag;
          try { tag = tagGetter.call(value); } catch (err) { tag = undefined; }
          if (tag !== 'Uint8Array') throw typeError('Method ' + method + ' called on incompatible receiver');
        }
        var STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        var URLSAFE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        var INVALID = 0xffff;
        var tables = {};
        function tableFor(alphabet) {
          if (tables[alphabet]) return tables[alphabet];
          var chars = alphabet === 'base64url' ? URLSAFE : STD;
          var t = new g.Uint16Array(128);
          for (var k = 0; k < t.length; k++) t[k] = INVALID;
          for (var i = 0; i < chars.length; i++) t[chars.charCodeAt(i)] = i;
          tables[alphabet] = t;
          return t;
        }
        var HEX_CHARS = '0123456789abcdef';
        var HEX_BYTE = [];
        for (var hb = 0; hb < 256; hb++) HEX_BYTE.push(HEX_CHARS.charAt(hb >> 4) + HEX_CHARS.charAt(hb & 15));
        function isWs(c) { return c === 32 || c === 10 || c === 13 || c === 9 || c === 12; }
        function decodeOptions(options) {
          if (options === undefined) return { alphabet: 'base64', lastChunkHandling: 'loose' };
          if (options === null || (typeof options !== 'object' && typeof options !== 'function')) throw typeError('options must be an object');
          var alphabet = options.alphabet;
          var handling = options.lastChunkHandling;
          if (alphabet !== undefined && alphabet !== 'base64' && alphabet !== 'base64url') throw typeError('invalid alphabet');
          if (handling !== undefined && handling !== 'loose' && handling !== 'strict' && handling !== 'stop-before-partial') throw typeError('invalid lastChunkHandling');
          return { alphabet: alphabet === undefined ? 'base64' : alphabet, lastChunkHandling: handling === undefined ? 'loose' : handling };
        }
        function encodeOptions(options) {
          if (options === undefined) return { alphabet: 'base64', omitPadding: false };
          if (options === null || (typeof options !== 'object' && typeof options !== 'function')) throw typeError('options must be an object');
          var alphabet = options.alphabet;
          var omitPadding = options.omitPadding;
          if (alphabet !== undefined && alphabet !== 'base64' && alphabet !== 'base64url') throw typeError('invalid alphabet');
          return { alphabet: alphabet === undefined ? 'base64' : alphabet, omitPadding: !!omitPadding };
        }
        // Decode into a fresh Uint8Array. `maxBytes` (setFromBase64) caps the
        // output; `read` then counts input characters up to the last fully
        // consumed chunk. With no cap, all input is consumed and read is
        // omitted (encoded as undefined).
        function decodeBase64(str, alphabet, handling, maxBytes) {
          var n = str.length;
          var track = maxBytes !== undefined;
          var clean = '';
          var positions = track ? [] : null;
          for (var p = 0; p < n; p++) {
            if (isWs(str.charCodeAt(p))) continue;
            clean += str.charAt(p);
            if (track) positions.push(p + 1);
          }
          var len = clean.length;
          var table = tableFor(alphabet);
          var estimate = maxBytes === undefined ? Math.floor(len * 3 / 4) + 1 : maxBytes;
          var out = new U8(estimate);
          var capacity = estimate;
          var written = 0;
          var read = track ? 0 : undefined;
          var i = 0;
          while (i < len) {
            var v0 = table[clean.charCodeAt(i)];
            if (v0 === INVALID) throw syntaxError();
            if (i + 1 >= len) {
              if (handling === 'stop-before-partial') break;
              throw syntaxError();
            }
            var v1 = table[clean.charCodeAt(i + 1)];
            if (v1 === INVALID) throw syntaxError();
            var c2 = i + 2 < len ? clean.charCodeAt(i + 2) : -1;
            if (c2 === 61) {
              if (i + 3 >= len) {
                if (handling === 'stop-before-partial') break;
                throw syntaxError();
              }
              if (clean.charCodeAt(i + 3) !== 61 || i + 4 < len) throw syntaxError();
              if (handling === 'strict' && (v1 & 0x0f) !== 0) throw syntaxError();
              if (written + 1 > capacity) break;
              out[written++] = (v0 << 2) | (v1 >> 4);
              i += 4;
              if (track) read = positions[i - 1];
              // Padding ends the data; only whitespace may follow it.
              if (i < len) throw syntaxError();
              continue;
            }
            if (c2 === -1) {
              if (handling === 'stop-before-partial') break;
              if (handling === 'strict') throw syntaxError();
              if (written + 1 > capacity) break;
              out[written++] = (v0 << 2) | (v1 >> 4);
              i += 2;
              if (track) read = positions[i - 1];
              continue;
            }
            var v2 = table[c2];
            if (v2 === INVALID) throw syntaxError();
            var c3 = i + 3 < len ? clean.charCodeAt(i + 3) : -1;
            if (c3 === 61) {
              if (i + 4 < len) throw syntaxError();
              if (handling === 'strict' && (v2 & 0x03) !== 0) throw syntaxError();
              if (written + 2 > capacity) break;
              out[written++] = (v0 << 2) | (v1 >> 4);
              out[written++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
              i += 4;
              if (track) read = positions[i - 1];
              if (i < len) throw syntaxError();
              continue;
            }
            if (c3 === -1) {
              if (handling === 'stop-before-partial') break;
              if (handling === 'strict') throw syntaxError();
              if (written + 2 > capacity) break;
              out[written++] = (v0 << 2) | (v1 >> 4);
              out[written++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
              i += 3;
              if (track) read = positions[i - 1];
              continue;
            }
            var v3 = table[c3];
            if (v3 === INVALID) throw syntaxError();
            if (written + 3 > capacity) break;
            out[written++] = (v0 << 2) | (v1 >> 4);
            out[written++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
            out[written++] = ((v2 & 0x03) << 6) | v3;
            i += 4;
            if (track) read = positions[i - 1];
          }
          if (track && i >= len) read = n;
          return { out: out, written: written, read: read };
        }
        function encodeBase64(bytes, alphabet, omitPadding) {
          var chars = alphabet === 'base64url' ? URLSAFE : STD;
          var len = bytes.length;
          var parts = [];
          var i = 0;
          for (; i + 2 < len; i += 3) {
            var triple = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
            parts.push(chars.charAt((triple >> 18) & 63) + chars.charAt((triple >> 12) & 63)
              + chars.charAt((triple >> 6) & 63) + chars.charAt(triple & 63));
          }
          var rem = len - i;
          if (rem === 1) {
            var a = bytes[i] << 16;
            parts.push(chars.charAt((a >> 18) & 63) + chars.charAt((a >> 12) & 63) + (omitPadding ? '' : '=='));
          } else if (rem === 2) {
            var b = (bytes[i] << 16) | (bytes[i + 1] << 8);
            parts.push(chars.charAt((b >> 18) & 63) + chars.charAt((b >> 12) & 63) + chars.charAt((b >> 6) & 63) + (omitPadding ? '' : '='));
          }
          return parts.join('');
        }
        function hexValue(c) {
          if (c >= 48 && c <= 57) return c - 48;
          if (c >= 65 && c <= 70) return c - 55;
          if (c >= 97 && c <= 102) return c - 87;
          return -1;
        }
        function fromBase64(string, options) {
          if (typeof string !== 'string') throw typeError('Uint8Array.fromBase64: argument is not a string');
          var opts = decodeOptions(options);
          var decoded = decodeBase64(string, opts.alphabet, opts.lastChunkHandling, undefined);
          return decoded.out.slice(0, decoded.written);
        }
        function toBase64(options) {
          requireUint8(this, 'Uint8Array.prototype.toBase64');
          var opts = encodeOptions(options);
          return encodeBase64(this, opts.alphabet, opts.omitPadding);
        }
        function setFromBase64(string, options) {
          requireUint8(this, 'Uint8Array.prototype.setFromBase64');
          if (typeof string !== 'string') throw typeError('Uint8Array.prototype.setFromBase64: argument is not a string');
          var opts = decodeOptions(options);
          if (this.length === 0) return { read: 0, written: 0 };
          var decoded = decodeBase64(string, opts.alphabet, opts.lastChunkHandling, this.length);
          for (var i = 0; i < decoded.written; i++) this[i] = decoded.out[i];
          return { read: decoded.read, written: decoded.written };
        }
        function fromHex(string) {
          if (typeof string !== 'string') throw typeError('Uint8Array.fromHex: argument is not a string');
          if (string.length % 2 !== 0) throw syntaxError('Input string must contain hex characters in even length');
          var out = new U8(string.length / 2);
          for (var i = 0, j = 0; i < string.length; i += 2) {
            var hi = hexValue(string.charCodeAt(i));
            var lo = hexValue(string.charCodeAt(i + 1));
            if (hi < 0 || lo < 0) throw syntaxError();
            out[j++] = (hi << 4) | lo;
          }
          return out;
        }
        function setFromHex(string) {
          requireUint8(this, 'Uint8Array.prototype.setFromHex');
          if (typeof string !== 'string') throw typeError('Uint8Array.prototype.setFromHex: argument is not a string');
          if (string.length % 2 !== 0) throw syntaxError('Input string must contain hex characters in even length');
          var written = 0;
          var i = 0;
          var capacity = this.length;
          while (i + 1 < string.length && written < capacity) {
            var hi = hexValue(string.charCodeAt(i));
            var lo = hexValue(string.charCodeAt(i + 1));
            if (hi < 0 || lo < 0) throw syntaxError();
            this[written++] = (hi << 4) | lo;
            i += 2;
          }
          return { read: i, written: written };
        }
        function toHex() {
          requireUint8(this, 'Uint8Array.prototype.toHex');
          var parts = [];
          for (var i = 0; i < this.length; i++) parts.push(HEX_BYTE[this[i]]);
          return parts.join('');
        }
        if (define(U8, 'fromBase64', fromBase64)) installed++;
        if (define(U8, 'fromHex', fromHex)) installed++;
        if (define(proto, 'toBase64', toBase64)) installed++;
        if (define(proto, 'toHex', toHex)) installed++;
        if (define(proto, 'setFromBase64', setFromBase64)) installed++;
        if (define(proto, 'setFromHex', setFromHex)) installed++;
      })();
    } catch (err) { /* ignore */ }

    return installed > 0;
  }

  /**
   * Repair `URL.hostname` for dsh-resource: addresses on engines that do not
   * give non-special schemes an authority. Only installed when
   * `new URL('dsh-resource://file/probe').hostname` is ''; all other URLs and
   * all other URL properties keep their native behaviour.
   */
  function installDshUrlCompat(g) {
    var NativeURL = g.URL;
    if (typeof NativeURL !== 'function' || !NativeURL.prototype) return false;
    var probe;
    try { probe = new NativeURL('dsh-resource://file/probe'); } catch (err) { return false; }
    if (probe.hostname !== '') return false;
    var proto = NativeURL.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'hostname');
    var owner = proto;
    while (!desc && owner) {
      owner = Object.getPrototypeOf(owner);
      desc = owner ? Object.getOwnPropertyDescriptor(owner, 'hostname') : undefined;
    }
    if (!desc || typeof desc.get !== 'function') return false;
    var nativeGet = desc.get;
    var nativeSet = desc.set;
    var PREFIX = 'dsh-resource://';
    function hostFromResourceHref(url) {
      var href;
      try { href = url.href; } catch (err) { return ''; }
      if (typeof href !== 'string' || href.slice(0, PREFIX.length).toLowerCase() !== PREFIX) return '';
      var rest = href.slice(PREFIX.length);
      var end = rest.length;
      for (var i = 0; i < rest.length; i++) {
        var c = rest.charAt(i);
        if (c === '/' || c === '?' || c === '#') { end = i; break; }
      }
      return rest.slice(0, end).toLowerCase();
    }
    function hostname() {
      var value = nativeGet.call(this);
      if (value !== '') return value;
      return hostFromResourceHref(this);
    }
    try {
      Object.defineProperty(owner, 'hostname', {
        get: hostname,
        set: nativeSet,
        enumerable: !!desc.enumerable,
        configurable: true,
      });
    } catch (err) {
      return false;
    }
    return true;
  }

  /**
   * Engines missing the APIs above cannot run DSH's PDF Worker unmodified:
   * the Worker has its own global object. Wrap only blob: module Workers and
   * prepend the same polyfill source to the Worker script, keeping its
   * options (type, name, credentials) and blob URL semantics intact.
   */
  function installDshWorkerCompat(g) {
    var NativeWorker = g.Worker;
    if (typeof NativeWorker !== 'function' || NativeWorker.__dshRemoteControlCompat) return;
    var workerPrelude = '(' + installDshLegacyApis.toString() + ')(self);\n';

    function readBlobSource(url) {
      var xhr = new g.XMLHttpRequest();
      xhr.open('GET', url, false);
      xhr.send();
      var text = xhr.responseText;
      return typeof text === 'string' ? text : null;
    }
    function patchedBlobUrl(url) {
      var source = readBlobSource(url);
      if (source === null) return null;
      var blob = new g.Blob([workerPrelude, source], { type: 'text/javascript' });
      return g.URL.createObjectURL(blob);
    }
    function CompatWorker(url) {
      if (!(this instanceof CompatWorker)) throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator");
      var options = arguments.length > 1 ? arguments[1] : undefined;
      var finalUrl = url;
      var replacement = null;
      if (typeof url === 'string' && url.slice(0, 5) === 'blob:' && options && options.type === 'module') {
        try {
          replacement = patchedBlobUrl(url);
          if (replacement) finalUrl = replacement;
        } catch (err) {
          if (replacement) { try { g.URL.revokeObjectURL(replacement); } catch (ignore) { /* ignore */ } }
          replacement = null;
          finalUrl = url;
        }
      }
      var worker;
      try {
        worker = arguments.length > 1
          ? Reflect.construct(NativeWorker, [finalUrl, options], new.target || CompatWorker)
          : Reflect.construct(NativeWorker, [finalUrl], new.target || CompatWorker);
      } catch (err) {
        if (replacement) { try { g.URL.revokeObjectURL(replacement); } catch (ignore) { /* ignore */ } }
        throw err;
      }
      if (replacement) {
        // Keep the generated blob URL alive long enough for the Worker to
        // finish loading (and any late dynamic imports); revoking it on the
        // first message could race a lazily loaded chunk in the Worker.
        g.setTimeout(function () {
          try { g.URL.revokeObjectURL(replacement); } catch (ignore) { /* ignore */ }
        }, 60000);
      }
      return worker;
    }
    CompatWorker.prototype = NativeWorker.prototype;
    try { Object.setPrototypeOf(CompatWorker, NativeWorker); } catch (ignore) { /* ignore */ }
    CompatWorker.__dshRemoteControlCompat = true;
    try {
      Object.defineProperty(g, 'Worker', { value: CompatWorker, writable: true, enumerable: false, configurable: true });
    } catch (err) {
      try { g.Worker = CompatWorker; } catch (ignore) { /* ignore */ }
    }
  }

  /**
   * DSH's PDF renderer caps each page canvas at 16,777,216 pixels -- the
   * pre-iOS-18 WebKit canvas area limit -- no matter what the screen's pixel
   * ratio is. On a 3x phone that cap bites as soon as the viewer zooms past
   * ~145%: the canvas is then upscaled and the page looks blurry. Current
   * engines allow far more (iOS 18+: 8192x8192 = 67,108,864 px; desktop
   * Chromium 16384x16384). The proxy rewrites that one threshold in the
   * document-preview chunk to read the two globals below (the original
   * constant stays as fallback), so zoomed pages render at full density.
   */
  function installPdfCanvasBudget(g) {
    try {
      var ua = '';
      try { ua = (typeof navigator !== 'undefined' && navigator.userAgent) || ''; } catch (ignore) { /* ignore */ }
      var ios = /iPhone|iPad|iPod/i.test(ua);
      var version = /OS (\d+)[._]/.exec(ua);
      var modernIos = ios && version ? Number(version[1]) >= 18 : false;
      var area = ios && !modernIos ? 16777216 : 67108864;
      if (typeof g.__DSH_PDF_MAX_AREA__ === 'undefined') g.__DSH_PDF_MAX_AREA__ = area;
      if (typeof g.__DSH_PDF_MAX_DIM__ === 'undefined') g.__DSH_PDF_MAX_DIM__ = 8192;
    } catch (err) { /* ignore */ }
  }

  var root = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
  if (!root) return;
  var apisChanged = false;
  try { apisChanged = installDshLegacyApis(root) === true; } catch (err) {
    try { console.warn('[remote-control] legacy API compatibility failed', err); } catch (ignore) { /* ignore */ }
  }
  try { installDshUrlCompat(root); } catch (err) {
    try { console.warn('[remote-control] URL compatibility failed', err); } catch (ignore) { /* ignore */ }
  }
  if (apisChanged) {
    try { installDshWorkerCompat(root); } catch (err) {
      try { console.warn('[remote-control] module Worker compatibility failed', err); } catch (ignore) { /* ignore */ }
    }
  }
  try { installPdfCanvasBudget(root); } catch (err) {
    try { console.warn('[remote-control] pdf canvas budget failed', err); } catch (ignore) { /* ignore */ }
  }
})();

window.__ModuleLoader__.load({
  id: 'dsh-remote-control',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const NS = '/__remote_control__';

    // Host design-system components. Resolved through the shared client module
    // table (declared in package.json dsh.client.external); the fallbacks only
    // keep the panel usable in a bare DOM without the host runtime.
    let HostButton = null;
    let HostModal = null;
    let HostTag = null;
    let HostStateDot = null;
    let HostSwitch = null;
    let HostSegmentedControl = null;
    let HostInput = null;
    let HostToast = null;
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (primitives && primitives.Button) HostButton = primitives.Button;
      if (primitives && primitives.Modal) HostModal = primitives.Modal;
      if (primitives && primitives.Tag) HostTag = primitives.Tag;
      if (primitives && primitives.StateDot) HostStateDot = primitives.StateDot;
      if (primitives && primitives.Switch) HostSwitch = primitives.Switch;
      if (primitives && primitives.SegmentedControl) HostSegmentedControl = primitives.SegmentedControl;
      if (primitives && primitives.Input) HostInput = primitives.Input;
      if (primitives && primitives.Toast) HostToast = primitives.Toast;
    } catch (err) {
      try { console.warn('[remote-control] host primitives unavailable', err); } catch (ignore) { /* ignore */ }
    }

    // Read-only capsule facts (device count, pending) use the host Tag so they
    // share geometry and palette with the rest of DSH.
    function RcTag(props) {
      if (HostTag) return h(HostTag, props);
      return h('span', {
        className: 'rc-tag-fallback' + (props.className ? ' ' + props.className : ''),
        'data-tone': props.tone || 'outline',
        title: props.title,
      }, props.children);
    }

    function RcDot(props) {
      const state = props.state || 'idle';
      if (HostStateDot) return h(HostStateDot, { state: state, size: props.size || 10 });
      return h('span', {
        className: 'rc-dot-fallback',
        'data-state': state,
        'aria-hidden': 'true',
      });
    }

    // Self-drawn line icons shared by diagnostics and modals. One 24px grid,
    // currentColor strokes, no icon font or emoji.
    function RcIcon(props) {
      const name = props && props.name;
      const size = (props && props.size) || 16;
      const svgProps = {
        className: 'rc-icon' + (props && props.className ? ' ' + props.className : ''),
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      };
      if (name === 'checkCircle') {
        return h('svg', svgProps,
          h('circle', { key: 'c', cx: 12, cy: 12, r: 9 }),
          h('polyline', { key: 'p', points: '8 12 11 15 16 9' }),
        );
      }
      if (name === 'warningTriangle') {
        return h('svg', svgProps,
          h('path', { key: 'p', d: 'M12 3 L22 20 H2 Z' }),
          h('line', { key: 'l', x1: 12, y1: 9, x2: 12, y2: 13.5 }),
          h('circle', { key: 'd', cx: 12, cy: 17, r: 1, fill: 'currentColor', stroke: 'none' }),
        );
      }
      if (name === 'errorCircle') {
        return h('svg', svgProps,
          h('circle', { key: 'c', cx: 12, cy: 12, r: 9 }),
          h('line', { key: 'a', x1: 9, y1: 9, x2: 15, y2: 15 }),
          h('line', { key: 'b', x1: 15, y1: 9, x2: 9, y2: 15 }),
        );
      }
      if (name === 'infoCircle') {
        return h('svg', svgProps,
          h('circle', { key: 'c', cx: 12, cy: 12, r: 9 }),
          h('line', { key: 'l', x1: 12, y1: 11, x2: 12, y2: 16 }),
          h('circle', { key: 'd', cx: 12, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' }),
        );
      }
      if (name === 'power') {
        return h('svg', svgProps,
          h('path', { key: 'a', d: 'M12 3 v8' }),
          h('path', { key: 'b', d: 'M7.5 6.2 a7 7 0 1 0 9 0' }),
        );
      }
      return null;
    }

    // Run state follows the host's plugin rows: a StateDot plus a quiet text
    // label. running=false uses the host's error dot (red), never idle grey.
    function RcStatus(props) {
      const state = props.state || (props.on ? 'done' : 'idle');
      return h('span', { className: 'rc-status' + (props.on ? '' : ' is-off'), role: 'status', title: props.title },
        RcDot({ state: state, size: 10 }),
        h('span', null, props.children),
      );
    }

    function RcButton(props) {
      if (HostButton) return h(HostButton, props);
      const { variant, size, className, children, ...rest } = props;
      return h('button', Object.assign({
        type: 'button',
        'data-variant': variant || 'ghost',
        'data-size': size || 'md',
        className: 'rc-btn-fallback' + (className ? ' ' + className : ''),
      }, rest), children);
    }

    // Host Switch when the host runtime is present; the bare-DOM fallback keeps
    // the same role, ARIA state and token palette.
    function RcSwitch(props) {
      if (HostSwitch) return h(HostSwitch, props);
      return h('button', {
        type: 'button', role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-label': props.label,
        'aria-describedby': props.describedBy,
        title: props.title,
        disabled: !!props.disabled,
        className: 'rc-switch-fallback' + (props.className ? ' ' + props.className : ''),
        onClick: function () { if (!props.disabled) props.onChange(!props.checked); },
      }, h('span', { className: 'rc-switch-fallback-thumb', 'aria-hidden': 'true' }));
    }

    // Host Input has no label/hint/invalid styling; the wrapper class supplies
    // width and the error border, callers supply aria-invalid/describedby.
    function RcInput(props) {
      const { invalid, inputRef, className, ...rest } = props;
      const cls = 'rc-input' + (invalid ? ' is-invalid' : '') + (className ? ' ' + className : '');
      if (HostInput) {
        const hostProps = Object.assign({}, rest, { className: cls });
        if (inputRef) hostProps.ref = inputRef;
        return h(HostInput, hostProps);
      }
      const inputProps = Object.assign({}, rest, { className: cls + ' rc-input-fallback' });
      if (inputRef) inputProps.ref = inputRef;
      return h('input', inputProps);
    }

    // Host SegmentedControl carries the tab/panel aria contract; the fallback
    // mirrors the same ids, aria-controls, roving tabindex and arrow keys.
    function RcSegmentedControl(props) {
      const { id, value, options, onChange, label, disabled, className } = props;
      if (HostSegmentedControl) {
        return h(HostSegmentedControl, {
          id: id, value: value, options: options, onChange: onChange,
          label: label, disabled: disabled, className: className,
        });
      }
      function onTabKey(event, index) {
        let next = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % options.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + options.length) % options.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = options.length - 1;
        if (next < 0) return;
        if (event.preventDefault) event.preventDefault();
        onChange(options[next].value);
        const el = document.getElementById(id + '-' + options[next].value);
        if (el && el.focus) el.focus();
      }
      return h('div', {
        className: 'rc-seg-fallback' + (className ? ' ' + className : ''),
        role: 'tablist', 'aria-label': label,
      }, options.map(function (o, i) {
        const selected = o.value === value;
        return h('button', {
          key: o.value,
          id: id + '-' + o.value,
          type: 'button',
          role: 'tab',
          className: 'rc-seg-tab' + (selected ? ' is-on' : ''),
          'aria-selected': selected ? 'true' : 'false',
          'aria-controls': id + '-' + o.value + '-panel',
          tabIndex: selected ? 0 : -1,
          disabled: !!(disabled || o.disabled),
          title: o.title,
          onClick: function () { if (!selected) onChange(o.value); },
          onKeyDown: function (e) { onTabKey(e, i); },
        }, o.label);
      }));
    }

    // Fallback dialog for bare DOMs without the host Modal. It mirrors the
    // host's focus trap, initial focus, Escape close and focus restore.
    function RcModalFallback(props) {
      const dialogRef = useRef(null);
      useEffect(function () {
        const previous = (typeof document !== 'undefined' && document.activeElement) || null;
        const dialog = dialogRef.current;
        function focusables() {
          if (!dialog || !dialog.querySelectorAll) return [];
          return Array.prototype.slice.call(dialog.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
          ));
        }
        let target = dialog && dialog.querySelector ? dialog.querySelector('[data-modal-autofocus]') : null;
        if (!target) {
          const all = focusables();
          target = all[0] || dialog;
        }
        if (target && target.focus) {
          try { target.focus(); } catch (ignore) { /* ignore */ }
        }
        function onKeyDown(event) {
          if (event.key === 'Escape') {
            if (event.preventDefault) event.preventDefault();
            if (props.onClose) props.onClose();
            return;
          }
          if (event.key !== 'Tab') return;
          const items = focusables();
          if (!items.length) { if (event.preventDefault) event.preventDefault(); return; }
          const first = items[0];
          const last = items[items.length - 1];
          const active = document.activeElement;
          const inside = !!(dialog && dialog.contains && dialog.contains(active));
          if (event.shiftKey) {
            if (active === first || !inside) { if (event.preventDefault) event.preventDefault(); last.focus(); }
          } else if (active === last || !inside) {
            if (event.preventDefault) event.preventDefault(); first.focus();
          }
        }
        document.addEventListener('keydown', onKeyDown, true);
        return function () {
          document.removeEventListener('keydown', onKeyDown, true);
          try { if (previous && previous.focus) previous.focus(); } catch (ignore) { /* ignore */ }
        };
      }, []);
      return h('div', {
        className: 'rc-modal-fallback-mask', role: 'presentation',
        onMouseDown: function (event) {
          if (event.target === event.currentTarget && props.onClose) props.onClose();
        },
      },
        h('div', {
          className: 'rc-modal-fallback' + (props.className ? ' ' + props.className : '') + (props.tone === 'warning' ? ' is-warning' : ''),
          role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'rc-modal-fallback-title',
          'aria-describedby': props.description ? 'rc-modal-fallback-desc' : undefined,
          tabIndex: -1, ref: dialogRef,
        },
          h('div', { className: 'rc-modal-fallback-head' },
            h('h2', { id: 'rc-modal-fallback-title', className: 'rc-modal-fallback-title' + (props.tone === 'warning' ? ' is-warning' : '') },
              props.tone === 'warning' ? h(RcIcon, { name: 'warningTriangle', size: 20, className: 'rc-modal-fallback-warn-icon' }) : null,
              props.title,
            ),
            h('button', {
              type: 'button', className: 'rc-modal-fallback-close',
              'aria-label': props.closeLabel || 'Close',
              onClick: function () { if (props.onClose) props.onClose(); },
            }, h('span', { className: 'rc-close-glyph', 'aria-hidden': 'true' })),
          ),
          props.description ? h('p', { id: 'rc-modal-fallback-desc', className: 'rc-modal-desc' }, props.description) : null,
          h('div', { className: 'rc-modal-fallback-body' + (props.contentClassName ? ' ' + props.contentClassName : '') }, props.children),
          props.footer ? h('div', { className: 'rc-modal-fallback-footer' }, props.footer) : null,
        ),
      );
    }

    function RcModal(props) {
      if (HostModal) return h(HostModal, props);
      return h(RcModalFallback, props);
    }

    function RcToast(props) {
      const { text, onDone, tone } = props;
      useEffect(function () {
        if (HostToast) return undefined;
        const timer = window.setTimeout(function () { if (onDone) onDone(); }, 2600);
        return function () { window.clearTimeout(timer); };
      }, [text]);
      if (HostToast) {
        return h(HostToast, { text: text, tone: tone || 'success', onDone: onDone, holdMs: 2600 });
      }
      return h('div', { className: 'rc-toast-fallback', role: 'status' }, text);
    }

    // ---- copy (zh / en) ------------------------------------------------------
    // The active language is the host's: its locale service keeps
    // <html lang> in sync (zh-CN for 中文, en for English), so reading it here
    // follows the user's DSH language setting live without coupling to the
    // host's private translation registry.
    const DICT = {
      zh: {
        navTitle: '远程控制',
        title: '远程控制',
        subtitle: '用另一台设备的浏览器，远程使用这台电脑上的 DSH。',
        statusOn: '运行中',
        statusOff: '未运行',
        statusTitle: '本机服务正在监听；公网可达性见连接入口与诊断。',
        loading: '读取中…',
        loadFailed: '读取状态失败：{error}',
        retry: '重试',
        diagRun: '运行诊断',
        scanTitle: '连接入口',
        scanHint: '用另一台设备扫码或打开链接，一次有效；刷新后旧二维码和链接失效；已配对设备不受影响。',
        refresh: '刷新二维码',
        refreshing: '刷新中…',
        expiresAt: '有效至 {time}',
        refreshFailed: '刷新失败：{error}',
        copy: '复制',
        copied: '已复制',
        copyEntryLabel: '复制「{entry}」链接',
        copyCodeLabel: '复制访问码',
        qrMissing: '二维码不可用，请复制链接。',
        entryEmptyTitle: '现在没有可用的连接入口。',
        entryEmptyLanOff: '局域网或 Tailscale 网络中的设备将能访问这台电脑；系统防火墙可能询问是否允许。',
        entryEmptyNoAddr: '检查这台电脑是否已连接局域网。',
        entryEmptyCustom: '监听地址由配置文件指定；请检查网络连接或运行诊断。',
        enableLan: '开启局域网访问',
        tunnelStopped: '公网隧道未运行，公网入口可能无法访问。',
        runningFailedTitle: '远程服务未运行',
        runningReasonDisabled: '远程控制在配置文件中已停用；请在文件中启用，再点「应用更改」。',
        runningReasonListenFailed: '远程服务监听失败。',
        runningReasonNoAddresses: '没有找到可用的访问地址。',
        runningReasonConfigInvalid: '配置文件无法解析。',
        runningReasonSafeMode: '远程服务处于安全模式。',
        runningReasonGeneric: '远程服务未能启动。',
        unsupportedConfig: '远程服务版本较旧，暂时无法在面板修改配置；重启 DSH 或更新插件后可用。',
        lanAccessTitle: '局域网与访问码',
        lanLabel: '局域网访问',
        lanDesc: '开启后，局域网或 Tailscale 网络中的设备可以连接这台电脑。',
        lanApplyBusy: '正在应用…',
        busyStillWorking: '仍在处理，请稍候。',
        pendingTag: '待应用',
        pendingTagTitle: '应用更改后生效',
        lanPendingOnDesc: '配置已改为开启，尚未应用；当前局域网入口仍不可用。',
        lanPendingOffDesc: '配置已改为关闭，尚未应用；当前局域网入口仍可用。',
        lanCustomDesc: '监听地址由配置文件指定，此处不可切换；修改请编辑配置文件后应用。',
        lanFailed: '未能更改局域网访问，请重试。',
        lanAddress: '当前局域网地址：{address}',
        tailscaleAddress: 'Tailscale 地址：{address}',
        lanNoAddress: '未检测到局域网地址。',
        configReadonly: '配置文件为只读，无法更改。',
        configInvalid: '配置文件有误，无法更改。',
        configSafeMode: '服务处于安全模式，无法更改。',
        configConflictRetry: '配置文件刚刚有更新，已刷新，请重试。',
        accessTitle: '访问码',
        accessLabel: '访问码登录',
        accessDesc: '开启后，局域网或 Tailscale 网络中的设备可凭此码登录。',
        accessPublicOnlyDesc: '开启后，公网入口也可凭此码登录。',
        accessPublicWarn: '公网使用访问码安全性较低；请只与你信任的人共享。',
        accessM2RowDesc: '暂不可用。',
        accessM2Title: '访问码登录已开启，但暂时不可用。',
        accessM2LanOff: '开启局域网访问后即可使用。',
        accessM2NoAddr: '未检测到局域网地址。',
        accessM2NoCode: '配置中没有设置访问码；暂时无法使用。',
        accessM2LanCustom: '监听地址由配置文件指定；请检查该地址与网络连接。',
        accessUnavailRunning: '远程服务未运行时，访问码暂不可用。',
        accessSaveBusy: '正在保存…',
        accessSaveFailed: '未能保存访问码设置，请重试。',
        pendingAccessCloseCode: '应用后访问码登录将关闭；下方仍是当前访问码。',
        pendingAccessClose: '应用后访问码登录将关闭。',
        pendingAccessOpen: '应用后访问码登录将开启；当前尚未启用。',
        pendingCodeNote: '配置中有新的访问码，应用后生效；下方仍是当前访问码。',
        pendingInlineApply: '应用',
        pendingInlineApplyAria: '应用配置更改',
        pendingBlocked: '请先应用待处理更改。',
        codeShownLabel: '当前访问码 {code}',
        codeHiddenLabel: '访问码已隐藏',
        codeHide: '隐藏',
        codeShow: '显示',
        codeHideAria: '隐藏访问码',
        codeShowAria: '显示访问码',
        changeCode: '更换访问码',
        changeCodeAria: '更换访问码',
        changeTitle: '更换访问码',
        changeDesc: '新设备登录时需使用新的访问码；已配对设备不受影响。',
        changeHint: '仅支持 6 位数字；保存后旧码立即失效。',
        changePrefillNote: '已填入当前访问码；请改成新的 6 位数字，或点「换一组」随机生成。',
        newCodeLabel: '新访问码',
        newCodePlaceholder: '6 位数字',
        regenerate: '换一组',
        saveAndChange: '更换访问码',
        savingCode: '正在更换…',
        codeInvalidLen: '请输入 6 位数字。',
        codeSame: '这与当前访问码相同。',
        codeSaveFailed: '保存失败：{error}',
        change409: '配置文件刚有变动，本次修改未保存。已载入最新配置，请核对后重试。',
        codeChanged: '访问码已更换',
        devicesTitle: '已配对设备',
        noDevicesPairedAccess: '还没有已配对设备。用另一台设备扫码，或输入上方访问码登录。',
        noDevicesPaired: '还没有已配对设备。用另一台设备扫码配对。',
        noDevicesNoEntry: '还没有已配对设备。先在上方创建连接入口。',
        remove: '移除',
        removeAria: '移除 {name}',
        removeTitle: '移除设备？',
        removeDesc: '这台设备将需要重新配对才能连接；其他设备不受影响。',
        removeStillPair: '移除只取消这台设备的配对：已打开的连接可能保留到断开，知道访问码的人仍可重新配对。',
        removeAlsoChange: '如果设备丢失或不再可信，请同时更换访问码。',
        removingDevice: '正在移除…',
        deviceFallback: '设备',
        pairedOn: '配对日期 {date}',
        lastUsed: '最近使用 {time}',
        removeFailed: '移除失败：{error}',
        deviceRemoved: '已移除设备',
        panelLabel: '面板',
        panelToggleAria: '允许「{name}」打开面板',
        panelOn: '已开启面板',
        panelOff: '已关闭面板',
        panelFailed: '切换面板失败：{error}',
        devicePanelHint: '开关只决定这台设备能否打开面板；不改变它在 DSH 里的会话与终端能力。',
        selfDevice: '当前设备',
        selfDeviceHint: '这台设备的面板与配对请在本机管理面板里调整。',
        cancel: '取消',
        close: '关闭',
        filesTitle: '文件',
        configLabel: '配置文件',
        stateLabel: '状态文件',
        powerTitle: '电源',
        awakeLabel: '保持电脑唤醒',
        awakeDesc: '远程控制运行期间，电脑不会因闲置睡眠。屏幕照常熄灭；用电池时仍可能休眠。',
        awakeUnsupported: '仅 Windows 可用。',
        awakeInactive: '尚未生效；可关闭再打开开关，或运行诊断。',
        awakeFailed: '设置失败，请重试。',
        awakeSaveFailed: '无法保存设置，请检查配置文件。',
        localOnly: '这是本机管理面板。',
        footRemotePanel: '你可以在这台设备上使用面板。',
        copyFailed: '复制失败，请手动选择文本复制。',
        yesterday: '昨天 {time}',
        tomorrow: '明天 {time}',
        advTitle: '高级与部署',
        advSummary: '端口 {port} · 公网入口 {count}',
        advSummaryFallback: '端口 {port}（{requested} 被占用） · 公网入口 {count}',
        advDirty: '未保存的更改',
        advConflictSummary: '草稿冲突',
        advIntro: '与「文件」卡共用配置文件，保存即生效；端口等改动会重启远程服务。',
        advPending: '配置有更新，尚未应用。',
        advPublicGroup: '公网入口',
        advAdd: '添加',
        advAddAria: '添加公网入口',
        advRemove: '移除',
        advPublicUrlLabel: '入口地址',
        advPublicLabelLabel: '显示名称（可选）',
        advPublicUrlPlaceholder: 'https://…',
        advPublicLabelPlaceholder: '可选',
        advPublicUrlAria: '公网入口 {n} 地址',
        advPublicLabelAria: '公网入口 {n} 显示名称',
        advPublicRemoveAria: '移除公网入口 {n}',
        advPublicHelper: '填写 http:// 或 https:// 地址；路径会被忽略，转发由隧道或服务器负责。',
        advPublicEmpty: '尚未配置公网入口；需要外网访问时再添加。',
        advNetworkGroup: '网络与有效期',
        advPort: '监听端口',
        advPortHint: '端口被占用时会自动改用其他端口，此处填写的值保持不变。',
        advPortFallback: '当前实际监听 {effective}（{requested} 被占用）。',
        advPairTtl: '二维码有效期',
        advPairTtlHint: '只影响之后新生成的二维码。',
        advDeviceMaxAge: '设备登录有效期',
        advDeviceMaxAgeHint: '超过这个天数未使用的设备会被移除，需要重新配对。',
        advDeviceMaxAgeWarn: '超过 {n} 天未使用的已配对设备将在下次远程服务启动时移除，需重新配对；若本次保存触发重启，则立即移除。',
        advDeviceMaxAgeWarnOne: '超过 {n} 天未使用的已配对设备将在下次远程服务启动时移除，需重新配对；若本次保存触发重启，则立即移除。',
        advDeviceMaxAgeApprox: '其中约 {k} 台已超期。',
        advUnitMinute: '分钟',
        advUnitMinutes: '分钟',
        advUnitDay: '天',
        advUnitDays: '天',
        advSecurityGroup: '只读设置',
        advAllowPublic: '允许公网使用访问码',
        advAllowPublicOff: '关闭',
        advAllowPublicOn: '已开启（仅限配置文件修改）',
        advAllowPublicWarn: '公网使用 6 位码风险较高；如需修改请在配置文件中编辑后应用。',
        advBind: '监听地址',
        advBindAuto: '自动',
        advBindLoopback: '仅本机',
        advBindCustom: '自定义（{bind}）',
        advTunnels: '公网隧道',
        advTunnelsNone: '未配置',
        advTunnelsScript: '脚本：{path}',
        advTunnelsMore: '另 {n} 个',
        advTunnelsConfigured: '已配置 {n} 个',
        advUpstream: 'DSH 网页服务地址',
        advUpstreamAuto: '由 DSH 自动提供',
        advUpstreamConfig: '配置文件指定',
        advUnknown: '另有 {n} 项未识别，原样保留',
        advEnabledLabel: '启用状态',
        advEnabledValue: '已停用（配置文件）',
        advLogLevel: '日志级别（当前未生效）：{value}',
        advExternal: 'SSH 目标/远程端口、密钥、Caddy/nginx、DNS 与防火墙由外部隧道脚本和服务器管理，不在此文件。',
        advReadOnlyReason: '配置文件为只读，无法保存更改。',
        advDiscard: '放弃更改',
        advSave: '保存并应用',
        advSaving: '正在应用…',
        advSavingLive: '正在保存…',
        advSaved: '已应用',
        advSaveFailed: '保存失败：{error}',
        advConflictTitle: '配置文件已在别处修改。当前草稿尚未保存。',
        advConflictDesc: '「放弃并重新加载」会用配置文件的最新内容替换表单。',
        advConflictReload: '放弃并重新加载',
        advFieldPort: '请输入 1–65535 的端口。',
        advFieldUrl: '请输入 http:// 或 https:// 开头的完整入口地址。',
        advFieldUrlRequired: '请填写入口地址。',
        advFieldTtl: '请输入 1–10080 分钟。',
        advFieldAge: '请输入 1–3650 天。',
        advFieldLabel: '显示名称不能超过 64 个字符。',
        pendingTitle: '配置文件有更新，尚未应用',
        pendingMissingTitle: '配置文件已被删除',
        pendingMissingDesc: '可以按当前运行中的配置重建该文件；若高级区有未保存草稿，会一并写入。',
        rebuildConfig: '重建配置文件',
        rebuildingConfig: '正在重建…',
        pendingDescRestart: '应用后需要重启远程服务，远程连接会短暂中断，已配对设备无需重配。',
        pendingDescImpactLive: '应用后立即生效，不会中断连接；部分改动需要确认。',
        pendingDescLive: '应用后立即生效，不会中断连接。',
        pendingApply: '应用更改',
        pendingApplying: '正在应用…',
        pendingRecovering: '正在恢复远程服务…',
        applyFailed: '应用失败：{error}',
        applyRolledBack: '未能应用更改：{error}。已恢复原配置，未生效。',
        applyRollbackFailed: '应用失败，自动恢复也未完成：{error}。远程服务当前不可用；配置文件可能仍是未生效的新版本（被拒绝的副本已保留）。',
        applyRetryRecover: '重试恢复',
        recoverFailed: '恢复失败：{error}',
        recoverDefault: '恢复失败，远程服务仍不可用。',
        recoverInvalid: '配置文件仍无法解析；请修正文件后再重试恢复。',
        recoverStillDown: '远程服务仍未恢复，请稍后重试。',
        reasonTimeout: '启动超时',
        reasonExit: '远程服务重启后提前退出',
        reasonSpawn: '无法启动远程服务',
        reasonCacheUnverified: '无法确认可回滚的备份',
        reasonUnreachable: '远程服务重启后无法连接',
        parseErrorTitle: '配置文件无法解析',
        parseErrorDescRunning: '配置文件无法解析：第 {line} 行第 {column} 列，{reason}。远程服务仍按上次设置运行；面板不会覆盖这个文件。',
        parseErrorDescStopped: '配置文件无法解析：第 {line} 行第 {column} 列，{reason}。远程访问已暂停；修正文件后点「重新读取」，再点「重启并恢复」。面板不会覆盖此文件。',
        parseErrorNoPosRunning: '配置文件无法解析。远程服务仍按上次设置运行；面板不会覆盖这个文件。',
        parseErrorNoPosStopped: '配置文件无法解析，远程访问已暂停。修正文件后点「重新读取」，再点「重启并恢复」。面板不会覆盖此文件。',
        parseErrorReason: '详情：{reason}',
        reloadConfig: '重新读取',
        reloadingConfig: '正在读取…',
        reloadFailed: '重新读取失败：{error}',
        readonlyBanner: '配置文件为只读，无法在面板保存更改。',
        conflictBannerTitle: '配置文件有更新；高级区有未保存草稿，请先处理冲突。',
        conflictView: '查看冲突',
        confirmTitle: '确认更改',
        confirmTitleLanOn: '开启局域网访问？',
        confirmTitleLanOff: '关闭局域网访问？',
        confirmTitleAccessOn: '开启访问码登录？',
        confirmTitleAccessOff: '关闭访问码登录？',
        confirmTitleCode: '更换访问码？',
        confirmTitleRecover: '恢复远程服务？',
        confirmCancel: '取消',
        confirmContinue: '应用更改',
        confirmNote: '同时应用待处理的更改，不会额外中断连接。',
        confirm409: '配置文件刚有变动，已更新以上内容；请核对后再确认。',
        cPort: '监听端口 {from} → {to}：将重启远程服务并短暂断连；已配对设备无需重配。',
        cLanOn: '开启局域网访问：远程服务将重启并短暂断连；仅在可信网络下使用，防火墙可能询问是否允许。',
        cLanOff: '关闭局域网访问：远程服务将重启并短暂断连；已配对的局域网设备会断开。',
        cLanChange: '局域网访问：监听地址将更改。',
        cAccessOff: '关闭访问码登录：新设备只能扫码配对；已配对设备不受影响。',
        cAccessOn: '开启访问码登录：局域网或 Tailscale 网络中的设备可凭访问码登录。',
        cPublicCode: '允许公网使用访问码：公网入口将接受 6 位访问码，任何拿到码的人都可从公网登录。',
        cDeviceAge: '设备登录有效期 {from} → {to} 天：超期设备将在下次远程服务启动时移除；若本次更改触发重启，则立即移除。',
        cDeviceAgeTo: '设备登录有效期将调整为 {to} 天：超期设备将在下次远程服务启动时移除；若本次更改触发重启，则立即移除。',
        cEnabledOff: '停用远程控制：连接入口与隧道将停止。',
        cEnabledOn: '开启远程控制：连接入口与隧道将恢复。',
        cPairTtl: '二维码有效期 {from} → {to} 分钟。',
        cPairTtlTo: '二维码有效期将调整为 {to} 分钟。',
        cPublicEntries: '公网入口：将使用配置中的 {count} 个入口。',
        cCode: '访问码：将使用配置中的新访问码（不显示具体值）。',
        cCodeNew: '访问码：将更换为你刚才输入的新码。',
        cAllowPublicOff: '允许公网使用访问码：将关闭。',
        cUpstream: 'DSH 网页服务地址：将使用配置文件中的值。',
        cTunnels: '公网隧道：将使用配置文件中的设置。',
        cLogLevel: '日志级别：将使用配置文件中的值。',
        cGeneric: '其他配置项将随本次更改一并应用。',
        diagTitle: '诊断',
        diagHint: '以下检查在本机进行；通过不代表另一台设备能连上。',
        diagCaveat: '若其他设备仍连不上，请检查它的 Wi-Fi、防火墙与隧道。',
        diagRerun: '重新检查',
        diagBusy: '检查中…',
        diagFailed: '{error}',
        diagErrorTitle: '诊断未能完成',
        diagErrorNext: '确认远程服务正在运行后重试。',
        diagEmptyTitle: '没有检查结果',
        diagEmpty: '远程服务没有返回检查项。请确认插件为最新版本，然后重新检查。',
        diagOk: '全部通过',
        diagWarn: '{count} 项需注意',
        diagFail: '{count} 项未通过',
        diagNoProblems: '未发现问题',
        diagPartial: '部分结果',
        diagChecksSkipped: '检查已跳过',
        diagListLabel: '检查项',
        diagItemsCount: '{count} 项',
        diagAllCounts: '{count} 项检查',
        diagPassedCount: '{count} 项通过',
        diagFailedCount: '{count} 项未通过',
        diagNeedsCount: '{count} 项需注意',
        diagOptionalCount: '{count} 项可选',
        diagUnrecognizedCount: '{count} 项未识别',
        diagStateOk: '正常',
        diagStateWarn: '需注意',
        diagStateFail: '未通过',
        diagStateInfo: '可选',
        diagStateUnknown: '未识别',
        diagUnknownTitle: '未知检查项',
        diagUnknownDetail: '未识别的检查项',
        diagUnknownHint: '更新插件后可查看全部检查项。',
        diagAccessOn: '访问码：可用',
        diagAccessOff: '访问码：已关闭',
        diagAccessOnUnusable: '访问码：已开启，暂不可用',
        diagItems: {
          'upstream.ok': { title: 'DSH 网页服务', detail: '可访问（需登录） · {ms} ms' },
          'upstream.missing': { title: 'DSH 网页服务', detail: '未找到 DSH 网页服务地址', hint: '重启 DSH 后再试；仍为空，确认插件随 DSH 启动。' },
          'upstream.fail': { title: 'DSH 网页服务', detail: '连不上 {target}（{error}）', hint: 'DSH 可能已退出或更换了端口；重启 DSH 后重新检查。' },
          'upstream.http': { title: 'DSH 网页服务', detail: '返回 HTTP {status}', hint: 'DSH 可能已退出或更换了端口；重启 DSH 后重新检查。' },
          'lan.ok': { title: '局域网入口', detail: '{target} · {ms} ms' },
          'lan.missing': { title: '局域网入口', detail: '没有发现局域网地址', hint: '请确认这台电脑已连接局域网。' },
          'lan.http': { title: '局域网入口', detail: '{target} 返回 HTTP {status}', hint: '端口可能被其他程序占用；重启 DSH，让插件另选端口。' },
          'lan.fail': { title: '局域网入口', detail: '连不上 {target}（{error}）', hint: '检查防火墙是否在局域网放行该端口，以及对方设备是否在同一网络。' },
          'pairing.ok': { title: '配对状态', detail: '已配对 {count} 台设备 · {code}' },
          'pairing.empty': { title: '配对状态', detail: '还没有设备完成配对', hint: '用另一台设备扫码，或输入访问码登录。' },
          'tunnel.ok': { title: '公网隧道 · {name}', detail: '运行中' },
          'tunnel.stopped': { title: '公网隧道 · {name}', detail: '未运行', hint: '启动隧道脚本后重新检查。' },
          'public.ok': { title: '{label}', detail: 'HTTP {status} · {ms} ms' },
          'public.http': { title: '{label}', detail: '返回 HTTP {status} · {ms} ms', hint: '隧道已通但没连到这个服务；检查隧道配置里的本地端口。' },
          'public.timeout': { title: '{label}', detail: '探测超时（{ms} ms）', hint: '换一个网络再试；局域网可用时可先使用局域网。' },
          'public.fail': { title: '{label}', detail: '不可达（{error}）', hint: '检查隧道、域名解析与证书；局域网可用时可先使用局域网。' },
          'public.missing': { title: '公网入口', detail: '未设置公网入口', hint: '只在需要外网访问时设置；可在「高级与部署 → 公网入口」添加。' },
          'awake.inactive': { title: '保持电脑唤醒', detail: '已开启，但未能保持唤醒', hint: '把开关关掉再打开；电池供电时系统可能覆盖该设置。' },
          'remote.stopped': { title: '远程服务未运行', detail: '未运行', hint: '请先按面板提示恢复远程服务，然后重新检查。' },
        },
        issues: {
          'disabled': '远程控制已在配置文件中停用。',
          'listen-failed': '远程服务监听失败。',
          'no-addresses': '没有找到可用的访问地址。',
          'tunnel-stopped': '公网隧道未运行。',
          'public-missing': '已配置公网隧道，但还没有填写公网入口。',
          'config-invalid': '配置文件无法解析。',
        },
        issueGeneric: '远程服务报告了一个问题。',
        issueAccessCodeReadOnly: '访问码登录已开启，但配置文件为只读且没有设置访问码；暂时无法使用。',
        issueAccessCodeNoCode: '访问码登录已开启，但配置中没有设置访问码；暂时无法使用。',
        safeModeTitle: '远程服务处于安全模式',
        safeModeDesc: '配置文件已修正，但远程服务仍处于安全模式：远程访问暂停，仅保留本机管理。点「重启并恢复」即可恢复。',
        safeModeRecover: '重启并恢复',
        awakeConfigInvalid: '配置文件有误，暂时无法更改保持唤醒设置；请修正后重新读取。',
        lanServiceDownDesc: '远程服务未运行，局域网入口暂不可用；恢复后生效。',
        lanOnNoAddrDesc: '已开启，但未检测到局域网地址。请检查网络连接。',
        accessM2LanPending: '局域网访问的更改尚未应用；应用后即可使用访问码。',
        errUnknown: '未知错误',
        errHttp: 'HTTP {status}',
        errValidation: '填写的内容无效。',
        errForbidden: '请求被拒绝。',
        errTooLarge: '请求内容过大。',
        errBadRequest: '请求无效。',
        errUnknownDevice: '设备已不存在，请刷新列表。',
        errStateReadonly: '状态文件不可写，无法保存。',
        panelUnsaved: '已切换，但未能保存到状态文件；重启后会回到改动前的值，请检查磁盘或权限后重试。',
        errCoreRestarting: '远程服务正在重启，请稍后再试。',
        errWriteFailed: '无法写入配置文件。',
        errConfigMissing: '配置文件不存在。',
        errUnsupported: '远程服务版本较旧，暂时无法在面板修改配置；重启 DSH 或更新插件后可用。',
      },
      en: {
        navTitle: 'Remote Control',
        title: 'Remote Control',
        subtitle: "Use DSH on this computer from another device's browser.",
        statusOn: 'Running',
        statusOff: 'Stopped',
        statusTitle: 'The local service is listening; see Connection and diagnostics for public reachability.',
        loading: 'Loading…',
        loadFailed: "Couldn't load status: {error}",
        retry: 'Retry',
        diagRun: 'Run diagnostics',
        scanTitle: 'Connection',
        scanHint: "Scan the QR code or open the link on another device. Each code or link works once; refreshing voids the old code and link. Paired devices stay unaffected.",
        refresh: 'Refresh QR code',
        refreshing: 'Refreshing…',
        expiresAt: 'Valid until {time}',
        refreshFailed: "Couldn't refresh: {error}",
        copy: 'Copy',
        copied: 'Copied',
        copyEntryLabel: 'Copy link for {entry}',
        copyCodeLabel: 'Copy access code',
        qrMissing: 'QR unavailable. Copy the link instead.',
        entryEmptyTitle: 'No connection entry is available right now.',
        entryEmptyLanOff: 'Devices on your LAN or Tailscale network will be able to reach this computer. Your system firewall may ask for permission.',
        entryEmptyNoAddr: 'Check that this computer is connected to a local network.',
        entryEmptyCustom: 'The listen address is set in the config file. Check the network connection or run diagnostics.',
        enableLan: 'Turn on LAN access',
        tunnelStopped: 'The public tunnel is not running; public entries may be unreachable.',
        runningFailedTitle: 'Remote service is not running',
        runningReasonDisabled: 'Remote control is disabled in the config file. Enable it there, then click "Apply changes".',
        runningReasonListenFailed: 'The remote service could not start listening.',
        runningReasonNoAddresses: 'No usable address was found for the remote service.',
        runningReasonConfigInvalid: 'The config file cannot be parsed.',
        runningReasonSafeMode: 'The remote service is in safe mode.',
        runningReasonGeneric: 'The remote service could not start.',
        unsupportedConfig: 'The remote service is out of date and cannot change settings from the panel yet; restart DSH or update the plugin to use it.',
        lanAccessTitle: 'LAN & access code',
        lanLabel: 'LAN access',
        lanDesc: 'When on, devices on your LAN or Tailscale network can connect to this computer.',
        lanApplyBusy: 'Applying…',
        busyStillWorking: 'Still working — one moment.',
        pendingTag: 'Pending',
        pendingTagTitle: 'Takes effect after you apply changes',
        lanPendingOnDesc: 'The config now says on; not applied yet. The LAN entry is still unavailable.',
        lanPendingOffDesc: 'The config now says off; not applied yet. The LAN entry is still available.',
        lanCustomDesc: 'The listen address is set in the config file, so it cannot be switched here. Edit the file and apply to change it.',
        lanFailed: "Couldn't change LAN access. Try again.",
        lanAddress: 'Current LAN address: {address}',
        tailscaleAddress: 'Tailscale address: {address}',
        lanNoAddress: 'No LAN address found.',
        configReadonly: "The config file is read-only, so changes can't be made here.",
        configInvalid: "The config file has errors, so changes can't be made here.",
        configSafeMode: "The service is in safe mode, so changes can't be made here.",
        configConflictRetry: 'The config file was just updated. It has been refreshed; try again.',
        accessTitle: 'Access code',
        accessLabel: 'Access-code sign-in',
        accessDesc: 'When on, devices on your LAN or Tailscale network can sign in with this code.',
        accessPublicOnlyDesc: 'When on, public entries also accept this code.',
        accessPublicWarn: 'Access codes are less secure on public entries. Share yours only with people you trust.',
        accessM2RowDesc: 'Not usable yet.',
        accessM2Title: 'Access-code sign-in is on, but not usable yet.',
        accessM2LanOff: 'Turn on LAN access above to use it.',
        accessM2NoAddr: 'No LAN address found.',
        accessM2NoCode: 'No access code is set in the config, so it is unavailable for now.',
        accessM2LanCustom: 'The listen address is set in the config file; check that address and your network connection.',
        accessUnavailRunning: 'The remote service is not running, so the access code is unavailable.',
        accessSaveBusy: 'Saving…',
        accessSaveFailed: "Couldn't save the access-code setting. Try again.",
        pendingAccessCloseCode: 'Access-code sign-in will turn off once you apply; the code below is still current.',
        pendingAccessClose: 'Access-code sign-in will turn off once you apply.',
        pendingAccessOpen: 'Access-code sign-in will turn on once you apply; it is not active yet.',
        pendingCodeNote: 'A new access code is in the config and will take effect once you apply; the code below is still current.',
        pendingInlineApply: 'Apply',
        pendingInlineApplyAria: 'Apply configuration changes',
        pendingBlocked: 'Apply the pending changes first.',
        codeShownLabel: 'Current access code {code}',
        codeHiddenLabel: 'Access code hidden',
        codeHide: 'Hide',
        codeShow: 'Show',
        codeHideAria: 'Hide access code',
        codeShowAria: 'Show access code',
        changeCode: 'Change code',
        changeCodeAria: 'Change code',
        changeTitle: 'Change access code',
        changeDesc: 'New devices need the new access code to sign in; paired devices are unaffected.',
        changeHint: '6 digits only. Saving invalidates the old code right away.',
        changePrefillNote: 'Your current code is filled in — change it to a new 6-digit code, or use Regenerate for a random one.',
        newCodeLabel: 'New access code',
        newCodePlaceholder: '6 digits',
        regenerate: 'Regenerate',
        saveAndChange: 'Change code',
        savingCode: 'Changing…',
        codeInvalidLen: 'Enter a 6-digit code.',
        codeSame: "That's already the current code.",
        codeSaveFailed: 'Save failed: {error}',
        change409: "The config file just changed, so your edit wasn't saved. The latest version is loaded — review it and try again.",
        codeChanged: 'Access code changed',
        devicesTitle: 'Paired devices',
        noDevicesPairedAccess: 'No paired devices yet. Scan with another device, or enter the access code above.',
        noDevicesPaired: 'No paired devices yet. Pair with another device by scanning the QR code.',
        noDevicesNoEntry: 'No paired devices yet. Create a connection entry above first.',
        remove: 'Remove',
        removeAria: 'Remove {name}',
        removeTitle: 'Remove device?',
        removeDesc: "This device will need to pair again to connect. Other devices aren't affected.",
        removeStillPair: 'Removal unpairs this device only: open connections may stay active until they disconnect, and anyone with the access code can pair again.',
        removeAlsoChange: 'If the device is lost or no longer trusted, change the access code as well.',
        removingDevice: 'Removing…',
        deviceFallback: 'Device',
        pairedOn: 'Paired {date}',
        lastUsed: 'Last used {time}',
        removeFailed: "Couldn't remove: {error}",
        deviceRemoved: 'Device removed',
        panelLabel: 'Panel',
        panelToggleAria: 'Let {name} open the panel',
        panelOn: 'Panel on',
        panelOff: 'Panel off',
        panelFailed: "Couldn't switch the panel: {error}",
        devicePanelHint: "The switch only decides whether this device can open the panel; it doesn't change its sessions or terminal in DSH.",
        selfDevice: 'This device',
        selfDeviceHint: "Change this device's panel and pairing from the computer's panel.",
        cancel: 'Cancel',
        close: 'Close',
        filesTitle: 'Files',
        configLabel: 'Config file',
        stateLabel: 'State file',
        powerTitle: 'Power',
        awakeLabel: 'Keep this computer awake',
        awakeDesc: "While remote control is running, this computer won't sleep when idle. The screen still turns off as usual; on battery, it may still sleep.",
        awakeUnsupported: 'Available on Windows only.',
        awakeInactive: 'Not in effect yet; turn the switch off and on again, or run diagnostics.',
        awakeFailed: "Couldn't save. Try again.",
        awakeSaveFailed: "Couldn't save. Check the config file.",
        localOnly: 'This is the management panel for this computer.',
        footRemotePanel: 'You can use the panel from this device.',
        copyFailed: "Couldn't copy. Select the text and copy it manually.",
        yesterday: 'Yesterday {time}',
        tomorrow: 'Tomorrow {time}',
        advTitle: 'Advanced & deployment',
        advSummary: 'Port {port} · Public entries {count}',
        advSummaryFallback: 'Port {port} ({requested} busy) · Public entries {count}',
        advDirty: 'Unsaved changes',
        advConflictSummary: 'Draft conflict',
        advIntro: 'Shares the config file with the Files card above; saving applies changes. Changing the port or other restart-only settings restarts the remote service.',
        advPending: 'This config has unapplied changes.',
        advPublicGroup: 'Public entries',
        advAdd: 'Add',
        advAddAria: 'Add public entry',
        advRemove: 'Remove',
        advPublicUrlLabel: 'Entry URL',
        advPublicLabelLabel: 'Display name (optional)',
        advPublicUrlPlaceholder: 'https://…',
        advPublicLabelPlaceholder: 'Optional',
        advPublicUrlAria: 'Public entry {n} URL',
        advPublicLabelAria: 'Public entry {n} display name',
        advPublicRemoveAria: 'Remove public entry {n}',
        advPublicHelper: 'Use an http:// or https:// address; paths are ignored. Your tunnel or server handles forwarding.',
        advPublicEmpty: 'No public entries yet. Add one if you need access from outside your network.',
        advNetworkGroup: 'Network & expiry',
        advPort: 'Listen port',
        advPortHint: 'If the port is busy, another free port is used; your value is kept as entered.',
        advPortFallback: 'Currently listening on {effective} ({requested} is busy).',
        advPairTtl: 'QR code lifetime',
        advPairTtlHint: 'Only affects QR codes generated afterwards.',
        advDeviceMaxAge: 'Device sign-in lifetime',
        advDeviceMaxAgeHint: 'Devices unused for longer than this are removed and must pair again.',
        advDeviceMaxAgeWarn: 'Paired devices unused for more than {n} days will be removed at the next remote service start and must pair again; if this save triggers a restart, they are removed immediately.',
        advDeviceMaxAgeWarnOne: 'Paired device unused for more than {n} day will be removed at the next remote service start and must pair again; if this save triggers a restart, it is removed immediately.',
        advDeviceMaxAgeApprox: 'Already past due: about {k}.',
        advUnitMinute: 'min',
        advUnitMinutes: 'min',
        advUnitDay: 'day',
        advUnitDays: 'days',
        advSecurityGroup: 'Read-only settings',
        advAllowPublic: 'Allow access code on public entries',
        advAllowPublicOff: 'Off',
        advAllowPublicOn: 'On (config file only)',
        advAllowPublicWarn: 'Using a 6-digit code on public entries is risky; edit the config file and apply to change it.',
        advBind: 'Listen address',
        advBindAuto: 'Automatic',
        advBindLoopback: 'This computer only',
        advBindCustom: 'Custom ({bind})',
        advTunnels: 'Public tunnels',
        advTunnelsNone: 'Not configured',
        advTunnelsScript: 'Script: {path}',
        advTunnelsMore: 'Plus {n} more',
        advTunnelsConfigured: '{n} configured',
        advUpstream: 'DSH web service address',
        advUpstreamAuto: 'Set automatically by DSH',
        advUpstreamConfig: 'Set in the config file',
        advUnknown: 'Unrecognized entries kept as-is: {n}',
        advEnabledLabel: 'Enabled',
        advEnabledValue: 'Turned off (config file)',
        advLogLevel: 'Log level (not active yet): {value}',
        advExternal: 'SSH target/remote port, keys, Caddy/nginx, DNS and firewall are managed by external tunnel scripts and the server, not in this file.',
        advReadOnlyReason: "The config file is read-only, so changes can't be saved.",
        advDiscard: 'Discard changes',
        advSave: 'Save & apply',
        advSaving: 'Applying…',
        advSavingLive: 'Saving…',
        advSaved: 'Applied',
        advSaveFailed: 'Save failed: {error}',
        advConflictTitle: 'The config file was modified elsewhere. Your draft has not been saved.',
        advConflictDesc: '"Discard and reload" replaces the form with the latest contents of the config file.',
        advConflictReload: 'Discard and reload',
        advFieldPort: 'Enter a port from 1 to 65535.',
        advFieldUrl: 'Enter a full entry URL starting with http:// or https://.',
        advFieldUrlRequired: 'Enter the entry URL.',
        advFieldTtl: 'Enter 1 to 10080 minutes.',
        advFieldAge: 'Enter 1 to 3650 days.',
        advFieldLabel: 'Display names can be up to 64 characters.',
        pendingTitle: 'The config file has unapplied changes',
        pendingMissingTitle: 'The config file was deleted',
        pendingMissingDesc: 'Rebuild it from the running configuration; any unsaved draft in the advanced section is written too.',
        rebuildConfig: 'Rebuild config file',
        rebuildingConfig: 'Rebuilding…',
        pendingDescRestart: 'Applying restarts the remote service; remote connections drop briefly; paired devices stay paired.',
        pendingDescImpactLive: 'Changes apply immediately without interrupting connections; some changes need confirmation.',
        pendingDescLive: 'Changes apply immediately without interrupting connections.',
        pendingApply: 'Apply changes',
        pendingApplying: 'Applying…',
        pendingRecovering: 'Recovering the remote service…',
        applyFailed: 'Apply failed: {error}',
        applyRolledBack: 'Could not apply changes: {error}. The previous configuration was restored; nothing took effect.',
        applyRollbackFailed: "Apply failed and automatic recovery didn't finish: {error}. The remote service is unavailable; the config file may still hold the unapplied version (a rejected copy was kept).",
        applyRetryRecover: 'Retry recovery',
        recoverFailed: 'Recovery failed: {error}',
        recoverDefault: 'Recovery failed; the remote service is still unavailable.',
        recoverInvalid: 'The config file still cannot be parsed; fix the file and retry recovery.',
        recoverStillDown: 'The remote service is still unavailable; try again in a moment.',
        reasonTimeout: 'startup timed out',
        reasonExit: 'the remote service exited early after restarting',
        reasonSpawn: 'the remote service could not start',
        reasonCacheUnverified: 'the rollback backup could not be verified',
        reasonUnreachable: 'the remote service could not be reached after restarting',
        parseErrorTitle: 'The config file cannot be parsed',
        parseErrorDescRunning: 'The config file cannot be parsed: line {line}, column {column}, {reason}. The remote service is still running with the last settings; the panel will not overwrite this file.',
        parseErrorDescStopped: 'The config file cannot be parsed: line {line}, column {column}, {reason}. Remote access is paused. Fix the file, click "Reload", then "Restart & recover". The panel won\'t overwrite this file.',
        parseErrorNoPosRunning: "The config file can't be parsed. The remote service is still running with the last settings; the panel won't overwrite this file.",
        parseErrorNoPosStopped: 'The config file can\'t be parsed, so remote access is paused. Fix the file, click "Reload", then "Restart & recover". The panel won\'t overwrite this file.',
        parseErrorReason: 'Details: {reason}',
        reloadConfig: 'Reload',
        reloadingConfig: 'Reloading…',
        reloadFailed: 'Could not reload: {error}',
        readonlyBanner: 'The config file is read-only, so changes cannot be saved from the panel.',
        conflictBannerTitle: 'The config file has updates; the advanced section has an unsaved draft. Resolve the conflict first.',
        conflictView: 'View conflict',
        confirmTitle: 'Review changes',
        confirmTitleLanOn: 'Turn on LAN access?',
        confirmTitleLanOff: 'Turn off LAN access?',
        confirmTitleAccessOn: 'Turn on access-code sign-in?',
        confirmTitleAccessOff: 'Turn off access-code sign-in?',
        confirmTitleCode: 'Change access code?',
        confirmTitleRecover: 'Recover the remote service?',
        confirmCancel: 'Cancel',
        confirmContinue: 'Apply changes',
        confirmNote: 'Also applies pending changes, with no extra interruption.',
        confirm409: 'The config file just changed; this list has been updated. Review it and confirm again.',
        cPort: 'Listen port {from} → {to}: the remote service restarts and connections drop briefly. Paired devices stay paired.',
        cLanOn: 'Turn on LAN access: the remote service restarts and connections drop briefly. Use only on trusted networks; your firewall may ask for permission.',
        cLanOff: 'Turn off LAN access: the remote service restarts and connections drop briefly; paired LAN devices will disconnect.',
        cLanChange: 'LAN access: the listen address will change.',
        cAccessOff: 'Turn off access-code sign-in: new devices will need a QR code; paired devices stay connected.',
        cAccessOn: 'Turn on access-code sign-in: devices on your LAN or Tailscale network can sign in with the code.',
        cPublicCode: 'Allow access codes on public entries: anyone with the code can sign in from the internet.',
        cDeviceAge: 'Device sign-in lifetime {from} → {to} days: overdue devices are removed at the next remote service start, or immediately if this change triggers a restart.',
        cDeviceAgeTo: 'Device sign-in lifetime will be set to {to} days: overdue devices are removed at the next remote service start, or immediately if this change triggers a restart.',
        cEnabledOff: 'Turn off remote control: connection entries and tunnels will stop.',
        cEnabledOn: 'Turn on remote control: entries and tunnels will resume.',
        cPairTtl: 'QR code lifetime {from} → {to} min.',
        cPairTtlTo: 'QR code lifetime will be set to {to} min.',
        cPublicEntries: 'Public entries: will use {count} from the config.',
        cCode: 'Access code: will use the new code from the config (not shown).',
        cCodeNew: 'Access code: will be replaced with the new code you entered.',
        cAllowPublicOff: 'Allow access code on public entries: turning off.',
        cUpstream: 'DSH web service address: will use the value from the config file.',
        cTunnels: 'Public tunnels: will use the settings from the config file.',
        cLogLevel: 'Log level: will use the value from the config file.',
        cGeneric: 'Other configuration items will be applied with this change.',
        diagTitle: 'Diagnostics',
        diagHint: "Checks run on this computer; a pass doesn't guarantee another device can connect.",
        diagCaveat: "If another device still can't connect, check its Wi-Fi, firewall and tunnel.",
        diagRerun: 'Check again',
        diagBusy: 'Checking…',
        diagFailed: '{error}',
        diagErrorTitle: "Couldn't run diagnostics",
        diagErrorNext: 'Make sure the remote service is running, then try again.',
        diagEmptyTitle: 'No checks to show',
        diagEmpty: 'The remote service returned no checks. Make sure the plugin is up to date, then check again.',
        diagOk: 'All checks passed',
        diagWarn: 'Needs attention: {count}',
        diagFail: '{count} failed',
        diagNoProblems: 'No problems found',
        diagPartial: 'Partial results',
        diagChecksSkipped: 'Checks skipped',
        diagListLabel: 'Checks',
        diagItemsCount: 'Total: {count}',
        diagAllCounts: 'Checks run: {count}',
        diagPassedCount: '{count} passed',
        diagFailedCount: '{count} failed',
        diagNeedsCount: 'Warnings: {count}',
        diagOptionalCount: '{count} optional',
        diagUnrecognizedCount: '{count} unrecognized',
        diagStateOk: 'OK',
        diagStateWarn: 'Needs attention',
        diagStateFail: 'Failed',
        diagStateInfo: 'Optional',
        diagStateUnknown: 'Unrecognized',
        diagUnknownTitle: 'Unknown check',
        diagUnknownDetail: 'Unrecognized check item',
        diagUnknownHint: 'Update the plugin to see every check.',
        diagAccessOn: 'Access code: available',
        diagAccessOff: 'Access code: off',
        diagAccessOnUnusable: 'Access code: on, not usable yet',
        diagItems: {
          'upstream.ok': { title: 'DSH web service', detail: 'Reachable (sign-in required) · {ms} ms' },
          'upstream.missing': { title: 'DSH web service', detail: 'No DSH web service address found', hint: "Restart DSH and try again; if it's still empty, make sure the plugin starts with DSH." },
          'upstream.fail': { title: 'DSH web service', detail: "Can't reach {target} ({error})", hint: 'DSH may have quit or changed ports. Restart DSH, then check again.' },
          'upstream.http': { title: 'DSH web service', detail: 'Returned HTTP {status}', hint: 'DSH may have quit or changed ports. Restart DSH, then check again.' },
          'lan.ok': { title: 'LAN entry', detail: '{target} · {ms} ms' },
          'lan.missing': { title: 'LAN entry', detail: 'No LAN address found', hint: 'Connect this computer to a local network.' },
          'lan.http': { title: 'LAN entry', detail: '{target} returned HTTP {status}', hint: 'Another program may be using the port. Restart DSH so the plugin can pick a new one.' },
          'lan.fail': { title: 'LAN entry', detail: "Can't reach {target} ({error})", hint: 'Check that the firewall allows this port on your local network, and that the other device is on the same network.' },
          'pairing.ok': { title: 'Pairing', detail: 'Paired devices: {count} · {code}' },
          'pairing.empty': { title: 'Pairing', detail: 'No devices paired yet', hint: 'Scan the QR code from another device, or use the access code.' },
          'tunnel.ok': { title: 'Public tunnel · {name}', detail: 'Running' },
          'tunnel.stopped': { title: 'Public tunnel · {name}', detail: 'Not running', hint: 'Start the tunnel script, then check again.' },
          'public.ok': { title: '{label}', detail: 'HTTP {status} · {ms} ms' },
          'public.http': { title: '{label}', detail: 'Returned HTTP {status} · {ms} ms', hint: "The tunnel is up but didn't reach this service. Check the local port in the tunnel settings." },
          'public.timeout': { title: '{label}', detail: 'Probe timed out ({ms} ms)', hint: 'Try another network. If the LAN works, use it for now.' },
          'public.fail': { title: '{label}', detail: 'Unreachable ({error})', hint: 'Check the tunnel, DNS and certificate. If the LAN works, use it for now.' },
          'public.missing': { title: 'Public entry', detail: 'No public entry set up', hint: 'Only needed for access outside your network. Add one under Advanced & deployment → Public entries.' },
          'awake.inactive': { title: 'Keep this computer awake', detail: 'On, but not keeping the computer awake', hint: 'Turn the switch off and on again. On battery, the system may override it.' },
          'remote.stopped': { title: 'Remote service is off', detail: 'Not running', hint: 'Restore the remote service as described in the panel, then check again.' },
        },
        issues: {
          'disabled': 'Remote control is disabled in the config file.',
          'listen-failed': 'The remote service could not start listening.',
          'no-addresses': 'No usable address was found.',
          'tunnel-stopped': 'The public tunnel is not running.',
          'public-missing': 'Tunnels are configured but no public entry is set.',
          'config-invalid': 'The config file cannot be parsed.',
        },
        issueGeneric: 'The remote service reported a problem.',
        issueAccessCodeReadOnly: 'Access-code sign-in is on, but the config file is read-only and no code is set; it is unavailable for now.',
        issueAccessCodeNoCode: 'Access-code sign-in is on, but the config has no access code; it is unavailable for now.',
        safeModeTitle: 'The remote service is in safe mode',
        safeModeDesc: 'The config file is fixed, but the remote service is still in safe mode: remote access is paused and only local management works. Choose "Restart & recover" to recover.',
        safeModeRecover: 'Restart & recover',
        awakeConfigInvalid: 'The config file has errors, so the keep-awake setting cannot be changed; fix it and reload.',
        lanServiceDownDesc: 'The remote service is not running, so the LAN entry is unavailable; it will work once the service is back.',
        lanOnNoAddrDesc: 'On, but no LAN address was found. Check your network connection.',
        accessM2LanPending: 'A LAN access change is pending; apply it to use access-code sign-in.',
        errUnknown: 'Unknown error',
        errHttp: 'HTTP {status}',
        errValidation: 'The value is invalid.',
        errForbidden: 'The request was blocked.',
        errTooLarge: 'The request is too large.',
        errBadRequest: 'The request was invalid.',
        errUnknownDevice: 'That device no longer exists. Refresh the list.',
        errStateReadonly: "The state file isn't writable.",
        panelUnsaved: 'Switched, but the state file could not be saved; a restart puts it back. Check disk and permissions, then retry.',
        errCoreRestarting: 'The remote service is restarting; try again in a moment.',
        errWriteFailed: 'Could not write the config file.',
        errConfigMissing: 'The config file is missing.',
        errUnsupported: 'The remote service is out of date and cannot change settings from the panel yet; restart DSH or update the plugin to use it.',
      },
    };

    // Parts of the labels the core produces in Chinese (default entry names).
    // Hostnames, interface names and user-defined labels pass through untouched.
    const ZH_LABEL_PARTS = {
      '外网入口': '公网入口',
    };
    const EN_LABEL_PARTS = {
      '外网入口': 'Public entry',
      '公网入口': 'Public entry',
      '局域网': 'LAN',
      '自建服务器': 'Self-hosted server',
    };

    function currentLang() {
      try {
        return /^zh/i.test(document.documentElement.lang || '') ? 'zh' : 'en';
      } catch (err) { return 'en'; }
    }

    function subscribeLang(onChange) {
      try {
        const observer = new MutationObserver(onChange);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
        return function () { observer.disconnect(); };
      } catch (err) { return function () {}; }
    }

    function useLang() {
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(subscribeLang, currentLang, function () { return 'en'; });
      }
      return currentLang();
    }

    function translate(lang, key, params) {
      const table = DICT[lang] || DICT.en;
      let text = table[key];
      if (text === undefined) text = DICT.en[key];
      if (text === undefined) return key;
      if (params) {
        text = text.replace(/\{(\w+)\}/g, function (match, name) {
          return name in params ? String(params[name]) : match;
        });
      }
      return text;
    }

    function entryLabel(raw, address, lang) {
      const label = String(raw || address || '');
      const map = lang === 'zh' ? ZH_LABEL_PARTS : EN_LABEL_PARTS;
      return label.split(' · ').map(function (part) { return map[part] || part; }).join(' · ');
    }

    function fillTemplate(template, params) {
      if (!template) return '';
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return params && name in params ? String(params[name]) : match;
      });
    }

    function pad2(n) { return n < 10 ? '0' + n : String(n); }
    function clockOf(d) { return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
    function dayStart(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
    function daysAgo(d, now) { return Math.round((dayStart(now) - dayStart(d)) / 86400000); }
    function dayPrefix(d, now, lang) {
      const diff = daysAgo(d, now);
      if (diff === 1) return translate(lang, 'yesterday', { time: clockOf(d) });
      if (diff === -1) return translate(lang, 'tomorrow', { time: clockOf(d) });
      if (diff === 0) return clockOf(d);
      const sameYear = d.getFullYear() === now.getFullYear();
      if (lang === 'zh') {
        return (sameYear ? '' : d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + clockOf(d);
      }
      return (sameYear ? '' : d.getFullYear() + '/') + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + clockOf(d);
    }

    function formatExpiry(value, lang) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '';
      const now = new Date();
      const diff = daysAgo(d, now);
      if (diff === -1) return translate(lang, 'tomorrow', { time: clockOf(d) });
      if (diff < -1) {
        const sameYear = d.getFullYear() === now.getFullYear();
        if (lang === 'zh') {
          return (sameYear ? '' : d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + clockOf(d);
        }
        return (sameYear ? '' : d.getFullYear() + '/') + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + clockOf(d);
      }
      return clockOf(d);
    }

    function formatWhen(value, lang) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '';
      return dayPrefix(d, new Date(), lang);
    }

    function formatDate(value, lang) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '';
      const now = new Date();
      const sameYear = d.getFullYear() === now.getFullYear();
      if (lang === 'zh') {
        return (sameYear ? '' : d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日';
      }
      return sameYear
        ? (d.getMonth() + 1) + '/' + d.getDate()
        : d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
    }

    // ---- pure config model / selectors --------------------------------------
    // Everything here is data-in, data-out. The panel keeps the server snapshot
    // and draft state; these helpers only classify them for rendering/testing.

    const RESTART_FIELDS = ['bind', 'lanAccess', 'port', 'enabled', 'upstream', 'tunnelScript', 'tunnelPwsh', 'tunnels'];
    const IMPACT_FIELDS = ['bind', 'lanAccess', 'port', 'enabled'];

    function isPlainObject(v) {
      return !!v && typeof v === 'object' && !Array.isArray(v);
    }

    function uniq(list) {
      const out = [];
      (list || []).forEach(function (item) { if (out.indexOf(item) < 0) out.push(item); });
      return out;
    }

    function numOr(value, fallback) {
      if (value === null || value === undefined || value === '') return fallback;
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    }

    function clonePlain(v) {
      if (Array.isArray(v)) return v.map(clonePlain);
      if (isPlainObject(v)) {
        const out = {};
        Object.keys(v).forEach(function (k) { out[k] = clonePlain(v[k]); });
        return out;
      }
      return v;
    }

    function normalizeConfigView(raw) {
      if (!isPlainObject(raw)) return null;
      let src = null;
      if (isPlainObject(raw.view)) src = raw.view;
      else if (isPlainObject(raw.config) && (raw.config.values || raw.config.state || raw.config.revision)) src = raw.config;
      else if (raw.values || raw.state || raw.revision) src = raw;
      if (!src) return null;
      const values = isPlainObject(src.values) ? clonePlain(src.values) : {};
      const ro = isPlainObject(src.readOnly) ? clonePlain(src.readOnly) : {};
      if (src.upstreamSource !== undefined && ro.upstreamSource === undefined) ro.upstreamSource = src.upstreamSource;
      const unknown = Array.isArray(src.preservedUnknownKeys)
        ? src.preservedUnknownKeys.slice()
        : (Array.isArray(src.unknownKeys) ? src.unknownKeys.slice() : []);
      return {
        values: values,
        ro: ro,
        upstreamSource: src.upstreamSource || ro.upstreamSource || '',
        accessCode: isPlainObject(src.accessCode) ? clonePlain(src.accessCode) : null,
        preservedUnknownKeys: unknown,
        backupPath: src.backupPath || '',
        configPath: src.configPath || '',
        writable: src.writable !== false,
        safeMode: src.safeMode === true,
        revision: src.revision || (src.state === 'missing' ? 'missing' : ''),
        activeRevision: src.activeRevision || '',
        state: src.state || 'in-sync',
        pendingFields: Array.isArray(src.pendingFields) ? src.pendingFields.slice() : [],
        restartFields: Array.isArray(src.restartFields) ? src.restartFields.slice() : [],
        parseError: src.parseError || null,
        warnings: Array.isArray(src.warnings) ? src.warnings : [],
      };
    }

    function viewValue(view, key) {
      if (!view) return undefined;
      if (view.values && Object.prototype.hasOwnProperty.call(view.values, key)) return view.values[key];
      if (view.ro && Object.prototype.hasOwnProperty.call(view.ro, key)) return view.ro[key];
      return undefined;
    }

    function configStateOf(status) {
      return status && isPlainObject(status.configState) ? status.configState : null;
    }

    function lanAccessOf(view) {
      const raw = viewValue(view, 'lanAccess');
      if (raw === 'auto' || raw === 'loopback' || raw === 'custom') return raw;
      const bind = viewValue(view, 'bind');
      if (Array.isArray(bind)) {
        const items = bind.map(function (x) { return String(x).trim(); });
        if (items.length === 1 && items[0] === 'auto') return 'auto';
        if (items.length > 0 && items.every(function (x) { return x === '127.0.0.1' || x === '::1' || x === 'localhost'; })) return 'loopback';
        return 'custom';
      }
      return 'custom';
    }

    function publicBaseUrlsOf(view) {
      const list = viewValue(view, 'publicBaseUrls');
      if (Array.isArray(list)) return list.map(function (u) { return String(u); });
      const single = viewValue(view, 'publicBaseUrl');
      return single ? [String(single)] : [];
    }

    function publicLabelsOf(view) {
      const labels = viewValue(view, 'publicLabels');
      return isPlainObject(labels) ? labels : {};
    }

    function parseErrorParts(err) {
      if (!err) return { line: null, column: null, reason: '' };
      if (typeof err === 'string') {
        const m = err.match(/^line\s+(\d+)\s+column\s+(\d+)\s*:?\s*(.*)$/i);
        if (m) return { line: Number(m[1]), column: Number(m[2]), reason: m[3].trim() };
        return { line: null, column: null, reason: err };
      }
      if (typeof err === 'object') {
        const line = numOr(err.line, null);
        const column = numOr(err.column, null);
        const reason = err.message || err.short || err.reason || '';
        if (line !== null && column !== null) return { line: line, column: column, reason: String(reason) };
        if (reason) return parseErrorParts(String(reason));
      }
      return { line: null, column: null, reason: '' };
    }

    function parseKeyOf(parseError, state) {
      if (!parseError && state !== 'invalid') return '';
      if (typeof parseError === 'string' && parseError) return parseError;
      if (parseError) {
        try { return JSON.stringify(parseError); } catch (err) { return 'invalid'; }
      }
      return 'invalid';
    }

    // 6 digits via rejection sampling (bytes 250..255 would bias modulo 10).
    function randomAccessCode() {
      let out = '';
      try {
        const c = typeof crypto !== 'undefined' && crypto && crypto.getRandomValues ? crypto : null;
        if (!c) throw new Error('no crypto');
        const buf = new Uint8Array(1);
        let guard = 0;
        while (out.length < 6 && guard < 1000) {
          guard += 1;
          c.getRandomValues(buf);
          if (buf[0] >= 250) continue;
          out += String(buf[0] % 10);
        }
        if (out.length === 6) return out;
      } catch (err) { /* fall through */ }
      for (let i = 0; i < 6; i += 1) out += String(Math.floor(Math.random() * 10));
      return out.slice(0, 6);
    }

    // publicLabels is keyed by hostname in the core (no scheme/port).
    function originKey(url) {
      try { return String(new URL(url).hostname || '').toLowerCase(); } catch (err) { return ''; }
    }

    function isHttpOrigin(url) {
      try {
        const u = new URL(url);
        return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
      } catch (err) { return false; }
    }

    function entriesDiffer(a, b) {
      const left = Array.isArray(a) ? a : [];
      const right = Array.isArray(b) ? b : [];
      if (left.length !== right.length) return true;
      for (let i = 0; i < left.length; i += 1) {
        const l = left[i] || {};
        const r = right[i] || {};
        if (String(l.url || '').trim() !== String(r.url || '').trim()) return true;
        if (String(l.label || '').trim() !== String(r.label || '').trim()) return true;
      }
      return false;
    }

    function labelsFromEntries(entries) {
      const out = {};
      (entries || []).forEach(function (entry) {
        const url = String(entry.url || '').trim();
        const label = String(entry.label || '').trim();
        const key = originKey(url) || url.toLowerCase();
        if (key && label) out[key] = label;
      });
      return out;
    }

    function savedLabelsMap(view) {
      const labels = publicLabelsOf(view);
      const out = {};
      publicBaseUrlsOf(view).forEach(function (url) {
        const raw = String(url).trim();
        const key = originKey(raw);
        const label = labels[key] || labels[raw.toLowerCase()] || '';
        if (key && String(label).trim()) out[key] = String(label).trim();
      });
      return out;
    }

    function mapsEqual(a, b) {
      const ak = Object.keys(a).sort();
      const bk = Object.keys(b).sort();
      if (ak.length !== bk.length) return false;
      for (let i = 0; i < ak.length; i += 1) {
        if (ak[i] !== bk[i] || a[ak[i]] !== b[bk[i]]) return false;
      }
      return true;
    }

    function draftFromConfig(view) {
      const labels = publicLabelsOf(view);
      const urls = publicBaseUrlsOf(view);
      function str(key) {
        const v = viewValue(view, key);
        return v === null || v === undefined ? '' : String(v);
      }
      return {
        port: str('port'),
        publicEntries: urls.map(function (u) {
          const raw = String(u).trim();
          const key = originKey(raw);
          return { url: raw, label: String(labels[key] || labels[raw.toLowerCase()] || '') };
        }),
        pairTtlMinutes: str('pairTtlMinutes'),
        deviceMaxAgeDays: str('deviceMaxAgeDays'),
      };
    }

    function draftIsDirty(draft, view) {
      if (!draft || !view) return false;
      const saved = draftFromConfig(view);
      if (String(draft.port || '').trim() !== saved.port.trim()) return true;
      if (String(draft.pairTtlMinutes || '').trim() !== saved.pairTtlMinutes.trim()) return true;
      if (String(draft.deviceMaxAgeDays || '').trim() !== saved.deviceMaxAgeDays.trim()) return true;
      return entriesDiffer(draft.publicEntries, saved.publicEntries);
    }

    function draftFieldsChanged(draft, view) {
      const changed = [];
      if (!draft || !view) return changed;
      const saved = draftFromConfig(view);
      if (String(draft.port || '').trim() !== saved.port.trim()) changed.push('port');
      if (String(draft.pairTtlMinutes || '').trim() !== saved.pairTtlMinutes.trim()) changed.push('pairTtlMinutes');
      if (String(draft.deviceMaxAgeDays || '').trim() !== saved.deviceMaxAgeDays.trim()) changed.push('deviceMaxAgeDays');
      const draftEntries = draft.publicEntries || [];
      const draftUrls = draftEntries.map(function (e) { return String(e.url || '').trim(); });
      const savedUrls = saved.publicEntries.map(function (e) { return String(e.url || '').trim(); });
      if (draftUrls.length !== savedUrls.length || draftUrls.some(function (u, i) { return u !== savedUrls[i]; })) {
        changed.push('publicBaseUrls');
      }
      const draftLabels = labelsFromEntries(draftEntries);
      if (!mapsEqual(draftLabels, savedLabelsMap(view))) changed.push('publicLabels');
      return changed;
    }

    function draftChanges(draft, view) {
      const changes = {};
      if (!draft || !view) return changes;
      const changed = draftFieldsChanged(draft, view);
      if (changed.indexOf('port') >= 0) changes.port = Number(String(draft.port || '').trim());
      if (changed.indexOf('pairTtlMinutes') >= 0) changes.pairTtlMinutes = Number(String(draft.pairTtlMinutes || '').trim());
      if (changed.indexOf('deviceMaxAgeDays') >= 0) changes.deviceMaxAgeDays = Number(String(draft.deviceMaxAgeDays || '').trim());
      if (changed.indexOf('publicBaseUrls') >= 0 || changed.indexOf('publicLabels') >= 0) {
        changes.publicBaseUrls = (draft.publicEntries || []).map(function (e) { return String(e.url || '').trim(); });
        changes.publicLabels = labelsFromEntries(draft.publicEntries);
      }
      return changes;
    }

    function advFieldId(fieldKey) {
      if (fieldKey === 'port') return 'rc-adv-port';
      if (fieldKey === 'pairTtlMinutes') return 'rc-adv-ttl';
      if (fieldKey === 'deviceMaxAgeDays') return 'rc-adv-age';
      if (/^url-\d+$/.test(fieldKey)) return 'rc-adv-url-' + fieldKey.slice(4);
      if (/^label-\d+$/.test(fieldKey)) return 'rc-adv-label-' + fieldKey.slice(6);
      return 'rc-adv-' + fieldKey;
    }

    function validateAdvancedDraft(draft, view) {
      const errors = {};
      const order = [];
      function present(key) {
        return !view || viewValue(view, key) !== undefined;
      }
      function intInRange(raw, min, max) {
        const s = String(raw === null || raw === undefined ? '' : raw).trim();
        if (!/^\d+$/.test(s)) return false;
        const n = Number(s);
        return n >= min && n <= max;
      }
      order.push('port');
      if (present('port') && !intInRange(draft.port, 1, 65535)) errors.port = { key: 'advFieldPort' };
      order.push('pairTtlMinutes');
      if (present('pairTtlMinutes') && !intInRange(draft.pairTtlMinutes, 1, 10080)) errors.pairTtlMinutes = { key: 'advFieldTtl' };
      order.push('deviceMaxAgeDays');
      if (present('deviceMaxAgeDays') && !intInRange(draft.deviceMaxAgeDays, 1, 3650)) errors.deviceMaxAgeDays = { key: 'advFieldAge' };
      const checkEntries = present('publicBaseUrls') || present('publicLabels');
      (checkEntries ? (draft.publicEntries || []) : []).forEach(function (entry, i) {
        const urlKey = 'url-' + i;
        const labelKey = 'label-' + i;
        order.push(urlKey);
        const url = String(entry && entry.url ? entry.url : '').trim();
        if (!url) errors[urlKey] = { key: 'advFieldUrlRequired' };
        else if (!isHttpOrigin(url)) errors[urlKey] = { key: 'advFieldUrl' };
        order.push(labelKey);
        if (String(entry && entry.label ? entry.label : '').trim().length > 64) {
          errors[labelKey] = { key: 'advFieldLabel' };
        }
      });
      let first = null;
      order.forEach(function (k) { if (!first && errors[k]) first = k; });
      return { errors: errors, first: first };
    }

    function estimateExpiredDevices(devices, days, nowMs) {
      const cutoff = nowMs - Number(days) * 86400000;
      let estimable = false;
      let count = 0;
      (devices || []).forEach(function (d) {
        const seen = Date.parse(d.lastSeenAt || d.last_seen_at || '');
        const created = Date.parse(d.createdAt || d.created_at || '');
        const last = Math.max(Number.isNaN(seen) ? 0 : seen, Number.isNaN(created) ? 0 : created);
        if (last > 0) {
          estimable = true;
          if (last < cutoff) count += 1;
        }
      });
      return estimable ? count : null;
    }

    function errorConfirmFields(err) {
      if (!err) return [];
      if (Array.isArray(err.fields) && err.fields.length) return err.fields.slice();
      if (err.details && Array.isArray(err.details.fields) && err.details.fields.length) return err.details.fields.slice();
      return [];
    }

    // Server-required confirm keys for the request (sent back as confirm[]).
    function requiredConfirmFields(scope, changes, model) {
      const out = [];
      const add = function (f) { if (out.indexOf(f) < 0) out.push(f); };
      const pf = model ? (model.pendingFields || []) : [];
      const ch = isPlainObject(changes) ? changes : {};
      if (scope === 'apply' || scope === 'recover' || scope === 'code') {
        if (pf.indexOf('bind') >= 0) add('bind');
        if (pf.indexOf('lanAccess') >= 0) add('lanAccess');
        if (pf.indexOf('port') >= 0) add('port');
        if (pf.indexOf('enabled') >= 0) add('enabled');
        if (model.allowPublicImpact && pf.indexOf('allowPublicAccessCode') >= 0) add('allowPublicAccessCode');
        if (pf.indexOf('accessCodeEnabled') >= 0 && model.accessEnabledApplied && !model.accessDiskEnabled) add('accessCodeEnabled');
        if (model.deviceAgeDecreased && pf.indexOf('deviceMaxAgeDays') >= 0) add('deviceMaxAgeDays');
      }
      if (scope === 'lan' && ch.lanAccess !== undefined) add('lanAccess');
      if (scope === 'access' && ch.accessCodeEnabled === false) add('accessCodeEnabled');
      if (scope === 'advanced' || scope === 'rebuild') {
        if (ch.port !== undefined) add('port');
        if (ch.lanAccess !== undefined) add('lanAccess');
        if (ch.deviceMaxAgeDays !== undefined) {
          const appliedAge = model ? model.appliedDeviceMaxAge : null;
          if (appliedAge === null || Number(ch.deviceMaxAgeDays) < appliedAge) add('deviceMaxAgeDays');
        }
      }
      return out;
    }

    // Pending fields that are applied along with this write but not part of
    // confirm[]: shown in the dialog so the user sees everything that changes.
    function pendingDisplayExtras(fields, model) {
      const extras = [];
      const has = function (f) { return fields.indexOf(f) >= 0; };
      const covered = function (raw) {
        if (raw === 'bind' || raw === 'lanAccess') return has('bind') || has('lanAccess');
        if (raw === 'publicBaseUrls' || raw === 'publicLabels') return has('publicBaseUrls');
        return has(raw);
      };
      const pf = model && model.pending ? (model.pendingFields || []) : [];
      pf.forEach(function (f) {
        if (f === 'keepAwake' || covered(f)) return;
        let display = f;
        if (f === 'publicLabels') display = 'publicBaseUrls';
        else if (f === 'tunnelScript' || f === 'tunnelPwsh' || f === 'tunnels') display = 'tunnels';
        if (extras.indexOf(display) < 0) extras.push(display);
      });
      return extras;
    }

    function buildConfirmPlan(scope, changes, err, model) {
      const fromErr = errorConfirmFields(err);
      const fields = fromErr.length ? fromErr : requiredConfirmFields(scope, changes, model);
      return { fields: fields, pending: pendingDisplayExtras(fields, model) };
    }

    function confirmFieldItems(fields, status, view, changes, applied) {
      const out = [];
      const ch = isPlainObject(changes) ? changes : {};
      const snap = isPlainObject(applied) ? applied : {};
      const fromPort = numOr(status && status.requestedPort, numOr(status && status.effectivePort, numOr(snap.port, viewValue(view, 'port'))));
      const toPort = ch.port !== undefined ? ch.port : viewValue(view, 'port');
      const ageKnown = status && status.deviceMaxAgeDays !== undefined && status.deviceMaxAgeDays !== null;
      const fromAge = ageKnown ? numOr(status.deviceMaxAgeDays, null)
        : (snap.deviceMaxAgeDays !== undefined ? numOr(snap.deviceMaxAgeDays, null) : numOr(viewValue(view, 'deviceMaxAgeDays'), null));
      const toAge = ch.deviceMaxAgeDays !== undefined ? ch.deviceMaxAgeDays : viewValue(view, 'deviceMaxAgeDays');
      const fromTtl = snap.pairTtlMinutes !== undefined ? numOr(snap.pairTtlMinutes, null) : null;
      const toTtl = ch.pairTtlMinutes !== undefined ? ch.pairTtlMinutes : viewValue(view, 'pairTtlMinutes');
      (fields || []).forEach(function (field) {
        if (field === 'port') {
          out.push({ field: field, key: 'cPort', params: { from: fromPort, to: toPort } });
        } else if (field === 'lanAccess' || field === 'bind') {
          let target;
          if (ch.lanAccess !== undefined) target = ch.lanAccess;
          else if (ch.bind !== undefined) target = undefined;
          else target = lanAccessOf(view);
          if (target === 'auto') out.push({ field: field, key: 'cLanOn', params: {} });
          else if (target === 'loopback') out.push({ field: field, key: 'cLanOff', params: {} });
          else out.push({ field: field, key: 'cLanChange', params: {} });
        } else if (field === 'accessCodeEnabled') {
          const target = ch.accessCodeEnabled !== undefined ? ch.accessCodeEnabled : viewValue(view, 'accessCodeEnabled');
          out.push({ field: field, key: target === false ? 'cAccessOff' : 'cAccessOn', params: {} });
        } else if (field === 'allowPublicAccessCode') {
          const target = ch.allowPublicAccessCode !== undefined ? ch.allowPublicAccessCode : viewValue(view, 'allowPublicAccessCode');
          out.push({ field: field, key: target === false ? 'cAllowPublicOff' : 'cPublicCode', params: {} });
        } else if (field === 'deviceMaxAgeDays') {
          const differs = fromAge !== null && toAge !== null && String(fromAge) !== String(toAge);
          out.push({ field: field, key: differs ? 'cDeviceAge' : 'cDeviceAgeTo', params: { from: fromAge, to: toAge } });
        } else if (field === 'enabled') {
          const target = ch.enabled !== undefined ? ch.enabled : viewValue(view, 'enabled');
          out.push({ field: field, key: target === false ? 'cEnabledOff' : 'cEnabledOn', params: {} });
        } else if (field === 'pairTtlMinutes') {
          const differs = fromTtl !== null && toTtl !== null && String(fromTtl) !== String(toTtl);
          out.push({ field: field, key: differs ? 'cPairTtl' : 'cPairTtlTo', params: { from: fromTtl, to: toTtl } });
        } else if (field === 'publicBaseUrls' || field === 'publicLabels') {
          const count = Array.isArray(ch.publicBaseUrls) ? ch.publicBaseUrls.length : publicBaseUrlsOf(view).length;
          out.push({ field: field, key: 'cPublicEntries', params: { count: count } });
        } else if (field === 'accessCode') {
          out.push({ field: field, key: 'cCode', params: {} });
        } else if (field === 'upstream') {
          out.push({ field: field, key: 'cUpstream', params: {} });
        } else if (field === 'tunnels' || field === 'tunnelScript' || field === 'tunnelPwsh') {
          out.push({ field: field, key: 'cTunnels', params: {} });
        } else if (field === 'logLevel') {
          out.push({ field: field, key: 'cLogLevel', params: {} });
        } else {
          out.push({ field: field, key: 'cGeneric', params: {} });
        }
      });
      return out;
    }

    function derivePanelModel(status, config, lang, ui) {
      ui = ui || {};
      const cs = configStateOf(status);
      const hasConfig = !!config;
      const editable = !!(hasConfig && cs);
      const recovery = !!ui.recovery;
      const addresses = Array.isArray(status && status.addresses) ? status.addresses : [];
      const devices = Array.isArray(status && status.devices) ? status.devices : [];
      const running = !!(status && status.running) && !recovery;
      const enabled = !(status && status.enabled === false);
      const issues = Array.isArray(status && status.issues) ? status.issues : [];
      const csFields = cs && Array.isArray(cs.pendingFields) ? cs.pendingFields : null;
      const viewFields = config && Array.isArray(config.pendingFields) ? config.pendingFields : [];
      const pendingFields = editable ? (csFields || viewFields) : [];
      const state = (cs && cs.state) || (config && config.state) || 'in-sync';
      const missing = state === 'missing';
      const parseError = (cs && cs.parseError) || (config && config.parseError) || null;
      const invalid = state === 'invalid' || !!parseError;
      const safeMode = !!(cs && cs.safeMode === true) || !!(config && config.safeMode === true);
      const readOnly = editable && !invalid && !safeMode && ((config && config.writable === false) || (cs && cs.writable === false));
      const pending = editable && !invalid && !safeMode && !recovery && (state === 'external-change' || state === 'missing' || pendingFields.length > 0);
      const lanAccess = config ? lanAccessOf(config) : 'custom';
      const lanDiskOn = lanAccess === 'auto';
      const lanCustom = lanAccess === 'custom';
      const lanPending = editable && pending && pendingFields.some(function (f) { return f === 'bind' || f === 'lanAccess'; });
      const isLocalAddress = function (a) { return !!a && !!a.address && (a.kind === 'lan' || a.kind === 'tailscale'); };
      const hasLanAddress = addresses.some(isLocalAddress);
      let lanAppliedOn;
      if (!editable) {
        lanAppliedOn = hasLanAddress;
      } else if (status && (status.lanAccess === 'auto' || status.lanAccess === 'loopback' || status.lanAccess === 'custom')) {
        lanAppliedOn = status.lanAccess === 'auto' || (status.lanAccess === 'custom' && (hasLanAddress || !!viewValue(config, 'lanReachable')));
      } else if (lanCustom) {
        lanAppliedOn = hasLanAddress || !!viewValue(config, 'lanReachable');
      } else if (!lanPending) {
        lanAppliedOn = lanDiskOn;
      } else {
        lanAppliedOn = hasLanAddress ? true : !lanDiskOn;
      }
      const bindRawForReach = config ? viewValue(config, 'bind') : null;
      const bindReachable = Array.isArray(bindRawForReach) && bindRawForReach.some(function (x) {
        const s = String(x).trim();
        return s === 'auto' || s === '0.0.0.0' || s === '::' || (!!s && s !== '127.0.0.1' && s !== '::1' && s !== 'localhost');
      });
      const lanReachable = hasLanAddress || !!viewValue(config, 'lanReachable') || bindReachable;
      const accessEnabledApplied = !!(status && status.accessCodeEnabled);
      const accessCodeApplied = status && typeof status.accessCode === 'string' ? status.accessCode : '';
      const accessPublic = status && status.accessCodePublic !== undefined
        ? !!status.accessCodePublic
        : !!(status && status.allowPublicAccessCode);
      const accessUsable = status && status.accessCodeUsable !== undefined
        ? !!status.accessCodeUsable
        : !!(running && addresses.some(function (a) { return a && (a.kind !== 'public' || accessPublic); }));
      const accessDiskEnabled = editable ? !!viewValue(config, 'accessCodeEnabled') : accessEnabledApplied;
      const accessPending = editable && pending && pendingFields.indexOf('accessCodeEnabled') >= 0;
      const codePendingRaw = editable && pending && pendingFields.indexOf('accessCode') >= 0;
      const codePending = codePendingRaw && accessEnabledApplied && accessDiskEnabled && !accessPending && accessCodeApplied !== '';
      const advPending = editable && pending && pendingFields.some(function (f) {
        return ['bind', 'lanAccess', 'accessCodeEnabled', 'accessCode', 'keepAwake'].indexOf(f) < 0;
      });
      let restartFields = [];
      if (editable && pending) {
        if (cs && Array.isArray(cs.restartFields)) restartFields = restartFields.concat(cs.restartFields);
        if (config && Array.isArray(config.restartFields)) restartFields = restartFields.concat(config.restartFields);
        restartFields = restartFields.concat(pendingFields.filter(function (f) { return RESTART_FIELDS.indexOf(f) >= 0; }));
        restartFields = uniq(restartFields).filter(function (f) {
          if (f === 'lanAccess') return pendingFields.indexOf('lanAccess') >= 0 || pendingFields.indexOf('bind') >= 0;
          return pendingFields.indexOf(f) >= 0;
        });
      }
      const hasRestartPending = restartFields.length > 0;
      const applied = isPlainObject(ui.applied) ? ui.applied : {};
      const statusAge = status && status.deviceMaxAgeDays !== undefined && status.deviceMaxAgeDays !== null
        ? numOr(status.deviceMaxAgeDays, null)
        : null;
      const appliedDeviceMaxAge = statusAge !== null
        ? statusAge
        : (applied.deviceMaxAgeDays !== undefined && applied.deviceMaxAgeDays !== null ? numOr(applied.deviceMaxAgeDays, null) : null);
      let appliedAllowPublic = null;
      if (status && typeof status.allowPublicAccessCode === 'boolean') appliedAllowPublic = status.allowPublicAccessCode;
      else if (applied.allowPublicAccessCode !== undefined && applied.allowPublicAccessCode !== null) appliedAllowPublic = !!applied.allowPublicAccessCode;
      else if (status && typeof status.accessCodePublic === 'boolean') appliedAllowPublic = !!status.accessCodePublic;
      const diskDeviceAge = numOr(viewValue(config, 'deviceMaxAgeDays'), null);
      const deviceAgeDecreased = editable && pendingFields.indexOf('deviceMaxAgeDays') >= 0
        && (appliedDeviceMaxAge === null ? true : (diskDeviceAge !== null && diskDeviceAge < appliedDeviceMaxAge));
      const diskAllowPublic = !!viewValue(config, 'allowPublicAccessCode');
      const allowPublicImpact = editable && pendingFields.indexOf('allowPublicAccessCode') >= 0
        && diskAllowPublic && appliedAllowPublic !== true;
      let hasImpactPending = false;
      if (pending) {
        if (pendingFields.some(function (f) { return IMPACT_FIELDS.indexOf(f) >= 0; })) hasImpactPending = true;
        if (pendingFields.indexOf('accessCodeEnabled') >= 0 && !accessDiskEnabled) hasImpactPending = true;
        if (allowPublicImpact) hasImpactPending = true;
        if (deviceAgeDecreased) hasImpactPending = true;
      }
      const pendingKind = missing ? 'missing' : (hasRestartPending ? 'restart' : (hasImpactPending ? 'impact' : 'live'));
      const conflict = !!ui.conflict;
      const busy = ui.busy || '';
      const blocked = pending && !missing && (hasRestartPending || hasImpactPending);
      const canApply = editable && pending && !invalid && !readOnly && !conflict && !missing && !recovery;
      const canRebuild = editable && missing && !invalid && !readOnly && !safeMode && !conflict && !recovery;
      const canWrite = editable && !invalid && !readOnly && !safeMode && !conflict && !recovery && !blocked;
      const safeWritable = !((config && config.writable === false) || (cs && cs.writable === false));
      const canSafeRecover = editable && safeMode && !invalid && !missing && !conflict && !recovery && safeWritable;
      const effectivePort = numOr(status && status.effectivePort, numOr(status && status.port, numOr(viewValue(config, 'port'), 0)));
      const requestedPort = numOr(status && status.requestedPort, numOr(viewValue(config, 'port'), effectivePort));
      const portFallback = status && status.portFallback !== undefined
        ? !!status.portFallback
        : !!(requestedPort && effectivePort && requestedPort !== effectivePort);
      const deviceMaxAgeApplied = appliedDeviceMaxAge;
      const tunnels = Array.isArray(status && status.tunnels) ? status.tunnels : [];
      const configuredTunnels = tunnels.filter(function (t) {
        return t && t.configured !== false && (t.configured === true || t.script || t.name);
      });
      const legacyTunnel = status && status.tunnel && status.tunnel.configured && !status.tunnel.active;
      const tunnelStopped = running && (configuredTunnels.some(function (t) { return !t.active; }) || !!legacyTunnel);
      const runNotices = issues.filter(function (i) { return i && i.code !== 'tunnel-stopped'; });
      let runningReasonKey = 'runningReasonGeneric';
      if (!enabled) runningReasonKey = 'runningReasonDisabled';
      else if (safeMode && !invalid) runningReasonKey = 'runningReasonSafeMode';
      else if (issues.some(function (i) { return i && i.code === 'config-invalid'; })) runningReasonKey = 'runningReasonConfigInvalid';
      else if (issues.some(function (i) { return i && i.code === 'listen-failed'; })) runningReasonKey = 'runningReasonListenFailed';
      else if (issues.some(function (i) { return i && i.code === 'no-addresses'; })) runningReasonKey = 'runningReasonNoAddresses';

      let lanDescKey = null;
      if (editable) {
        if (invalid) lanDescKey = 'configInvalid';
        else if (safeMode) lanDescKey = 'configSafeMode';
        else if (readOnly) lanDescKey = 'configReadonly';
        else if (lanCustom) lanDescKey = 'lanCustomDesc';
        else if (!running) lanDescKey = 'lanServiceDownDesc';
        else if (lanPending) lanDescKey = lanDiskOn ? 'lanPendingOnDesc' : 'lanPendingOffDesc';
        else if (lanDiskOn && !hasLanAddress) lanDescKey = 'lanOnNoAddrDesc';
        else lanDescKey = 'lanDesc';
      }
      let accessDescKey = null;
      if (editable) {
        if (invalid) accessDescKey = 'configInvalid';
        else if (safeMode) accessDescKey = 'configSafeMode';
        else if (readOnly) accessDescKey = 'configReadonly';
        else if (!running) accessDescKey = 'accessUnavailRunning';
        else if (accessPending) {
          accessDescKey = accessDiskEnabled
            ? 'pendingAccessOpen'
            : ((accessEnabledApplied && accessUsable) ? 'pendingAccessCloseCode' : 'pendingAccessClose');
        } else if (accessEnabledApplied && !accessUsable) accessDescKey = 'accessM2RowDesc';
        else if (accessEnabledApplied) accessDescKey = (accessPublic && !lanAppliedOn) ? 'accessPublicOnlyDesc' : 'accessDesc';
        else accessDescKey = 'accessDesc';
      }
      const showM2 = editable && running && accessEnabledApplied && !accessUsable;
      const showCodeArea = running && accessEnabledApplied && accessUsable;
      const showPublicWarn = running && accessEnabledApplied && accessUsable && accessPublic;
      const pendingDescKey = pendingKind === 'restart'
        ? 'pendingDescRestart'
        : (pendingKind === 'impact' ? 'pendingDescImpactLive' : 'pendingDescLive');
      const lanAddr = addresses.filter(function (x) { return x && x.kind === 'lan' && x.address; })[0]
        || addresses.filter(isLocalAddress)[0] || null;
      return {
        editable: editable,
        legacy: !editable,
        missing: missing,
        safeMode: safeMode,
        recoveryMode: recovery,
        running: running,
        enabled: enabled,
        issues: issues,
        runNotices: runNotices,
        addresses: addresses,
        devices: devices,
        lanAccess: lanAccess,
        lanDiskOn: lanDiskOn,
        lanCustom: lanCustom,
        lanAppliedOn: lanAppliedOn,
        lanReachable: lanReachable,
        lanPending: lanPending,
        lanDescKey: lanDescKey,
        showAddressLine: editable && running && lanAppliedOn,
        lanAddress: lanAddr ? lanAddr.address : '',
        lanAddressKind: lanAddr ? (lanAddr.kind || '') : '',
        accessEnabledApplied: accessEnabledApplied,
        accessDiskEnabled: accessDiskEnabled,
        accessCodeApplied: accessCodeApplied,
        accessPublic: accessPublic,
        accessUsable: accessUsable,
        accessPending: accessPending,
        codePending: codePending,
        accessDescKey: accessDescKey,
        showM2: showM2,
        showCodeArea: showCodeArea,
        showPublicWarn: showPublicWarn,
        accessUnavailRunning: editable && !running,
        pending: pending,
        pendingFields: pendingFields,
        restartFields: restartFields,
        hasRestartPending: hasRestartPending,
        hasImpactPending: hasImpactPending,
        pendingKind: pendingKind,
        pendingDescKey: pendingDescKey,
        appliedDeviceMaxAge: appliedDeviceMaxAge,
        appliedAllowPublic: appliedAllowPublic,
        deviceAgeDecreased: deviceAgeDecreased,
        allowPublicImpact: allowPublicImpact,
        advPending: advPending,
        blocked: blocked,
        canApply: canApply,
        canRebuild: canRebuild,
        canSafeRecover: canSafeRecover,
        canWrite: canWrite,
        conflict: conflict,
        invalid: invalid,
        readOnly: readOnly,
        parseError: parseError,
        state: state,
        busy: busy,
        effectivePort: effectivePort,
        requestedPort: requestedPort,
        portFallback: portFallback,
        deviceMaxAgeApplied: deviceMaxAgeApplied,
        tunnelStopped: tunnelStopped,
        runningReasonKey: runningReasonKey,
        lang: lang || 'en',
      };
    }

    // ---- single HTTP layer --------------------------------------------------
    // Every panel request goes through here: no-store, CSRF header, JSON
    // content type on writes, normalized errors, and 404/405/501 -> unsupported.

    function normalizeApiError(status, data) {
      const root = isPlainObject(data) ? data : {};
      const eo = isPlainObject(root.error) ? root.error : {};
      const code = eo.code || root.code || (typeof root.error === 'string' ? root.error : '') || ('http-' + status);
      let message = eo.message || root.message || (typeof root.error === 'string' ? root.error : '') || root.detail || ('HTTP ' + status);
      if (typeof message !== 'string') message = String(message);
      const details = isPlainObject(eo.details) ? eo.details : (isPlainObject(root.details) ? root.details : {});
      const fields = Array.isArray(eo.fields)
        ? eo.fields
        : (Array.isArray(details.fields) ? details.fields : (Array.isArray(root.fields) ? root.fields : []));
      let view = null;
      const viewRaw = eo.view || eo.config || root.view || root.config || details.view || details.config || null;
      try { view = normalizeConfigView(viewRaw); } catch (e) { view = null; }
      if (!view && details.revision && (details.values || details.state)) {
        try { view = normalizeConfigView(details); } catch (e) { view = null; }
      }
      const err = new Error(message);
      err.status = status;
      err.code = code;
      err.details = details;
      err.field = eo.field || root.field || details.field || '';
      err.fields = fields;
      err.view = view;
      err.data = data;
      return err;
    }

    function apiRequest(method, path, body, options) {
      const init = {
        method: method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'x-dsh-remote-control': '1' },
      };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      if (options && options.signal) init.signal = options.signal;
      return window.fetch(NS + path, init).then(function (res) {
        return Promise.resolve().then(function () { return res.json(); }).catch(function () { return null; }).then(function (data) {
          if (res.ok) return data;
          throw normalizeApiError(res.status, data);
        });
      });
    }

    const configApi = {
      request: apiRequest,
      getStatus: function () { return apiRequest('GET', '/status'); },
      refreshQr: function () { return apiRequest('POST', '/refresh', {}); },
      revokeDevice: function (id) { return apiRequest('POST', '/revoke', { id: id }); },
      setDevicePanel: function (id, panelAccess) { return apiRequest('POST', '/device-panel', { id: id, panelAccess: !!panelAccess }); },
      whoami: function (signal) { return apiRequest('GET', '/whoami', undefined, { signal: signal }); },
      setKeepAwake: function (enabled) { return apiRequest('POST', '/keep-awake', { enabled: !!enabled }); },
      doctor: function (signal) { return apiRequest('GET', '/doctor', undefined, { signal: signal }); },
      getConfig: function () {
        return apiRequest('GET', '/config').then(function (data) {
          const view = normalizeConfigView(data);
          if (!view) return { unsupported: true, view: null };
          return { unsupported: false, view: view };
        }, function (err) {
          if (err && (err.status === 404 || err.status === 405 || err.status === 501 || err.code === 'unsupported-config-api')) {
            return { unsupported: true, view: null };
          }
          throw err;
        });
      },
      saveConfig: function (baseRevision, changes, confirm) {
        const body = { baseRevision: baseRevision, changes: changes };
        if (Array.isArray(confirm) && confirm.length) body.confirm = confirm;
        return apiRequest('POST', '/config', body);
      },
      applyConfig: function (baseRevision, confirm) {
        const body = { baseRevision: baseRevision };
        if (Array.isArray(confirm) && confirm.length) body.confirm = confirm;
        return apiRequest('POST', '/config/apply', body);
      },
      setAccessCode: function (baseRevision, code, confirm) {
        const body = { baseRevision: baseRevision, action: 'set', value: code };
        if (Array.isArray(confirm) && confirm.length) body.confirm = confirm;
        return apiRequest('POST', '/access-code', body);
      },
      regenerateCode: function (baseRevision) {
        return apiRequest('POST', '/access-code', { baseRevision: baseRevision, action: 'regenerate' });
      },
    };

    function humanErrorFor(err, tr) {
      const code = err && err.code;
      const map = {
        'config-readonly': 'configReadonly',
        'config-invalid': 'configInvalid',
        'config-missing': 'errConfigMissing',
        'config-conflict': 'configConflictRetry',
        'validation-failed': 'errValidation',
        'access-code-invalid': 'codeInvalidLen',
        'core-restarting': 'errCoreRestarting',
        'write-failed': 'errWriteFailed',
        'payload-too-large': 'errTooLarge',
        'bad-request': 'errBadRequest',
        'forbidden-origin': 'errForbidden',
        'forbidden-host': 'errForbidden',
        'missing-csrf-header': 'errForbidden',
        'unsupported-media-type': 'errBadRequest',
        'unknown-device': 'errUnknownDevice',
        'state-readonly': 'errStateReadonly',
        'restart-failed': 'errWriteFailed',
        'rollback-failed': 'errWriteFailed',
        'recovery-failed': 'recoverDefault',
        'unsupported-config-api': 'errUnsupported',
      };
      if (code && map[code]) return tr(map[code]);
      if (err && err.message) {
        const msg = String(err.message);
        if (currentLang() === 'zh' || !/[\u3400-\u9fff]/.test(msg)) return msg;
      }
      if (err && err.status) return tr('errHttp', { status: err.status });
      return tr('errUnknown');
    }

    function reasonTextFor(err, tr) {
      const reason = err && err.details ? err.details.reason : '';
      if (reason === 'timeout') return tr('reasonTimeout');
      if (reason === 'exit') return tr('reasonExit');
      if (reason === 'spawn') return tr('reasonSpawn');
      if (reason === 'cache-unverified') return tr('reasonCacheUnverified');
      if (reason === 'unreachable') return tr('reasonUnreachable');
      if (reason === 'invalid') return tr('recoverInvalid');
      if (reason) return String(reason);
      return humanErrorFor(err, tr);
    }

    // Layout only: every control comes from the host primitives with token
    // fallbacks; only the QR white plate and the two centred values remain.
    const PANEL_CSS = `
.rc { display: flex; flex-direction: column; gap: 16px; width: 100%; min-width: 0; color: var(--dsw-alias-label-primary); container-type: inline-size; font-family: inherit; }
.rc, .rc * { box-sizing: border-box; }
.rc button, .rc [role="switch"] { transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease; }
.rc-head { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
[data-plugin-detail] [data-plugin-config] .rc-head[data-rc-settings-only='1'] { display: none; }
.rc-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rc-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.rc-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.rc-dot-fallback { flex: none; display: inline-block; position: relative; width: 10px; height: 10px; }
.rc-dot-fallback::after { content: ''; position: absolute; inset: 20%; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.rc-dot-fallback[data-state='done']::after { background: var(--dsw-alias-state-success-primary); }
.rc-dot-fallback[data-state='warning']::after { background: var(--dsw-alias-state-warn-primary, #c98a00); }
.rc-dot-fallback[data-state='error']::after { background: var(--dsw-alias-state-error-primary); }
.rc-dot-fallback[data-state='ongoing']::after { background: transparent; border: 1.5px solid var(--dsw-alias-state-business-primary); box-sizing: border-box; }
.rc-dot-slot { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 20px; }
.rc-sub { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-card { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding: 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); }
.rc-card-head { display: flex; align-items: center; gap: 12px; min-width: 0; min-height: 36px; flex-wrap: wrap; }
.rc-card-title { margin: 0; font-size: 14px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.rc-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.rc-card-actions { display: flex; align-items: center; gap: 12px; margin-left: auto; }
.rc-count { display: inline-flex; align-items: center; margin-left: auto; }
/* Fallback capsules mirror the host Tag geometry, used only without the host. */
.rc-tag-fallback { display: inline-flex; align-items: center; border-radius: 999px; padding: 1px 8px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; }
.rc-tag-fallback[data-tone='outline'] { border: 0.5px solid var(--dsw-alias-border-l4); color: var(--dsw-alias-label-secondary); }
.rc-tag-fallback[data-tone='neutral'] { background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
.rc-tag-fallback[data-tone='success'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color: var(--dsw-alias-state-success-primary); }
.rc-tag-fallback[data-tone='warning'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 16%, transparent); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 55%, var(--dsw-alias-label-primary)); }
.rc-tag-fallback[data-tone='danger'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
.rc-copy { min-width: 96px; }
.rc-refresh { min-width: 104px; }
.rc-change { min-width: 80px; }
.rc-code-toggle { min-width: 64px; }
.rc-danger { color: var(--dsw-alias-state-error-primary); }
.rc .rc-danger { color: var(--dsw-alias-state-error-primary); }
.rc-pending-tag { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 16%, transparent); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 55%, var(--dsw-alias-label-primary)); }
.rc-btn-fallback { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 36px; padding: 0 14px; border: 0; border-radius: var(--dsw-radius-md, 12px); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; cursor: pointer; white-space: nowrap; }
.rc-btn-fallback[data-variant='outline'] { box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3); }
.rc-btn-fallback[data-variant='primary'] { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
@media (hover: hover) {
  .rc-btn-fallback[data-variant='ghost']:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  .rc-btn-fallback[data-variant='outline']:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  .rc-btn-fallback[data-variant='primary']:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
}
.rc-btn-fallback:disabled { opacity: 0.4; cursor: not-allowed; }
.rc-btn-fallback[data-size='sm'] { height: 28px; padding: 0 10px; border-radius: var(--dsw-radius-sm, 8px); font-size: 12px; line-height: 18px; }
.rc-btn-fallback:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.rc-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-hint.is-error { color: var(--dsw-alias-state-error-primary); }
.rc-legacy-note { padding: 0 4px; }
.rc-pending { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 10px 12px; border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 26%, transparent); border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 7%, transparent); }
.rc-pending.is-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent); }
.rc-pending > .rc-dot-slot { height: auto; align-self: flex-start; margin-top: 2px; }
.rc-pending > button { flex: none; }
.rc-pending-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rc-pending-title { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.rc-pending-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-run-notice { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rc-run-notice > button { flex: none; }
.rc-run-notice.is-error { color: var(--dsw-alias-state-error-primary); }
.rc-run-notice-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.rc-hint-row { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; min-width: 0; }
.rc-scan-hint { flex: 1 1 280px; min-width: 0; }
.rc-entry-slot { display: flex; align-items: center; justify-content: center; width: 100%; min-width: 0; min-height: 36px; }
.rc-entry-slot > * { max-width: 100%; min-width: 0; }
.rc-entry-name { margin: 0; max-width: 100%; font-size: 14px; line-height: 22px; font-weight: 500; text-align: center; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.rc-entry { display: flex; flex-direction: column; align-items: center; gap: 12px; width: 100%; min-width: 0; }
.rc-qr { flex: none; width: 176px; height: 176px; padding: 10px; border-radius: var(--dsw-radius-lg); background: #ffffff; overflow: hidden; box-shadow: 0 0 0 0.5px var(--dsw-alias-border-l3); }
.rc-qr > div { width: 100%; height: 100%; }
.rc-qr svg { display: block; width: 100%; height: 100%; }
.rc-qr-fallback { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; padding: 8px; color: #555; font-size: 12px; line-height: 18px; text-align: center; }
.rc-link { display: flex; flex-direction: column; align-items: center; gap: 12px; width: 100%; min-width: 0; }
.rc-link-box { display: flex; align-items: center; width: 100%; min-width: 0; min-height: 48px; padding: 10px 14px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
.rc-link-box code { display: block; width: 100%; min-width: 0; white-space: normal; overflow-wrap: anywhere; text-align: left; font-family: var(--dsh-font-family-code-default); font-size: 13px; line-height: 22px; color: var(--dsw-alias-label-secondary); }
.rc-empty { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; width: 100%; min-width: 0; padding: 6px 0 2px; }
.rc-empty-title { margin: 0; font-size: 14px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.rc-empty-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 2px; }
.rc-seg-fallback { display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 4px; max-width: 100%; border-radius: 12px; background: var(--dsw-alias-interactive-bg-hover); }
.rc-seg-tab { box-sizing: border-box; min-width: 0; height: 28px; padding: 0 16px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 20px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.rc-seg-tab.is-on { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-soft); }
.rc-seg-tab:disabled { cursor: not-allowed; opacity: 0.4; }
.rc-seg-tab:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
.rc-divider { width: 100%; margin: 0; border: 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-row { display: flex; align-items: center; justify-content: space-between; gap: 24px; min-width: 0; }
.rc-row-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.rc-row-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
.rc-row-label { font-size: 14px; line-height: 22px; font-weight: 400; color: var(--dsw-alias-label-primary); }
.rc-row-desc { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-row-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; flex: none; }
.rc-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.rc-icon { display: block; flex: none; }
.rc-lan-desc { min-height: 36px; }
.rc-row-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-row-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.rc-desc-inline { display: flex; align-items: center; flex-wrap: wrap; column-gap: 6px; row-gap: 2px; }
.rc-inline-apply { margin: -4px 0; padding: 0 8px; min-height: 28px; }
.rc-lan-address { min-height: 18px; margin-top: 2px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-lan-address.is-missing { color: var(--dsw-alias-label-secondary); }
.rc-warn-line { display: flex; align-items: flex-start; gap: 6px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rc-warn-line .rc-dot-slot { height: 18px; }
.rc-warn-text { color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 55%, var(--dsw-alias-label-primary)); overflow-wrap: anywhere; }
.rc-note-block { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.rc-note-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.rc-note-desc { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-note-line { display: flex; align-items: flex-start; gap: 6px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rc-note-line .rc-dot-slot { height: 18px; }
.rc-secret { display: flex; flex-direction: column; align-items: center; gap: 12px; width: 100%; min-width: 0; }
.rc-code { display: flex; align-items: center; justify-content: center; width: 240px; min-width: 240px; max-width: 100%; height: 72px; min-height: 72px; padding: 12px 28px 12px calc(28px + 0.2em); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); font-family: var(--dsh-font-family-code-default); font-variant-numeric: tabular-nums; font-size: 34px; line-height: 44px; font-weight: 600; letter-spacing: 0.2em; color: var(--dsw-alias-label-primary); overflow: hidden; }
.rc-code-actions { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 8px; width: 100%; }
.rc-devices { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.rc-device { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-device:first-child { border-top: 0; padding-top: 0; }
.rc-device:last-child { padding-bottom: 0; }
.rc-device-info { flex: 1 1 160px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rc-device-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; }
.rc-device-panel { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rc-device-name { font-size: 14px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.rc-device-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.rc-device-hint { margin-top: 8px; }
.rc-file-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.rc-file { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-file:first-child { border-top: 0; padding-top: 0; }
.rc-file:last-child { padding-bottom: 0; }
.rc-file-label { font-size: 14px; line-height: 22px; font-weight: 400; color: var(--dsw-alias-label-primary); }
.rc-file-path { min-width: 0; font-family: var(--dsh-font-family-code-default); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-row-desc, .rc-switch-note { overflow-wrap: anywhere; }
.rc-switch-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rc-switch-fallback { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
.rc-switch-fallback[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.rc-switch-fallback:disabled { cursor: default; opacity: 0.5; }
.rc-switch-fallback:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.rc-switch-fallback-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.rc-switch-fallback[aria-checked='false'] .rc-switch-fallback-thumb { background: var(--dsw-alias-switch-thumb); }
.rc-switch-fallback[aria-checked='true'] .rc-switch-fallback-thumb { transform: translateX(16px); }
.rc-foot { margin: 0; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
/* Diagnostics rows */
.rc-diag { display: flex; flex-direction: column; gap: 0; margin: 0; padding: 0; list-style: none; }
.rc-diag-item { display: flex; gap: 10px; align-items: flex-start; padding: 10px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-diag-item:first-child { border-top: 0; padding-top: 0; }
.rc-diag-item:last-child { padding-bottom: 0; }
.rc-diag-item > .rc-diag-icon { height: 20px; margin-top: 0; }
.rc-diag-body { flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.rc-diag-title { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; min-width: 0; }
.rc-diag-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rc-diag-name { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.rc-diag-detail { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-diag-hint { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-diag-pane { display: flex; flex-direction: column; gap: 12px; min-width: 0; min-height: 360px; }
.rc-diag-verdict { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 12px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-lg, 16px); }
.rc-diag-verdict-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 10px; }
.rc-diag-verdict-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rc-diag-verdict-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.rc-diag-verdict-sub { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-diag-verdict[data-tone='ok'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 26%, transparent); }
.rc-diag-verdict[data-tone='ok'] .rc-diag-verdict-icon { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); }
.rc-diag-verdict[data-tone='warn'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 10%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 28%, transparent); }
.rc-diag-verdict[data-tone='warn'] .rc-diag-verdict-icon { color: var(--dsw-alias-state-warn-primary, #c98a00); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 16%, transparent); }
.rc-diag-verdict[data-tone='fail'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent); }
.rc-diag-verdict[data-tone='fail'] .rc-diag-verdict-icon { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); }
.rc-diag-verdict[data-tone='info'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent); }
.rc-diag-verdict[data-tone='info'] .rc-diag-verdict-icon { color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent); }
.rc-diag-verdict[data-tone='off'] { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 8%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 22%, transparent); }
.rc-diag-verdict[data-tone='off'] .rc-diag-verdict-icon { color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, transparent); }
.rc-diag-list-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-secondary); }
.rc-diag-list-label { font-weight: 500; }
.rc-diag-list-count { white-space: nowrap; font-variant-numeric: tabular-nums; }
.rc-diag-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; }
.rc-diag-item[data-status='ok'] > .rc-diag-icon { color: var(--dsw-alias-state-success-primary); }
.rc-diag-item[data-status='warn'] > .rc-diag-icon { color: var(--dsw-alias-state-warn-primary, #c98a00); }
.rc-diag-item[data-status='fail'] > .rc-diag-icon { color: var(--dsw-alias-state-error-primary); }
.rc-diag-item[data-status='info'] > .rc-diag-icon, .rc-diag-item[data-status='unknown'] > .rc-diag-icon { color: var(--dsw-alias-label-secondary); }
.rc-diag-pill { flex: none; display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; }
.rc-diag-pill[data-tone='warn'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 16%, transparent); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 55%, var(--dsw-alias-label-primary)); }
.rc-diag-pill[data-tone='fail'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); color: var(--dsw-alias-state-error-primary); }
.rc-diag-pill[data-tone='info'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); color: var(--dsw-alias-label-primary); }
.rc-diag-pill[data-tone='unknown'] { background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
.rc-diag-loading { display: flex; align-items: center; gap: 8px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.rc-diag-next { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-diag-footnote { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
/* Advanced & deployment */
.rc-adv { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.rc-adv-toggle { display: flex; align-items: center; gap: 12px; width: 100%; height: 40px; padding: 0 16px; border: 0; border-radius: 12px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; }
@media (hover: hover) { .rc-adv-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.rc-adv-toggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.rc-adv-toggle-title { flex: 0 0 auto; font-size: 14px; line-height: 22px; font-weight: 400; color: var(--dsw-alias-label-primary); }
.rc-adv-summary { min-width: 0; overflow: hidden; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; text-overflow: ellipsis; white-space: nowrap; }
.rc-adv-summary.is-dirty { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.rc-adv-chevron { flex: none; width: 8px; height: 8px; margin-left: auto; margin-right: 4px; border-right: 1.5px solid var(--dsw-alias-label-secondary); border-bottom: 1.5px solid var(--dsw-alias-label-secondary); transform: rotate(45deg) translateY(-2px); }
.rc-adv-toggle[aria-expanded='true'] .rc-adv-chevron { transform: rotate(-135deg) translate(-2px, 0); }
.rc-adv-card { gap: 0; }
.rc-adv-intro { margin: 0; padding-bottom: 12px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rc-adv-pending { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding-bottom: 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.rc-adv-errors { padding-bottom: 10px; }
.rc-adv-group { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-adv-group:last-of-type { padding-bottom: 0; }
.rc-adv-group-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; }
.rc-adv-group-title { margin: 0; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; font-weight: 500; }
.rc-adv-add { flex: none; }
.rc-adv-url-list { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.rc-adv-url-item { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rc-adv-url-item + .rc-adv-url-item { padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-adv-url-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.rc-adv-sublabel { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rc-adv-remove { flex: none; margin: -4px -6px -4px 0; }
.rc-adv-helper { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rc-adv-fields { display: flex; flex-direction: column; min-width: 0; }
.rc-adv-field-block + .rc-adv-field-block { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-adv-field { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 24px; min-width: 0; padding: 9px 0; }
.rc-adv-field-block:first-child .rc-adv-field { padding-top: 2px; }
.rc-adv-field-block:last-child .rc-adv-field { padding-bottom: 0; }
.rc-adv-text { flex: 1 1 auto; min-width: 0; }
.rc-adv-field-label { display: block; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; font-weight: 400; }
.rc-adv-field-hint { margin: 2px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rc-adv-fallback { margin: 2px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rc-adv-control { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; }
.rc-adv-control .rc-input { width: 96px; flex: none; }
.rc-adv-unit { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; white-space: nowrap; }
.rc-adv-field-block > .rc-field-error, .rc-adv-field-block > .rc-warn-line { margin: 0 0 8px; }
.rc-ro-list { display: flex; flex-direction: column; gap: 0; margin: 0; min-width: 0; }
.rc-ro-row { display: flex; align-items: baseline; justify-content: space-between; gap: 24px; min-width: 0; padding: 6px 0; }
.rc-ro-row:first-child { padding-top: 0; }
.rc-ro-row:last-child { padding-bottom: 0; }
.rc-ro-row dt { flex: none; margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.rc-ro-row dd { margin: 0; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; text-align: right; overflow-wrap: anywhere; }
.rc-adv-warning { margin: 2px 0 0; font-size: 12px; line-height: 18px; }
.rc-ro-note { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rc-adv-external { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rc-adv-footnote { margin: 2px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rc-save-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; margin-top: 12px; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-save-status { flex: 1 1 160px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-save-status.is-error { color: var(--dsw-alias-state-error-primary); }
.rc-save-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.rc-save-desc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rc-save-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-left: auto; }
/* Inputs */
.rc-input { width: 100%; min-width: 0; }
.rc-input.is-invalid { border-color: var(--dsw-alias-state-error-primary); }
.rc-input-fallback { height: 32px; width: 100%; min-width: 0; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; outline: none; }
.rc-input::placeholder, .rc-input input::placeholder, .rc-input-fallback::placeholder { color: var(--dsw-alias-label-secondary); opacity: 1; }
.rc-input-fallback:focus { border-color: var(--dsw-alias-state-business-primary); }
.rc-input-fallback.is-invalid { border-color: var(--dsw-alias-state-error-primary); }
.rc-input-fallback:disabled { opacity: 0.5; cursor: not-allowed; }
/* Dialog content (portaled by the host Modal, so never scoped under .rc) */
.rc-modal-desc { margin: 0 0 8px; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rc-field-label { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.rc-field-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-field-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.rc-code-input-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.rc-code-input-row .rc-input { flex: 1 1 140px; min-width: 0; width: auto; }
.rc-code-input-row > button { flex: none; }
.rc-code-input { font-family: var(--dsh-font-family-code-default); font-variant-numeric: tabular-nums; letter-spacing: 0.12em; }
.rc-confirm-text { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-confirm-text + .rc-confirm-device, .rc-confirm-device + .rc-confirm-notes { margin-top: 8px; }
.rc-confirm-notes { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rc-confirm-device { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: 12px 14px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.rc-confirm-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); }
.rc-confirm-list li { overflow-wrap: anywhere; }
.rc-confirm-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-confirm-list + .rc-confirm-note, .rc-confirm-device + .rc-confirm-note, .rc-confirm-notes + .rc-confirm-note, .rc-confirm-note + .rc-confirm-note { margin-top: 8px; }
.rc-confirm-note.is-error { color: var(--dsw-alias-state-error-primary); }
button.rc-confirm-danger, .rc-btn-fallback.rc-confirm-danger { background-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary)); color: var(--dsw-alias-label-primary-foreground); }
@media (hover: hover) { button.rc-confirm-danger:hover:not(:disabled), .rc-btn-fallback.rc-confirm-danger:hover:not(:disabled) { background-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 90%, var(--dsw-alias-label-primary)); } }
button.rc-confirm-danger:focus-visible, .rc-btn-fallback.rc-confirm-danger:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.rc-write-error { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rc-error-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.rc-path { display: block; font-family: var(--dsh-font-family-code-default); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; user-select: all; }
[role="dialog"].rc-modal-shell { max-height: 100%; overflow: hidden; }
.rc-modal-content { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
/* Host Modal: the content wrapper (contentClassName) holds header+body; the footer sits outside. Keep the header pinned while the body scrolls. */
.rc-modal-shell:not(.rc-modal-fallback) .rc-modal-content > div:first-child { position: sticky; top: 0; z-index: 1; background: var(--dsw-alias-bg-layer-2); }
/* Bare-DOM modal fallback */
.rc-modal-fallback-mask { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,0.4)); }
.rc-modal-fallback { box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; width: min(380px, 100%); max-height: 100%; padding: 22px 24px 24px; border-radius: var(--dsw-radius-panel, 28px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-prominent); }
@supports (height: 100dvh) {
  .rc-modal-fallback { max-height: calc(100dvh - 48px); }
}
.rc-modal-fallback-head { flex: none; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.rc-modal-fallback-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.rc-modal-fallback-title.is-warning { display: flex; align-items: flex-start; gap: 8px; }
.rc-modal-fallback-warn-icon { flex: none; margin-top: 3px; color: var(--dsw-alias-state-warn-primary, #c98a00); }
.rc-modal-fallback-close { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 18px; line-height: 1; cursor: pointer; }
.rc-close-glyph { position: relative; display: block; width: 14px; height: 14px; }
.rc-close-glyph::before, .rc-close-glyph::after { content: ''; position: absolute; left: 50%; top: 50%; width: 14px; height: 1.5px; border-radius: 2px; background: currentColor; }
.rc-close-glyph::before { transform: translate(-50%, -50%) rotate(45deg); }
.rc-close-glyph::after { transform: translate(-50%, -50%) rotate(-45deg); }
.rc-modal-fallback-close:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.rc-modal-fallback-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.rc-modal-fallback-footer { flex: none; display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.rc-toast-fallback { position: fixed; top: 40px; left: 50%; transform: translateX(-50%); z-index: 1100; width: max-content; max-width: min(640px, calc(100vw - 48px)); padding: 12px 16px; border-radius: 16px; background: var(--dsw-alias-toast-bg, #353638); color: var(--dsw-alias-toast-label, #ffffff); font-size: 14px; line-height: 22px; box-shadow: var(--dsw-shadow-lv3, var(--dsw-elevation-prominent)); pointer-events: none; }
@container (max-width: 480px) {
  .rc-adv-field { flex-direction: column; align-items: stretch; gap: 6px; }
  .rc-adv-control { align-self: stretch; }
  .rc-adv-control .rc-input { flex: 1 1 auto; width: auto; }
}
@container (max-width: 400px) {
  .rc-adv-summary:not(.is-dirty) { display: none; }
  .rc-pending { flex-direction: column; align-items: flex-start; }
  .rc-pending > button { align-self: flex-end; }
  .rc-pending > .rc-dot-slot { align-self: flex-start; }
  .rc-hint-row { flex-direction: column; align-items: flex-start; }
  .rc-scan-hint { flex: none; }
}
@media (pointer: coarse) {
  .rc-input-fallback { font-size: 16px; }
}
@media (prefers-reduced-motion: reduce) {
  .rc-switch-fallback-thumb { transition: none; }
  .rc button, .rc [role="switch"] { transition: none; }
}
`;

    function installPanelCss() {
      try {
        const STYLE_ID = 'dsh-remote-control-panel-css';
        let style = document.getElementById(STYLE_ID);
        if (!style) {
          style = document.createElement('style');
          style.id = STYLE_ID;
          style.setAttribute('data-dsh-remote-control', '1');
          document.head.appendChild(style);
        }
        style.textContent = PANEL_CSS;
      } catch (err) {
        try { console.warn('[remote-control] panel styles failed', err); } catch (ignore) { /* ignore */ }
      }
    }

    function isLocalPage() {
      try {
        const loc = window.location;
        if (loc.protocol === 'dsh-app:') return true;
        const host = loc.hostname.toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
      } catch (err) { return false; }
    }

    function isMobileComposerPage() {
      const nav = window.navigator || {};
      return /Android|iPhone|iPad|iPod|HarmonyOS|Mobile/i.test(nav.userAgent || '')
        || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
    }

    function mobileComposerTarget(event) {
      const root = event.target && event.target.closest && event.target.closest('[data-composer-input]');
      return root && root.isContentEditable && root.getAttribute('aria-disabled') !== 'true' ? root : null;
    }

    function mobileComposerIsComposing(event, root, composing, ended) {
      return event.isComposing || event.keyCode === 229 || composing.has(root)
        || Date.now() - (ended.get(root) || 0) < 10
        || root.hasAttribute('data-composer-composing');
    }

    function createMobileComposerNewlines(doc) {
      const forwarded = new WeakSet();
      const composing = new WeakSet();
      const ended = new WeakMap();
      function lineBreak(event, root) {
        const ViewInputEvent = root.ownerDocument.defaultView && root.ownerDocument.defaultView.InputEvent;
        if (!ViewInputEvent || event.cancelable === false) return;
        let next;
        try {
          next = new ViewInputEvent('beforeinput', {
            bubbles: true, cancelable: true, composed: true, inputType: 'insertLineBreak', data: null,
          });
          if (typeof next.getTargetRanges !== 'function') return;
        } catch (err) { return; }
        // The editor's own beforeinput handler dispatches its line-break command.
        // No private Lexical expando, DOM rewrite, or synthetic Enter is needed.
        forwarded.add(next);
        root.setAttribute('enterkeyhint', 'enter');
        event.preventDefault();
        event.stopImmediatePropagation();
        root.dispatchEvent(next);
      }
      function onKeyDown(event) {
        const root = mobileComposerTarget(event);
        if (!root || event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.altKey
          || (event.getModifierState && event.getModifierState('AltGraph'))
          || mobileComposerIsComposing(event, root, composing, ended)) return;
        if (event.repeat) { event.preventDefault(); event.stopImmediatePropagation(); return; }
        lineBreak(event, root);
      }
      function onBeforeInput(event) {
        const root = mobileComposerTarget(event);
        if (!root || forwarded.has(event) || event.inputType !== 'insertParagraph'
          || mobileComposerIsComposing(event, root, composing, ended)) return;
        lineBreak(event, root);
      }
      function onComposition(event) {
        const root = mobileComposerTarget(event);
        if (!root) return;
        if (event.type === 'compositionstart') composing.add(root);
        else { composing.delete(root); ended.set(root, Date.now()); }
      }
      return { keydown: onKeyDown, beforeinput: onBeforeInput,
        compositionstart: onComposition, compositionend: onComposition };
    }

    function installMobileComposerNewlines(ctx) {
      if (!isMobileComposerPage() || document.__dshRemoteNewlines) return;
      const doc = document;
      const handlers = createMobileComposerNewlines(doc);
      function install() {
        doc.__dshRemoteNewlines = true;
        Object.keys(handlers).forEach(type => doc.addEventListener(type, handlers[type], true));
        return () => {
          Object.keys(handlers).forEach(type => doc.removeEventListener(type, handlers[type], true));
          delete doc.__dshRemoteNewlines;
        };
      }
      if (typeof ctx.effect === 'function') ctx.effect(install);
      else install();
    }

    function Panel(props) {
      const remotePanel = !!(props && props.remotePanel);
      const selfDeviceId = (props && props.selfDeviceId) || '';
      const lang = useLang();
      const tx = useCallback(function (key, params) { return translate(lang, key, params); }, [lang]);
      const txRef = useRef(tx);
      txRef.current = tx;
      function tr(key, params) { return translate(currentLang(), key, params); }

      const [status, setStatus] = useState(null);
      const statusRef = useRef(null);
      const [config, setConfig] = useState(null);
      const configRef = useRef(null);
      const [configChecked, setConfigChecked] = useState(false);
      const configSupportedRef = useRef(null);
      const configUnsupportedRef = useRef(false);
      const unsupportedSigRef = useRef('');
      const appliedSnapRef = useRef(null);
      const [error, setError] = useState('');
      const [note, setNote] = useState('');
      const [busy, setBusy] = useState('');
      const busyRef = useRef('');
      const busyStartRef = useRef(0);
      const [slowBusy, setSlowBusy] = useState(false);
      const [writeError, setWriteErrorState] = useState(null);
      const writeErrorRef = useRef(null);
      const [parseStable, setParseStable] = useState(false);
      const parseKeyRef = useRef('');
      const parseSeenRef = useRef(0);
      const parseTimerRef = useRef(null);
      const [entryIndex, setEntryIndex] = useState(0);
      const [showCode, setShowCode] = useState(true);
      const [copiedKey, setCopiedKey] = useState('');
      const copyTimer = useRef(null);
      const [awakeError, setAwakeError] = useState('');
      const [pendingRemove, setPendingRemove] = useState(null);
      const [removeError, setRemoveError] = useState('');
      const [advancedOpen, setAdvancedOpen] = useState(false);
      const [draft, setDraft] = useState(null);
      const draftRef = useRef(null);
      const draftBaseRef = useRef('');
      const [conflict, setConflict] = useState(false);
      const conflictRef = useRef(false);
      const [fieldErrors, setFieldErrors] = useState({});
      const [advSaved, setAdvSaved] = useState(false);
      const advSavedTimer = useRef(null);
      const [confirm, setConfirm] = useState(null);
      const confirmRef = useRef(null);
      const [codeModal, setCodeModal] = useState(null);
      const codeInputRef = useRef(null);
      const [diag, setDiag] = useState(null);
      const diagSeqRef = useRef(0);
      const diagAbortRef = useRef(null);
      const pendingRemoveRef = useRef(null);
      pendingRemoveRef.current = pendingRemove;
      const codeModalRef = useRef(null);
      codeModalRef.current = codeModal;
      const diagRef = useRef(null);
      diagRef.current = diag;
      const busyFocusRef = useRef(null);
      const toggleReturnRef = useRef(null);
      const [toast, setToast] = useState(null);
      const toastIdRef = useRef(0);
      const alive = useRef(true);
      const advancedCardRef = useRef(null);
      const pendingConflictFocusRef = useRef(false);

      function commitStatus(next) { statusRef.current = next; setStatus(next); }
      function commitConfig(next) { configRef.current = next; setConfig(next); }
      function commitDraft(next) { draftRef.current = next; setDraft(next); }
      function commitConflict(next) { conflictRef.current = next; setConflict(next); }
      function commitSupported(next) { configSupportedRef.current = next; }
      function commitConfirm(next) { confirmRef.current = next; setConfirm(next); }
      function setWriteError(next) {
        const value = typeof next === 'function' ? next(writeErrorRef.current) : next;
        writeErrorRef.current = value;
        setWriteErrorState(value);
      }

      function snapshotApplied(view) {
        if (!view) return;
        if (view.safeMode === true) return;
        const pf = Array.isArray(view.pendingFields) ? view.pendingFields : [];
        if ((view.state || 'in-sync') !== 'in-sync' || pf.length > 0) return;
        const allow = viewValue(view, 'allowPublicAccessCode');
        appliedSnapRef.current = {
          deviceMaxAgeDays: numOr(viewValue(view, 'deviceMaxAgeDays'), null),
          allowPublicAccessCode: allow === undefined ? null : !!allow,
          pairTtlMinutes: numOr(viewValue(view, 'pairTtlMinutes'), null),
          lanAccess: lanAccessOf(view),
          port: numOr(viewValue(view, 'port'), null),
        };
      }

      function syncStatusFromView(view) {
        const s = statusRef.current;
        if (!s || !view || !s.configState) return;
        const state = view.state || 'in-sync';
        if (view.revision === s.configState.revision && state === s.configState.state) return;
        commitStatus(Object.assign({}, s, {
          configState: Object.assign({}, s.configState, {
            revision: view.revision,
            state: state,
            pendingFields: Array.isArray(view.pendingFields) ? view.pendingFields.slice() : [],
            parseError: view.parseError || null,
          }),
        }));
      }

      function configAdvancedDiffer(a, b) {
        if (!a || !b) return false;
        const da = draftFromConfig(a);
        const db = draftFromConfig(b);
        if (da.port.trim() !== db.port.trim()) return true;
        if (da.pairTtlMinutes.trim() !== db.pairTtlMinutes.trim()) return true;
        if (da.deviceMaxAgeDays.trim() !== db.deviceMaxAgeDays.trim()) return true;
        return entriesDiffer(da.publicEntries, db.publicEntries);
      }

      function adoptConfig(next, opts) {
        if (!next) return;
        const prev = configRef.current;
        const wasDirty = !!(draftRef.current && prev && draftIsDirty(draftRef.current, prev));
        const own = !!(opts && opts.own);
        commitConfig(next);
        snapshotApplied(next);
        if (own) syncStatusFromView(next);
        if (!draftRef.current || !wasDirty) {
          commitDraft(draftFromConfig(next));
          draftBaseRef.current = next.revision || '';
          if (conflictRef.current) { commitConflict(false); setFieldErrors({}); }
          return;
        }
        const advChanged = configAdvancedDiffer(prev, next);
        if (own && !advChanged) {
          draftBaseRef.current = next.revision || '';
          return;
        }
        if (advChanged || (next.revision && next.revision !== draftBaseRef.current)) {
          commitConflict(true);
        }
      }

      async function refreshStatusQuiet() {
        try {
          const data = await configApi.getStatus();
          if (data && alive.current) commitStatus(data);
          return data;
        } catch (err) { return null; }
      }

      function markUnsupported() {
        configUnsupportedRef.current = true;
        unsupportedSigRef.current = configStateOf(statusRef.current) ? 'has-config-state' : 'no-config-state';
        commitSupported(false);
        commitConfig(null);
        setConfigChecked(true);
      }

      async function refreshConfig(opts) {
        opts = opts || {};
        if (configUnsupportedRef.current && !opts.force) return;
        try {
          const res = await configApi.getConfig();
          if (!alive.current) return;
          if (res && res.unsupported) { markUnsupported(); return; }
          if (res && res.view) {
            if (configStateOf(statusRef.current)) {
              configUnsupportedRef.current = false;
              unsupportedSigRef.current = '';
              commitSupported(true);
              adoptConfig(res.view, { own: !!opts.own });
            }
          }
        } catch (err) {
          if (alive.current && opts.surface) setNote(tr('reloadFailed', { error: humanErrorFor(err, tr) }));
        }
      }

      async function pullStatus() {
        try {
          const data = await configApi.getStatus();
          if (!alive.current) return null;
          if (!busyRef.current) {
            commitStatus(data);
            setError('');
            if (data && data.keepAwake && !data.keepAwake.error) setAwakeError('');
          }
          return data;
        } catch (err) {
          if (alive.current && !statusRef.current) setError(humanErrorFor(err, tr));
          return null;
        }
      }

      async function checkConfig(statusData) {
        configUnsupportedRef.current = false;
        unsupportedSigRef.current = '';
        let res;
        try { res = await configApi.getConfig(); } catch (err) { res = { error: err }; }
        if (!alive.current) return;
        if (res && res.unsupported) { markUnsupported(); return; }
        if (res && res.view) {
          const hasCs = !!configStateOf(statusData);
          if (!hasCs) {
            configUnsupportedRef.current = true;
            unsupportedSigRef.current = 'no-config-state';
            commitSupported(false);
            commitConfig(null);
            setConfigChecked(true);
            return;
          }
          commitSupported(hasCs);
          adoptConfig(res.view, { own: false });
        } else {
          commitSupported(false);
          commitConfig(null);
        }
        setConfigChecked(true);
      }

      async function pollOnce() {
        if (busyRef.current) return;
        const data = await pullStatus();
        if (!data) return;
        const cs = configStateOf(data);
        if (configUnsupportedRef.current) {
          const sig = cs ? 'has-config-state' : 'no-config-state';
          if (sig !== unsupportedSigRef.current) {
            configUnsupportedRef.current = false;
            checkConfig(data);
          }
          return;
        }
        if (!configSupportedRef.current) {
          if (configStateOf(data)) checkConfig(data);
          return;
        }
        const cur = configRef.current;
        if (!cur || !cs) return;
        if ((cs.revision && cs.revision !== cur.revision) || ((cs.state || 'in-sync') !== (cur.state || 'in-sync'))) {
          refreshConfig();
        }
      }

      useEffect(function () {
        alive.current = true;
        (async function () {
          const data = await pullStatus();
          if (!alive.current) return;
          await checkConfig(data);
        })();
        const timer = window.setInterval(pollOnce, 5000);
        function onWake() {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          pollOnce();
        }
        window.addEventListener('focus', onWake);
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onWake);
        }
        return function () {
          alive.current = false;
          window.clearInterval(timer);
          window.removeEventListener('focus', onWake);
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onWake);
          }
          if (copyTimer.current) window.clearTimeout(copyTimer.current);
          if (advSavedTimer.current) window.clearTimeout(advSavedTimer.current);
          if (parseTimerRef.current) window.clearTimeout(parseTimerRef.current);
          if (diagAbortRef.current) { try { diagAbortRef.current.abort(); } catch (ignore) { /* ignore */ } }
        };
      }, []);

      // A half-written file from an external editor should not flash/announce
      // a parse error on the first poll: wait for a second sighting or 1.5s.
      useEffect(function () {
        const cs = configStateOf(status);
        const key = parseKeyOf(cs && cs.parseError, cs && cs.state);
        if (!key) {
          parseKeyRef.current = '';
          parseSeenRef.current = 0;
          if (parseTimerRef.current) { window.clearTimeout(parseTimerRef.current); parseTimerRef.current = null; }
          if (parseStable) setParseStable(false);
          return;
        }
        if (key === parseKeyRef.current) {
          parseSeenRef.current += 1;
        } else {
          parseKeyRef.current = key;
          parseSeenRef.current = 1;
          if (parseStable) setParseStable(false);
          if (parseTimerRef.current) window.clearTimeout(parseTimerRef.current);
          parseTimerRef.current = window.setTimeout(function () {
            parseTimerRef.current = null;
            if (alive.current) setParseStable(true);
          }, 1500);
        }
        if (parseSeenRef.current >= 2) {
          if (parseTimerRef.current) { window.clearTimeout(parseTimerRef.current); parseTimerRef.current = null; }
          if (!parseStable) setParseStable(true);
        }
      }, [status]);

      useEffect(function () {
        if (!busy) return undefined;
        const timer = window.setInterval(function () {
          if (Date.now() - busyStartRef.current > 5000) setSlowBusy(true);
        }, 500);
        return function () { window.clearInterval(timer); };
      }, [busy]);

      useEffect(function () {
        if (!codeModal) return undefined;
        const timer = window.setTimeout(function () {
          try {
            const el = codeInputRef.current;
            if (el && el.focus) {
              el.focus();
              if (el.select) el.select();
            }
          } catch (ignore) { /* ignore */ }
        }, 0);
        return function () { window.clearTimeout(timer); };
      }, [codeModal ? codeModal.seq : 0, !!codeModal]);

      useEffect(function () {
        if (!advancedOpen || !conflict || !pendingConflictFocusRef.current) return undefined;
        const timer = window.setTimeout(function () {
          pendingConflictFocusRef.current = false;
          const btn = document.getElementById('rc-adv-discard');
          if (btn && btn.focus) { try { btn.focus(); } catch (ignore) { /* ignore */ } }
          if (advancedCardRef.current && advancedCardRef.current.scrollIntoView) {
            try { advancedCardRef.current.scrollIntoView({ block: 'nearest' }); } catch (ignore) { /* ignore */ }
          }
        }, 0);
        return function () { window.clearTimeout(timer); };
      }, [advancedOpen, conflict]);

      function rememberToggleTarget(kind) {
        try {
          const active = document.activeElement;
          const usable = active && active !== document.body && active !== document.documentElement ? active : null;
          const findSwitch = function () {
            if (!document.querySelectorAll) return null;
            const label = tr(kind === 'lan' ? 'lanLabel' : 'accessLabel');
            const switches = Array.prototype.slice.call(document.querySelectorAll('[role="switch"]'));
            return switches.filter(function (el) { return el.getAttribute && el.getAttribute('aria-label') === label; })[0] || null;
          };
          const hit = findSwitch();
          if (hit) { toggleReturnRef.current = hit; return; }
          if (usable) toggleReturnRef.current = usable;
        } catch (err) { /* ignore */ }
      }
      function startBusy(kind, focusReturn) {
        try {
          const explicit = focusReturn && focusReturn !== document.body && focusReturn !== document.documentElement ? focusReturn : null;
          if (explicit) {
            busyFocusRef.current = explicit;
          } else {
            const active = document.activeElement;
            busyFocusRef.current = active && active !== document.body && active !== document.documentElement ? active : null;
          }
        } catch (err) { busyFocusRef.current = focusReturn || null; }
        busyRef.current = kind;
        busyStartRef.current = Date.now();
        setBusy(kind);
        setSlowBusy(false);
      }
      function endBusy() {
        const target = busyFocusRef.current;
        busyFocusRef.current = null;
        busyRef.current = '';
        setBusy('');
        setSlowBusy(false);
        if (!target) return;
        window.setTimeout(function () {
          try {
            if (!alive.current || !target.focus) return;
            if (busyRef.current) return;
            if (document.activeElement !== document.body) return;
            if (confirmRef.current || codeModalRef.current || pendingRemoveRef.current || diagRef.current) return;
            if (target.isConnected === false) return;
            target.focus();
          } catch (ignore) { /* ignore */ }
        }, 0);
      }
      function baseRevisionNow() {
        const cs = configStateOf(statusRef.current);
        if (cs && cs.revision) return cs.revision;
        const c = configRef.current;
        if (c && c.revision) return c.revision;
        if (c && c.activeRevision) return c.activeRevision;
        return 'missing';
      }
      function modelNow() {
        const we = writeErrorRef.current;
        return derivePanelModel(statusRef.current, configRef.current, currentLang(), {
          conflict: conflictRef.current,
          busy: busyRef.current,
          applied: appliedSnapRef.current,
          recovery: !!(we && we.rolledBack === false),
        });
      }
      function focusAdvField(fieldKey) {
        focusById(advFieldId(fieldKey));
      }
      function focusById(id) {
        window.setTimeout(function () {
          try { const el = document.getElementById(id); if (el && el.focus) el.focus(); } catch (ignore) { /* ignore */ }
        }, 0);
      }
      function focusCodeInput() {
        window.setTimeout(function () {
          try { const el = codeInputRef.current; if (el && el.focus) el.focus(); } catch (ignore) { /* ignore */ }
        }, 0);
      }
      function showToast(text) {
        toastIdRef.current += 1;
        setToast({ text: text, id: toastIdRef.current });
      }
      function openConfirm(kind, changes, plan) {
        commitConfirm({
          kind: kind,
          changes: changes || null,
          fields: (plan && plan.fields) || [],
          pending: (plan && plan.pending) || [],
          note: '',
        });
      }
      function refreshConfirmPlan() {
        const c = confirmRef.current;
        if (!c) return;
        const m = modelNow();
        const plan = buildConfirmPlan(c.kind, c.changes, null, m);
        const merged = plan.fields.slice();
        requiredConfirmFields('apply', null, m).forEach(function (f) {
          if (f === 'bind' && merged.indexOf('lanAccess') >= 0) return;
          if (f === 'lanAccess' && merged.indexOf('bind') >= 0) return;
          if (merged.indexOf(f) < 0) merged.push(f);
        });
        commitConfirm(Object.assign({}, c, {
          fields: merged,
          pending: pendingDisplayExtras(merged, m),
          note: tr('confirm409'),
        }));
        focusById('rc-confirm-note');
      }

      async function handleWriteFailure(scope, err) {
        if (!alive.current) return;
        const t = tr;
        if (err && (err.status === 404 || err.status === 405 || err.status === 501 || err.code === 'unsupported-config-api')) {
          markUnsupported();
          return;
        }
        if (err && (err.code === 'config-invalid' || err.status === 422)) {
          await refreshConfig({ force: true });
          await refreshStatusQuiet();
          const msg = humanErrorFor(err, t);
          if (scope === 'advanced') setWriteError({ scope: 'advanced', text: t('advSaveFailed', { error: msg }) });
          else if (scope === 'apply') setWriteError({ scope: 'apply', text: t('applyFailed', { error: msg }) });
          else if (scope === 'access') setWriteError({ scope: 'access', text: msg });
          else setWriteError({ scope: 'lan', text: msg });
          return;
        }
        if (err && err.code === 'config-conflict') {
          if (err.view) adoptConfig(err.view, { own: false }); else await refreshConfig();
          await refreshStatusQuiet();
          if (scope === 'advanced' && draftRef.current && configRef.current && draftIsDirty(draftRef.current, configRef.current)) {
            commitConflict(true);
          } else if (scope !== 'advanced') {
            setWriteError({ scope: scope, text: t('configConflictRetry') });
          }
          return;
        }
        const hasRolled = !!(err && err.details && typeof err.details.rolledBack === 'boolean');
        if (hasRolled || (err && (err.code === 'restart-failed' || err.code === 'rollback-failed'))) {
          const rolledBack = hasRolled ? !!err.details.rolledBack : (err.code === 'restart-failed');
          const reason = reasonTextFor(err, t);
          if (rolledBack) {
            setWriteError({ scope: scope, text: t('applyRolledBack', { error: reason }), rolledBack: true });
            if (err.view) adoptConfig(err.view, { own: true }); else await refreshConfig({ own: true });
            await refreshStatusQuiet();
            if (configRef.current) draftBaseRef.current = configRef.current.revision || '';
            if (conflictRef.current) { commitConflict(false); }
          } else {
            setWriteError({
              scope: scope,
              text: t('applyRollbackFailed', { error: reason }),
              rolledBack: false,
              configPath: (err.details && err.details.configPath) || (configRef.current && configRef.current.configPath) || (statusRef.current && statusRef.current.configPath) || '',
              rejectedPath: (err.details && err.details.rejectedPath) || '',
            });
          }
          return;
        }
        if (scope === 'advanced' && err && err.code === 'validation-failed') {
          const field = err.field || (err.details && err.details.field) || '';
          const errs = {};
          if (field === 'port') errs.port = { key: 'advFieldPort' };
          else if (field === 'pairTtlMinutes') errs.pairTtlMinutes = { key: 'advFieldTtl' };
          else if (field === 'deviceMaxAgeDays') errs.deviceMaxAgeDays = { key: 'advFieldAge' };
          else if (field === 'publicBaseUrls') errs['url-0'] = { key: 'advFieldUrl' };
          else if (field === 'publicLabels') errs['label-0'] = { key: 'advFieldLabel' };
          if (Object.keys(errs).length) {
            setFieldErrors(errs);
            focusAdvField(Object.keys(errs)[0]);
            return;
          }
        }
        const msg = humanErrorFor(err, t);
        if (scope === 'advanced') setWriteError({ scope: 'advanced', text: t('advSaveFailed', { error: msg }) });
        else if (scope === 'apply') setWriteError({ scope: 'apply', text: t('applyFailed', { error: msg }) });
        else if (scope === 'access') setWriteError({ scope: 'access', text: t('accessSaveFailed') });
        else setWriteError({ scope: 'lan', text: t('lanFailed') });
      }

      // One write runner for every config mutation: single-flight busy,
      // confirmation-required -> one dialog, 409 -> refresh + recompute,
      // rollback/recovery failure handling and success refreshes.
      async function runWrite(scope, payload, confirmFields, focusReturn) {
        if (busyRef.current) return;
        const busyKind = scope === 'rebuild' ? 'advanced' : scope;
        const isRecovery = scope === 'recover';
        const isCode = scope === 'code';
        const isAdvanced = scope === 'advanced' || scope === 'rebuild';
        const changes = isPlainObject(payload && payload.changes) ? payload.changes : null;
        startBusy(busyKind, focusReturn);
        if (!isRecovery) {
          setWriteError(null);
          if (isAdvanced) setAdvSaved(false);
        }
        try {
          const rev = baseRevisionNow();
          let res;
          if (scope === 'lan') res = await configApi.saveConfig(rev, { lanAccess: payload && payload.nextOn ? 'auto' : 'loopback' }, confirmFields);
          else if (scope === 'access') res = await configApi.saveConfig(rev, { accessCodeEnabled: !!(payload && payload.nextEnabled) }, confirmFields);
          else if (isAdvanced) res = await configApi.saveConfig(rev, changes || {}, confirmFields);
          else if (scope === 'apply' || isRecovery) res = await configApi.applyConfig(rev, confirmFields);
          else if (isCode) res = await configApi.setAccessCode(rev, payload && payload.code, confirmFields);
          const nextView = normalizeConfigView(res);
          if (isAdvanced) {
            if (nextView) {
              commitConfig(nextView);
              snapshotApplied(nextView);
              syncStatusFromView(nextView);
              commitDraft(draftFromConfig(nextView));
              draftBaseRef.current = nextView.revision || '';
              commitConflict(false);
              setFieldErrors({});
            }
            await refreshStatusQuiet();
            if (!nextView) {
              await refreshConfig();
              if (configRef.current) {
                commitDraft(draftFromConfig(configRef.current));
                draftBaseRef.current = configRef.current.revision || '';
                commitConflict(false);
                setFieldErrors({});
              }
            }
            if (confirmRef.current) commitConfirm(null);
            setWriteError(null);
            setAdvSaved(true);
            if (advSavedTimer.current) window.clearTimeout(advSavedTimer.current);
            advSavedTimer.current = window.setTimeout(function () { if (alive.current) setAdvSaved(false); }, 1600);
          } else if (isCode) {
            if (nextView) adoptConfig(nextView, { own: true });
            await refreshStatusQuiet();
            if (!nextView) await refreshConfig({ own: true });
            if (confirmRef.current) commitConfirm(null);
            setCodeModal(null);
            setShowCode(true);
            setWriteError(null);
            showToast(tr('codeChanged'));
          } else if (isRecovery) {
            if (nextView) adoptConfig(nextView, { own: true });
            const fresh = await refreshStatusQuiet();
            if (!nextView) await refreshConfig({ own: true });
            if (confirmRef.current) commitConfirm(null);
            const respondedOk = !!(res && res.ok === true && (res.restarted === true || (res.changed === false && res.restartRequired === false)));
            if ((fresh && fresh.running) || respondedOk) {
              setWriteError(null);
            } else {
              const prev = writeErrorRef.current;
              if (prev) setWriteError(Object.assign({}, prev, { retryError: tr('recoverStillDown') }));
            }
          } else {
            if (nextView) adoptConfig(nextView, { own: true });
            await refreshStatusQuiet();
            if (!nextView) await refreshConfig({ own: true });
            if (confirmRef.current) commitConfirm(null);
            if (scope === 'access' && payload && payload.nextEnabled) setShowCode(true);
            setWriteError(null);
          }
        } catch (err) {
          if (err && err.code === 'confirmation-required') {
            endBusy();
            const confirmKind = isAdvanced ? 'advanced' : scope;
            const confirmChanges = changes
              || (scope === 'lan' ? { lanAccess: payload && payload.nextOn ? 'auto' : 'loopback' } : null)
              || (scope === 'access' ? { accessCodeEnabled: !!(payload && payload.nextEnabled) } : null)
              || (isCode ? { code: payload && payload.code } : null);
            const plan = buildConfirmPlan(scope, confirmChanges, err, modelNow());
            if (confirmRef.current) commitConfirm(Object.assign({}, confirmRef.current, { fields: plan.fields, pending: plan.pending }));
            else openConfirm(confirmKind, confirmChanges, plan);
            return;
          }
          if (err && err.code === 'config-conflict' && confirmRef.current) {
            // 409 inside the confirm layer: refresh the plan in place and show confirm409; never close the dialog here.
            if (err.view) adoptConfig(err.view, { own: false }); else await refreshConfig({ force: true });
            await refreshStatusQuiet();
            refreshConfirmPlan();
            return;
          }
          if (isCode) {
            if (err && err.code === 'config-conflict') {
              // Direct code-modal submit (no confirm layer): reload the config and show change409 in the code modal.
              if (err.view) adoptConfig(err.view, { own: false }); else await refreshConfig({ force: true });
              await refreshStatusQuiet();
              setCodeModal(function (prev) { return prev ? Object.assign({}, prev, { error: tr('change409'), invalid: false }) : prev; });
              focusById('rc-code-error');
              return;
            }
            if (confirmRef.current) commitConfirm(null);
            if (err && (err.code === 'config-invalid' || err.status === 422)) {
              await refreshConfig({ force: true });
              await refreshStatusQuiet();
              setCodeModal(function (prev) {
                return prev ? Object.assign({}, prev, { error: tr('codeSaveFailed', { error: humanErrorFor(err, tr) }), invalid: false }) : prev;
              });
              focusById('rc-code-error');
              return;
            }
            const msg = err && err.code === 'access-code-invalid'
              ? tr('codeInvalidLen')
              : tr('codeSaveFailed', { error: humanErrorFor(err, tr) });
            setCodeModal(function (prev) { return prev ? Object.assign({}, prev, { error: msg, invalid: false }) : prev; });
            if (err && err.code === 'access-code-invalid') focusCodeInput();
            else focusById('rc-code-error');
            return;
          }
          if (confirmRef.current) commitConfirm(null);
          if (isRecovery) {
            if (err && err.code === 'config-conflict') {
              if (err.view) adoptConfig(err.view, { own: false }); else await refreshConfig({ force: true });
              await refreshStatusQuiet();
            }
            let reason;
            if (err && err.code === 'recovery-failed' && err.details && err.details.reason === 'invalid') reason = tr('recoverInvalid');
            else if (err && err.code === 'recovery-failed') reason = reasonTextFor(err, tr);
            else reason = humanErrorFor(err, tr);
            const prevErr = writeErrorRef.current;
            if (prevErr) setWriteError(Object.assign({}, prevErr, { retryError: tr('recoverFailed', { error: reason }) }));
            else setWriteError({ scope: 'apply', text: tr('recoverFailed', { error: reason }), rolledBack: false });
            return;
          }
          if (isAdvanced && err && err.code === 'config-conflict') {
            if (err.view) adoptConfig(err.view, { own: false }); else await refreshConfig({ force: true });
            await refreshStatusQuiet();
            commitConflict(true);
            return;
          }
          await handleWriteFailure(isAdvanced ? 'advanced' : scope, err);
        } finally {
          if (busyRef.current === busyKind) endBusy();
        }
      }

      async function executeLanWrite(nextOn, confirmFields, focusReturn) {
        return runWrite('lan', { nextOn: !!nextOn }, confirmFields, focusReturn);
      }

      async function executeAccessWrite(nextEnabled, confirmFields, focusReturn) {
        return runWrite('access', { nextEnabled: !!nextEnabled }, confirmFields, focusReturn);
      }

      async function executeApply(confirmFields) {
        const m = modelNow();
        if (m.missing || m.recoveryMode) return;
        return runWrite('apply', {}, confirmFields);
      }

      async function executeAdvancedSave(changes, confirmFields) {
        return runWrite('advanced', { changes: changes }, confirmFields);
      }

      async function submitCodeChange() {
        if (busyRef.current) return;
        const modal = codeModal;
        if (!modal) return;
        const code = modal.code;
        if (!/^\d{6}$/.test(code)) {
          setCodeModal(function (prev) { return prev ? Object.assign({}, prev, { error: tr('codeInvalidLen'), invalid: true }) : prev; });
          focusCodeInput();
          return;
        }
        if (statusRef.current && statusRef.current.accessCode && statusRef.current.accessCode === code) {
          setCodeModal(function (prev) { return prev ? Object.assign({}, prev, { error: tr('codeSame'), invalid: true }) : prev; });
          focusCodeInput();
          return;
        }
        return runWrite('code', { code: code }, null);
      }

      function onToggleLan(next) {
        if (busyRef.current) return;
        const m = modelNow();
        if (!m.canWrite || m.lanCustom) return;
        rememberToggleTarget('lan');
        executeLanWrite(!!next, null);
      }
      function onToggleAccess(next) {
        if (busyRef.current) return;
        const m = modelNow();
        if (!m.canWrite) return;
        rememberToggleTarget('access');
        executeAccessWrite(!!next, null);
      }
      function onApplyPending() {
        if (busyRef.current) return;
        const m = modelNow();
        if (m.missing) { onRebuildMissing(); return; }
        if (m.recoveryMode) return;
        if (!m.canApply) return;
        executeApply(null);
      }
      function onRetryRecover() {
        if (busyRef.current) return;
        runWrite('recover', {}, null);
      }
      function onSafeRecover() {
        if (busyRef.current) return;
        const m = modelNow();
        if (!m.canSafeRecover) return;
        runWrite('apply', {}, null);
      }
      function onRebuildMissing() {
        if (busyRef.current) return;
        const view = configRef.current;
        if (!view) return;
        const d = draftRef.current || draftFromConfig(view);
        if (draftIsDirty(d, view)) {
          const validation = validateAdvancedDraft(d, view);
          if (validation.first) {
            setAdvancedOpen(true);
            setFieldErrors(validation.errors);
            focusAdvField(validation.first);
            return;
          }
          const changes = draftChanges(d, view);
          if (Object.keys(changes).length) {
            runWrite('rebuild', { changes: changes }, null);
            return;
          }
        }
        // A non-empty no-op patch satisfies the API while rebuilding from active_raw_bytes.
        const ttl = numOr(viewValue(view, 'pairTtlMinutes'), 30);
        runWrite('rebuild', { changes: { pairTtlMinutes: ttl } }, null);
      }
      function onSaveAdvanced() {
        if (busyRef.current) return;
        const m = modelNow();
        const view = configRef.current;
        const d = draftRef.current || (view ? draftFromConfig(view) : null);
        if (!m.canWrite || !view || !d) return;
        const validation = validateAdvancedDraft(d, view);
        if (validation.first) {
          setFieldErrors(validation.errors);
          focusAdvField(validation.first);
          return;
        }
        setFieldErrors({});
        const changes = draftChanges(d, view);
        if (!Object.keys(changes).length) return;
        executeAdvancedSave(changes, null);
      }
      function onDiscardDraft() {
        if (busyRef.current) return;
        const view = configRef.current;
        if (!view) return;
        commitDraft(draftFromConfig(view));
        draftBaseRef.current = view.revision || '';
        commitConflict(false);
        setFieldErrors({});
        setWriteError(null);
        setAdvSaved(false);
      }
      function onReloadConflict() {
        if (busyRef.current) return;
        const view = configRef.current;
        if (view) {
          commitDraft(draftFromConfig(view));
          draftBaseRef.current = view.revision || '';
        }
        commitConflict(false);
        setFieldErrors({});
        setAdvSaved(false);
        refreshConfig();
      }
      function onViewConflict() {
        pendingConflictFocusRef.current = true;
        setAdvancedOpen(true);
        let tries = 0;
        function focusDiscard() {
          tries += 1;
          const btn = document.getElementById('rc-adv-discard');
          if (!btn) {
            if (tries < 8) window.setTimeout(focusDiscard, 0);
            return;
          }
          pendingConflictFocusRef.current = false;
          try { if (btn.focus) btn.focus(); } catch (ignore) { /* ignore */ }
          if (advancedCardRef.current && advancedCardRef.current.scrollIntoView) {
            try { advancedCardRef.current.scrollIntoView({ block: 'nearest' }); } catch (ignore) { /* ignore */ }
          }
        }
        focusDiscard();
      }
      function openChangeCode() {
        if (busyRef.current) return;
        const current = statusRef.current && typeof statusRef.current.accessCode === 'string'
          ? statusRef.current.accessCode
          : '';
        setCodeModal({ code: current, error: '', invalid: false, seq: 1 });
      }
      function regenerateCodeCandidate() {
        if (busyRef.current) return;
        setCodeModal(function (prev) { return prev ? { code: randomAccessCode(), error: '', invalid: false, seq: (prev.seq || 1) + 1 } : prev; });
      }
      function closeCodeModal() {
        if (busyRef.current === 'code') return;
        setCodeModal(null);
      }
      function closeConfirm() {
        if (busyRef.current) return;
        toggleReturnRef.current = null;
        commitConfirm(null);
      }
      function onConfirmContinue() {
        const c = confirmRef.current;
        if (!c || busyRef.current) return;
        const fields = c.fields || [];
        const returnTarget = toggleReturnRef.current || undefined;
        if (c.kind === 'lan') executeLanWrite(!!(c.changes && c.changes.lanAccess === 'auto'), fields, returnTarget);
        else if (c.kind === 'access') executeAccessWrite(!!(c.changes && c.changes.accessCodeEnabled), fields, returnTarget);
        else if (c.kind === 'advanced') executeAdvancedSave(c.changes, fields);
        else if (c.kind === 'apply') executeApply(fields);
        else if (c.kind === 'code') runWrite('code', { code: (c.changes && c.changes.code) || (codeModal && codeModal.code) }, fields);
        else if (c.kind === 'recover') runWrite('recover', {}, fields);
      }
      function closeRemoveModal() {
        if (busyRef.current === 'revoke') return;
        setRemoveError('');
        setPendingRemove(null);
      }

      async function onRefreshQr() {
        if (busyRef.current || !statusRef.current) return;
        startBusy('refresh');
        setNote('');
        try {
          const data = await configApi.refreshQr();
          if (alive.current) {
            commitStatus(data);
            setError('');
            setShowCode(true);
          }
        } catch (err) {
          if (alive.current) setNote(tr('refreshFailed', { error: humanErrorFor(err, tr) }));
        } finally {
          if (busyRef.current === 'refresh') endBusy();
        }
      }

      async function onRevoke(device) {
        if (!device || busyRef.current) return;
        startBusy('revoke');
        setNote('');
        setRemoveError('');
        try {
          const data = await configApi.revokeDevice(device.id);
          if (alive.current) {
            commitStatus(data);
            setError('');
            setRemoveError('');
            setPendingRemove(null);
            showToast(tr('deviceRemoved'));
          }
        } catch (err) {
          if (alive.current) {
            setRemoveError(tr('removeFailed', { error: humanErrorFor(err, tr) }));
            focusById('rc-remove-error');
          }
        } finally {
          if (busyRef.current === 'revoke') endBusy();
        }
      }

      async function onSetDevicePanel(device, panelAccess) {
        if (!device || busyRef.current) return;
        startBusy('panel');
        setNote('');
        try {
          const data = await configApi.setDevicePanel(device.id, panelAccess);
          if (alive.current) {
            commitStatus(data);
            setError('');
            showToast(tr(panelAccess ? 'panelOn' : 'panelOff'));
          }
        } catch (err) {
          if (alive.current) {
            if (err && err.code === 'state-write-failed') {
              showToast(tr('panelUnsaved'));
              // The new value already applies in the core; re-read so the
              // switch shows what it now holds. pullStatus cannot be used
              // here: it skips the commit while this write is still busy.
              await refreshStatusQuiet();
            } else {
              showToast(tr('panelFailed', { error: humanErrorFor(err, tr) }));
            }
          }
        } finally {
          if (busyRef.current === 'panel') endBusy();
        }
      }

      async function onToggleAwake(next) {
        if (busyRef.current) return;
        startBusy('awake');
        setAwakeError('');
        try {
          const data = await configApi.setKeepAwake(!!next);
          if (alive.current) {
            if (data && data.keepAwake) { commitStatus(data); setError(''); } else await refreshStatusQuiet();
            setAwakeError('');
            await refreshConfig({ own: true });
          }
        } catch (err) {
          if (alive.current) {
            if (err && err.status === 501) setAwakeError(tr('awakeUnsupported'));
            else if (err && err.data && err.data.detail === 'persist-failed') setAwakeError(tr('awakeSaveFailed'));
            else if (err && (err.status === 422 || err.code === 'config-invalid')) {
              setAwakeError(tr('awakeConfigInvalid'));
              await refreshConfig({ force: true });
              await refreshStatusQuiet();
            }
            else setAwakeError(tr('awakeFailed'));
          }
        } finally {
          if (busyRef.current === 'awake') endBusy();
        }
      }

      function onCopy(key, text) {
        const done = function () {
          setCopiedKey(key);
          if (copyTimer.current) window.clearTimeout(copyTimer.current);
          copyTimer.current = window.setTimeout(function () { setCopiedKey(''); }, 1600);
        };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, function () { setNote(tr('copyFailed')); });
          } else {
            setNote(tr('copyFailed'));
          }
        } catch (err) { setNote(tr('copyFailed')); }
      }

      async function onReloadConfig() {
        if (busyRef.current) return;
        startBusy('reload');
        setNote('');
        try {
          const res = await configApi.getConfig();
          if (res && res.unsupported) { markUnsupported(); return; }
          if (res && res.view) {
            adoptConfig(res.view, { own: false });
            await refreshStatusQuiet();
            if ((res.view.state === 'invalid' || res.view.parseError)) {
              parseKeyRef.current = parseKeyOf(res.view.parseError, res.view.state);
              parseSeenRef.current = 2;
              if (parseTimerRef.current) { window.clearTimeout(parseTimerRef.current); parseTimerRef.current = null; }
              setParseStable(true);
            }
          }
        } catch (err) {
          if (alive.current) setNote(tr('reloadFailed', { error: humanErrorFor(err, tr) }));
        } finally {
          if (busyRef.current === 'reload') endBusy();
        }
      }

      async function retryInitial() {
        setError('');
        const data = await pullStatus();
        if (data) await checkConfig(data);
      }

      async function runDoctor() {
        const seq = ++diagSeqRef.current;
        if (diagAbortRef.current) { try { diagAbortRef.current.abort(); } catch (ignore) { /* ignore */ } }
        let ctrl = null;
        try { if (typeof AbortController !== 'undefined') ctrl = new AbortController(); } catch (ignore) { ctrl = null; }
        diagAbortRef.current = ctrl;
        setDiag({ open: true, loading: true, items: [], error: '' });
        try {
          const data = await configApi.doctor(ctrl ? ctrl.signal : undefined);
          if (!alive.current || seq !== diagSeqRef.current) return;
          setDiag({ open: true, loading: false, items: Array.isArray(data && data.items) ? data.items : [], error: '' });
        } catch (err) {
          if (seq !== diagSeqRef.current) return;
          if (err && err.name === 'AbortError') return;
          if (!alive.current) return;
          setDiag({ open: true, loading: false, items: [], error: humanErrorFor(err, tr) });
        }
      }
      function openDiag() {
        if (busyRef.current) return;
        runDoctor();
      }
      function closeDiag() {
        diagSeqRef.current += 1;
        if (diagAbortRef.current) { try { diagAbortRef.current.abort(); } catch (ignore) { /* ignore */ } diagAbortRef.current = null; }
        setDiag(null);
      }

      function mutateDraft(mutator, clearErrorKeys) {
        const prev = draftRef.current || (configRef.current ? draftFromConfig(configRef.current) : null);
        if (!prev) return;
        const next = mutator(prev);
        if (!next) return;
        draftRef.current = next;
        setDraft(next);
        setAdvSaved(false);
        if (clearErrorKeys && clearErrorKeys.length) {
          setFieldErrors(function (errors) {
            if (!errors) return errors;
            let changed = false;
            const copy = Object.assign({}, errors);
            clearErrorKeys.forEach(function (k) { if (copy[k]) { delete copy[k]; changed = true; } });
            return changed ? copy : errors;
          });
        }
      }
      function setDraftField(name, value) {
        mutateDraft(function (prev) {
          const next = Object.assign({}, prev);
          next[name] = value;
          return next;
        }, [name]);
      }
      function setPublicEntry(index, field, value) {
        mutateDraft(function (prev) {
          const entries = (prev.publicEntries || []).map(function (e) { return { url: e.url, label: e.label }; });
          if (!entries[index]) return null;
          entries[index][field] = value;
          return Object.assign({}, prev, { publicEntries: entries });
        }, [(field === 'url' ? 'url-' : 'label-') + index]);
      }
      function addPublicEntry() {
        let index = -1;
        mutateDraft(function (prev) {
          const entries = (prev.publicEntries || []).concat([{ url: '', label: '' }]);
          index = entries.length - 1;
          return Object.assign({}, prev, { publicEntries: entries });
        });
        if (index >= 0) focusById('rc-adv-url-' + index);
      }
      function removePublicEntry(index) {
        mutateDraft(function (prev) {
          return Object.assign({}, prev, {
            publicEntries: (prev.publicEntries || []).filter(function (e, i) { return i !== index; }),
          });
        });
        setFieldErrors({});
      }

      // ---- view -------------------------------------------------------------
      const recoveryMode = !!(writeError && writeError.rolledBack === false);
      const serviceRunning = !!(status && status.running) && !recoveryMode;
      const title = h('div', { className: 'rc-head', 'data-rc-settings-only': '1' },
        h('div', { className: 'rc-title-row' },
          h('h2', { className: 'rc-title' }, tx('title')),
          status ? h(RcStatus, {
            on: serviceRunning,
            state: serviceRunning ? 'done' : 'error',
            title: tx('statusTitle'),
          }, serviceRunning ? tx('statusOn') : tx('statusOff')) : null,
        ),
        h('p', { className: 'rc-sub' }, tx('subtitle')),
      );

      if (!status && !error) {
        return h('div', { className: 'rc' }, title, h('p', { className: 'rc-hint' }, tx('loading')));
      }
      if (!status && error) {
        return h('div', { className: 'rc' }, title,
          h('section', { className: 'rc-card' },
            h('p', { className: 'rc-hint is-error', role: 'alert' }, tx('loadFailed', { error: error })),
            h('div', { style: { display: 'flex' } }, h(RcButton, { variant: 'outline', onClick: retryInitial }, tx('retry'))),
          ),
        );
      }
      if (status && !configChecked) {
        return h('div', { className: 'rc' }, title, h('p', { className: 'rc-hint' }, tx('loading')));
      }

      const model = derivePanelModel(status, config, lang, {
        conflict: conflict,
        busy: busy,
        applied: appliedSnapRef.current,
        recovery: recoveryMode,
      });

      function issueParamsText(issue) {
        const code = issue && issue.code;
        if (code === 'access-code-unavailable') {
          const reason = issue.params && issue.params.reason;
          return tx(reason === 'read-only' ? 'issueAccessCodeReadOnly' : 'issueAccessCodeNoCode');
        }
        const table = DICT[lang] && DICT[lang].issues;
        const en = DICT.en.issues;
        const text = (table && table[code]) || (en && en[code]) || tx('issueGeneric');
        return fillTemplate(text, issue && issue.params);
      }

      function pendingTagNode() {
        return h('span', { className: 'rc-pending-tag', title: tx('pendingTagTitle') }, tx('pendingTag'));
      }

      function inlineApplyNode() {
        if (!model || !model.canApply) return null;
        if (busy === 'apply') {
          return h(RcButton, {
            key: 'apply', variant: 'ghost', size: 'sm', className: 'rc-inline-apply',
            'aria-label': tx('pendingInlineApplyAria'), 'aria-busy': 'true', disabled: true,
          }, tx('pendingApplying'));
        }
        return h(RcButton, {
          key: 'apply', variant: 'ghost', size: 'sm', className: 'rc-inline-apply',
          'aria-label': tx('pendingInlineApplyAria'), disabled: busy !== '',
          onClick: onApplyPending,
        }, tx('pendingInlineApply'));
      }

      function renderWriteError(err, withActions) {
        if (!err) return null;
        const children = [h('p', { key: 'msg', className: 'rc-row-error', role: 'alert' }, err.text)];
        if (err.rolledBack === false && withActions !== false) {
          children.push(h('div', { key: 'acts', className: 'rc-error-actions' },
            h(RcButton, {
              variant: 'outline', size: 'sm', onClick: onRetryRecover, disabled: busy !== '',
              'aria-busy': busy === 'recover' ? 'true' : undefined,
            }, busy === 'recover' ? tx('pendingRecovering') : tx('applyRetryRecover')),
            h(RcButton, { variant: 'ghost', size: 'sm', onClick: openDiag, disabled: busy !== '' }, tx('diagRun')),
          ));
          if (err.configPath) children.push(h('code', { key: 'cfg', className: 'rc-path' }, err.configPath));
          if (err.rejectedPath) children.push(h('code', { key: 'rej', className: 'rc-path' }, err.rejectedPath));
        }
        if (err.retryError) children.push(h('p', { key: 'retry', className: 'rc-row-error', role: 'alert' }, err.retryError));
        return h('div', { className: 'rc-write-error' }, children);
      }

      function renderNoticeNodes() {
        if (!model.running) return null;
        let texts = [];
        let hasError = false;
        if (model.runNotices.length) {
          texts = model.runNotices.map(function (it) {
            if (it && (it.level === 'error' || it.severity === 'error')) hasError = true;
            return issueParamsText(it);
          });
        } else if (model.legacy && Array.isArray(status.errors) && status.errors.length) {
          // Old core has no issues[]: keep its read-only warnings, but never
          // leak the core's Chinese sentences into the English UI.
          const raw = status.errors.map(String);
          texts = [currentLang() === 'zh' ? raw.join(' / ') : tx('issueGeneric')];
          hasError = raw.some(function (line) { return /error|fail/i.test(line); })
            || (currentLang() === 'zh' && /失败|错误/.test(raw.join(' ')));
        } else {
          return null;
        }
        return h('div', { className: 'rc-run-notice' + (hasError ? ' is-error' : ''), role: hasError ? 'alert' : 'status' },
          h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: hasError ? 'error' : 'warning' })),
          h('span', { className: 'rc-run-notice-text' }, texts.join(' ')),
          h(RcButton, { variant: 'ghost', size: 'sm', onClick: openDiag, disabled: busy !== '' }, tx('diagRun')),
        );
      }

      function renderPendingBar() {
        if (writeError && writeError.rolledBack === false) {
          return h('div', {
            className: 'rc-pending is-error', role: 'alert',
            'aria-busy': busy === 'recover' ? 'true' : undefined,
          },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'error' })),
            h('div', { className: 'rc-pending-text' }, renderWriteError(writeError)),
          );
        }
        if (model.invalid) {
          if (!parseStable) return null;
          const parts = parseErrorParts(model.parseError);
          const cfgPath = (config && config.configPath) || status.configPath || '';
          const runningNow = model.running;
          const desc = parts.line !== null && parts.column !== null
            ? tx(runningNow ? 'parseErrorDescRunning' : 'parseErrorDescStopped', { line: parts.line, column: parts.column, reason: parts.reason || '—' })
            : tx(runningNow ? 'parseErrorNoPosRunning' : 'parseErrorNoPosStopped')
              + (parts.reason ? (lang === 'zh' ? '' : ' ') + tx('parseErrorReason', { reason: parts.reason }) : '');
          return h('div', { className: 'rc-pending is-error', role: 'alert', 'aria-busy': busy === 'reload' ? 'true' : undefined },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'error' })),
            h('div', { className: 'rc-pending-text' },
              h('div', { className: 'rc-pending-title' }, tx('parseErrorTitle')),
              h('div', { className: 'rc-pending-desc' }, desc),
              cfgPath ? h('code', { className: 'rc-path' }, cfgPath) : null,
            ),
            h(RcButton, {
              variant: 'outline', onClick: onReloadConfig, disabled: busy !== '',
              'aria-busy': busy === 'reload' ? 'true' : undefined,
            }, busy === 'reload' ? tx('reloadingConfig') : tx('reloadConfig')),
          );
        }
        if (model.safeMode) {
          return h('div', {
            className: 'rc-pending is-error', role: 'alert',
            'aria-busy': (busy === 'reload' || busy === 'apply') ? 'true' : undefined,
          },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'error' })),
            h('div', { className: 'rc-pending-text' },
              h('div', { className: 'rc-pending-title' }, tx(model.missing ? 'pendingMissingTitle' : 'safeModeTitle')),
              h('div', { className: 'rc-pending-desc' }, tx(model.missing ? 'pendingMissingDesc' : 'safeModeDesc')),
              (writeError && writeError.scope === 'apply')
                ? h('div', { key: 'err', className: 'rc-write-error' }, renderWriteError(writeError, true))
                : null,
            ),
            h(RcButton, {
              variant: 'outline', onClick: onSafeRecover,
              disabled: busy !== '' || !model.canSafeRecover,
              'aria-busy': busy === 'apply' ? 'true' : undefined,
            }, busy === 'apply'
              ? (slowBusy ? tx('pendingRecovering') : tx('pendingApplying'))
              : tx('safeModeRecover')),
            h(RcButton, {
              variant: 'ghost', onClick: onReloadConfig, disabled: busy !== '',
              'aria-busy': busy === 'reload' ? 'true' : undefined,
            }, busy === 'reload' ? tx('reloadingConfig') : tx('reloadConfig')),
          );
        }
        if (model.conflict) {
          return h('div', { className: 'rc-pending', role: 'status' },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'warning' })),
            h('div', { className: 'rc-pending-text' },
              h('div', { className: 'rc-pending-title' }, tx('conflictBannerTitle')),
              h('div', { className: 'rc-pending-desc' }, tx('advConflictDesc')),
            ),
            h(RcButton, { variant: 'outline', onClick: onViewConflict }, tx('conflictView')),
          );
        }
        if (model.readOnly) {
          return h('div', { className: 'rc-pending', role: 'status' },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'warning' })),
            h('div', { className: 'rc-pending-text' }, h('div', { className: 'rc-pending-desc' }, tx('readonlyBanner'))),
          );
        }
        if (model.missing) {
          return h('div', {
            className: 'rc-pending', role: 'status',
            'aria-busy': busy === 'advanced' ? 'true' : undefined,
          },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'warning' })),
            h('div', { className: 'rc-pending-text' },
              h('div', { className: 'rc-pending-title' }, tx('pendingMissingTitle')),
              h('div', { className: 'rc-pending-desc' }, tx('pendingMissingDesc')),
            ),
            h(RcButton, {
              variant: 'outline', onClick: onApplyPending,
              disabled: busy !== '' || !model.canRebuild,
              'aria-busy': busy === 'advanced' ? 'true' : undefined,
            }, busy === 'advanced' ? tx('rebuildingConfig') : tx('rebuildConfig')),
          );
        }
        const applyErr = writeError && writeError.scope === 'apply' ? writeError : null;
        if (!model.pending && !applyErr) return null;
        const hasErr = !!applyErr;
        const applying = busy === 'apply';
        const children = [];
        if (model.pending) {
          children.push(h('div', { key: 't', className: 'rc-pending-title' }, tx('pendingTitle')));
          children.push(h('div', { key: 'd', className: 'rc-pending-desc' }, tx(model.pendingDescKey)));
        }
        if (applyErr) children.push(h('div', { key: 'e' }, renderWriteError(applyErr)));
        return h('div', {
          className: 'rc-pending' + (hasErr ? ' is-error' : ''), role: hasErr ? 'alert' : 'status',
          'aria-busy': applying ? 'true' : undefined,
        },
          h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: hasErr ? 'error' : 'warning' })),
          h('div', { className: 'rc-pending-text' }, children),
          model.pending ? h(RcButton, {
            variant: 'outline', onClick: onApplyPending,
            disabled: busy !== '' || !model.canApply,
            'aria-busy': applying ? 'true' : undefined,
          }, applying ? (slowBusy ? tx('pendingRecovering') : tx('pendingApplying')) : tx('pendingApply')) : null,
        );
      }

      function renderScanCard() {
        const cardLabel = tx('scanTitle');
        if (!model.running) {
          return h('section', { className: 'rc-card', 'aria-label': cardLabel },
            h('div', { className: 'rc-card-head' }, h('h3', { className: 'rc-card-title' }, cardLabel)),
            h('div', { className: 'rc-empty' },
              h('p', { className: 'rc-empty-title' }, tx('runningFailedTitle')),
              h('p', { className: 'rc-hint' }, tx(model.runningReasonKey)),
              h('div', { className: 'rc-empty-actions' },
                h(RcButton, { variant: 'ghost', size: 'sm', onClick: openDiag, disabled: busy !== '' }, tx('diagRun')),
              ),
            ),
          );
        }
        const addresses = model.addresses;
        const hasEntry = addresses.length > 0;
        const expires = formatExpiry(status.pairExpiresAt, lang);
        const head = h('div', { className: 'rc-card-head' },
          h('h3', { className: 'rc-card-title' }, cardLabel),
          hasEntry ? h('div', { className: 'rc-card-actions' },
            expires ? h('span', { className: 'rc-meta', role: 'timer' }, tx('expiresAt', { time: expires })) : null,
            h(RcButton, {
              variant: 'outline', className: 'rc-refresh', onClick: onRefreshQr, disabled: busy !== '',
              'aria-describedby': 'rc-scan-hint', 'aria-busy': busy === 'refresh' ? 'true' : undefined,
            }, busy === 'refresh' ? tx('refreshing') : tx('refresh')),
          ) : null,
        );
        let body = null;
        if (!hasEntry) {
          let reasonKey = 'entryEmptyNoAddr';
          if (model.editable && model.lanAccess === 'loopback') reasonKey = 'entryEmptyLanOff';
          else if (model.editable && model.lanAccess === 'custom') reasonKey = 'entryEmptyCustom';
          const showEnable = model.editable && model.lanAccess === 'loopback' && !model.invalid && !model.readOnly && !model.conflict;
          const disableTitle = !model.canWrite && model.blocked ? tx('pendingBlocked') : undefined;
          body = h('div', { className: 'rc-empty' },
            h('p', { className: 'rc-empty-title' }, tx('entryEmptyTitle')),
            h('p', { className: 'rc-hint' }, tx(reasonKey)),
            (model.editable && (model.readOnly || model.invalid))
              ? h('p', { className: 'rc-hint' }, tx(model.invalid ? 'configInvalid' : 'configReadonly'))
              : null,
            h('div', { className: 'rc-empty-actions' },
              showEnable ? h(RcButton, {
                variant: 'outline', onClick: function () { onToggleLan(true); },
                disabled: busy !== '' || !model.canWrite, title: disableTitle,
              }, busy === 'lan' ? (slowBusy ? tx('pendingRecovering') : tx('pendingApplying')) : tx('enableLan')) : null,
              model.runNotices.length ? null : h(RcButton, { variant: 'ghost', size: 'sm', onClick: openDiag, disabled: busy !== '' }, tx('diagRun')),
            ),
          );
        } else {
          const index = Math.min(Math.max(0, entryIndex), addresses.length - 1);
          const current = addresses[index] || {};
          const url = current && current.url ? current.url : '';
          const key = 'addr-' + (current.address || index);
          const label = entryLabel(current.label, current.address, lang);
          const multi = addresses.length > 1;
          let slot = null;
          if (multi) {
            const options = addresses.map(function (a, i) {
              return { value: 'entry-' + i, label: entryLabel(a.label, a.address, lang).split(' · ').pop() };
            });
            slot = h(RcSegmentedControl, {
              id: 'rc-entry', label: cardLabel, value: 'entry-' + index, options: options,
              onChange: function (next) {
                const i = parseInt(String(next).slice('entry-'.length), 10);
                if (Number.isFinite(i)) setEntryIndex(i);
              },
            });
          } else {
            slot = h('p', { className: 'rc-entry-name' }, label);
          }
          const panelProps = multi ? {
            id: 'rc-entry-entry-' + index + '-panel', role: 'tabpanel',
            'aria-labelledby': 'rc-entry-entry-' + index,
          } : {};
          body = h(React.Fragment, null,
            h('div', { className: 'rc-hint-row' },
              h('p', { id: 'rc-scan-hint', className: 'rc-hint rc-scan-hint' }, tx('scanHint')),
              model.runNotices.length ? null : h(RcButton, { variant: 'ghost', size: 'sm', onClick: openDiag, disabled: busy !== '' }, tx('diagRun')),
            ),
            h('div', { className: 'rc-entry-slot' }, slot),
            h('div', Object.assign({ className: 'rc-entry' }, panelProps),
              h('div', { className: 'rc-qr', role: 'img', 'aria-label': label },
                current.qrSvg
                  ? h('div', { dangerouslySetInnerHTML: { __html: current.qrSvg } })
                  : h('div', { className: 'rc-qr-fallback' }, tx('qrMissing')),
              ),
              h('div', { className: 'rc-link' },
                h('div', { className: 'rc-link-box' }, h('code', {}, url)),
                h(RcButton, {
                  variant: 'outline', className: 'rc-copy', disabled: !url,
                  'aria-label': tx('copyEntryLabel', { entry: label }),
                  onClick: function () { onCopy(key, url); },
                }, copiedKey === key ? tx('copied') : tx('copy')),
              ),
            ),
          );
        }
        return h('section', { className: 'rc-card', 'aria-label': cardLabel },
          head,
          body,
          model.tunnelStopped ? h('div', { className: 'rc-warn-line' },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'warning' })),
            h('span', { className: 'rc-warn-text' }, tx('tunnelStopped')),
          ) : null,
        );
      }

      function renderLanRow() {
        const rowBusy = busy === 'lan';
        const lanErr = writeError && writeError.scope === 'lan' ? writeError : null;
        const blockedNote = model.blocked && !model.lanPending;
        const descKey = model.lanDescKey;
        const showInline = model.lanPending && model.canApply;
        const describedBy = 'rc-lan-desc' + (blockedNote ? ' rc-lan-blocked' : '');
        const checked = model.lanCustom ? model.lanReachable : model.lanDiskOn;
        const disabled = busy !== '' || !model.canWrite || model.lanCustom;
        const switchTitle = model.lanCustom
          ? tx('lanCustomDesc')
          : (model.blocked && !model.lanPending ? tx('pendingBlocked') : undefined);
        return h('div', { className: 'rc-row', 'aria-busy': rowBusy ? 'true' : undefined },
          h('div', { className: 'rc-row-text' },
            h('div', { className: 'rc-row-head' },
              h('span', { className: 'rc-row-label' }, tx('lanLabel')),
              rowBusy
                ? h('span', { className: 'rc-row-status', role: 'status', 'aria-live': 'polite', title: slowBusy ? tx('busyStillWorking') : undefined },
                    h(RcDot, { state: 'ongoing', size: 12 }),
                    h('span', null, tx('lanApplyBusy')),
                  )
                : (model.lanPending ? pendingTagNode() : null),
            ),
            h('div', { id: 'rc-lan-desc', className: 'rc-row-desc rc-lan-desc rc-desc-inline' },
              h('span', null, tx(descKey)),
              showInline ? inlineApplyNode() : null,
            ),
            blockedNote ? h('p', { id: 'rc-lan-blocked', className: 'rc-row-note' }, tx('pendingBlocked')) : null,
            lanErr ? renderWriteError(lanErr, !model.recoveryMode) : null,
            h('div', { className: 'rc-lan-address' + (model.showAddressLine && !model.lanAddress ? ' is-missing' : '') },
              model.showAddressLine
                ? (model.lanAddress
                  ? tx(model.lanAddressKind === 'tailscale' ? 'tailscaleAddress' : 'lanAddress', { address: model.lanAddress })
                  : tx('lanNoAddress'))
                : '',
            ),
          ),
          h(RcSwitch, {
            checked: checked, disabled: disabled, label: tx('lanLabel'), title: switchTitle,
            describedBy: describedBy,
              onChange: function (next) { onToggleLan(next); },
          }),
        );
      }

      function renderAccessRow() {
        const rowBusy = busy === 'access';
        const accessErr = writeError && writeError.scope === 'access' ? writeError : null;
        const blockedNote = model.blocked && !model.accessPending;
        const descKey = model.accessDescKey;
        const showInline = model.accessPending && model.canApply && !model.showM2;
        const describedBy = 'rc-access-desc' + (blockedNote ? ' rc-access-blocked' : '');
        const disabled = busy !== '' || !model.canWrite;
        const switchTitle = model.blocked && !model.accessPending ? tx('pendingBlocked') : undefined;
        const parts = [];
        parts.push(h('div', { key: 'row', className: 'rc-row', 'aria-busy': rowBusy ? 'true' : undefined },
          h('div', { className: 'rc-row-text' },
            h('div', { className: 'rc-row-head' },
              h('span', { className: 'rc-row-label' }, tx('accessLabel')),
              rowBusy
                ? h('span', { className: 'rc-row-status', role: 'status', 'aria-live': 'polite', title: slowBusy ? tx('busyStillWorking') : undefined },
                    h(RcDot, { state: 'ongoing', size: 12 }),
                    h('span', null, tx('accessSaveBusy')),
                  )
                : ((model.accessPending || model.codePending) ? pendingTagNode() : null),
            ),
            h('div', { id: 'rc-access-desc', className: 'rc-row-desc rc-desc-inline' },
              h('span', null, tx(descKey)),
              showInline ? inlineApplyNode() : null,
            ),
            blockedNote ? h('p', { id: 'rc-access-blocked', className: 'rc-row-note' }, tx('pendingBlocked')) : null,
            accessErr ? renderWriteError(accessErr, !model.recoveryMode) : null,
          ),
          h(RcSwitch, {
            checked: model.accessDiskEnabled, disabled: disabled, label: tx('accessLabel'), title: switchTitle,
            describedBy: describedBy,
            onChange: function (next) { onToggleAccess(next); },
          }),
        ));
        if (model.showPublicWarn) {
          parts.push(h('div', { key: 'pubwarn', className: 'rc-warn-line' },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'warning' })),
            h('span', { className: 'rc-warn-text' }, tx('accessPublicWarn')),
          ));
        }
        if (model.showM2) {
          const m2Inline = model.canApply && (model.accessPending || model.codePending);
          let m2DescKey = 'accessM2LanOff';
          if (!model.accessCodeApplied) m2DescKey = model.readOnly ? 'configReadonly' : 'accessM2NoCode';
          else if (model.lanCustom && !model.lanAppliedOn) m2DescKey = 'accessM2LanCustom';
          else if (model.lanAppliedOn) m2DescKey = 'accessM2NoAddr';
          else if (model.lanPending) m2DescKey = 'accessM2LanPending';
          parts.push(h('div', { key: 'm2', className: 'rc-note-block', role: 'status' },
            h('p', { className: 'rc-note-title' }, tx('accessM2Title')),
            h('p', { className: 'rc-note-desc rc-desc-inline' },
              h('span', null, tx(m2DescKey)),
              m2Inline ? inlineApplyNode() : null,
            ),
          ));
        }
        if (model.codePending && model.showCodeArea) {
          parts.push(h('div', { key: 'codepending', className: 'rc-note-line' },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'warning' })),
            h('span', { className: 'rc-desc-inline' },
              h('span', null, tx('pendingCodeNote')),
              inlineApplyNode(),
            ),
          ));
        }
        if (model.showCodeArea) {
          parts.push(renderCodeBlock(true, 'secret'));
        }
        return h(React.Fragment, null, parts);
      }

      function renderCodeBlock(allowChange, key) {
        const changeDisabled = busy !== '' || !model.canWrite;
        return h('div', { key: key, className: 'rc-secret' },
          h('div', {
            className: 'rc-code', role: 'img',
            'aria-label': showCode ? tx('codeShownLabel', { code: model.accessCodeApplied }) : tx('codeHiddenLabel'),
          }, showCode ? model.accessCodeApplied : '••••••'),
          h('div', { className: 'rc-code-actions' },
            h(RcButton, {
              variant: 'ghost', className: 'rc-code-toggle',
              'aria-label': showCode ? tx('codeHideAria') : tx('codeShowAria'),
              onClick: function () { setShowCode(!showCode); },
            }, showCode ? tx('codeHide') : tx('codeShow')),
            h(RcButton, {
              variant: 'outline', className: 'rc-copy',
              'aria-label': tx('copyCodeLabel'), disabled: !model.accessCodeApplied,
              onClick: function () { onCopy('code', model.accessCodeApplied); },
            }, copiedKey === 'code' ? tx('copied') : tx('copy')),
            allowChange ? h(RcButton, {
              variant: 'ghost', className: 'rc-change',
              'aria-label': tx('changeCodeAria'), disabled: changeDisabled,
              title: model.blocked ? tx('pendingBlocked') : tx('changeTitle'),
              onClick: openChangeCode,
            }, tx('changeCode')) : null,
          ),
        );
      }

      function renderLegacyAccess() {
        if (!model.running) return h('p', { className: 'rc-hint' }, tx('accessUnavailRunning'));
        if (model.accessEnabledApplied && model.accessCodeApplied) {
          return renderCodeBlock(false);
        }
        return h('p', { className: 'rc-hint' }, tx('accessDesc'));
      }

      function renderLanAccessCard() {
        const cardTitle = model.editable ? tx('lanAccessTitle') : tx('accessTitle');
        const children = [];
        if (model.editable) {
          children.push(h(React.Fragment, { key: 'lan' }, renderLanRow()));
          children.push(h('hr', { key: 'divider', className: 'rc-divider' }));
          children.push(h(React.Fragment, { key: 'access' }, renderAccessRow()));
        } else {
          children.push(h(React.Fragment, { key: 'access' }, renderLegacyAccess()));
        }
        return h('section', { className: 'rc-card', 'aria-label': cardTitle },
          h('div', { className: 'rc-card-head' }, h('h3', { className: 'rc-card-title' }, cardTitle)),
          children,
        );
      }

      function deviceNameText(device) {
        const raw = device && device.name !== undefined && device.name !== null ? String(device.name).trim() : '';
        return raw && raw !== '设备' ? raw : tx('deviceFallback');
      }

      function renderDevicesCard() {
        const devices = model.devices;
        let emptyKey = 'noDevicesNoEntry';
        if (model.addresses.length > 0) {
          emptyKey = (model.accessEnabledApplied && model.accessUsable) ? 'noDevicesPairedAccess' : 'noDevicesPaired';
        }
        return h('section', { className: 'rc-card', 'aria-label': tx('devicesTitle') },
          h('div', { className: 'rc-card-head' },
            h('h3', { className: 'rc-card-title' }, tx('devicesTitle')),
            h('span', { className: 'rc-count' }, h(RcTag, { tone: 'neutral' }, String(devices.length))),
          ),
          devices.length === 0
            ? h('p', { className: 'rc-hint' }, tx(emptyKey))
            : h('ul', { className: 'rc-devices' }, devices.map(function (d) {
              const meta = [
                tx('lastUsed', { time: formatWhen(d.lastSeenAt, lang) }) || '',
                tx('pairedOn', { date: formatDate(d.createdAt, lang) }) || '',
              ].filter(Boolean).join(' · ');
              const name = deviceNameText(d);
              // The device holding the panel cannot close its own panel or
              // unpair itself: the way back is the computer, which is the one
              // place a remote operator may not have at hand.
              const isSelf = !!selfDeviceId && d.id === selfDeviceId;
              return h('li', { className: 'rc-device', key: d.id },
                h('div', { className: 'rc-device-info' },
                  h('div', { className: 'rc-device-name' }, name),
                  meta ? h('div', { className: 'rc-device-meta' }, meta) : null,
                ),
                h('div', { className: 'rc-device-actions' },
                  isSelf
                    ? h('span', { className: 'rc-device-panel', title: tx('selfDeviceHint') }, tx('selfDevice'))
                    : h(React.Fragment, null,
                      h('span', { className: 'rc-device-panel' }, tx('panelLabel')),
                      h(RcSwitch, {
                        checked: d.panelAccess === true,
                        disabled: busy !== '',
                        label: tx('panelToggleAria', { name: name }),
                        onChange: function (next) { if (!busyRef.current) onSetDevicePanel(d, !!next); },
                      }),
                      h(RcButton, {
                        variant: 'ghost', className: 'rc-danger',
                        'aria-label': tx('removeAria', { name: name }),
                        disabled: busy !== '',
                        onClick: function () { if (!busyRef.current) { setRemoveError(''); setPendingRemove(d); } },
                      }, tx('remove')),
                    ),
                ),

              );
            })),
          devices.length > 0 ? h('p', { className: 'rc-hint rc-device-hint' }, tx('devicePanelHint')) : null,
        );
      }

      function renderPowerCard() {
        const awake = status.keepAwake && typeof status.keepAwake === 'object' ? status.keepAwake : null;
        if (!awake) return null;
        const unsupported = awake.supported === false;
        const awakeOn = !!awake.enabled;
        const active = !!awake.active;
        const lockedReason = unsupported ? tx('awakeUnsupported') : '';
        const inactive = awakeOn && !active && !unsupported;
        const awakeBusy = busy === 'awake';
        return h('section', { className: 'rc-card', 'aria-label': tx('powerTitle') },
          h('div', { className: 'rc-card-head' }, h('h3', { className: 'rc-card-title' }, tx('powerTitle'))),
          h('div', { className: 'rc-row', 'aria-busy': awakeBusy ? 'true' : undefined },
            h('div', { className: 'rc-row-text' },
              h('span', { className: 'rc-row-label' }, tx('awakeLabel')),
              h('p', { id: 'rc-awake-desc', className: 'rc-row-desc' }, unsupported ? lockedReason : tx('awakeDesc')),
            ),
            h(RcSwitch, {
              checked: awakeOn,
              disabled: busy !== '' || unsupported,
              label: tx('awakeLabel'),
              title: lockedReason || undefined,
              describedBy: 'rc-awake-desc',
              onChange: function (next) { onToggleAwake(next); },
            }),
          ),
          inactive ? h('p', { className: 'rc-switch-note', role: 'status' }, tx('awakeInactive')) : null,
          awakeError ? h('p', { className: 'rc-row-error', role: 'alert' }, awakeError) : null,
        );
      }

      function renderFilesCard() {
        return h('section', { className: 'rc-card', 'aria-label': tx('filesTitle') },
          h('div', { className: 'rc-card-head' }, h('h3', { className: 'rc-card-title' }, tx('filesTitle'))),
          h('ul', { className: 'rc-file-list' },
            h('li', { className: 'rc-file' },
              h('div', { className: 'rc-file-label' }, tx('configLabel')),
              h('div', { className: 'rc-file-path' }, status.configPath || '—'),
            ),
            h('li', { className: 'rc-file' },
              h('div', { className: 'rc-file-label' }, tx('stateLabel')),
              h('div', { className: 'rc-file-path' }, status.statePath || '—'),
            ),
          ),
        );
      }

      function renderAdvancedCard() {
        const view = config;
        const editableDraft = draft || draftFromConfig(view);
        const dirty = draftIsDirty(editableDraft, view);
        const conflictNow = conflict;
        const disabled = busy !== '' || !model.canWrite;
        const busyAdv = busy === 'advanced';
        const changesNow = dirty ? draftChanges(editableDraft, view) : {};
        const willRestart = changesNow.port !== undefined || model.hasRestartPending;
        const busyLabel = slowBusy ? tx('pendingRecovering') : (willRestart ? tx('advSaving') : tx('advSavingLive'));
        const children = [];
        children.push(h('p', { key: 'intro', className: 'rc-adv-intro' }, tx('advIntro')));
        if (model.readOnly) children.push(h('p', { key: 'ro', className: 'rc-row-note' }, tx('advReadOnlyReason')));
        else if (model.invalid) children.push(h('p', { key: 'inv', className: 'rc-row-note' }, tx('configInvalid')));
        else if (model.safeMode) children.push(h('p', { key: 'safe', className: 'rc-row-note' }, tx('configSafeMode')));
        if (model.pending && model.canApply && !conflictNow) {
          children.push(h('div', { key: 'advpending', className: 'rc-adv-pending' },
            h('span', null, tx('advPending')),
            inlineApplyNode(),
          ));
        }
        if (writeError && writeError.scope === 'advanced') {
          children.push(h('div', { key: 'advErr', className: 'rc-adv-errors' }, renderWriteError(writeError, !model.recoveryMode)));
        }

        const entries = editableDraft.publicEntries || [];
        const urlItems = entries.map(function (entry, i) {
          const urlErr = fieldErrors['url-' + i];
          const labelErr = fieldErrors['label-' + i];
          return h('div', { className: 'rc-adv-url-item', key: 'pub-' + i },
            h('div', { className: 'rc-adv-url-head' },
              h('label', { className: 'rc-adv-sublabel', htmlFor: 'rc-adv-url-' + i }, tx('advPublicUrlLabel')),
              h(RcButton, {
                variant: 'ghost', size: 'sm', className: 'rc-danger rc-adv-remove',
                'aria-label': tx('advPublicRemoveAria', { n: i + 1 }), disabled: disabled,
                onClick: function () { removePublicEntry(i); },
              }, tx('advRemove')),
            ),
            h(RcInput, {
              id: 'rc-adv-url-' + i, type: 'url', value: entry.url || '',
              placeholder: tx('advPublicUrlPlaceholder'),
              'aria-label': tx('advPublicUrlAria', { n: i + 1 }),
              'aria-invalid': urlErr ? 'true' : undefined,
              'aria-describedby': urlErr ? ('rc-adv-url-' + i + '-err') : undefined,
              autoComplete: 'off', spellCheck: false, disabled: disabled, invalid: !!urlErr,
              onChange: function (e) { setPublicEntry(i, 'url', e && e.target ? e.target.value : ''); },
            }),
            h('label', { className: 'rc-adv-sublabel', htmlFor: 'rc-adv-label-' + i }, tx('advPublicLabelLabel')),
            h(RcInput, {
              id: 'rc-adv-label-' + i, type: 'text', value: entry.label || '',
              placeholder: tx('advPublicLabelPlaceholder'),
              'aria-label': tx('advPublicLabelAria', { n: i + 1 }),
              'aria-invalid': labelErr ? 'true' : undefined,
              'aria-describedby': labelErr ? ('rc-adv-label-' + i + '-err') : undefined,
              autoComplete: 'off', maxLength: 64, disabled: disabled, invalid: !!labelErr,
              onChange: function (e) { setPublicEntry(i, 'label', e && e.target ? e.target.value : ''); },
            }),
            urlErr ? h('p', { id: 'rc-adv-url-' + i + '-err', className: 'rc-field-error', role: 'alert' }, tx(urlErr.key, urlErr.params)) : null,
            labelErr ? h('p', { id: 'rc-adv-label-' + i + '-err', className: 'rc-field-error', role: 'alert' }, tx(labelErr.key, labelErr.params)) : null,
          );
        });
        const groupErr = (!entries.length && (fieldErrors['url-0'] || fieldErrors['label-0']))
          ? h('p', { className: 'rc-field-error', role: 'alert' }, tx((fieldErrors['url-0'] || fieldErrors['label-0']).key))
          : null;
        if (viewValue(view, 'publicBaseUrls') !== undefined || viewValue(view, 'publicLabels') !== undefined) {
          children.push(h('section', { key: 'pub', className: 'rc-adv-group', 'aria-label': tx('advPublicGroup') },
            h('div', { className: 'rc-adv-group-head' },
              h('h4', { className: 'rc-adv-group-title' }, tx('advPublicGroup')),
              h(RcButton, { variant: 'ghost', size: 'sm', className: 'rc-adv-add', 'aria-label': tx('advAddAria'), disabled: disabled, onClick: addPublicEntry }, tx('advAdd')),
            ),
            h('div', { className: 'rc-adv-url-list' },
              entries.length ? urlItems : h('p', { className: 'rc-hint' }, tx('advPublicEmpty')),
            ),
            groupErr,
            h('p', { className: 'rc-adv-helper' }, tx('advPublicHelper')),
          ));
        }

        function fieldBlock(key, labelKey, hintKey, inputId, valueKey, unitKey, extraNode) {
          const err = fieldErrors[key];
          const hintId = inputId + '-hint';
          const errId = inputId + '-err';
          const describedBy = hintId + (err ? ' ' + errId : '');
          let unitText = '';
          if (unitKey) {
            const rawUnit = editableDraft[valueKey] === undefined || editableDraft[valueKey] === null ? '' : String(editableDraft[valueKey]).trim();
            const singularKey = unitKey === 'advUnitDays' ? 'advUnitDay' : (unitKey === 'advUnitMinutes' ? 'advUnitMinute' : '');
            unitText = tx(singularKey && rawUnit !== '' && Number(rawUnit) === 1 ? singularKey : unitKey);
          }
          return h('div', { className: 'rc-adv-field-block', key: valueKey },
            h('div', { className: 'rc-adv-field' },
              h('div', { className: 'rc-adv-text' },
                h('label', { className: 'rc-adv-field-label', htmlFor: inputId }, tx(labelKey)),
                h('p', { id: hintId, className: 'rc-adv-field-hint' }, tx(hintKey)),
              ),
              h('div', { className: 'rc-adv-control' },
                h(RcInput, {
                  id: inputId, type: 'text', inputMode: 'numeric', autoComplete: 'off',
                  className: 'rc-adv-num',
                  value: editableDraft[valueKey] === undefined || editableDraft[valueKey] === null ? '' : String(editableDraft[valueKey]),
                  'aria-invalid': err ? 'true' : undefined,
                  'aria-describedby': describedBy,
                  disabled: disabled, invalid: !!err,
                  onChange: function (e) {
                    const raw = e && e.target ? String(e.target.value) : '';
                    setDraftField(valueKey, raw.replace(/\D+/g, '').slice(0, 5));
                  },
                }),
                unitText ? h('span', { className: 'rc-adv-unit' }, unitText) : null,
              ),
            ),
            extraNode || null,
            err ? h('p', { id: errId, className: 'rc-field-error', role: 'alert' }, tx(err.key, err.params)) : null,
          );
        }
        const portFallbackNode = model.portFallback
          ? h('p', { className: 'rc-adv-fallback' }, tx('advPortFallback', { effective: model.effectivePort, requested: model.requestedPort }))
          : null;
        const ageRaw = String(editableDraft.deviceMaxAgeDays === undefined || editableDraft.deviceMaxAgeDays === null ? '' : editableDraft.deviceMaxAgeDays).trim();
        const ageVal = /^\d+$/.test(ageRaw) ? Number(ageRaw) : null;
        let ageWarn = null;
        if (ageVal !== null && model.deviceMaxAgeApplied !== null && ageVal < model.deviceMaxAgeApplied && model.devices.length > 0) {
          const approx = estimateExpiredDevices(model.devices, ageVal, Date.now());
          ageWarn = h('div', { className: 'rc-warn-line' },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'warning' })),
            h('span', { className: 'rc-warn-text' }, tx(ageVal === 1 ? 'advDeviceMaxAgeWarnOne' : 'advDeviceMaxAgeWarn', { n: ageVal })
              + (approx !== null && approx > 0 ? (lang === 'zh' ? '' : ' ') + tx('advDeviceMaxAgeApprox', { k: approx }) : '')),
          );
        }
        const networkFields = [];
        if (viewValue(view, 'port') !== undefined) {
          networkFields.push(fieldBlock('port', 'advPort', 'advPortHint', 'rc-adv-port', 'port', null, portFallbackNode));
        }
        if (viewValue(view, 'pairTtlMinutes') !== undefined) {
          networkFields.push(fieldBlock('pairTtlMinutes', 'advPairTtl', 'advPairTtlHint', 'rc-adv-ttl', 'pairTtlMinutes', 'advUnitMinutes', null));
        }
        if (viewValue(view, 'deviceMaxAgeDays') !== undefined) {
          networkFields.push(fieldBlock('deviceMaxAgeDays', 'advDeviceMaxAge', 'advDeviceMaxAgeHint', 'rc-adv-age', 'deviceMaxAgeDays', 'advUnitDays', ageWarn));
        }
        if (networkFields.length) {
          children.push(h('section', { key: 'net', className: 'rc-adv-group', 'aria-label': tx('advNetworkGroup') },
            h('div', { className: 'rc-adv-group-head' }, h('h4', { className: 'rc-adv-group-title' }, tx('advNetworkGroup'))),
            h('div', { className: 'rc-adv-fields' }, networkFields),
          ));
        }

        const allowPub = !!viewValue(view, 'allowPublicAccessCode');
        const hasAllowPub = viewValue(view, 'allowPublicAccessCode') !== undefined;
        const bindRaw = viewValue(view, 'bind');
        let bindValue = tx('advBindAuto');
        if (model.lanAccess === 'loopback') bindValue = tx('advBindLoopback');
        else if (model.lanAccess === 'custom') bindValue = tx('advBindCustom', { bind: Array.isArray(bindRaw) ? bindRaw.join(', ') : String(bindRaw || '—') });
        let tunnelItems = Array.isArray(status.tunnels) ? status.tunnels.filter(function (t) {
          return t && t.configured !== false && (t.configured === true || t.script || t.name);
        }) : [];
        if (!tunnelItems.length) {
          const script = viewValue(view, 'tunnelScript') || '';
          const extra = viewValue(view, 'tunnels');
          if (script) tunnelItems = [{ script: script }];
          else if (Array.isArray(extra) && extra.length) tunnelItems = extra;
        }
        let tunnelText = tx('advTunnelsNone');
        if (tunnelItems.length) {
          const first = tunnelItems[0] || {};
          const script = first.script || viewValue(view, 'tunnelScript') || '';
          let text = script ? tx('advTunnelsScript', { path: script }) : tx('advTunnelsConfigured', { n: tunnelItems.length });
          if (tunnelItems.length > 1) text += ' · ' + tx('advTunnelsMore', { n: tunnelItems.length - 1 });
          tunnelText = text;
        }
        const upSource = String(viewValue(view, 'upstreamSource') || '');
        const upText = /config|file/i.test(upSource) ? tx('advUpstreamConfig') : tx('advUpstreamAuto');
        const unknownCount = (view && view.preservedUnknownKeys ? view.preservedUnknownKeys.length : 0) || numOr(viewValue(view, 'unknownFieldCount'), 0);
        const logLevel = viewValue(view, 'logLevel');
        const roRows = [];
        if (hasAllowPub) {
          roRows.push(h('div', { className: 'rc-ro-row', key: 'pub' },
            h('dt', null, tx('advAllowPublic')),
            h('dd', { className: allowPub ? 'rc-warn-text' : undefined }, allowPub ? tx('advAllowPublicOn') : tx('advAllowPublicOff')),
          ));
        }
        if (viewValue(view, 'lanAccess') !== undefined || bindRaw !== undefined) {
          roRows.push(h('div', { className: 'rc-ro-row', key: 'bind' },
            h('dt', null, tx('advBind')), h('dd', null, bindValue),
          ));
        }
        const hasTunnels = Array.isArray(status.tunnels) || viewValue(view, 'tunnelScript') !== undefined || Array.isArray(viewValue(view, 'tunnels'));
        if (hasTunnels) {
          roRows.push(h('div', { className: 'rc-ro-row', key: 'tunnels' },
            h('dt', null, tx('advTunnels')), h('dd', null, tunnelText),
          ));
        }
        if (viewValue(view, 'upstream') !== undefined || viewValue(view, 'upstreamSource') !== undefined) {
          roRows.push(h('div', { className: 'rc-ro-row', key: 'upstream' },
            h('dt', null, tx('advUpstream')), h('dd', null, upText),
          ));
        }
        if (status.enabled === false || viewValue(view, 'enabled') === false) {
          roRows.push(h('div', { className: 'rc-ro-row', key: 'enabled' },
            h('dt', null, tx('advEnabledLabel')), h('dd', null, tx('advEnabledValue')),
          ));
        }
        children.push(h('section', { key: 'sec', className: 'rc-adv-group', 'aria-label': tx('advSecurityGroup') },
          h('div', { className: 'rc-adv-group-head' }, h('h4', { className: 'rc-adv-group-title' }, tx('advSecurityGroup'))),
          h('dl', { className: 'rc-ro-list' }, roRows),
          allowPub ? h('p', { className: 'rc-adv-warning rc-warn-text' }, tx('advAllowPublicWarn')) : null,
          unknownCount > 0 ? h('p', { className: 'rc-ro-note' }, tx('advUnknown', { n: unknownCount })) : null,
          (logLevel !== undefined && logLevel !== null && logLevel !== '') ? h('p', { className: 'rc-adv-footnote' }, tx('advLogLevel', { value: String(logLevel) })) : null,
          h('p', { className: 'rc-adv-external' }, tx('advExternal')),
        ));

        if (dirty || conflictNow || advSaved) {
          let statusText = tx('advDirty');
          let statusClass = 'rc-save-status';
          let descText = '';
          let actions = [];
          if (conflictNow) {
            statusText = tx('advConflictTitle');
            descText = tx('advConflictDesc');
            statusClass += ' is-error';
            actions = [h(RcButton, {
              key: 'reload', id: 'rc-adv-discard', variant: 'primary',
              disabled: busy !== '', onClick: onReloadConflict,
            }, tx('advConflictReload'))];
          } else if (dirty) {
            if (busyAdv) { statusText = busyLabel; statusClass += ' is-error'; }
            else if (model.readOnly) { statusText = tx('advReadOnlyReason'); statusClass += ' is-error'; }
            else if (model.invalid) { statusText = tx('configInvalid'); statusClass += ' is-error'; }
            else if (model.blocked) { statusText = tx('pendingBlocked'); }
            else { statusText = tx('advDirty'); }
            actions = [
              h(RcButton, { key: 'discard', variant: 'ghost', disabled: busy !== '', onClick: onDiscardDraft }, tx('advDiscard')),
              h(RcButton, {
                key: 'save', variant: 'primary',
                disabled: busy !== '' || model.blocked || !model.canWrite,
                'aria-busy': busyAdv ? 'true' : undefined,
                title: model.blocked ? tx('pendingBlocked') : undefined,
                onClick: onSaveAdvanced,
              }, busyAdv ? busyLabel : tx('advSave')),
            ];
          } else if (advSaved) {
            statusText = tx('advSaved');
            actions = [];
          }
          children.push(h('div', { key: 'save', className: 'rc-save-row', 'aria-busy': busyAdv ? 'true' : undefined },
            h('div', { className: statusClass, role: (busyAdv || conflictNow) ? 'status' : undefined },
              h('div', { className: 'rc-save-text' },
                h('span', null, statusText),
                descText ? h('span', { className: 'rc-save-desc' }, descText) : null,
              ),
            ),
            actions.length ? h('div', { className: 'rc-save-actions' }, actions) : null,
          ));
        }
        return h('section', {
          className: 'rc-card rc-adv-card', id: 'rc-advanced-panel',
          'aria-label': tx('advTitle'), ref: advancedCardRef,
        }, children);
      }

      function renderAdvanced() {
        if (!model.editable) return null;
        const view = config;
        const editableDraft = draft || draftFromConfig(view);
        const dirty = draftIsDirty(editableDraft, view);
        const publicCount = publicBaseUrlsOf(view).length;
        const summary = conflict
          ? tx('advConflictSummary')
          : (dirty
            ? tx('advDirty')
            : (model.portFallback
              ? tx('advSummaryFallback', { port: model.effectivePort, requested: model.requestedPort, count: publicCount })
              : tx('advSummary', { port: model.effectivePort, count: publicCount })));
        return h('div', { className: 'rc-adv', id: 'rc-advanced' },
          h('button', {
            type: 'button', className: 'rc-adv-toggle',
            'aria-expanded': advancedOpen ? 'true' : 'false',
            'aria-controls': 'rc-advanced-panel',
            onClick: function () { setAdvancedOpen(function (v) { return !v; }); },
          },
            h('span', { className: 'rc-adv-toggle-title' }, tx('advTitle')),
            h('span', { className: 'rc-adv-summary' + (dirty || conflict ? ' is-dirty' : '') }, summary),
            (!dirty && !conflict && model.advPending) ? pendingTagNode() : null,
            h('span', { className: 'rc-adv-chevron', 'aria-hidden': 'true' }),
          ),
          advancedOpen ? renderAdvancedCard() : null,
        );
      }

      function renderRemoveDialog() {
        if (!pendingRemove) return null;
        const revokingNow = busy === 'revoke';
        const name = deviceNameText(pendingRemove);
        return h(RcModal, {
          open: true,
          onClose: closeRemoveModal,
          title: tx('removeTitle'),
          closeLabel: tx('close'),
          tone: 'warning',
          className: 'rc-modal-shell',
          contentClassName: 'rc-modal-content',
          footer: [
            h(RcButton, {
              key: 'cancel', variant: 'outline', 'data-modal-autofocus': '',
              disabled: revokingNow,
              onClick: closeRemoveModal,
            }, tx('cancel')),
            h(RcButton, {
              key: 'remove', variant: 'primary', className: 'rc-confirm-danger',
              disabled: revokingNow,
              'aria-busy': revokingNow ? 'true' : undefined,
              onClick: function () { onRevoke(pendingRemove); },
            }, revokingNow ? tx('removingDevice') : tx('remove')),
          ],
        },
          h('p', { className: 'rc-confirm-text' }, tx('removeDesc')),
          h('div', { className: 'rc-confirm-device' },
            h('div', { className: 'rc-device-name' }, name),
            h('div', { className: 'rc-device-meta' }, [
              tx('lastUsed', { time: formatWhen(pendingRemove.lastSeenAt, lang) }) || '',
              tx('pairedOn', { date: formatDate(pendingRemove.createdAt, lang) }) || '',
            ].filter(Boolean).join(' · ')),
          ),
          h('div', { className: 'rc-confirm-notes' },
            h('p', { className: 'rc-confirm-note' }, tx('removeStillPair')),
            h('p', { className: 'rc-confirm-note' }, tx('removeAlsoChange')),
          ),
          removeError ? h('p', { id: 'rc-remove-error', className: 'rc-confirm-note is-error', role: 'alert', tabIndex: -1 }, removeError) : null,
        );
      }

      function renderCodeDialog() {
        if (!codeModal) return null;
        const codeBusy = busy === 'code';
        const err = codeModal.error;
        const localErr = !!(err && codeModal.invalid);
        return h(RcModal, {
          open: true,
          onClose: closeCodeModal,
          title: tx('changeTitle'),
          closeLabel: tx('close'),
          className: 'rc-modal-shell',
          contentClassName: 'rc-modal-content',
          footer: [
            h(RcButton, { key: 'cancel', variant: 'outline', disabled: codeBusy, onClick: closeCodeModal }, tx('cancel')),
            h(RcButton, {
              key: 'save', variant: 'primary', disabled: codeBusy,
              'aria-busy': codeBusy ? 'true' : undefined,
              onClick: submitCodeChange,
            }, codeBusy ? tx('savingCode') : tx('saveAndChange')),
          ],
        },
          h('p', { className: 'rc-modal-desc' }, tx('changeDesc')),
          h('div', { className: 'rc-field' },
            h('label', { className: 'rc-field-label', htmlFor: 'rc-code-input' }, tx('newCodeLabel')),
            h('div', { className: 'rc-code-input-row' },
              h(RcInput, {
                id: 'rc-code-input', inputRef: codeInputRef, className: 'rc-code-input',
                type: 'text', inputMode: 'numeric', autoComplete: 'off', spellCheck: false,
                maxLength: 6, placeholder: tx('newCodePlaceholder'), value: codeModal.code || '',
                'aria-label': tx('newCodeLabel'),
                'aria-invalid': localErr ? 'true' : undefined,
                'aria-describedby': 'rc-code-hint rc-code-prefill' + (err ? ' rc-code-error' : ''),
                'data-modal-autofocus': '', disabled: codeBusy, invalid: localErr,
                onChange: function (e) {
                  const raw = e && e.target ? String(e.target.value) : '';
                  const nextCode = raw.replace(/\D+/g, '').slice(0, 6);
                  setCodeModal(function (prev) { return prev ? { code: nextCode, error: '', invalid: false, seq: prev.seq } : prev; });
                },
                onKeyDown: function (e) {
                  if (e && e.key === 'Enter') {
                    if (e.preventDefault) e.preventDefault();
                    if (!codeBusy) submitCodeChange();
                  }
                },
              }),
              h(RcButton, { variant: 'ghost', size: 'sm', onClick: regenerateCodeCandidate, disabled: codeBusy }, tx('regenerate')),
            ),
            h('p', { id: 'rc-code-hint', className: 'rc-field-hint' }, tx('changeHint')),
            h('p', { id: 'rc-code-prefill', className: 'rc-field-hint' }, tx('changePrefillNote')),
            err ? h('p', { id: 'rc-code-error', className: 'rc-field-error', role: 'alert', tabIndex: -1 }, err) : null,
          ),
        );
      }

      function confirmTitleKey() {
        if (confirm.kind === 'lan') return (confirm.changes && confirm.changes.lanAccess === 'loopback') ? 'confirmTitleLanOff' : 'confirmTitleLanOn';
        if (confirm.kind === 'access') return (confirm.changes && confirm.changes.accessCodeEnabled) ? 'confirmTitleAccessOn' : 'confirmTitleAccessOff';
        if (confirm.kind === 'code') return 'confirmTitleCode';
        if (confirm.kind === 'recover') return 'confirmTitleRecover';
        return 'confirmTitle';
      }
      function confirmPrimaryLabel(applying) {
        if (applying) return busy === 'code' ? tx('savingCode') : (slowBusy ? tx('pendingRecovering') : tx('pendingApplying'));
        if (confirm.kind === 'code') return tx('changeCode');
        if (confirm.kind === 'recover') return tx('safeModeRecover');
        return tx('confirmContinue');
      }

      function renderConfirmDialog() {
        if (!confirm) return null;
        const baseItems = confirmFieldItems(
          (confirm.fields || []).concat(confirm.pending || []),
          status, config, confirm.changes, appliedSnapRef.current
        );
        const items = confirm.kind === 'code'
          ? [{ field: 'accessCode', key: 'cCodeNew', params: {} }].concat(baseItems.filter(function (it) { return it.field !== 'accessCode'; }))
          : baseItems;
        const applying = busy === 'apply' || busy === 'advanced' || busy === 'lan' || busy === 'access' || busy === 'recover' || busy === 'code';
        const pendingNote = confirm.kind !== 'apply' && (confirm.pending || []).length > 0;
        return h(RcModal, {
          open: true,
          onClose: closeConfirm,
          title: tx(confirmTitleKey()),
          closeLabel: tx('close'),
          className: 'rc-modal-shell',
          contentClassName: 'rc-modal-content',
          footer: [
            h(RcButton, {
              key: 'cancel', variant: 'outline', 'data-modal-autofocus': '',
              disabled: busy !== '', onClick: closeConfirm,
            }, tx('confirmCancel')),
            h(RcButton, {
              key: 'ok', variant: 'primary', disabled: busy !== '',
              'aria-busy': applying ? 'true' : undefined,
              onClick: onConfirmContinue,
            }, confirmPrimaryLabel(applying)),
          ],
        },
          items.length ? h('ul', { className: 'rc-confirm-list' }, items.map(function (it, i) {
            return h('li', { key: it.field + '-' + i }, tx(it.key, it.params));
          })) : null,
          pendingNote ? h('p', { className: 'rc-confirm-note' }, tx('confirmNote')) : null,
          confirm.note ? h('p', { id: 'rc-confirm-note', className: 'rc-confirm-note is-error', role: 'alert', tabIndex: -1 }, confirm.note) : null,
        );
      }

      function renderDiagDialog() {
        if (!diag || !diag.open) return null;
        const dictTable = (DICT[lang] && DICT[lang].diagItems) || DICT.en.diagItems;
        const fallbackDiagDef = DICT.en.diagItems;
        const nodes = [];
        nodes.push(h('p', { key: 'hint', className: 'rc-modal-desc' }, tx('diagHint')));
        if (diag.loading) {
          nodes.push(h('div', { key: 'loading', className: 'rc-diag-loading', role: 'status', 'aria-busy': 'true' },
            h('span', { className: 'rc-dot-slot' }, h(RcDot, { state: 'ongoing' })),
            h('span', null, tx('diagBusy')),
          ));
        } else if (diag.error) {
          nodes.push(h('div', { key: 'err', className: 'rc-diag-verdict', 'data-tone': 'fail', role: 'alert' },
            h('span', { className: 'rc-diag-verdict-icon', 'aria-hidden': 'true' }, h(RcIcon, { name: 'errorCircle', size: 20 })),
            h('div', { className: 'rc-diag-verdict-text' },
              h('div', { className: 'rc-diag-verdict-title' }, tx('diagErrorTitle')),
              h('div', { className: 'rc-diag-verdict-sub' }, tx('diagFailed', { error: diag.error })),
            ),
          ));
          nodes.push(h('p', { key: 'err-next', className: 'rc-diag-next' }, tx('diagErrorNext')));
        } else if (!diag.items || !diag.items.length) {
          nodes.push(h('div', { key: 'empty', className: 'rc-diag-verdict', 'data-tone': 'info' },
            h('span', { className: 'rc-diag-verdict-icon', 'aria-hidden': 'true' }, h(RcIcon, { name: 'infoCircle', size: 20 })),
            h('div', { className: 'rc-diag-verdict-text' },
              h('div', { className: 'rc-diag-verdict-title' }, tx('diagEmptyTitle')),
            ),
          ));
          nodes.push(h('p', { key: 'empty-note', className: 'rc-diag-next' }, tx('diagEmpty')));
        } else {
          const counts = { fail: 0, warn: 0, info: 0, ok: 0, unknown: 0 };
          const rank = { fail: 0, warn: 1, info: 2, unknown: 3, ok: 4 };
          const keyed = diag.items.map(function (item, i) {
            const rawStatus = item && item.status;
            const bucket = rawStatus === 'ok' || rawStatus === 'warn' || rawStatus === 'fail' || rawStatus === 'info' ? rawStatus : 'unknown';
            counts[bucket] += 1;
            return { item: item, i: i, bucket: bucket };
          });
          keyed.sort(function (a, b) { return (rank[a.bucket] - rank[b.bucket]) || (a.i - b.i); });
          const remoteOff = keyed.length === 1 && keyed[0].item && keyed[0].item.code === 'remote.stopped';
          const allOk = !remoteOff && counts.fail === 0 && counts.warn === 0 && counts.info === 0 && counts.unknown === 0 && counts.ok > 0;
          let tone = 'ok';
          let iconName = 'checkCircle';
          let title = '';
          let sub = '';
          if (remoteOff) {
            tone = 'off';
            iconName = 'power';
            const def = dictTable['remote.stopped'] || fallbackDiagDef['remote.stopped'];
            title = fillTemplate(def.title, {});
            sub = tx('diagChecksSkipped');
          } else if (counts.fail > 0) {
            tone = 'fail';
            iconName = 'errorCircle';
            title = tx('diagFail', { count: counts.fail });
          } else if (counts.warn > 0) {
            tone = 'warn';
            iconName = 'warningTriangle';
            title = tx('diagWarn', { count: counts.warn });
          } else if (counts.info > 0 && counts.unknown === 0) {
            tone = 'info';
            iconName = 'infoCircle';
            title = tx('diagNoProblems');
          } else if (!allOk) {
            tone = 'info';
            iconName = 'infoCircle';
            title = tx('diagPartial');
          } else {
            tone = 'ok';
            iconName = 'checkCircle';
            title = tx('diagOk');
          }
          if (!remoteOff) {
            if (allOk) {
              sub = tx('diagAllCounts', { count: counts.ok });
            } else {
              const segs = [];
              if (counts.ok > 0) segs.push(tx('diagPassedCount', { count: counts.ok }));
              if (counts.fail > 0) segs.push(tx('diagFailedCount', { count: counts.fail }));
              if (counts.warn > 0) segs.push(tx('diagNeedsCount', { count: counts.warn }));
              if (counts.info > 0) segs.push(tx('diagOptionalCount', { count: counts.info }));
              if (counts.unknown > 0) segs.push(tx('diagUnrecognizedCount', { count: counts.unknown }));
              sub = segs.join(' · ');
            }
          }
          nodes.push(h('div', { key: 'sum', className: 'rc-diag-verdict', 'data-tone': tone, role: 'status' },
            h('span', { className: 'rc-diag-verdict-icon', 'aria-hidden': 'true' }, h(RcIcon, { name: iconName, size: 20 })),
            h('div', { className: 'rc-diag-verdict-text' },
              h('div', { className: 'rc-diag-verdict-title' }, title),
              sub ? h('div', { className: 'rc-diag-verdict-sub' }, sub) : null,
            ),
          ));
          nodes.push(h('div', { key: 'list-head', className: 'rc-diag-list-head' },
            h('span', { className: 'rc-diag-list-label' }, tx('diagListLabel')),
            h('span', { className: 'rc-diag-list-count' }, tx('diagItemsCount', { count: keyed.length })),
          ));
          const itemNodes = keyed.map(function (entry, i) {
            const item = entry.item;
            const bucket = entry.bucket;
            const code = item && item.code;
            let def = code ? dictTable[code] : null;
            if (!def && code && fallbackDiagDef[code]) def = fallbackDiagDef[code];
            const params = Object.assign({}, (item && item.params) || {});
            if (typeof code === 'string' && code.indexOf('public.') === 0) {
              params.label = entryLabel(params.label || params.address || '', params.address || '', lang);
            }
            if (code === 'pairing.ok' && params.code === undefined && params.accessCode !== undefined) {
              params.code = !params.accessCode
                ? tx('diagAccessOff')
                : (params.accessCodeUsable === false ? tx('diagAccessOnUnusable') : tx('diagAccessOn'));
            }
            const itemTitle = def ? fillTemplate(def.title, params) : tx('diagUnknownTitle');
            const detail = def ? fillTemplate(def.detail, params) : tx('diagUnknownDetail');
            const hint = def && def.hint ? fillTemplate(def.hint, params) : (def ? '' : tx('diagUnknownHint'));
            const itemIcon = bucket === 'ok' ? 'checkCircle' : bucket === 'warn' ? 'warningTriangle' : bucket === 'fail' ? 'errorCircle' : 'infoCircle';
            const pillKey = bucket === 'warn' ? 'diagStateWarn' : bucket === 'fail' ? 'diagStateFail' : bucket === 'info' ? 'diagStateInfo' : bucket === 'unknown' ? 'diagStateUnknown' : '';
            return h('li', {
              className: 'rc-diag-item', key: (item && (item.id || item.code)) || ('diag-' + i), 'data-status': bucket,
            },
              h('span', { className: 'rc-diag-icon', 'aria-hidden': 'true' }, h(RcIcon, { name: itemIcon, size: 16 })),
              h('div', { className: 'rc-diag-body' },
                h('div', { className: 'rc-diag-title' },
                  h('div', { className: 'rc-diag-main' },
                    h('div', { className: 'rc-diag-name' }, itemTitle),
                    detail ? h('div', { className: 'rc-diag-detail' }, detail) : null,
                    hint ? h('div', { className: 'rc-diag-hint' }, hint) : null,
                  ),
                  bucket === 'ok'
                    ? h('span', { className: 'rc-sr-only' }, tx('diagStateOk'))
                    : h('span', { className: 'rc-diag-pill', 'data-tone': bucket }, tx(pillKey)),
                ),
              ),
            );
          });
          nodes.push(h('ul', { key: 'list', className: 'rc-diag', role: 'list', 'aria-label': tx('diagListLabel') }, itemNodes));
          if (!remoteOff) nodes.push(h('p', { key: 'caveat', className: 'rc-diag-footnote' }, tx('diagCaveat')));
        }
        const footer = [
          h(RcButton, { key: 'close', variant: 'outline', onClick: closeDiag }, tx('close')),
        ];
        if (!diag.loading) {
          footer.push(h(RcButton, {
            key: 'again', variant: 'primary', onClick: runDoctor,
            disabled: diag.loading, 'aria-busy': diag.loading ? 'true' : undefined,
          }, tx('diagRerun')));
        }
        return h(RcModal, {
          open: true,
          onClose: closeDiag,
          title: tx('diagTitle'),
          closeLabel: tx('close'),
          className: 'rc-diag-modal rc-modal-shell',
          contentClassName: 'rc-modal-content',
          footer: footer,
        }, h('div', { className: 'rc-diag-pane' }, nodes));
      }

      return h(React.Fragment, null,
        h('div', { className: 'rc', 'data-dsh-remote-control-panel': '1' },
          title,
          model.legacy ? h('p', { className: 'rc-hint rc-legacy-note' }, tx('unsupportedConfig')) : null,
          renderNoticeNodes(),
          renderPendingBar(),
          note ? h('p', { className: 'rc-hint is-error', role: 'alert' }, note) : null,
          renderScanCard(),
          renderLanAccessCard(),
          renderDevicesCard(),
          renderPowerCard(),
          renderFilesCard(),
          renderAdvanced(),
          h('p', { className: 'rc-foot' }, tx(remotePanel ? 'footRemotePanel' : 'localOnly')),
        ),
        renderRemoveDialog(),
        (codeModal && !(confirm && confirm.kind === 'code')) ? renderCodeDialog() : null,
        renderConfirmDialog(),
        renderDiagDialog(),
        toast ? h(RcToast, { key: toast.id, text: toast.text, onDone: function () { setToast(null); } }) : null,
      );
    }

    // ---- remote: a folder picker a remote browser can actually answer ------
    // On a desktop profile DSH's directory picker is the native OS dialog: the
    // dialog opens on the desktop and a remote browser can never choose. On
    // remote pages we therefore replace directoryPicker.pick() with a folder browser
    // backed by the plugin's own host route (/__remote_ui__/dirs). The
    // chosen absolute host path goes back to DSH's ordinary "add workspace"
    // flow, which calls workspace.create({ path }) as usual.
    // The DSH shell ships <html lang="en"> even when the UI is Chinese; fall
    // back to the browser's own language for these labels.
    const PICKER_ZH = (function () {
      try {
        if ((document.documentElement.lang || '').toLowerCase().startsWith('zh')) return true;
        const nav = (navigator.languages && navigator.languages[0]) || navigator.language || '';
        return String(nav).toLowerCase().startsWith('zh');
      } catch { return false; }
    })();
    const PICKER_TEXT = PICKER_ZH ? {
      title: '选择工作区文件夹',
      go: '前往',
      select: '选择文件夹',
      selectNamed: '选择「{name}」',
      cancel: '取消',
      loading: '正在读取…',
      empty: '这个文件夹里没有子文件夹',
      failed: '读取失败：',
      errNotFound: '文件夹不存在',
      errNotDir: '这不是文件夹',
      errDenied: '没有权限访问',
      errGeneric: '请检查网络连接后重试',
      retry: '重试',
      dirtyHint: '路径已修改，按「前往」打开后再选择。',
      placeholder: '输入路径',
      drives: '盘符',
      tooMany: '条目太多，仅显示前 1000 个',
    } : {
      title: 'Choose a workspace folder',
      go: 'Go',
      select: 'Choose folder',
      selectNamed: 'Use “{name}”',
      cancel: 'Cancel',
      loading: 'Loading…',
      empty: 'No subfolders here',
      failed: 'Failed: ',
      errNotFound: 'folder not found',
      errNotDir: 'not a folder',
      errDenied: 'permission denied',
      errGeneric: 'check the connection and try again',
      retry: 'Retry',
      dirtyHint: 'Path changed — press Go to open it first.',
      placeholder: 'Type a path',
      drives: 'Drives',
      tooMany: 'Too many entries; showing the first 1000',
    };

    function pickerShortName(name) {
      const chars = Array.from(String(name || ''));
      const limit = PICKER_ZH ? 8 : 16;
      return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
    }

    function pickerSelectText(name) {
      return PICKER_TEXT.selectNamed.replace('{name}', () => pickerShortName(name));
    }

    function pickerSelectAria(name) {
      return PICKER_TEXT.selectNamed.replace('{name}', () => String(name || ''));
    }

    function pickerErrorText(error) {
      const code = error && error.code;
      if (code === 'not-found') return PICKER_TEXT.errNotFound;
      if (code === 'not-directory') return PICKER_TEXT.errNotDir;
      if (code === 'denied') return PICKER_TEXT.errDenied;
      return PICKER_TEXT.errGeneric;
    }

    // Folder picker styling lives in one scoped stylesheet so it can follow
    // DSH's theme at runtime. The host publishes semantic tokens on <body>
    // (and flips body[data-ds-dark-theme] + html[data-ds-theme-source]) on
    // every appearance change, so tokens resolve live even while the picker
    // is open. The --rcp-* variables are fallbacks for hosts that do not
    // expose the tokens; their dark variants only apply when the host does
    // not drive the theme itself.
    const PICKER_STYLE_ID = 'dsh-remote-control-picker-css';
    const PICKER_CSS = `
[data-dsh-remote-dir-picker] {
  --rcp-bg: #ffffff;
  --rcp-bg-input: #ffffff;
  --rcp-bg-subtle: #f5f5f5;
  --rcp-text: #111111;
  --rcp-text-muted: #555555;
  --rcp-text-faint: #6b7280;
  --rcp-line: rgba(0, 0, 0, 0.08);
  --rcp-border: rgba(0, 0, 0, 0.18);
  --rcp-hover: rgba(0, 0, 0, 0.05);
  --rcp-primary-bg: #0f1115;
  --rcp-primary-text: #ffffff;
  --rcp-primary-hover: #43454a;
  --rcp-danger: #b91c1c;
  --rcp-backdrop: rgba(0, 0, 0, 0.45);
  --rcp-shadow: 0 0 0 0.5px var(--rcp-border), 0 12px 40px rgba(0, 0, 0, 0.35);
  --rcp-focus: #2563eb;
  --rcp-focus-ring: rgba(65, 118, 230, 0.22);
  box-sizing: border-box;
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: stretch;
  justify-content: center;
  padding: 12px;
  padding: max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
  background: var(--dsw-alias-bg-mask-1, var(--rcp-backdrop));
  overscroll-behavior: contain;
  font: 15px/1.4 var(--dsw-font-family, system-ui, -apple-system, "Segoe UI", sans-serif);
  -webkit-tap-highlight-color: transparent;
}
[data-dsh-remote-dir-picker],
[data-dsh-remote-dir-picker] * { box-sizing: border-box; }
/* Dark fallbacks for hosts without theme tokens. The media query only fires
   when the host does not drive the theme itself (no theme-source attribute);
   the explicit selectors cover both DSH markers. */
@media (prefers-color-scheme: dark) {
  html:not([data-ds-theme-source]) [data-dsh-remote-dir-picker] {
    --rcp-bg: #2c2c2e;
    --rcp-bg-input: #242426;
    --rcp-bg-subtle: #353638;
    --rcp-text: #f9fafb;
    --rcp-text-muted: #cfd3d6;
    --rcp-text-faint: #adb2b8;
    --rcp-line: rgba(255, 255, 255, 0.08);
    --rcp-border: rgba(255, 255, 255, 0.18);
    --rcp-hover: rgba(255, 255, 255, 0.08);
    --rcp-primary-bg: #f9fafb;
    --rcp-primary-text: #0f1115;
    --rcp-primary-hover: #ebeef2;
    --rcp-danger: #ff8a8a;
    --rcp-backdrop: rgba(0, 0, 0, 0.6);
    --rcp-shadow: 0 0 0 0.5px var(--rcp-border), 0 16px 48px rgba(0, 0, 0, 0.55);
    --rcp-focus: #7aaaff;
    --rcp-focus-ring: rgba(122, 170, 255, 0.28);
    color-scheme: dark;
  }
}
html[data-ds-theme-source='dark'] [data-dsh-remote-dir-picker],
body[data-ds-dark-theme] [data-dsh-remote-dir-picker] {
  --rcp-bg: #2c2c2e;
  --rcp-bg-input: #242426;
  --rcp-bg-subtle: #353638;
  --rcp-text: #f9fafb;
  --rcp-text-muted: #cfd3d6;
  --rcp-text-faint: #adb2b8;
  --rcp-line: rgba(255, 255, 255, 0.08);
  --rcp-border: rgba(255, 255, 255, 0.18);
  --rcp-hover: rgba(255, 255, 255, 0.08);
  --rcp-primary-bg: #f9fafb;
  --rcp-primary-text: #0f1115;
  --rcp-primary-hover: #ebeef2;
  --rcp-danger: #ff8a8a;
  --rcp-backdrop: rgba(0, 0, 0, 0.6);
  --rcp-shadow: 0 0 0 0.5px var(--rcp-border), 0 16px 48px rgba(0, 0, 0, 0.55);
  --rcp-focus: #7aaaff;
  --rcp-focus-ring: rgba(122, 170, 255, 0.28);
  color-scheme: dark;
}
[data-dsh-remote-dir-picker] .rcp-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 560px;
  max-height: 100%;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  border: 0;
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-2, var(--rcp-bg));
  color: var(--dsw-alias-label-primary, var(--rcp-text));
  box-shadow: var(--dsw-elevation-prominent, var(--rcp-shadow));
  outline: none;
}
[data-dsh-remote-dir-picker] .rcp-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 8px 8px 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, var(--rcp-line));
}
[data-dsh-remote-dir-picker] .rcp-title {
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  word-break: break-word;
  overflow-wrap: anywhere;
}
[data-dsh-remote-dir-picker] .rcp-icon-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
  font: inherit;
  font-size: 24px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
}
[data-dsh-remote-dir-picker] .rcp-close-glyph { position: relative; display: block; width: 18px; height: 18px; }
[data-dsh-remote-dir-picker] .rcp-close-glyph::before,
[data-dsh-remote-dir-picker] .rcp-close-glyph::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 18px;
  height: 1.75px;
  border-radius: 2px;
  background: currentColor;
}
[data-dsh-remote-dir-picker] .rcp-close-glyph::before { transform: translate(-50%, -50%) rotate(45deg); }
[data-dsh-remote-dir-picker] .rcp-close-glyph::after { transform: translate(-50%, -50%) rotate(-45deg); }
[data-dsh-remote-dir-picker] .rcp-path-row {
  flex: 0 0 auto;
  display: flex;
  gap: 8px;
  padding: 12px 14px 8px;
}
[data-dsh-remote-dir-picker] .rcp-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 40px;
  padding: 8px 12px;
  border: 0.5px solid var(--dsw-alias-border-l4, var(--rcp-border));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-3, var(--rcp-bg-input));
  color: var(--dsw-alias-label-primary, var(--rcp-text));
  font: inherit;
  font-size: 16px;
  line-height: 1.35;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
[data-dsh-remote-dir-picker] .rcp-input::placeholder {
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
  opacity: 1;
}
[data-dsh-remote-dir-picker] .rcp-input:focus-visible {
  border-color: var(--dsw-alias-state-business-primary, var(--rcp-focus));
  outline: none;
  box-shadow: 0 0 0 3px var(--rcp-focus-ring);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--rcp-focus)) 22%, transparent);
}
[data-dsh-remote-dir-picker] .rcp-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--dsw-radius-md, 12px);
  font: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
}
[data-dsh-remote-dir-picker] .rcp-btn-ghost,
[data-dsh-remote-dir-picker] .rcp-btn-secondary {
  background: transparent;
  color: var(--dsw-alias-label-primary, var(--rcp-text));
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3, var(--rcp-border));
}
[data-dsh-remote-dir-picker] .rcp-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--rcp-primary-bg));
  color: var(--dsw-alias-label-primary-foreground, var(--rcp-primary-text));
  font-weight: 600;
}
[data-dsh-remote-dir-picker] .rcp-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
[data-dsh-remote-dir-picker] .rcp-btn:not(:disabled):active { opacity: 0.85; }
[data-dsh-remote-dir-picker] .rcp-crumbs {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 2px;
  min-width: 0;
  padding: 0 10px 6px;
  font-size: 12.5px;
  line-height: 18px;
  overflow-x: auto;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
}
[data-dsh-remote-dir-picker] .rcp-crumbs::-webkit-scrollbar { display: none; }
[data-dsh-remote-dir-picker] .rcp-crumb {
  flex: 0 0 auto;
  display: inline-block;
  vertical-align: middle;
  max-width: 60vw;
  height: 40px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 40px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-decoration: none;
  cursor: pointer;
  touch-action: manipulation;
}
[data-dsh-remote-dir-picker] .rcp-crumb.is-current {
  color: var(--dsw-alias-label-primary, var(--rcp-text));
  font-weight: 600;
  cursor: default;
}
[data-dsh-remote-dir-picker] .rcp-hint {
  flex: 0 0 auto;
  padding: 0 16px 6px;
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
  font-size: 12.5px;
  line-height: 18px;
}
[data-dsh-remote-dir-picker] .rcp-crumb-sep {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 40px;
  padding: 0;
  color: var(--dsw-alias-label-tertiary, var(--rcp-text-faint));
}
[data-dsh-remote-dir-picker] .rcp-crumb-sep::before {
  content: '';
  width: 5px;
  height: 5px;
  margin-left: -2px;
  border-right: 1px solid currentColor;
  border-bottom: 1px solid currentColor;
  transform: rotate(-45deg);
}
[data-dsh-remote-dir-picker] .rcp-roots {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
  padding: 0 14px 10px;
  font-size: 12.5px;
  line-height: 18px;
  overflow-x: auto;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
}
[data-dsh-remote-dir-picker] .rcp-roots::-webkit-scrollbar { display: none; }
[data-dsh-remote-dir-picker] .rcp-roots-label {
  flex: none;
  padding: 4px 0;
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
}
[data-dsh-remote-dir-picker] .rcp-chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 8px 12px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform, var(--rcp-bg-subtle));
  color: var(--dsw-alias-label-secondary, var(--rcp-text));
  font: inherit;
  font-size: 12.5px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
}
[data-dsh-remote-dir-picker] .rcp-list {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  border-top: 0.5px solid var(--dsw-alias-border-l2, var(--rcp-line));
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, var(--rcp-line));
}
[data-dsh-remote-dir-picker] .rcp-list.is-stale {
  opacity: 0.5;
  pointer-events: none;
  transition: opacity 120ms ease;
}
[data-dsh-remote-dir-picker] .rcp-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 48px;
  padding: 12px 14px;
  border: 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, var(--rcp-line));
  background: transparent;
  color: var(--dsw-alias-label-primary, var(--rcp-text));
  font: inherit;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
}
[data-dsh-remote-dir-picker] .rcp-row:disabled { cursor: default; }
[data-dsh-remote-dir-picker] .rcp-row:last-child { border-bottom: 0; }
[data-dsh-remote-dir-picker] .rcp-row.is-hidden { opacity: 0.6; }
[data-dsh-remote-dir-picker] .rcp-row-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-dsh-remote-dir-picker] .rcp-row-chev {
  flex: none;
  width: 8px;
  height: 8px;
  margin-right: 2px;
  border-right: 1.5px solid var(--dsw-alias-label-tertiary, var(--rcp-text-faint));
  border-bottom: 1.5px solid var(--dsw-alias-label-tertiary, var(--rcp-text-faint));
  transform: rotate(-45deg);
}
[data-dsh-remote-dir-picker] .rcp-empty {
  padding: 24px 14px;
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
  font-size: 13px;
  text-align: center;
}
[data-dsh-remote-dir-picker] .rcp-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 180px;
  padding: 32px 16px;
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
  font-size: 13px;
}
[data-dsh-remote-dir-picker] .rcp-spinner {
  width: 22px;
  height: 22px;
  border: 2px solid var(--dsw-alias-border-l2, var(--rcp-line));
  border-top-color: var(--dsw-alias-state-business-primary, var(--rcp-focus));
  border-radius: 50%;
  animation: rcp-spin 800ms linear infinite;
}
@keyframes rcp-spin { to { transform: rotate(360deg); } }
[data-dsh-remote-dir-picker] .rcp-status {
  flex: 0 0 auto;
  min-height: 34px;
  padding: 8px 14px;
  color: var(--dsw-alias-label-secondary, var(--rcp-text-muted));
  font-size: 12px;
  line-height: 18px;
  word-break: break-word;
  overflow-wrap: anywhere;
}
[data-dsh-remote-dir-picker] .rcp-status.is-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  font-size: 13px;
  line-height: 19px;
  color: var(--dsw-alias-state-error-primary, var(--rcp-danger));
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--rcp-danger)) 78%, var(--dsw-alias-label-primary, var(--rcp-text)));
}
[data-dsh-remote-dir-picker] .rcp-foot {
  flex: 0 0 auto;
  display: flex;
  gap: 8px;
  padding: 2px 12px 12px;
}
[data-dsh-remote-dir-picker] .rcp-foot .rcp-btn {
  flex: 1 1 0;
  min-width: 0;
  min-height: 44px;
  padding: 0 12px;
  font-size: 15px;
}
[data-dsh-remote-dir-picker] .rcp-btn-label {
  display: block;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-dsh-remote-dir-picker] .rcp-crumb:focus-visible,
[data-dsh-remote-dir-picker] .rcp-chip:focus-visible,
[data-dsh-remote-dir-picker] .rcp-icon-btn:focus-visible,
[data-dsh-remote-dir-picker] .rcp-row:focus-visible,
[data-dsh-remote-dir-picker] .rcp-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, var(--rcp-focus)));
  outline-offset: 2px;
}
[data-dsh-remote-dir-picker] .rcp-row:focus-visible { outline-offset: -2px; }
[data-dsh-remote-dir-picker] .rcp-crumb:focus-visible,
[data-dsh-remote-dir-picker] .rcp-chip:focus-visible { outline-offset: -2px; }
[data-dsh-remote-dir-picker] .rcp-icon-btn:active,
[data-dsh-remote-dir-picker] .rcp-btn-ghost:not(:disabled):active,
[data-dsh-remote-dir-picker] .rcp-btn-secondary:not(:disabled):active,
[data-dsh-remote-dir-picker] .rcp-chip:active,
[data-dsh-remote-dir-picker] .rcp-row:active {
  background: var(--dsw-alias-interactive-bg-hover, var(--rcp-hover));
}
@media (hover: hover) {
  [data-dsh-remote-dir-picker] .rcp-icon-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover, var(--rcp-hover));
    color: var(--dsw-alias-label-primary, var(--rcp-text));
  }
  [data-dsh-remote-dir-picker] .rcp-btn-ghost:hover,
  [data-dsh-remote-dir-picker] .rcp-btn-secondary:hover {
    background: var(--dsw-alias-interactive-bg-hover, var(--rcp-hover));
  }
  [data-dsh-remote-dir-picker] .rcp-btn-primary:hover {
    background: var(--dsw-alias-button-primary-hover, var(--rcp-primary-hover));
  }
  [data-dsh-remote-dir-picker] .rcp-crumb:not(.is-current):hover {
    color: var(--dsw-alias-label-primary, var(--rcp-text));
  }
  [data-dsh-remote-dir-picker] .rcp-chip:hover {
    background: var(--dsw-alias-interactive-bg-hover, var(--rcp-hover));
    color: var(--dsw-alias-label-primary, var(--rcp-text));
  }
  [data-dsh-remote-dir-picker] .rcp-row:hover {
    background: var(--dsw-alias-interactive-bg-hover, var(--rcp-hover));
  }
}
/* Short landscape viewports and phones with the keyboard open: keep the
   action bar visible. The list absorbs the lost height and scrolls
   internally; the panel scrolls only when even the fixed rows do not fit. */
@media (max-height: 420px) {
  [data-dsh-remote-dir-picker] { padding: 8px; }
  [data-dsh-remote-dir-picker] .rcp-head { padding-block: 4px; }
  [data-dsh-remote-dir-picker] .rcp-icon-btn { width: 36px; height: 36px; }
  [data-dsh-remote-dir-picker] .rcp-path-row { padding-block: 6px 4px; }
  [data-dsh-remote-dir-picker] .rcp-crumbs { padding-bottom: 2px; }
  [data-dsh-remote-dir-picker] .rcp-roots { padding-bottom: 4px; }
  [data-dsh-remote-dir-picker] .rcp-chip { min-height: 40px; padding-block: 6px; }
  [data-dsh-remote-dir-picker] .rcp-row { min-height: 44px; padding-block: 10px; }
  [data-dsh-remote-dir-picker] .rcp-status { min-height: 26px; padding-block: 4px; }
  [data-dsh-remote-dir-picker] .rcp-foot { padding-block: 0 8px; }
  [data-dsh-remote-dir-picker] .rcp-foot .rcp-btn { min-height: 40px; }
}
@media (prefers-reduced-motion: reduce) {
  [data-dsh-remote-dir-picker] .rcp-spinner { animation: none; }
  [data-dsh-remote-dir-picker] .rcp-list.is-stale { transition: none; }
}
`;

    function ensurePickerCss() {
      try {
        if (document.getElementById(PICKER_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = PICKER_STYLE_ID;
        style.setAttribute('data-dsh-remote-control', 'picker');
        style.textContent = PICKER_CSS;
        document.head.appendChild(style);
      } catch (err) { /* ignore */ }
    }

    function listHostDirs(target) {
      return fetch('/__remote_ui__/dirs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
        body: JSON.stringify({ path: target || '' }),
        cache: 'no-store',
        credentials: 'same-origin',
      }).then((res) => res.json().catch(() => ({})).then((data) => {
        if (!res.ok || typeof data.path !== 'string') {
          const error = new Error(data.message || data.error || ('HTTP ' + res.status));
          if (data && typeof data.error === 'string') error.code = data.error;
          throw error;
        }
        return data;
      }));
    }

    // One picker at a time: a second call while one is open (double tap, two
    // entry points) shares the open dialog instead of stacking another modal.
    let activePicker = null;

    function openHostDirectoryPicker() {
      if (activePicker) return activePicker.promise;
      let resolvePicker;
      const promise = new Promise((resolve) => { resolvePicker = resolve; });
      const session = { promise };
      activePicker = session;
      try {
        setupHostDirectoryPicker(session, resolvePicker);
      } catch (err) {
        if (activePicker === session) activePicker = null;
        if (session.cleanup) session.cleanup();
        resolvePicker({ ok: true, value: null });
      }
      return promise;
    }

    function setupHostDirectoryPicker(session, resolvePicker) {
      const doc = document;
      ensurePickerCss();
      let settled = false;
      let seq = 0;
      let current = '';
      let loading = false;
      let lastTarget = '';
      let viewportHandler = null;
      const vv = (() => {
        try { return (typeof window !== 'undefined' && window.visualViewport) || null; } catch (err) { return null; }
      })();
      let overlay = null;
      let panel = null;
      const previousFocus = (() => {
        try {
          const active = doc.activeElement;
          return active && typeof active.focus === 'function' ? active : null;
        } catch (err) { return null; }
      })();
      const inerted = [];
      const node = (tag, className, text) => {
        const el = doc.createElement(tag);
        if (className) el.className = className;
        if (text !== undefined) el.textContent = text;
        return el;
      };
      const focusEl = (el) => {
        try {
          if (el && typeof el.focus === 'function') el.focus({ preventScroll: true });
        } catch (err) { /* ignore */ }
      };
      const focusLost = () => {
        const active = doc.activeElement;
        return !active || active === doc.body || active.isConnected === false || active.disabled === true;
      };
      const setBackgroundInert = () => {
        try {
          const children = doc.body && doc.body.children ? Array.prototype.slice.call(doc.body.children) : [];
          for (let i = 0; i < children.length; i++) {
            const el = children[i];
            if (!el || el === overlay) continue;
            const tag = el.tagName ? String(el.tagName).toUpperCase() : '';
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'TEMPLATE') continue;
            if (el.inert === false) {
              el.inert = true;
              inerted.push(el);
            }
          }
        } catch (err) { /* ignore */ }
      };
      const restoreBackground = () => {
        for (let i = 0; i < inerted.length; i++) {
          try { inerted[i].inert = false; } catch (err) { /* ignore */ }
        }
        inerted.length = 0;
      };
      let cleanup = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (activePicker === session) activePicker = null;
        if (cleanup) cleanup();
        resolvePicker(value);
      };
      const onKeyDown = (e) => {
        if (activePicker !== session) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          finish({ ok: true, value: null });
          return;
        }
        if (e.key !== 'Tab') return;
        try {
          if (!panel) return;
          const all = panel.querySelectorAll('button, input, a[href], [tabindex]');
          const focusables = [];
          for (let i = 0; i < all.length; i++) {
            const el = all[i];
            if (!el || el.disabled) continue;
            if (el.getAttribute && el.getAttribute('tabindex') === '-1') continue;
            if (el.getClientRects().length === 0) continue;
            focusables.push(el);
          }
          // Own every Tab press. DSH may have a modal layer open behind us
          // (e.g. the sidebar drawer that launched the workspace flow); its
          // document-level handler would otherwise preventDefault Tab and try
          // to focus the now-inert app root, freezing keyboard navigation.
          e.preventDefault();
          e.stopImmediatePropagation();
          if (focusables.length === 0) {
            focusEl(panel);
            return;
          }
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const active = doc.activeElement;
          const index = focusables.indexOf(active);
          const target = index < 0
            ? (e.shiftKey ? last : first)
            : focusables[(index + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length];
          focusEl(target);
          try {
            if (target && typeof target.scrollIntoView === 'function') {
              target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
          } catch (err) { /* ignore */ }
        } catch (err) { /* ignore */ }
      };
      cleanup = () => {
        try { doc.removeEventListener('keydown', onKeyDown, true); } catch (err) { /* ignore */ }
        try {
          if (vv && viewportHandler) {
            vv.removeEventListener('resize', viewportHandler);
            vv.removeEventListener('scroll', viewportHandler);
          }
        } catch (err) { /* ignore */ }
        restoreBackground();
        try { if (overlay) overlay.remove(); } catch (err) { /* ignore */ }
        focusEl(previousFocus && previousFocus.isConnected !== false ? previousFocus : null);
      };
      session.cleanup = cleanup;

      overlay = node('div');
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', PICKER_TEXT.title);
      overlay.setAttribute('data-dsh-remote-dir-picker', '1');

      panel = node('div', 'rcp-panel');
      panel.setAttribute('data-rcp-panel', '1');
      panel.setAttribute('tabindex', '-1');

      const head = node('div', 'rcp-head');
      head.appendChild(node('span', 'rcp-title', PICKER_TEXT.title));
      const close = node('button', 'rcp-icon-btn');
      close.type = 'button';
      close.setAttribute('aria-label', PICKER_TEXT.cancel);
      close.setAttribute('data-rcp-close', '1');
      const closeGlyph = node('span', 'rcp-close-glyph');
      closeGlyph.setAttribute('aria-hidden', 'true');
      close.appendChild(closeGlyph);
      close.addEventListener('click', () => finish({ ok: true, value: null }));
      head.appendChild(close);
      panel.appendChild(head);

      const pathRow = node('div', 'rcp-path-row');
      const input = node('input', 'rcp-input');
      input.type = 'text';
      input.placeholder = PICKER_TEXT.placeholder;
      input.setAttribute('aria-label', PICKER_TEXT.placeholder);
      input.setAttribute('data-rcp-input', '1');
      input.setAttribute('autocapitalize', 'off');
      input.setAttribute('autocorrect', 'off');
      input.setAttribute('spellcheck', 'false');
      const go = node('button', 'rcp-btn rcp-btn-ghost', PICKER_TEXT.go);
      go.type = 'button';
      go.setAttribute('data-rcp-go', '1');
      const goTo = () => { load(input.value.trim()); };
      go.addEventListener('click', goTo);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); goTo(); }
      });
      pathRow.appendChild(input);
      pathRow.appendChild(go);
      panel.appendChild(pathRow);

      const hint = node('div', 'rcp-hint');
      hint.setAttribute('data-rcp-hint', '1');
      hint.hidden = true;
      panel.appendChild(hint);
      const hideHint = () => {
        hint.hidden = true;
        hint.textContent = '';
      };

      const crumbs = node('div', 'rcp-crumbs');
      panel.appendChild(crumbs);

      const list = node('div', 'rcp-list');
      list.setAttribute('data-rcp-list', '1');
      panel.appendChild(list);

      const status = node('div', 'rcp-status');
      status.setAttribute('data-rcp-status', '1');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      panel.appendChild(status);

      const foot = node('div', 'rcp-foot');
      const cancelBtn = node('button', 'rcp-btn rcp-btn-secondary', PICKER_TEXT.cancel);
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('data-rcp-cancel', '1');
      const selectBtn = node('button', 'rcp-btn rcp-btn-primary');
      selectBtn.type = 'button';
      selectBtn.disabled = true;
      selectBtn.setAttribute('data-rcp-select', '1');
      const selectLabel = node('span', 'rcp-btn-label', PICKER_TEXT.select);
      selectBtn.appendChild(selectLabel);
      const updateSelectionState = () => {
        const dirty = !!current && input.value !== current;
        hint.textContent = dirty ? PICKER_TEXT.dirtyHint : '';
        hint.hidden = !dirty;
        selectBtn.disabled = !current || loading || dirty;
      };
      input.addEventListener('input', updateSelectionState);
      input.addEventListener('change', updateSelectionState);
      cancelBtn.addEventListener('click', () => finish({ ok: true, value: null }));
      selectBtn.addEventListener('click', () => {
        if (current && !loading && input.value === current) finish({ ok: true, value: current });
      });
      foot.appendChild(cancelBtn);
      foot.appendChild(selectBtn);
      panel.appendChild(foot);

      overlay.appendChild(panel);
      overlay.addEventListener('click', (e) => { if (e.target === overlay) finish({ ok: true, value: null }); });
      doc.body.appendChild(overlay);
      setBackgroundInert();
      doc.addEventListener('keydown', onKeyDown, true);
      focusEl(panel);

      const syncViewport = () => {
        try {
          const height = vv && typeof vv.height === 'number' ? vv.height : 0;
          if (!overlay || !height) return;
          overlay.style.height = Math.round(height) + 'px';
          overlay.style.bottom = 'auto';
          overlay.style.top = Math.round(vv.offsetTop || 0) + 'px';
        } catch (err) { /* ignore */ }
      };
      viewportHandler = syncViewport;
      if (vv) {
        try { vv.addEventListener('resize', viewportHandler); vv.addEventListener('scroll', viewportHandler); } catch (err) { /* ignore */ }
        syncViewport();
      }

      const renderCrumbs = (crumbList) => {
        crumbs.textContent = '';
        crumbList.forEach((crumb, index) => {
          const isCurrent = index === crumbList.length - 1;
          const b = node('button', 'rcp-crumb' + (isCurrent ? ' is-current' : ''), crumb.name);
          b.type = 'button';
          b.title = crumb.path;
          if (isCurrent) {
            b.setAttribute('aria-current', 'location');
            b.setAttribute('tabindex', '-1');
          } else {
            b.addEventListener('click', () => { if (!loading) load(crumb.path); });
          }
          crumbs.appendChild(b);
          if (!isCurrent) {
            const sep = node('span', 'rcp-crumb-sep');
            sep.setAttribute('aria-hidden', 'true');
            crumbs.appendChild(sep);
          }
        });
        try { crumbs.scrollLeft = crumbs.scrollWidth; } catch (err) { /* ignore */ }
      };

      const renderRows = (entries) => {
        list.textContent = '';
        list.classList.remove('is-stale');
        if (entries.length === 0) {
          const emptyEl = node('div', 'rcp-empty', PICKER_TEXT.empty);
          emptyEl.setAttribute('data-rcp-empty', '1');
          list.appendChild(emptyEl);
          return;
        }
        entries.forEach((entry) => {
          const row = node('button', 'rcp-row' + (entry.hidden ? ' is-hidden' : ''));
          row.type = 'button';
          row.setAttribute('data-rcp-entry', '1');
          row.appendChild(node('span', 'rcp-row-name', entry.name));
          const chev = node('span', 'rcp-row-chev');
          chev.setAttribute('aria-hidden', 'true');
          row.appendChild(chev);
          row.addEventListener('click', () => { if (!loading && current) load(entry.path); });
          list.appendChild(row);
        });
      };

      const showLoadingBlock = () => {
        list.textContent = '';
        list.classList.remove('is-stale');
        const box = node('div', 'rcp-loading');
        box.setAttribute('data-rcp-loading', '1');
        const spinner = node('span', 'rcp-spinner');
        spinner.setAttribute('aria-hidden', 'true');
        box.appendChild(spinner);
        box.appendChild(node('span', null, PICKER_TEXT.loading));
        list.appendChild(box);
      };

      const showError = (error) => {
        loading = false;
        list.setAttribute('aria-busy', 'false');
        status.classList.add('is-error');
        status.setAttribute('role', 'alert');
        status.textContent = '';
        const text = node('span', null, PICKER_TEXT.failed + pickerErrorText(error));
        text.setAttribute('data-rcp-error-text', '1');
        status.appendChild(text);
        const retry = node('button', 'rcp-btn rcp-btn-ghost', PICKER_TEXT.retry);
        retry.type = 'button';
        retry.setAttribute('data-rcp-retry', '1');
        retry.addEventListener('click', () => { if (!settled) load(lastTarget); });
        status.appendChild(retry);
        if (!list.querySelector('[data-rcp-entry]')) list.textContent = '';
        selectBtn.disabled = true;
        hideHint();
        if (focusLost()) focusEl(retry);
      };

      const render = (data) => {
        loading = false;
        current = data.path;
        input.value = data.path;
        hideHint();
        const crumbList = Array.isArray(data.crumbs) ? data.crumbs : [];
        const lastCrumb = crumbList[crumbList.length - 1];
        const currentName = lastCrumb && lastCrumb.name ? lastCrumb.name : data.path;
        selectLabel.textContent = pickerSelectText(currentName);
        selectBtn.setAttribute('aria-label', pickerSelectAria(currentName));
        selectBtn.title = pickerSelectAria(currentName);
        renderCrumbs(crumbList);
        const oldRoots = panel.querySelector('[data-dsh-remote-dir-roots]');
        if (oldRoots) oldRoots.remove();
        if (Array.isArray(data.roots) && data.roots.length > 0) {
          const rootsRow = node('div', 'rcp-roots');
          rootsRow.setAttribute('data-dsh-remote-dir-roots', '1');
          rootsRow.appendChild(node('span', 'rcp-roots-label', PICKER_TEXT.drives + ':'));
          data.roots.forEach((root) => {
            const rb = node('button', 'rcp-chip', root);
            rb.type = 'button';
            rb.addEventListener('click', () => { if (!loading) load(root); });
            rootsRow.appendChild(rb);
          });
          panel.insertBefore(rootsRow, list);
        }
        const entries = Array.isArray(data.entries) ? data.entries : [];
        renderRows(entries);
        list.scrollTop = 0;
        status.classList.remove('is-error');
        status.setAttribute('role', 'status');
        status.textContent = data.truncated ? PICKER_TEXT.tooMany : '';
        list.setAttribute('aria-busy', 'false');
        updateSelectionState();
        if (focusLost()) {
          const firstRow = entries.length > 0 ? list.querySelector('[data-rcp-entry]') : null;
          focusEl(firstRow || panel);
        }
      };

      const load = (target) => {
        const mine = ++seq;
        lastTarget = target;
        loading = true;
        const hadRows = list.querySelectorAll('[data-rcp-entry]').length > 0;
        // The button only ever submits the folder whose listing is on screen
        // and whose path still matches the input: while a navigation is in
        // flight, after it fails, or while the draft is dirty, the old current
        // path must not be selectable.
        current = '';
        hideHint();
        selectBtn.disabled = true;
        list.setAttribute('aria-busy', 'true');
        status.classList.remove('is-error');
        status.setAttribute('role', 'status');
        status.textContent = PICKER_TEXT.loading;
        if (hadRows) {
          list.classList.add('is-stale');
          const oldRows = list.querySelectorAll('[data-rcp-entry]');
          for (let i = 0; i < oldRows.length; i++) oldRows[i].disabled = true;
        } else {
          showLoadingBlock();
        }
        listHostDirs(target).then((data) => {
          if (settled || mine !== seq) return;
          render(data);
        }, (error) => {
          if (settled || mine !== seq) return;
          showError(error);
        });
      };

      load('');
    }

    function installHostDirectoryPicker(ctx) {
      try {

        const run = (inner) => {
          try {

            const ns = inner.remote && inner.remote.directoryPicker;
            if (!ns || ns.__dshRemotePickerInstalled) return;
            const patch = (name, fn) => {
              try {
                Object.defineProperty(ns, name, { configurable: true, enumerable: true, writable: true, value: fn });
              } catch { try { ns[name] = fn; } catch { /* ignore */ } }
            };
            patch('pick', () => openHostDirectoryPicker());
            ns.__dshRemotePickerInstalled = true;
          } catch (err) {
            try { console.warn('[remote-control] remote directory picker failed', err); } catch { /* ignore */ }
          }
        };
        if (typeof ctx.inject === 'function') {
          ctx.inject(['remote', 'remote.directoryPicker'], run);
        } else {
          run(ctx);
        }
      } catch (err) {
        try { console.warn('[remote-control] remote directory picker install failed', err); } catch { /* ignore */ }
      }
    }

    // Both surfaces render the same cards; only the footer differs between the
    // local page and a remote device that may open the panel, so one closure
    // carries the flag.
    function registerPanel(ctx, remotePanel, selfDeviceId) {
      installPanelCss();
      function Surface() {
        return h(Panel, { remotePanel: remotePanel, selfDeviceId: selfDeviceId });
      }
      try {
        // `settings.section` is the standalone Settings sidebar entry;
        // `plugins.bundle.config` puts the panel inline in the plugin detail's
        // Settings tab. CSS hides the duplicate heading in the detail view.
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'remote-control',
          order: 110,
          label: () => translate(currentLang(), 'navTitle'),
        }, Surface));
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-remote-control',
        }, Surface));
      } catch (err) {
        try { console.warn('[remote-control] register settings section failed', err); } catch { /* ignore */ }
      }
    }

    // A paired device whose panelAccess is true gets the panel too; everyone
    // else keeps the plain DSH page. The probe never blocks the page and fails
    // quiet.
    async function installRemotePanel(ctx) {
      if (typeof window.fetch !== 'function') return;
      // Without AbortController the probe just waits for the fetch to settle;
      // a hung fetch costs nothing but a panel that never appears.
      const canAbort = typeof AbortController === 'function';
      const controller = canAbort ? new AbortController() : null;
      const timer = canAbort && typeof setTimeout === 'function'
        ? setTimeout(function () { controller.abort(); }, 3000)
        : null;
      try {
        const data = await configApi.whoami(controller ? controller.signal : undefined);
        if (data && data.panelAccess === true) registerPanel(ctx, true, data.deviceId);
      } catch (err) {
        /* unpaired, offline or aborted: keep the plain page */
      } finally {
        if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (typeof window === 'undefined' || typeof document === 'undefined') return;
        if (isLocalPage()) {
          registerPanel(ctx, false);
          return;
        }
        // The proxied page stays exactly as DSH renders it; the phone layout
        // switch was removed because it could strand a phone on the desktop
        // 1280 layout.
        try { window.localStorage.removeItem('dsh-rc-layout'); } catch (err) { /* ignore */ }
        installMobileComposerNewlines(ctx);
        installHostDirectoryPicker(ctx);
        void installRemotePanel(ctx);
      },
    };
  },
});
