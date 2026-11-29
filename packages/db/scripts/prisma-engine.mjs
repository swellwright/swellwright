import { lstatSync } from 'node:fs';
import { join } from 'node:path';

export function findEngineFile(directory, platform) {
  const path = join(directory, `schema-engine-${platform}${platform === 'windows' ? '.exe' : ''}`);
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ? path : undefined;
}
