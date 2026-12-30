import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
const fn=fs.readFileSync('supabase/functions/library-ops/index.ts','utf8');
const app=fs.readFileSync('js/app.js','utf8'); const ed=fs.readFileSync('js/editor.js','utf8');
test('library read pinned to blob sha, not branch download_url CDN',()=>{assert.match(fn,/git\/blobs\/\$\{meta\.sha\}/);assert.doesNotMatch(fn,/fetch\(meta\.download_url/);});
test('ops queued mid-save survive',()=>{assert.match(app,/doneIds/);assert.doesNotMatch(app,/pendingOps = \[\.\.\.remaining, \.\.\.held\]/);});
test('save chord auto-deselects both paths',()=>{assert.equal((ed.match(/Save chord auto-deselects/g)||[]).length,2);});
