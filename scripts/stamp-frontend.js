/* 给入口直接加载的资源写入内容版本，并标记构建版本以便部署后核对。 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const entryAssets = [
  'config.js',
  'images/lingxi-favicon.svg',
  'thirdparty/hljs/styles/github-dark-dimmed.min.css',
  'thirdparty/hljs/highlight.min.js',
  'thirdparty/hljs/abap.min.js'
];
const buildTag = /(<meta name="lingxi-build" content=")(?:dev|[a-f0-9]{16})(?=")/;

function contentHashes(dir, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const name = prefix + entry.name;
    if (entry.name.startsWith('.') || name === 'index.html' || name === 'resources' || name === 'test-resources' ||
        /(?:-dbg(?:\.[^/.]+)?\.js|\.map)$/i.test(name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...contentHashes(fullPath, name + '/'));
    else if (entry.isFile()) files.push([name, createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex')]);
  }
  return files;
}

function stampFrontend(dir) {
  const indexPath = path.join(dir, 'index.html');
  const original = fs.readFileSync(indexPath, 'utf8');
  if (!buildTag.test(original)) throw new Error('index.html 缺少 lingxi-build 标记，请先运行 npm run build');
  const hashes = new Map(contentHashes(dir));
  let html = original.replace(buildTag, '$1dev');

  for (const asset of entryAssets) {
    const hash = hashes.get(asset);
    if (!hash) throw new Error('前端入口缺少资源 ' + asset);
    const escaped = asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const attribute = new RegExp(`((?:href|src)="${escaped})(?:\\?v=[a-f0-9]+)?"`);
    if (!attribute.test(html)) throw new Error('index.html 缺少对 ' + asset + ' 的引用');
    html = html.replace(attribute, (_, url) => `${url}?v=${hash.slice(0, 16)}"`);
  }

  const build = createHash('sha256').update(html).update(JSON.stringify([...hashes])).digest('hex').slice(0, 16);
  fs.writeFileSync(indexPath, html.replace(buildTag, (_, prefix) => prefix + build));
  return build;
}

if (require.main === module) {
  const build = stampFrontend(path.resolve(process.argv[2] || path.join(__dirname, '../dist')));
  console.log('LingXI 前端版本 ' + build);
}

module.exports = { stampFrontend };
