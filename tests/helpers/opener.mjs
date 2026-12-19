import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export function writeRecorder(dir, name) {
  const path = join(dir, `${name}.sh`);
  const file = join(dir, `${name}.txt`);
  writeFileSync(path, `#!/bin/sh\nprintf '%s' "$1" > "${file}.tmp" && mv "${file}.tmp" "${file}"\n`);
  chmodSync(path, 0o755);
  async function recorded() {
    const deadline = Date.now() + 60000;
    while (!existsSync(file)) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${file}`);
      }
      await setTimeout(20);
    }
    return readFileSync(file, 'utf8');
  }
  return { path, file, recorded };
}
