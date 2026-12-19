const fs = require('fs');
const vm = require('vm');
const { execFileSync } = require('child_process');

execFileSync(process.execPath, ['--check', 'server.js'], { stdio: 'inherit' });
for (const file of ['public/host.html', 'public/play.html']) {
  const html = fs.readFileSync(file, 'utf8');
  const scripts = [...html.matchAll(/<script(?:\\s[^>]*)?>([\\s\\S]*?)<\\/script>/gi)].map(m => m[1]).filter(s => s.trim());
  if (!scripts.length) throw new Error('No inline script found in ' + file);
  for (const script of scripts) new vm.Script(script, { filename: file });
  console.log('Syntax OK:', file);
}
console.log('All syntax checks passed.');
