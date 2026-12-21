/**
 * dsh-plugin-phone-remote — browser half.
 *
 * Adds a "Remote Control" settings section on the desktop page. The section
 * reads the host routes under /__remote_control__/ and renders the pairing QR
 * codes, the access code and paired devices. On phone pages (served through
 * the proxy) the section is not registered: the phone does not need the admin
 * surface.
 *
 * The module itself IS served to phone pages (it ships as top-level code in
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
(function installDshPhoneRemoteBrowserCompat() {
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
    if (typeof NativeWorker !== 'function' || NativeWorker.__dshPhoneRemoteCompat) return;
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
    CompatWorker.__dshPhoneRemoteCompat = true;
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
    try { console.warn('[phone-remote] legacy API compatibility failed', err); } catch (ignore) { /* ignore */ }
  }
  try { installDshUrlCompat(root); } catch (err) {
    try { console.warn('[phone-remote] URL compatibility failed', err); } catch (ignore) { /* ignore */ }
  }
  if (apisChanged) {
    try { installDshWorkerCompat(root); } catch (err) {
      try { console.warn('[phone-remote] module Worker compatibility failed', err); } catch (ignore) { /* ignore */ }
    }
  }
  try { installPdfCanvasBudget(root); } catch (err) {
    try { console.warn('[phone-remote] pdf canvas budget failed', err); } catch (ignore) { /* ignore */ }
  }
})();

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

    // ---- phone: a folder picker the phone can actually answer --------------
    // On a desktop profile DSH's directory picker is the native OS dialog: the
    // dialog opens on the desktop and the phone can never choose. On phone
    // pages we therefore replace directoryPicker.pick() with a folder browser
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

    function phoneListDirs(target) {
      return fetch('/__phone_remote__/dirs', {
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

    function openPhoneDirectoryPicker() {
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
        overlay.setAttribute('data-dsh-phone-dir-picker', '1');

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
          const oldRoots = panel.querySelector('[data-dsh-phone-dir-roots]');
          if (oldRoots) oldRoots.remove();
          if (Array.isArray(data.roots) && data.roots.length > 0) {
            const rootsRow = node('div', 'display:flex;flex-wrap:wrap;gap:6px;padding:0 14px 8px;font-size:12px;');
            rootsRow.setAttribute('data-dsh-phone-dir-roots', '1');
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
          phoneListDirs(target).then((data) => {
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

    function installPhoneDirectoryPicker(ctx) {
      try {

        const run = (inner) => {
          try {

            const ns = inner.remote && inner.remote.directoryPicker;
            if (!ns || ns.__dshPhonePickerInstalled) return;
            const patch = (name, fn) => {
              try {
                Object.defineProperty(ns, name, { configurable: true, enumerable: true, writable: true, value: fn });
              } catch { try { ns[name] = fn; } catch { /* ignore */ } }
            };
            patch('pick', () => openPhoneDirectoryPicker());
            ns.__dshPhonePickerInstalled = true;
          } catch (err) {
            try { console.warn('[phone-remote] phone directory picker failed', err); } catch { /* ignore */ }
          }
        };
        if (typeof ctx.inject === 'function') {
          ctx.inject(['remote', 'remote.directoryPicker'], run);
        } else {
          run(ctx);
        }
      } catch (err) {
        try { console.warn('[phone-remote] phone directory picker install failed', err); } catch { /* ignore */ }
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (typeof window === 'undefined' || typeof document === 'undefined') return;
        if (!isLocalPage()) {

          installPhoneDirectoryPicker(ctx);
          return;
        }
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
