// Copies node/credential icons into dist, mirroring the source layout.
import { cpSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

for (const dir of ['nodes', 'credentials']) {
	let entries = [];
	try {
		entries = readdirSync(dir, { withFileTypes: true, recursive: true });
	} catch {
		continue;
	}
	for (const entry of entries) {
		if (entry.isFile() && /\.(svg|png)$/.test(entry.name)) {
			const source = join(entry.parentPath ?? entry.path, entry.name);
			cpSync(source, join('dist', source));
		}
	}
}
