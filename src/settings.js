// Settings of the Generate form (and the chosen model), as the page sends them.
import fs from 'node:fs/promises';

export const isSettings = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

export function createSettings(file) {
  return {
    // A missing or damaged file means the page's defaults.
    async read() {
      try {
        const value = JSON.parse(await fs.readFile(file, 'utf8'));
        return isSettings(value) ? value : {};
      } catch {
        return {};
      }
    },
    async write(value) {
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(value, null, 2));
      await fs.rename(tmp, file);
    },
  };
}
