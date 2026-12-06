// Packages the single-file build as a GitHub release asset: build/release/pwn-borrow.html plus its .sha256.
// Refuses a dirty tree, so the commit the file is stamped with (kit's version name, see vite.config.ts) is the
// source it was built from. Anyone can check an asset: check out that commit, run this, compare the sha256.
// Prints the `gh release create` command; it does not publish anything itself.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const git = (...args) => execFileSync('git', args, { cwd: root }).toString().trim();

if (git('status', '--porcelain', '--', '.', '../deployments', '../borrower-kit/abi.json', '../scripts/lib/loan-math.mjs'))
	throw new Error('uncommitted changes in what the app is built from: commit them first, so the asset matches its commit');
const commit = git('rev-parse', 'HEAD');

execFileSync('npx', ['vite', 'build', '--mode', 'file'], { cwd: root, stdio: 'inherit' });

const out = join(root, 'build/release');
mkdirSync(out, { recursive: true });
const file = join(out, 'pwn-borrow.html');
copyFileSync(join(root, 'build/index.html'), file);
const html = readFileSync(file, 'utf8');
if (!html.includes(commit)) throw new Error(`build is not stamped with ${commit}: check kit.version in vite.config.ts`);
const sha = createHash('sha256').update(html).digest('hex');
writeFileSync(`${file}.sha256`, `${sha}  pwn-borrow.html\n`);

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tag = `borrower-app-v${version}`;
console.log(`
${file}
sha256 ${sha}
commit ${commit}

Publish (after the commit is on GitHub):
  gh release create ${tag} --target ${commit} --title "Borrower app ${version}" \\
    --notes "Single-file PWN borrower app for Hedera testnet. Built from ${commit}; sha256 ${sha}. Verify: check out that commit, cd borrower-app && npm ci && npm run release:file, compare the sha256." \\
    ${file} ${file}.sha256`);
