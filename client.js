/**
 * dsh-remote-control — browser half.
 *
 * Adds a "Remote Control" settings section on the desktop page. The section
 * reads the host routes under /__remote_control__/ and renders, per entry, the
 * pairing QR code, the full pairing link with a copy button and its expiry,
 * then the access code, paired devices (removal asks for confirmation in a
 * host Modal) and the on-disk config/state paths. Copy follows the host's
 * locale (zh / en, tracking <html lang>). On remote pages (served through the
 * proxy) the section is not registered: remote devices do not need the admin
 * surface.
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
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (primitives && primitives.Button) HostButton = primitives.Button;
      if (primitives && primitives.Modal) HostModal = primitives.Modal;
      if (primitives && primitives.Tag) HostTag = primitives.Tag;
      if (primitives && primitives.StateDot) HostStateDot = primitives.StateDot;
      if (primitives && primitives.Switch) HostSwitch = primitives.Switch;
      if (primitives && primitives.SegmentedControl) HostSegmentedControl = primitives.SegmentedControl;
    } catch (err) {
      try { console.warn('[remote-control] host primitives unavailable', err); } catch (ignore) { /* ignore */ }
    }

    // Read-only capsule facts (the device count) are the host's Tag, so they
    // share one geometry and palette with the rest of DSH (plugin cards,
    // plugin market). `tone` is the host's own vocabulary.
    function RcTag(props) {
      if (HostTag) return h(HostTag, props);
      return h('span', {
        className: 'rc-tag-fallback' + (props.className ? ' ' + props.className : ''),
        'data-tone': props.tone || 'outline',
      }, props.children);
    }

    // Run state follows the host's plugin rows: a StateDot plus a quiet text
    // label, no boxed pill of its own. Same colours and geometry as DSH uses
    // for "running / idle" facts.
    function RcStatus(props) {
      const dot = HostStateDot
        ? h(HostStateDot, { state: props.on ? 'done' : 'idle', size: 10 })
        : h('span', { className: 'rc-dot-fallback', 'data-on': props.on ? '1' : '0', 'aria-hidden': 'true' });
      return h('span', { className: 'rc-status' + (props.on ? '' : ' is-off'), role: 'status' }, dot, h('span', null, props.children));
    }

    // Host StateDot states are done / warning / error / idle; our checks map
    // ok -> done, warn -> warning, fail -> error so colour, size and geometry
    // match the rest of DSH. Fallback keeps the same palette without the host.
    function RcStateDot(props) {
      if (HostStateDot) return h(HostStateDot, { state: props.state, size: props.size || 10 });
      return h('span', {
        className: 'rc-dot-fallback rc-dot-fallback-state',
        'data-state': props.state,
        'aria-hidden': 'true',
      });
    }

    function RcButton(props) {
      if (HostButton) return h(HostButton, props);
      const { variant, size, className, children, ...rest } = props;
      return h('button', Object.assign({ type: 'button', className: 'rc-btn-fallback' + (className ? ' ' + className : '') }, rest), children);
    }

    // Host Switch when the host runtime is present (the common case); the
    // bare-DOM fallback keeps the same role, ARIA state and token palette.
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

    // Fallback confirmation dialog for bare DOMs without the host Modal. The
    // real page always renders the host Modal (same mask, radius and buttons).
    function RcModal(props) {
      if (HostModal) return h(HostModal, props);
      const onKeyDown = function (event) {
        if (event.key === 'Escape' && props.onClose) props.onClose();
      };
      return h('div', { className: 'rc-modal-fallback-mask', role: 'presentation', onKeyDown: onKeyDown },
        h('div', { className: 'rc-modal-fallback', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title, tabIndex: -1 },
          h('h2', { className: 'rc-modal-fallback-title' }, props.title),
          props.children,
          h('div', { className: 'rc-modal-fallback-footer' }, props.footer),
        ),
      );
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
        subtitle: '从另一台设备的浏览器远程访问这台电脑上的 DSH。',
        statusOn: '运行中',
        statusOff: '未运行',
        loading: '读取中…',
        loadFailed: '读取状态失败：{error}',
        retry: '重试',
        scanTitle: '连接入口',
        scanHint: '扫码或打开链接，一次有效。',
        refresh: '刷新',
        expiresAt: '有效至 {time}',
        copy: '复制',
        copied: '已复制',
        copyEntryLabel: '复制「{entry}」链接',
        copyCodeLabel: '复制访问码',
        accessTitle: '访问码',
        accessHint: '仅本机和局域网可用；出门在外请扫码。',
        devicesTitle: '已配对设备',
        noDevices: '还没有已配对设备。',
        remove: '移除',
        removeTitle: '移除设备？',
        removeDesc: '移除后，此设备需要重新扫码才能连接。',
        cancel: '取消',
        close: '关闭',
        deviceFallback: '设备',
        pairedOn: '配对于 {date}',
        lastUsed: '最近使用 {time}',
        codeLoginOff: '访问码登录已关闭，请扫码配对。',
        emptyAddresses: '没有可用的访问地址。请检查配置里的 bind 和 publicBaseUrl。',
        multiEntryHint: '出门在外用外网入口；同一 Wi-Fi 用局域网入口。',
        filesTitle: '文件',
        powerTitle: '电源',
        diagTitle: '连通性',
        diagHint: '检查 DSH 网页服务、局域网入口、配对状态、公网入口与保持唤醒。',
        diagRun: '运行诊断',
        diagRerun: '重新检查',
        diagBusy: '检查中…',
        diagFailed: '诊断失败：{error}',
        diagEmpty: '还没有诊断结果。',
        diagOk: '全部通过',
        diagWarn: '{count} 项需注意',
        diagFail: '{count} 项异常',
        diagStateOk: '正常',
        diagStateWarn: '注意',
        diagStateFail: '异常',
        diagItems: {
          'upstream.ok': { title: 'DSH 网页服务', detail: '可访问（需登录）· {ms} ms' },
          'upstream.missing': { title: 'DSH 网页服务', detail: '没有可用的上游地址', hint: '重启 DSH；如果仍为空，确认插件随 DSH 启动' },
          'upstream.fail': { title: 'DSH 网页服务', detail: '连不上 {target}（{error}）', hint: 'DSH 可能已退出或换了端口；重启 DSH 后重试' },
          'lan.ok': { title: '局域网入口', detail: '{target} · {ms} ms' },
          'lan.missing': { title: '局域网入口', detail: '没有发现可用的局域网地址', hint: '检查电脑是否连着局域网，或把 bind 改成具体的网卡 IP' },
          'lan.http': { title: '局域网入口', detail: '{target} 返回 HTTP {status}', hint: '端口被其它程序占用？重启 DSH 让插件重新选端口' },
          'lan.fail': { title: '局域网入口', detail: '连不上 {target}（{error}）', hint: '检查 Windows 防火墙是否放行该端口的专用网络，或访问设备是否在同一局域网' },
          'pairing.ok': { title: '配对状态', detail: '已配对 {count} 台设备 · {code}' },
          'pairing.empty': { title: '配对状态', detail: '还没有设备完成配对', hint: '用另一台设备扫面板上的二维码，或在局域网入口输入访问码' },
          'tunnel.ok': { title: '公网隧道 · {name}', detail: '运行中' },
          'tunnel.stopped': { title: '公网隧道 · {name}', detail: '未运行', hint: '在面板刷新或重启 DSH；看脚本同目录的 logs/ 是否可写' },
          'public.ok': { title: '{label}', detail: 'HTTP {status} · {ms} ms' },
          'public.http': { title: '{label}', detail: '返回 HTTP {status} · {ms} ms', hint: '隧道已通但没打到插件：确认隧道目标是本机 127.0.0.1 的插件端口' },
          'public.timeout': { title: '{label}', detail: '探测超时（{ms} ms）', hint: '公网链路较慢或 IPv6 优先导致：换一个网络再试一次；局域网正常时可先不管' },
          'public.fail': { title: '{label}', detail: '不可达（{error}）', hint: '公网入口没通：检查隧道进程、域名解析与证书；局域网正常时优先用局域网入口' },
          'public.missing': { title: '公网入口', status: 'warn', detail: '没有配置公网入口', hint: '只在局域网用可以忽略；出门使用请配置 Tailscale Funnel / Cloudflare / 自建服务器' },
          'awake.inactive': { title: '保持电脑唤醒', detail: '开关已打开但没有持有电源请求', hint: '在面板把开关关一下再打开；电池供电时系统可能撤销' },
        },
        diagAccessOn: '访问码已启用',
        diagAccessOff: '访问码已关闭',
        fab: '远程',
        sheetTitle: '远程访问',
        sheetLayout: '布局',
        sheetAuto: '自动重排',
        sheetDesktop: '桌面布局',
        sheetLayoutHint: '自动重排适合大多数情况；桌面布局按 1280 宽显示，需要双指缩放。',
        sheetReconnect: '重新连接',
        configLabel: '配置文件',
        stateLabel: '状态文件',
        localOnly: '此页面仅在本机可见。',
        qrMissing: '二维码不可用，请复制链接。',
        refreshFailed: '刷新失败：{error}',
        removeFailed: '移除失败：{error}',
        copyFailed: '复制失败，请手动选择文本复制。',
        awakeLabel: '保持电脑唤醒',
        awakeDesc: '远程控制运行期间，电脑不会因闲置睡眠。屏幕照常熄灭；用电池时仍可能休眠。',
        awakeUnsupported: '仅 Windows 可用。',
        awakeInactive: '尚未生效',
        awakeFailed: '设置失败，请重试。',
        awakeSaveFailed: '无法保存设置，请检查配置文件。',
        yesterday: '昨日 {time}',
        tomorrow: '明日 {time}',
      },
      en: {
        navTitle: 'Remote Control',
        title: 'Remote Control',
        subtitle: "Access DSH on this computer remotely from another device's browser.",
        statusOn: 'Running',
        statusOff: 'Stopped',
        loading: 'Loading…',
        loadFailed: "Couldn't load status: {error}",
        retry: 'Retry',
        scanTitle: 'Connection',
        scanHint: 'Scan the code or open the link. Each entry works once.',
        refresh: 'Refresh',
        expiresAt: 'Valid until {time}',
        copy: 'Copy',
        copied: 'Copied',
        copyEntryLabel: 'Copy link for {entry}',
        copyCodeLabel: 'Copy access code',
        accessTitle: 'Access code',
        accessHint: 'Works on this computer and your local network. Scan a QR code when away.',
        devicesTitle: 'Paired devices',
        noDevices: 'No paired devices yet.',
        remove: 'Remove',
        removeTitle: 'Remove device?',
        removeDesc: 'This device will need to scan a new QR code to connect again.',
        cancel: 'Cancel',
        close: 'Close',
        deviceFallback: 'Device',
        pairedOn: 'Paired {date}',
        lastUsed: 'Last used {time}',
        codeLoginOff: 'Access-code sign-in is off. Scan a QR code to pair instead.',
        emptyAddresses: 'No reachable address. Check bind and publicBaseUrl in the config.',
        multiEntryHint: 'Use the public entry when away; the LAN entry works on the same Wi-Fi.',
        filesTitle: 'Files',
        powerTitle: 'Power',
        diagTitle: 'Connectivity',
        diagHint: 'Checks the DSH web service, the LAN entry, pairing, public entries and keep-awake.',
        diagRun: 'Run diagnosis',
        diagRerun: 'Check again',
        diagBusy: 'Checking…',
        diagFailed: "Diagnosis failed: {error}",
        diagEmpty: 'No results yet.',
        diagOk: 'All checks passed',
        diagWarn: '{count} to check',
        diagFail: '{count} failed',
        diagStateOk: 'OK',
        diagStateWarn: 'Note',
        diagStateFail: 'Failed',
        diagItems: {
          'upstream.ok': { title: 'DSH web service', detail: 'Reachable (sign-in required) · {ms} ms' },
          'upstream.missing': { title: 'DSH web service', detail: 'No upstream address', hint: 'Restart DSH; if it stays empty, check that the plugin starts with DSH' },
          'upstream.fail': { title: 'DSH web service', detail: "Can't reach {target} ({error})", hint: 'DSH may have exited or changed ports; restart DSH and try again' },
          'lan.ok': { title: 'LAN entry', detail: '{target} · {ms} ms' },
          'lan.missing': { title: 'LAN entry', detail: 'No reachable LAN address', hint: 'Check that this computer is on a LAN, or set bind to a specific network interface IP' },
          'lan.http': { title: 'LAN entry', detail: '{target} returned HTTP {status}', hint: 'Another program may hold the port; restart DSH so the plugin picks a new one' },
          'lan.fail': { title: 'LAN entry', detail: "Can't reach {target} ({error})", hint: 'Check that Windows Firewall allows the port on the private network, or that the device is on the same LAN' },
          'pairing.ok': { title: 'Pairing', detail: '{count} paired device(s) · {code}' },
          'pairing.empty': { title: 'Pairing', detail: 'No device paired yet', hint: 'Scan the QR code from the other device, or enter the access code on the LAN entry' },
          'tunnel.ok': { title: 'Public tunnel · {name}', detail: 'Running' },
          'tunnel.stopped': { title: 'Public tunnel · {name}', detail: 'Not running', hint: 'Refresh the panel or restart DSH; check that logs/ beside the script is writable' },
          'public.ok': { title: '{label}', detail: 'HTTP {status} · {ms} ms' },
          'public.http': { title: '{label}', detail: 'Returned HTTP {status} · {ms} ms', hint: "The tunnel is up but didn't reach the plugin: point it at the plugin port on 127.0.0.1" },
          'public.timeout': { title: '{label}', detail: 'Probe timed out ({ms} ms)', hint: 'Slow public path or IPv6 preference: try again on cellular; ignore if LAN works' },
          'public.fail': { title: '{label}', detail: 'Unreachable ({error})', hint: "The public entry isn't working: check the tunnel, DNS and certificate; use the LAN entry when it works" },
          'public.missing': { title: 'Public entry', status: 'warn', detail: 'No public entry configured', hint: 'Ignore if you only use LAN; for away use, configure Tailscale Funnel / Cloudflare / a self-hosted server' },
          'awake.inactive': { title: 'Keep this computer awake', detail: "On, but doesn't hold a power request", hint: 'Turn the switch off and on again in the panel; the system may revoke it on battery' },
        },
        diagAccessOn: 'access code on',
        diagAccessOff: 'access code off',
        fab: 'Remote',
        sheetTitle: 'Remote access',
        sheetLayout: 'Layout',
        sheetAuto: 'Reflow',
        sheetDesktop: 'Desktop',
        sheetLayoutHint: 'Reflow fits most screens; Desktop renders at 1280 px, pinch to zoom.',
        sheetReconnect: 'Reconnect',
        configLabel: 'Config file',
        stateLabel: 'State file',
        localOnly: 'This page is visible on this computer only.',
        qrMissing: 'QR unavailable. Copy the link instead.',
        refreshFailed: "Couldn't refresh: {error}",
        removeFailed: "Couldn't remove: {error}",
        copyFailed: "Couldn't copy. Select the text and copy it manually.",
        awakeLabel: 'Keep this computer awake',
        awakeDesc: "While remote control is running, this computer won't sleep when idle. The screen still turns off as usual; on battery, it may still sleep.",
        awakeUnsupported: 'Available on Windows only.',
        awakeInactive: 'Not in effect yet',
        awakeFailed: "Couldn't save. Try again.",
        awakeSaveFailed: "Couldn't save. Check the config file.",
        yesterday: 'Yesterday {time}',
        tomorrow: 'Tomorrow {time}',
      },
    };

    // Parts of the labels the core produces in Chinese (default entry names).
    // Hostnames, interface names and user-defined labels pass through untouched.
    const EN_LABEL_PARTS = {
      '外网入口': 'Public entry',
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
      if (lang === 'zh') return label;
      return label.split(' · ').map(function (part) { return EN_LABEL_PARTS[part] || part; }).join(' · ');
    }

    // The host returns language-neutral diagnosis items ({ code, status, params });
    // the dictionary above turns them into the panel's sentences. Unknown codes
    // pass through rather than rendering empty rows.
    function fillTemplate(template, params) {
      if (!template) return '';
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return params && name in params ? String(params[name]) : match;
      });
    }

    function diagnosisView(lang, item) {
      const code = item && item.code ? String(item.code) : '';
      const table = (DICT[lang] && DICT[lang].diagItems) || {};
      const entry = table[code] || DICT.en.diagItems[code];
      const params = Object.assign({}, (item && item.params) || {});
      if (code === 'pairing.ok' && 'accessCode' in params) {
        params.code = translate(lang, params.accessCode ? 'diagAccessOn' : 'diagAccessOff');
      }
      if (!entry) {
        return {
          status: (item && item.status) || 'warn',
          title: code || '—',
          detail: params.detail ? String(params.detail) : '',
          hint: '',
        };
      }
      // Entry labels come from the core in the default (Chinese) wording; map
      // the same words the Connection tabs map so an English UI stays English
      // for public entries too.
      if (typeof params.label === 'string') params.label = entryLabel(params.label, '', lang);
      return {
        status: (item && item.status) || 'ok',
        title: fillTemplate(entry.title, params),
        detail: fillTemplate(entry.detail, params),
        hint: fillTemplate(entry.hint, params),
      };
    }

    function diagnosisSummary(lang, data) {
      const items = (data && Array.isArray(data.items)) ? data.items : [];
      const failed = items.filter(function (i) { return i.status === 'fail'; }).length;
      const warned = items.filter(function (i) { return i.status === 'warn'; }).length;
      if (failed > 0) return { tone: 'danger', label: translate(lang, 'diagFail', { count: failed }) };
      if (warned > 0) return { tone: 'warning', label: translate(lang, 'diagWarn', { count: warned }) };
      return { tone: 'success', label: translate(lang, 'diagOk') };
    }

    function diagnosisStateLabel(lang, status) {
      if (status === 'fail') return translate(lang, 'diagStateFail');
      if (status === 'warn') return translate(lang, 'diagStateWarn');
      return translate(lang, 'diagStateOk');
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
      const year = d.getFullYear() !== now.getFullYear() ? d.getFullYear() + '/' : '';
      return year + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + clockOf(d);
    }

    function formatExpiry(value, lang) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '';
      const now = new Date();
      if (daysAgo(d, now) === -1) return translate(lang, 'tomorrow', { time: clockOf(d) });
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
      return d.getFullYear() === now.getFullYear()
        ? (d.getMonth() + 1) + '/' + d.getDate()
        : d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
    }

    // Layout only: buttons and the confirm dialog come from the host's Button
    // and Modal components, with colours, radii and focus rings from the design
    // tokens. Every address entry is one centred stack (label, QR, full link
    // tile, Copy underneath); the access code repeats the same tile + Copy
    // pattern. The link wraps inside a left-aligned box, never truncated.
    const PANEL_CSS = `
.rc { display: flex; flex-direction: column; gap: 16px; width: 100%; min-width: 0; color: var(--dsw-alias-label-primary); container-type: inline-size; font-family: inherit; }
.rc, .rc * { box-sizing: border-box; }
/* Header rhythm mirrors the host's own Remote connection settings card:
   a 16px title, a 6px gap, then a 14px tertiary intro. */
.rc-head { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
/* The plugin detail page already shows the title, description and status tag. */
[data-plugin-detail] [data-plugin-config] .rc-head[data-rc-settings-only='1'] { display: none; }
.rc-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rc-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
/* Same rhythm as the host plugin rows' StateDot + label (gap 6, 12.5/18). */
.rc-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.rc-dot-fallback { position: relative; display: inline-block; flex: none; width: 10px; height: 10px; }
.rc-dot-fallback::after { content: ''; position: absolute; inset: 20%; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.rc-dot-fallback[data-on='1']::after { background: var(--dsw-alias-state-success-primary); }
.rc-dot-fallback-state { flex: none; display: inline-block; position: relative; width: 10px; height: 10px; }
.rc-dot-fallback-state::after { content: ''; position: absolute; inset: 20%; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.rc-dot-fallback-state[data-state='done']::after { background: var(--dsw-alias-state-success-primary); }
.rc-dot-fallback-state[data-state='warning']::after { background: var(--dsw-alias-state-warn-primary, #c98a00); }
.rc-dot-fallback-state[data-state='error']::after { background: var(--dsw-alias-state-error-primary); }
.rc-sub { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.rc-card { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding: 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); }
.rc-card-head { display: flex; align-items: center; gap: 12px; min-width: 0; min-height: 36px; }
.rc-card-title { margin: 0; font-size: 14px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.rc-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.rc-card-actions { display: flex; align-items: center; gap: 12px; margin-left: auto; }
.rc-count { margin-left: auto; }
/* Fallback capsules mirror the host Tag geometry, used only without the host. */
.rc-tag-fallback { display: inline-flex; align-items: center; border-radius: 999px; padding: 1px 8px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; }
.rc-tag-fallback[data-tone='outline'] { border: 0.5px solid var(--dsw-alias-border-l4); color: var(--dsw-alias-label-tertiary); }
.rc-tag-fallback[data-tone='neutral'] { background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
.rc-tag-fallback[data-tone='success'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color: var(--dsw-alias-state-success-primary); }
.rc-tag-fallback[data-tone='warning'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c98a00) 12%, transparent); color: var(--dsw-alias-state-warn-primary, #c98a00); }
.rc-tag-fallback[data-tone='danger'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
.rc-copy { min-width: 96px; }
.rc-danger { color: var(--dsw-alias-state-error-primary); }
.rc-btn-fallback { display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 14px; border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; cursor: pointer; white-space: nowrap; box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l3); }
.rc-btn-fallback:disabled { opacity: 0.4; cursor: not-allowed; }
.rc-hint { margin: 0; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.rc-hint.is-error { font-size: 13px; color: var(--dsw-alias-state-error-primary); }
.rc-tabs { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }
.rc-tab { box-sizing: border-box; max-width: 100%; height: 28px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 999px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.rc-tab:hover { background: var(--dsw-alias-interactive-bg-hover); }
.rc-tab.is-on { border-color: transparent; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); font-weight: 500; }
.rc-tab:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.rc-entry { display: flex; flex-direction: column; align-items: center; gap: 12px; min-width: 0; }
.rc-qr { flex: none; width: 176px; height: 176px; padding: 10px; border-radius: var(--dsw-radius-lg); background: #ffffff; overflow: hidden; box-shadow: 0 0 0 0.5px var(--dsw-alias-border-l3); }
.rc-qr > div { width: 100%; height: 100%; }
.rc-qr svg { display: block; width: 100%; height: 100%; }
.rc-qr-fallback { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; padding: 8px; color: #555; font-size: 12px; line-height: 18px; text-align: center; }
/* Every value is a centred stack: QR, then the link tile, then Copy. The
   access code repeats the same tile + Copy pattern, so a value never competes
   with its action. */
.rc-link { display: flex; flex-direction: column; align-items: center; gap: 12px; width: 100%; min-width: 0; }
.rc-link-box { display: flex; align-items: center; width: 100%; min-width: 0; min-height: 48px; padding: 10px 14px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
/* The whole pairing URL is shown, wrapped and left-aligned; only the box is full width. */
.rc-link-box code { display: block; width: 100%; min-width: 0; white-space: normal; overflow-wrap: anywhere; text-align: left; font-family: var(--dsh-font-family-code-default); font-size: 13px; line-height: 22px; color: var(--dsw-alias-label-secondary); }
.rc-link > button { flex: none; }
.rc-secret { display: flex; flex-direction: column; align-items: center; gap: 12px; min-width: 0; }
.rc-code { display: flex; align-items: center; justify-content: center; min-width: 240px; max-width: 100%; min-height: 72px; padding: 12px 28px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); font-family: var(--dsh-font-family-code-default); font-variant-numeric: tabular-nums; font-size: 34px; line-height: 44px; font-weight: 600; letter-spacing: 0.2em; padding-inline-start: calc(28px + 0.2em); color: var(--dsw-alias-label-primary); }
.rc-secret > button { flex: none; }
.rc-devices { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.rc-device { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-device:first-child { border-top: 0; padding-top: 0; }
.rc-device:last-child { padding-bottom: 0; }
.rc-device-info { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rc-device-name { font-size: 14px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.rc-device-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.rc-device > button { flex: none; }
/* Same row rhythm as the host's General settings: a 14px label, then the
   value beneath it, rows separated by hairlines. */
.rc-file-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.rc-file { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-file:first-child { border-top: 0; padding-top: 0; }
.rc-file:last-child { padding-bottom: 0; }
.rc-file-label { font-size: 14px; line-height: 22px; font-weight: 400; color: var(--dsw-alias-label-primary); }
.rc-file-path { min-width: 0; font-family: var(--dsh-font-family-code-default); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
/* Diagnostics rows: a state dot, the check and its advice. */
.rc-diag { display: flex; flex-direction: column; gap: 0; margin: 0; padding: 0; list-style: none; }
.rc-diag-item { display: flex; gap: 10px; align-items: flex-start; padding: 10px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.rc-diag-item:first-child { border-top: 0; padding-top: 0; }
.rc-diag-item:last-child { padding-bottom: 0; }
.rc-diag-item > .rc-dot-fallback-state { margin-top: 5px; }
.rc-diag-body { flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.rc-diag-title { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; min-width: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.rc-diag-main { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.rc-diag-state { flex: none; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.rc-diag-name { font-weight: 500; }
.rc-diag-detail { color: var(--dsw-alias-label-secondary); }
.rc-diag-hint { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }

/* A setting row inside a card (not a card head): same left text / right
   control rhythm as the host's General settings rows. */
.rc-awake-row { display: flex; align-items: center; justify-content: space-between; gap: 24px; min-width: 0; }
.rc-awake-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.rc-switch-desc { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-switch-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
/* Bare-DOM fallback only; the host Switch brings its own stylesheet. */
.rc-switch-fallback { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-border-l3); cursor: pointer; }
.rc-switch-fallback[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.rc-switch-fallback:disabled { cursor: default; opacity: 0.5; }
.rc-switch-fallback:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.rc-switch-fallback-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.rc-switch-fallback[aria-checked='false'] .rc-switch-fallback-thumb { background: var(--dsw-alias-switch-thumb); }
.rc-switch-fallback[aria-checked='true'] .rc-switch-fallback-thumb { transform: translateX(16px); }
.rc-foot { margin: 0; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
/* Confirm-dialog body (rendered inside the host Modal). */
.rc-confirm-text { margin: 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rc-confirm-device { display: flex; flex-direction: column; gap: 2px; min-width: 0; margin-top: 12px; padding: 12px 14px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.rc-confirm-danger { color: var(--dsw-alias-label-primary-foreground); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, var(--dsw-alias-label-primary)); }
@media (hover: hover) { .rc-confirm-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 90%, var(--dsw-alias-label-primary)); } }
.rc-modal-fallback-mask { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,0.4)); }
.rc-modal-fallback { display: flex; flex-direction: column; gap: 16px; width: min(380px, 100%); padding: 24px; border-radius: var(--dsw-radius-panel, 20px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-prominent); }
.rc-modal-fallback-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
.rc-modal-fallback-footer { display: flex; justify-content: flex-end; gap: 8px; }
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

    function Panel() {
      const lang = useLang();
      const tx = useCallback(function (key, params) { return translate(lang, key, params); }, [lang]);
      const [status, setStatus] = useState(null);
      const [error, setError] = useState('');
      const [note, setNote] = useState('');
      const [refreshing, setRefreshing] = useState(false);
      const [revoking, setRevoking] = useState('');
      const [pendingRemove, setPendingRemove] = useState(null);
      const [copiedKey, setCopiedKey] = useState('');
      const [entryIndex, setEntryIndex] = useState(0);
      const [diag, setDiag] = useState({ busy: false, data: null, error: '' });
      const [awakeBusy, setAwakeBusy] = useState(false);
      const [awakeError, setAwakeError] = useState('');
      const alive = useRef(true);
      const copyTimer = useRef(null);
      const awakeBusyRef = useRef(false);

      const load = useCallback(async function () {
        try {
          const res = await window.fetch(NS + '/status', { cache: 'no-store', headers: { accept: 'application/json' } });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          if (alive.current) {
            // A write in flight owns keepAwake; let its response win instead
            // of an older poll overwriting the switch with a stale value.
            if (awakeBusyRef.current) {
              setStatus(function (prev) {
                return prev && prev.keepAwake && data
                  ? Object.assign({}, data, { keepAwake: prev.keepAwake })
                  : data;
              });
            } else {
              setStatus(data);
            }
            setError('');
            // A stale local toggle error clears once the core reports none.
            if (data && data.keepAwake && !data.keepAwake.error) setAwakeError('');
          }
        } catch (err) {
          if (alive.current) setError(String(err && err.message ? err.message : err));
        }
      }, []);

      useEffect(function () {
        alive.current = true;
        load();
        const timer = window.setInterval(load, 5000);
        return function () {
          alive.current = false;
          window.clearInterval(timer);
          if (copyTimer.current) window.clearTimeout(copyTimer.current);
        };
      }, [load]);

      function postErrorMessage(data, status) {
        // Backend errors may carry a short machine code or a human message;
        // keep the panel honest about why a write failed without dumping a
        // Win32 stack into a settings row.
        const raw = data && (data.message || data.detail || data.error);
        return typeof raw === 'string' && raw ? raw : 'HTTP ' + status;
      }

      async function post(path, body) {
        const res = await window.fetch(NS + '/' + path, {
          method: 'POST',
          cache: 'no-store',
          headers: { accept: 'application/json', 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
          body: JSON.stringify(body || {}),
        });
        let data = null;
        try { data = await res.json(); } catch (err) { data = null; }
        if (!res.ok) throw Object.assign(new Error(postErrorMessage(data, res.status)), { status: res.status, data: data });
        return data;
      }

      async function onRefresh() {
        if (refreshing) return;
        setRefreshing(true);
        setNote('');
        try {
          const data = await post('refresh');
          setStatus(data);
          setError('');
        } catch (err) {
          setNote(tx('refreshFailed', { error: String(err && err.message ? err.message : err) }));
        } finally {
          setRefreshing(false);
        }
      }

      async function onRevoke(device) {
        if (!device || revoking) return;
        setRevoking(device.id);
        setNote('');
        try {
          const data = await post('revoke', { id: device.id });
          setStatus(data);
          setError('');
          setPendingRemove(null);
        } catch (err) {
          setNote(tx('removeFailed', { error: String(err && err.message ? err.message : err) }));
          setPendingRemove(null);
        } finally {
          setRevoking('');
        }
      }

      async function onToggleAwake(next) {
        if (awakeBusyRef.current) return;
        awakeBusyRef.current = true;
        setAwakeBusy(true);
        setAwakeError('');
        try {
          const data = await post('keep-awake', { enabled: !!next });
          if (alive.current) {
            if (data && data.keepAwake) { setStatus(data); setError(''); }
            else { await load(); }
            setAwakeError('');
          }
        } catch (err) {
          if (alive.current) {
            if (err && err.status === 501) setAwakeError(tx('awakeUnsupported'));
            else if (err && err.data && err.data.detail === 'persist-failed') setAwakeError(tx('awakeSaveFailed'));
            else setAwakeError(tx('awakeFailed'));
          }
        } finally {
          awakeBusyRef.current = false;
          if (alive.current) setAwakeBusy(false);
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
            navigator.clipboard.writeText(text).then(done, function () { setNote(tx('copyFailed')); });
          } else {
            setNote(tx('copyFailed'));
          }
        } catch (err) { setNote(tx('copyFailed')); }
      }

      const title = h('div', { className: 'rc-head', 'data-rc-settings-only': '1' },
        h('div', { className: 'rc-title-row' },
          h('h2', { className: 'rc-title' }, tx('title')),
          status ? h(RcStatus, { on: !!status.running }, status.running ? tx('statusOn') : tx('statusOff')) : null,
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
            h('div', { style: { display: 'flex' } }, h(RcButton, { variant: 'outline', onClick: load }, tx('retry'))),
          ),
        );
      }

      const addresses = status.addresses || [];
      const devices = status.devices || [];
      const warnings = status.errors || [];
      const accessCodeOn = status.accessCodeEnabled && status.accessCode;
      const awake = status.keepAwake && typeof status.keepAwake === 'object' ? status.keepAwake : null;
      const expires = formatExpiry(status.pairExpiresAt, lang);
      const alert = warnings.length ? warnings.join(' / ') : error;
      const feedback = note || (alert ? tx('loadFailed', { error: alert }) : '');

      const scanCard = h('section', { className: 'rc-card', 'aria-label': tx('scanTitle') },
        h('div', { className: 'rc-card-head' },
          h('h3', { className: 'rc-card-title' }, tx('scanTitle')),
          h('div', { className: 'rc-card-actions' },
            expires ? h('span', { className: 'rc-meta', role: 'timer' }, tx('expiresAt', { time: expires })) : null,
            h(RcButton, { variant: 'outline', onClick: onRefresh, disabled: refreshing }, tx('refresh')),
          ),
        ),
        h('p', { className: 'rc-hint' }, tx('scanHint')),
        addresses.length === 0
          ? h('p', { className: 'rc-hint' }, tx('emptyAddresses'))
          : (function () {
            // One QR at a time: four stacked QR codes made the card ~1.8k px
            // tall. The tabs keep every entry one tap away and the panel
            // matches the host's compact settings rhythm.
            const index = Math.min(entryIndex, addresses.length - 1);
            const current = addresses[index];
            const url = current && current.url ? current.url : '';
            const key = 'addr-' + (current.address || index);
            const label = entryLabel(current.label, current.address, lang);
            const entryTabs = addresses.length > 1
              ? (function () {
                const options = addresses.map(function (a, i) {
                  return { value: 'entry-' + i, label: entryLabel(a.label, a.address, lang).split(' · ').pop() };
                });
                if (HostSegmentedControl) {
                  return h(HostSegmentedControl, {
                    id: 'rc-entry', label: tx('scanTitle'),
                    value: 'entry-' + index,
                    options: options,
                    onChange: function (next) {
                      const i = parseInt(String(next).slice('entry-'.length), 10);
                      if (Number.isFinite(i)) setEntryIndex(i);
                    },
                    className: 'rc-tabs',
                  });
                }
                return h('div', { className: 'rc-tabs', role: 'tablist', 'aria-label': tx('scanTitle') },
                  options.map(function (o, i) {
                    return h('button', {
                      type: 'button', key: o.value,
                      className: 'rc-tab' + (i === index ? ' is-on' : ''),
                      role: 'tab', 'aria-selected': i === index ? 'true' : 'false',
                      onClick: function () { setEntryIndex(i); },
                    }, o.label);
                  }));
              })()
              : null;
            return h(React.Fragment, null,
              entryTabs,
              h('div', { className: 'rc-entry' },
                addresses.length === 1 ? h('p', { className: 'rc-entry-name' }, label) : null,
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
          })(),
        addresses.length > 1 ? h('p', { className: 'rc-hint' }, tx('multiEntryHint')) : null,
      );

      const accessCard = accessCodeOn
        ? h('section', { className: 'rc-card', 'aria-label': tx('accessTitle') },
          h('div', { className: 'rc-card-head' },
            h('h3', { className: 'rc-card-title' }, tx('accessTitle')),
          ),
          h('p', { className: 'rc-hint' }, tx('accessHint')),
          h('div', { className: 'rc-secret' },
            h('div', { className: 'rc-code' }, status.accessCode),
            h(RcButton, {
              variant: 'outline', className: 'rc-copy', disabled: !status.accessCode,
              'aria-label': tx('copyCodeLabel'),
              onClick: function () { onCopy('code', status.accessCode); },
            }, copiedKey === 'code' ? tx('copied') : tx('copy')),
          ),
        )
        : h('section', { className: 'rc-card', 'aria-label': tx('accessTitle') },
          h('div', { className: 'rc-card-head' }, h('h3', { className: 'rc-card-title' }, tx('accessTitle'))),
          h('p', { className: 'rc-hint' }, tx('codeLoginOff')),
        );

      const devicesCard = h('section', { className: 'rc-card', 'aria-label': tx('devicesTitle') },
        h('div', { className: 'rc-card-head' },
          h('h3', { className: 'rc-card-title' }, tx('devicesTitle')),
          h(RcTag, { tone: 'neutral', className: 'rc-count' }, String(devices.length)),
        ),
        devices.length === 0
          ? h('p', { className: 'rc-hint' }, tx('noDevices'))
          : h('ul', { className: 'rc-devices' }, devices.map(function (d) {
            const meta = [tx('lastUsed', { time: formatWhen(d.lastSeenAt, lang) }) || '', tx('pairedOn', { date: formatDate(d.createdAt, lang) }) || '']
              .filter(Boolean).join(' · ');
            return h('li', { className: 'rc-device', key: d.id },
              h('div', { className: 'rc-device-info' },
                h('div', { className: 'rc-device-name' }, d.name || tx('deviceFallback')),
                meta ? h('div', { className: 'rc-device-meta' }, meta) : null,
              ),
              h(RcButton, {
                variant: 'outline', className: 'rc-danger', disabled: revoking !== '',
                onClick: function () { if (!revoking) setPendingRemove(d); },
              }, tx('remove')),
            );
          })),
      );

      const diagItems = diag.data && Array.isArray(diag.data.items) ? diag.data.items : [];
      const diagSummary = diag.data ? diagnosisSummary(lang, diag.data) : null;
      const diagCard = h('section', { className: 'rc-card', 'aria-label': tx('diagTitle') },
        h('div', { className: 'rc-card-head' },
          h('h3', { className: 'rc-card-title' }, tx('diagTitle')),
          diagSummary ? h(RcTag, { tone: diagSummary.tone }, diagSummary.label) : null,
          h('div', { className: 'rc-card-actions' },
            h(RcButton, { variant: 'outline', onClick: runDiagnosis, disabled: diag.busy }, diag.busy ? tx('diagBusy') : (diag.data ? tx('diagRerun') : tx('diagRun'))),
          ),
        ),
        h('p', { className: 'rc-hint' }, tx('diagHint')),
        diag.error ? h('p', { className: 'rc-hint is-error', role: 'alert' }, tx('diagFailed', { error: diag.error })) : null,
        diag.busy && diagItems.length === 0 ? h('p', { className: 'rc-hint' }, tx('diagBusy')) : null,
        diagItems.length === 0
          ? (diag.data ? h('p', { className: 'rc-hint' }, tx('diagEmpty')) : null)
          : h('ul', { className: 'rc-diag' }, diagItems.map(function (item) {
            const view = diagnosisView(lang, item);
            const stateName = diagnosisStateLabel(lang, view.status);
            return h('li', { className: 'rc-diag-item', key: item.id, 'data-state': view.status },
              h(RcStateDot, { state: view.status === 'fail' ? 'error' : view.status === 'warn' ? 'warning' : 'done' }),
              h('div', { className: 'rc-diag-body' },
                h('div', { className: 'rc-diag-title' },
                  h('span', { className: 'rc-diag-main' },
                    h('span', { className: 'rc-diag-name' }, view.title),
                    view.detail ? h('span', { className: 'rc-diag-detail' }, ' · ' + view.detail) : null,
                  ),
                  h('span', { className: 'rc-diag-state' }, stateName),
                ),
                view.hint ? h('div', { className: 'rc-diag-hint' }, view.hint) : null,
              ),
            );
          })),
      );

      const filesCard = h('section', { className: 'rc-card', 'aria-label': tx('filesTitle') },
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

      // Keep-awake preference. Hidden on an older core that reports no
      // keepAwake, so the panel never shows a switch that cannot work.
      let awakeCard = null;
      if (awake) {
        const unsupported = awake.supported === false;
        const awakeOn = !!awake.enabled;
        const active = !!awake.active;
        const descId = 'rc-awake-desc';
        const lockedReason = unsupported ? tx('awakeUnsupported') : '';
        const inactive = awakeOn && !active && !unsupported;
        awakeCard = h('section', { className: 'rc-card', 'aria-label': tx('powerTitle') },
          h('div', { className: 'rc-card-head' },
            h('h3', { className: 'rc-card-title' }, tx('powerTitle')),
          ),
          h('div', { className: 'rc-awake-row' },
            h('div', { className: 'rc-awake-text' },
              h('div', { className: 'rc-file-label' }, tx('awakeLabel')),
              h('p', { id: descId, className: 'rc-switch-desc' }, unsupported ? lockedReason : tx('awakeDesc')),
            ),
            h(RcSwitch, {
              checked: awakeOn,
              disabled: awakeBusy || unsupported,
              label: tx('awakeLabel'),
              title: lockedReason || undefined,
              describedBy: descId,
              onChange: function (next) { onToggleAwake(next); },
            }),
          ),
          inactive ? h('p', { className: 'rc-switch-note', role: 'status' }, tx('awakeInactive')) : null,
          awakeError ? h('p', { className: 'rc-hint is-error', role: 'alert' }, awakeError) : null,
        );
      }

      async function runDiagnosis() {
        if (diag.busy) return;
        setDiag({ busy: true, data: diag.data, error: '' });
        try {
          const res = await window.fetch(NS + '/doctor', { cache: 'no-store', headers: { accept: 'application/json' } });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          if (alive.current) setDiag({ busy: false, data, error: '' });
        } catch (err) {
          if (alive.current) setDiag({ busy: false, data: null, error: String(err && err.message ? err.message : err) });
        }
      }

      const removeDialog = pendingRemove ? h(RcModal, {
        open: true,
        onClose: function () { if (!revoking) setPendingRemove(null); },
        title: tx('removeTitle'),
        closeLabel: tx('close'),
        footer: [
          h(RcButton, {
            key: 'cancel', variant: 'outline', disabled: revoking !== '',
            onClick: function () { setPendingRemove(null); },
          }, tx('cancel')),
          h(RcButton, {
            key: 'remove', variant: 'primary', className: 'rc-confirm-danger', disabled: revoking !== '',
            onClick: function () { onRevoke(pendingRemove); },
          }, tx('remove')),
        ],
      },
        h('p', { className: 'rc-confirm-text' }, tx('removeDesc')),
        h('div', { className: 'rc-confirm-device' },
          h('div', { className: 'rc-device-name' }, pendingRemove.name || tx('deviceFallback')),
          h('div', { className: 'rc-device-meta' }, [
            tx('lastUsed', { time: formatWhen(pendingRemove.lastSeenAt, lang) }) || '',
            tx('pairedOn', { date: formatDate(pendingRemove.createdAt, lang) }) || '',
          ].filter(Boolean).join(' · ')),
        ),
      ) : null;

      return h(React.Fragment, null,
        h('div', { className: 'rc', 'data-dsh-remote-control-panel': '1' },
          title,
          feedback ? h('p', { className: 'rc-hint is-error', role: 'alert' }, feedback) : null,
          scanCard,
          accessCard,
          devicesCard,
          diagCard,
          awakeCard,
          filesCard,
          h('p', { className: 'rc-foot' }, tx('localOnly')),
        ),
        removeDialog,
      );
    }

    // ---- remote: a folder picker a remote browser can actually answer ------
    // On a desktop profile DSH's directory picker is the native OS dialog: the
    // dialog opens on the desktop and a remote browser can never choose. On
    // remote pages we therefore replace directoryPicker.pick() with a folder browser
    // backed by the plugin's own host route (/__remote_control__/dirs). The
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
      select: '选择当前文件夹',
      cancel: '取消',
      loading: '正在读取…',
      empty: '这个文件夹里没有子文件夹',
      failed: '读取失败：',
      placeholder: '输入路径',
      drives: '盘符',
      tooMany: '条目太多，仅显示前 1000 个',
    } : {
      title: 'Choose a workspace folder',
      go: 'Go',
      select: 'Use this folder',
      cancel: 'Cancel',
      loading: 'Loading…',
      empty: 'No subfolders here',
      failed: 'Failed: ',
      placeholder: 'Type a path',
      drives: 'Drives',
      tooMany: 'Too many entries; showing the first 1000',
    };

    function listHostDirs(target) {
      return fetch('/__remote_ui__/dirs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
        body: JSON.stringify({ path: target || '' }),
        cache: 'no-store',
        credentials: 'same-origin',
      }).then((res) => res.json().catch(() => ({})).then((data) => {
        if (!res.ok || typeof data.path !== 'string') {
          throw new Error(data.message || data.error || ('HTTP ' + res.status));
        }
        return data;
      }));
    }

    function openHostDirectoryPicker() {
      return new Promise((resolve) => {
        const doc = document;
        let settled = false;
        let seq = 0;
        let current = '';
        const node = (tag, css, text) => {
          const el = doc.createElement(tag);
          if (css) el.style.cssText = css;
          if (text !== undefined) el.textContent = text;
          return el;
        };
        const finish = (value) => {
          if (settled) return;
          settled = true;
          try { overlay.remove(); } catch { /* ignore */ }
          resolve(value);
        };

        const overlay = node('div', 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.45);display:flex;align-items:stretch;justify-content:center;padding:12px;box-sizing:border-box;');
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('data-dsh-remote-dir-picker', '1');

        const panel = node('div', 'display:flex;flex-direction:column;width:100%;max-width:560px;max-height:100%;background:#fff;color:#111;border-radius:12px;overflow:hidden;box-shadow:0 12px 40px rgba(0,0,0,.35);font:15px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;');

        const head = node('div', 'display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid rgba(0,0,0,.08);font-weight:600;');
        head.appendChild(node('span', '', PICKER_TEXT.title));
        const close = node('button', 'border:0;background:transparent;font-size:22px;line-height:1;padding:2px 8px;color:#444;', '×');
        close.type = 'button';
        close.setAttribute('aria-label', PICKER_TEXT.cancel);
        close.addEventListener('click', () => finish({ ok: true, value: null }));
        head.appendChild(close);
        panel.appendChild(head);

        const pathRow = node('div', 'display:flex;gap:8px;padding:10px 14px 6px;');
        const input = node('input', 'flex:1 1 auto;min-width:0;padding:10px;border:1px solid rgba(0,0,0,.18);border-radius:8px;font:inherit;');
        input.type = 'text';
        input.placeholder = PICKER_TEXT.placeholder;
        input.setAttribute('autocapitalize', 'off');
        input.setAttribute('autocorrect', 'off');
        input.setAttribute('spellcheck', 'false');
        const go = node('button', 'flex:0 0 auto;padding:10px 14px;border:1px solid rgba(0,0,0,.18);border-radius:8px;background:#f5f5f5;color:#111;font:inherit;', PICKER_TEXT.go);
        go.type = 'button';
        const goTo = () => { load(input.value.trim()); };
        go.addEventListener('click', goTo);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); goTo(); } });
        pathRow.appendChild(input);
        pathRow.appendChild(go);
        panel.appendChild(pathRow);

        const crumbs = node('div', 'display:flex;flex-wrap:wrap;gap:2px;padding:0 14px 8px;font-size:12px;');
        panel.appendChild(crumbs);

        const list = node('div', 'flex:1 1 auto;min-height:120px;overflow-y:auto;-webkit-overflow-scrolling:touch;border-top:1px solid rgba(0,0,0,.08);border-bottom:1px solid rgba(0,0,0,.08);');
        panel.appendChild(list);

        const status = node('div', 'padding:6px 14px;font-size:12px;color:#555;min-height:18px;');
        panel.appendChild(status);

        const foot = node('div', 'display:flex;gap:8px;padding:10px 14px 14px;');
        const cancelBtn = node('button', 'flex:1 1 0;padding:11px;border:1px solid rgba(0,0,0,.18);border-radius:8px;background:#fff;color:#111;font:inherit;', PICKER_TEXT.cancel);
        cancelBtn.type = 'button';
        const selectBtn = node('button', 'flex:1 1 0;padding:11px;border:0;border-radius:8px;background:#2563eb;color:#fff;font:inherit;font-weight:600;', PICKER_TEXT.select);
        selectBtn.type = 'button';
        cancelBtn.addEventListener('click', () => finish({ ok: true, value: null }));
        selectBtn.addEventListener('click', () => { if (current) finish({ ok: true, value: current }); });
        foot.appendChild(cancelBtn);
        foot.appendChild(selectBtn);
        panel.appendChild(foot);

        overlay.appendChild(panel);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) finish({ ok: true, value: null }); });
        doc.body.appendChild(overlay);

        const render = (data) => {
          current = data.path;
          input.value = data.path;
          crumbs.textContent = '';
          const crumbList = Array.isArray(data.crumbs) ? data.crumbs : [];
          crumbList.forEach((crumb, index) => {
            const b = node('button', 'border:0;background:transparent;color:#2563eb;font:inherit;font-size:12px;padding:2px 4px;word-break:break-all;text-align:left;', crumb.name);
            b.type = 'button';
            b.addEventListener('click', () => load(crumb.path));
            crumbs.appendChild(b);
            if (index < crumbList.length - 1) crumbs.appendChild(node('span', 'padding:2px 0;color:#999;', '/'));
          });
          const oldRoots = panel.querySelector('[data-dsh-remote-dir-roots]');
          if (oldRoots) oldRoots.remove();
          if (Array.isArray(data.roots) && data.roots.length > 0) {
            const rootsRow = node('div', 'display:flex;flex-wrap:wrap;gap:6px;padding:0 14px 8px;font-size:12px;');
            rootsRow.setAttribute('data-dsh-remote-dir-roots', '1');
            rootsRow.appendChild(node('span', 'color:#666;padding:4px 0;', PICKER_TEXT.drives + ':'));
            data.roots.forEach((root) => {
              const rb = node('button', 'border:1px solid rgba(0,0,0,.15);border-radius:6px;background:#f5f5f5;color:#111;font:inherit;font-size:12px;padding:4px 8px;', root);
              rb.type = 'button';
              rb.addEventListener('click', () => load(root));
              rootsRow.appendChild(rb);
            });
            panel.insertBefore(rootsRow, list);
          }
          list.textContent = '';
          const entries = Array.isArray(data.entries) ? data.entries : [];
          if (entries.length === 0) {
            list.appendChild(node('div', 'padding:24px 14px;color:#777;text-align:center;', PICKER_TEXT.empty));
          } else {
            entries.forEach((entry) => {
              const row = node('button', 'display:flex;align-items:center;gap:10px;width:100%;text-align:left;border:0;border-bottom:1px solid rgba(0,0,0,.06);background:#fff;color:#111;font:inherit;padding:12px 14px;');
              row.type = 'button';
              row.appendChild(node('span', 'font-size:16px;', '📁'));
              row.appendChild(node('span', 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' + (entry.hidden ? 'opacity:.6;' : ''), entry.name));
              row.appendChild(node('span', 'color:#999;', '›'));
              row.addEventListener('click', () => load(entry.path));
              list.appendChild(row);
            });
          }
          status.style.color = '#555';
          status.textContent = data.truncated ? PICKER_TEXT.tooMany : '';
        };

        const load = (target) => {
          const mine = ++seq;
          status.style.color = '#555';
          status.textContent = PICKER_TEXT.loading;
          listHostDirs(target).then((data) => {
            if (settled || mine !== seq) return;
            render(data);
          }, (error) => {
            if (settled || mine !== seq) return;
            status.style.color = '#b91c1c';
            status.textContent = PICKER_TEXT.failed + (error && error.message ? error.message : String(error));
          });
        };

        load('');
      });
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

    // ------------------------------------------------------------------
    // Remote experience: compact layout, layout switch, diagnostics, reconnect
    // ------------------------------------------------------------------
    const REMOTE_CSS = `
