// Small polyfills for the newer built-ins pdf.js 6 relies on.
// Recent browsers ship all of these; Node 24 and some older browsers do not.
// Each one is only installed when missing.

const define = (target, name, value) => {
  if (typeof target[name] !== 'function') {
    Object.defineProperty(target, name, { value, writable: true, configurable: true });
  }
};

for (const M of [Map, WeakMap]) {
  define(M.prototype, 'getOrInsert', function (key, value) {
    if (!this.has(key)) this.set(key, value);
    return this.get(key);
  });
  define(M.prototype, 'getOrInsertComputed', function (key, fn) {
    if (!this.has(key)) this.set(key, fn(key));
    return this.get(key);
  });
}

define(Math, 'sumPrecise', function (items) {
  let sum = 0;
  let c = 0; // Kahan compensation
  for (const x of items) {
    const y = x - c;
    const t = sum + y;
    c = t - sum - y;
    sum = t;
  }
  return sum;
});

define(Uint8Array.prototype, 'toHex', function () {
  let s = '';
  for (let i = 0; i < this.length; i++) s += this[i].toString(16).padStart(2, '0');
  return s;
});

define(Uint8Array, 'fromHex', function (hex) {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
});

define(Uint8Array.prototype, 'toBase64', function (opts = {}) {
  let bin = '';
  for (let i = 0; i < this.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, this.subarray(i, i + 0x8000));
  }
  let s = btoa(bin);
  if (opts.alphabet === 'base64url') s = s.replace(/\+/g, '-').replace(/\//g, '_');
  if (opts.omitPadding) s = s.replace(/=+$/, '');
  return s;
});

define(Uint8Array, 'fromBase64', function (str, opts = {}) {
  let s = String(str).replace(/\s+/g, '');
  if (opts.alphabet === 'base64url') s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
});
