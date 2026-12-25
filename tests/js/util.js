const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const SRC = process.env.LC_SRC || path.join(__dirname, '..', '..');
// 在獨立環境載入擴充功能的程式;ret = 要取出的名稱
exports.load = (files, ret, env = {}) => {
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, URL, URLSearchParams, document: { getElementById: () => ({}) }, chrome: { storage: { local: {} }, runtime: {} }, ...env });
  const names = [].concat(ret);
  vm.runInContext(files.map(f => fs.readFileSync(path.join(SRC, f), 'utf8')).join('\n;\n') + `\n;globalThis.__r = { ${names.join(', ')} };`, ctx);
  return Array.isArray(ret) ? ctx.__r : ctx.__r[ret];
};
const plain = x => x === undefined ? undefined : JSON.parse(JSON.stringify(x));
exports.eq = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m);
exports.ok = assert.ok;