html.rc-mobile body { -webkit-text-size-adjust: 100%; overscroll-behavior-y: contain; }
html.rc-mobile .rcx-drawer { width: 100vw !important; max-width: 100vw !important; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18); overflow-y: auto; -webkit-overflow-scrolling: touch; }
/* The settings nav is a single scrollable row; on a narrow screen it silently clips the
   last tabs (including this plugin's). Let it wrap instead. */
html.rc-mobile .rcx-navlist { flex-wrap: wrap !important; overflow-x: visible !important; height: auto !important; min-height: 0 !important; row-gap: 8px; padding-block: 2px; }
html.rc-mobile .rcx-navlist > * { flex: 0 0 auto; }
/* The floating remote button must not sit on top of the settings page (its
   nav list only exists there); the sidebar drawer is dimmed content anyway. */
html.rc-mobile body:has(.rcx-navlist) .rcx-fab { display: none; }
/* Desktop-only telemetry row (tok/s, cache hit, context) is noise on a narrow screen. */
html.rc-mobile .rcx-hide { display: none !important; }
html.rc-mobile kbd { display: none !important; }
html.rc-mobile .rcx-mask { backdrop-filter: blur(1px); }
html.rc-mobile .rcx-composer { padding-bottom: calc(10px + env(safe-area-inset-bottom)); }
html.rc-kb-open .rcx-composer { padding-bottom: calc(var(--rc-kb, 0px) + 10px) !important; }
html.rc-mobile button, html.rc-mobile [role='button'], html.rc-mobile [role='tab'] { touch-action: manipulation; }
html.rc-mobile [role='dialog'], html.rc-mobile dialog { max-height: 92dvh; overflow-y: auto; -webkit-overflow-scrolling: touch; }
.rcx-fab { position: fixed; left: 8px; bottom: calc(148px + env(safe-area-inset-bottom)); z-index: 2147482000; display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px; opacity: 0.92; border: 0.5px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16)); border-radius: 999px; background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-secondary, #555); font: inherit; font-size: 12px; line-height: 18px; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.12); }
.rcx-fab[data-open='1'] { color: var(--dsw-alias-label-primary, #111); }
.rcx-sheet-mask { position: fixed; inset: 0; z-index: 2147482100; background: rgba(0, 0, 0, 0.32); display: flex; align-items: flex-end; }
.rcx-sheet { width: 100%; max-height: 88dvh; overflow-y: auto; -webkit-overflow-scrolling: touch; display: flex; flex-direction: column; gap: 14px; padding: 16px 16px calc(18px + env(safe-area-inset-bottom)); border-radius: 20px 20px 0 0; background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #111); box-shadow: 0 -8px 32px rgba(0, 0, 0, 0.22); font-family: inherit; }
.rcx-sheet-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.rcx-sheet-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
.rcx-sheet-sub { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #888); overflow-wrap: anywhere; }
.rcx-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.rcx-label { font-size: 14px; line-height: 22px; }
.rcx-seg { display: inline-flex; padding: 2px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.06)); }
.rcx-seg button { border: 0; background: transparent; color: var(--dsw-alias-label-secondary, #555); font: inherit; font-size: 12px; line-height: 18px; padding: 4px 12px; border-radius: 999px; }
.rcx-seg button[aria-pressed='true'] { background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #111); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12); }
.rcx-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.rcx-btn { flex: 1 1 auto; min-width: 120px; height: 40px; padding: 0 14px; border: 0.5px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16)); border-radius: 10px; background: transparent; color: inherit; font: inherit; font-size: 14px; }
.rcx-btn[data-primary='1'] { border-color: transparent; background: var(--dsw-alias-brand-primary, #2f6fed); color: #fff; }
.rcx-items { display: flex; flex-direction: column; gap: 10px; }
.rcx-item { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12)); border-radius: 12px; }
.rcx-dot { flex: none; position: relative; display: inline-block; width: 10px; height: 10px; margin-top: 5px; }
.rcx-dot::after { content: ''; position: absolute; inset: 20%; border-radius: 50%; background: var(--dsw-alias-state-idle-primary, #bbb); }
.rcx-item[data-state='ok'] .rcx-dot::after { background: var(--dsw-alias-state-success-primary, #1b7f3b); }
.rcx-item[data-state='warn'] .rcx-dot::after { background: var(--dsw-alias-state-warn-primary, #c98a00); }
.rcx-item[data-state='fail'] .rcx-dot::after { background: var(--dsw-alias-state-error-primary, #c62828); }
.rcx-item-body { flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.rcx-item-title { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; min-width: 0; font-size: 13px; line-height: 20px; }
.rcx-item-state { flex: none; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-tertiary, #888); white-space: nowrap; }
.rcx-item-name { flex: 1 1 auto; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.rcx-item-detail { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #888); overflow-wrap: anywhere; }
.rcx-item-hint { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary, #555); overflow-wrap: anywhere; }
.rcx-empty { font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary, #888); }
.rcx-empty[data-tone='success'] { color: #1b7f3b; }
.rcx-empty[data-tone='warning'] { color: #c98a00; }
.rcx-empty[data-tone='danger'] { color: #c62828; }
`;

    function installRemoteExperience() {
      if (typeof window === 'undefined' || typeof document === 'undefined') return;
      if (window.__dshRemoteExperience) return;
      window.__dshRemoteExperience = true;

      // The proxied page keeps DSH's own <html lang> (often "en" even for a
      // Chinese UI), so prefer the device languages for this sheet's labels.
      const deviceLangs = [].concat(navigator.languages || [], navigator.language || []);
      const zh = deviceLangs.length
        ? deviceLangs.some((tag) => /^zh/i.test(String(tag)))
        : currentLang() === 'zh';
      const LANG = zh ? 'zh' : 'en';
      const T = (key, params) => translate(LANG, key, params);
      const MQ = window.matchMedia('(max-width: 820px)');
      const MODE_KEY = 'dsh-rc-layout';
      const meta = document.querySelector('meta[name="viewport"]');
      const originalViewport = meta ? (meta.getAttribute('content') || 'width=device-width,initial-scale=1') : '';

      function applyMode(mode) {
        document.documentElement.classList.toggle('rc-mobile', mode !== 'desktop' && MQ.matches);
        document.documentElement.classList.toggle('rc-desktop-layout', mode === 'desktop');
        if (meta) meta.setAttribute('content', mode === 'desktop' ? 'width=1280' : originalViewport);
      }
      let mode = 'auto';
      try { mode = localStorage.getItem(MODE_KEY) === 'desktop' ? 'desktop' : 'auto'; } catch (err) { mode = 'auto'; }
      applyMode(mode);

      const style = document.createElement('style');
      style.setAttribute('data-dsh-remote-control', 'remote');
      style.textContent = REMOTE_CSS;
      document.head.appendChild(style);

      // The host layout uses hashed class names; the semantic suffixes are what
      // survive a DSH patch release. Tag the few nodes the compact CSS touches.
      function tagHostNodes() {
        const mark = (suffix, cls) => {
          const el = document.querySelector('[class*="' + suffix + '"]');
          if (el && !el.classList.contains(cls)) el.classList.add(cls);
        };
        mark('_composerSeat', 'rcx-composer');
        mark('_sidebarCol', 'rcx-drawer');
        mark('_drawerMask', 'rcx-mask');
        mark('_frame', 'rcx-frame');
        mark('_navList', 'rcx-navlist');
        tagTelemetry();
      }
      // The composer footer shows tok/s, cache hit and context usage — desktop
      // telemetry that just eats a narrow row. Tag its row so CSS can drop it.
      function tagTelemetry() {
        const nodes = document.querySelectorAll('span, div');
        for (const node of nodes) {
          if (node.children.length) continue;
          const text = (node.textContent || '').trim();
          if (!/tok\/s|缓存命中|tokens?\/s/i.test(text)) continue;
          let row = node;
          for (let i = 0; i < 5 && row.parentElement; i += 1) {
            row = row.parentElement;
            const rect = row.getBoundingClientRect();
            if (rect.height > 0 && rect.height <= 44 && rect.width > 200) break;
          }
          if (row && !row.classList.contains('rcx-hide')) row.classList.add('rcx-hide');
        }
      }
      tagHostNodes();
      try {
        new MutationObserver(() => { tagHostNodes(); tagTelemetry(); }).observe(document.body, { childList: true, subtree: true });
      } catch (err) { /* ignore */ }
      window.setInterval(() => { tagHostNodes(); tagTelemetry(); }, 4000);

      // Keyboard: iOS keeps the layout viewport tall, so the composer can end up
      // under the keyboard. Track the visual viewport and offset the composer,
      // and scroll the focused field into view when the keyboard opens.
      const vv = window.visualViewport;
      if (vv) {
        const applyKeyboard = () => {
          const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
          document.documentElement.style.setProperty('--rc-kb', kb + 'px');
          document.documentElement.classList.toggle('rc-kb-open', kb > 80);
        };
        vv.addEventListener('resize', applyKeyboard, { passive: true });
        vv.addEventListener('scroll', applyKeyboard, { passive: true });
        applyKeyboard();
      }
      document.addEventListener('focusin', (event) => {
        const el = event.target;
        if (!el) return;
        const editable = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable || el.getAttribute('role') === 'textbox';
        if (!editable) return;
        window.setTimeout(() => {
          try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (err) { try { el.scrollIntoView(); } catch (ignore) { /* ignore */ } }
        }, 320);
      }, true);

      // Reconnect: keep a handle on the host sockets; when the browser comes back
      // from background and nothing is open any more, reload once.
      const sockets = new Set();
      const NativeWS = window.WebSocket;
      if (typeof NativeWS === 'function' && !NativeWS.__rcTracked) {
        const Tracked = function (url, protocols) {
          const socket = protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
          sockets.add(socket);
          socket.addEventListener('close', () => sockets.delete(socket));
          return socket;
        };
        Tracked.prototype = NativeWS.prototype;
        try { Object.setPrototypeOf(Tracked, NativeWS); } catch (err) { /* ignore */ }
        try { Object.defineProperty(Tracked, '__rcTracked', { value: true }); } catch (err) { /* ignore */ }
        try { window.WebSocket = Tracked; } catch (err) { /* ignore */ }
      }
      let hiddenAt = 0;
      function maybeReconnect() {
        if (!hiddenAt) return;
        const away = Date.now() - hiddenAt;
        hiddenAt = 0;
        if (away < 15000) return;
        window.setTimeout(() => {
          const open = Array.from(sockets).some((socket) => socket.readyState === 1);
          if (!open) { try { window.location.reload(); } catch (err) { /* ignore */ } }
        }, 900);
      }
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') hiddenAt = Date.now();
        else maybeReconnect();
      });
      window.addEventListener('online', () => { if (!Array.from(sockets).some((socket) => socket.readyState === 1)) { try { window.location.reload(); } catch (err) { /* ignore */ } } });

      // Floating entry + bottom sheet: layout switch, live status, diagnostics.
      const fab = document.createElement('button');
      fab.type = 'button';
      fab.className = 'rcx-fab';
      fab.setAttribute('aria-haspopup', 'dialog');
      fab.textContent = T('fab');
      document.body.appendChild(fab);

      let sheet = null;
      let busy = false;
      function closeSheet() {
        if (!sheet) return;
        sheet.remove();
        sheet = null;
        fab.setAttribute('data-open', '0');
        fab.setAttribute('aria-expanded', 'false');
      }
      function openSheet() {
        if (sheet) return;
        fab.setAttribute('data-open', '1');
        fab.setAttribute('aria-expanded', 'true');
        sheet = document.createElement('div');
        sheet.className = 'rcx-sheet-mask';
        const card = document.createElement('div');
        card.className = 'rcx-sheet';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.innerHTML = ''
          + '<div class="rcx-sheet-head"><h2 class="rcx-sheet-title">' + T('sheetTitle') + '</h2>'
          + '<button type="button" class="rcx-btn" data-close="1" style="flex:0 0 auto;min-width:0;padding:0 12px;height:32px">' + T('close') + '</button></div>'
          + '<div class="rcx-row"><span class="rcx-label">' + T('sheetLayout') + '</span>'
          + '<span class="rcx-seg"><button type="button" data-mode="auto" aria-pressed="' + (mode === 'auto') + '">' + T('sheetAuto') + '</button>'
          + '<button type="button" data-mode="desktop" aria-pressed="' + (mode === 'desktop') + '">' + T('sheetDesktop') + '</button></span></div>'
          + '<p class="rcx-sheet-sub">' + T('sheetLayoutHint') + '</p>'
          + '<div class="rcx-actions"><button type="button" class="rcx-btn" data-primary="1" data-doctor="1">' + T('diagRun') + '</button>'
          + '<button type="button" class="rcx-btn" data-reload="1">' + T('sheetReconnect') + '</button></div>'
          + '<div class="rcx-items" data-items="1"><p class="rcx-empty">' + T('diagHint') + '</p></div>';
        sheet.appendChild(card);
        document.body.appendChild(sheet);
        sheet.addEventListener('click', (event) => {
          if (event.target === sheet) closeSheet();
        });
        card.addEventListener('click', (event) => {
          const el = event.target instanceof Element ? event.target.closest('button') : null;
          if (!el) return;
          if (el.hasAttribute('data-close')) { closeSheet(); return; }
          if (el.hasAttribute('data-reload')) { window.location.reload(); return; }
          if (el.hasAttribute('data-doctor')) { runDoctor(card); return; }
          const next = el.getAttribute('data-mode');
          if (next) {
            mode = next === 'desktop' ? 'desktop' : 'auto';
            try { localStorage.setItem(MODE_KEY, mode); } catch (err) { /* ignore */ }
            applyMode(mode);
            card.querySelectorAll('[data-mode]').forEach((button) => button.setAttribute('aria-pressed', String(button.getAttribute('data-mode') === mode)));
          }
        });
      }
      fab.addEventListener('click', () => { if (sheet) closeSheet(); else openSheet(); });

      function renderDoctor(card, data) {
        const wrap = card.querySelector('[data-items]');
        if (!wrap) return;
        wrap.textContent = '';
        const items = (data && data.items) || [];
        if (!items.length) {
          const empty = document.createElement('p');
          empty.className = 'rcx-empty';
          empty.textContent = T('diagEmpty');
          wrap.appendChild(empty);
          return;
        }
        for (const item of items) {
          const view = diagnosisView(LANG, item);
          const row = document.createElement('div');
          row.className = 'rcx-item';
          row.setAttribute('data-state', view.status);
          const dot = document.createElement('span');
          dot.className = 'rcx-dot';
          dot.setAttribute('aria-hidden', 'true');
          const body = document.createElement('div');
          body.className = 'rcx-item-body';
          const title = document.createElement('div');
          title.className = 'rcx-item-title';
          const state = document.createElement('span');
          state.className = 'rcx-item-state';
          state.textContent = diagnosisStateLabel(LANG, view.status);
          const name = document.createElement('span');
          name.className = 'rcx-item-name';
          name.textContent = view.title;
          title.appendChild(name);
          title.appendChild(state);
          const detail = document.createElement('div');
          detail.className = 'rcx-item-detail';
          detail.textContent = view.detail;
          body.appendChild(title);
          if (view.detail) body.appendChild(detail);
          if (view.hint) {
            const hint = document.createElement('div');
            hint.className = 'rcx-item-hint';
            hint.textContent = view.hint;
            body.appendChild(hint);
          }
          row.appendChild(dot);
          row.appendChild(body);
          wrap.appendChild(row);
        }
        const summary = diagnosisSummary(LANG, data);
        const line = document.createElement('p');
        line.className = 'rcx-empty';
        line.setAttribute('data-tone', summary.tone);
        line.textContent = summary.label;
        wrap.appendChild(line);
      }

      async function runDoctor(card) {
        if (busy) return;
        busy = true;
        const wrap = card.querySelector('[data-items]');
        if (wrap) {
          wrap.textContent = '';
          const loading = document.createElement('p');
          loading.className = 'rcx-empty';
          loading.textContent = T('diagBusy');
          wrap.appendChild(loading);
        }
        try {
          const res = await window.fetch(NS + '/doctor', { cache: 'no-store', headers: { accept: 'application/json' } });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          renderDoctor(card, await res.json());
        } catch (err) {
          if (wrap) {
            wrap.textContent = '';
            const fail = document.createElement('p');
            fail.className = 'rcx-empty';
            fail.textContent = T('diagFailed', { error: String(err && err.message ? err.message : err) });
            wrap.appendChild(fail);
          }
        } finally {
          busy = false;
        }
      }

      MQ.addEventListener('change', () => applyMode(mode));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (typeof window === 'undefined' || typeof document === 'undefined') return;
        if (!isLocalPage()) {
          installHostDirectoryPicker(ctx);
          installRemoteExperience();
          return;
        }
        installPanelCss();
        try {
          // Both surfaces render the same cards:
          // - `settings.section` is the standalone Settings sidebar entry;
          // - `plugins.bundle.config` puts the panel inline in the plugin
          //   detail's Settings tab (before Components), like other plugins.
          // CSS hides the duplicate heading inside the plugin detail view.
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'remote-control',
            order: 110,
            label: () => translate(currentLang(), 'navTitle'),
          }, Panel));
          ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config',
            key: 'dsh-remote-control',
          }, Panel));
        } catch (err) {
          try { console.warn('[remote-control] register settings section failed', err); } catch { /* ignore */ }
        }
      },
    };
  },
});
