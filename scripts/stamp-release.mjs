import { chmodSync, writeFileSync } from 'node:fs';

const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
}).formatToParts(new Date());
const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
const version = `${year}${month}${day}-${hour}${minute}`;
const releaseFile = new URL('../.release-version', import.meta.url);

writeFileSync(releaseFile, `${version}\n`);
chmodSync(releaseFile, 0o644);
console.log(version);
