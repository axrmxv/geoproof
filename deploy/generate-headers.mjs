import fs from 'node:fs';
import path from 'node:path';

const rawKey = process.env.VITE_GEOAPIFY_API_KEY ?? '';
const hasKey = rawKey.trim().length > 0;
const cspConnectExtra = hasKey ? ' https://api.geoapify.com' : '';

const templatePath = path.resolve(process.cwd(), 'deploy', 'security-headers.conf');
const outDir = path.resolve(process.cwd(), 'deploy-out');
const outPath = path.join(outDir, 'security-headers.inc');

fs.mkdirSync(outDir, { recursive: true });
const template = fs.readFileSync(templatePath, 'utf8');
const rendered = template.replaceAll('${CSP_CONNECT_EXTRA}', cspConnectExtra);
fs.writeFileSync(outPath, rendered, 'utf8');
console.log(`Generated security-headers.inc (geoapify connect-src: ${hasKey ? 'enabled' : 'disabled'})`);
