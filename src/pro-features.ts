// The Pro features of this plugin, one line each. The "What Pro adds" window, the README Pro section and notemods.com
// use these lines word for word. Each gate is a text of the Pro check in src; tests/what-pro.test.ts checks it.
// No imports with code: tools and tests read this file as plain data.
import type { WhatProFeature } from './license/github-obsidian';

export const PRO_FEATURES: WhatProFeature[] = [
	{
		id: 'batch-folder-digest',
		line: 'Compile highlights across an entire folder of research PDFs into one literature-review note grouped by color, topic, author, or file.',
		gate: { file: 'src/main.ts', text: "proNotice('Batch folder literature review compiler')" },
	},
	{
		id: 'custom-template',
		line: 'Customize Obsidian callout types and Markdown annotation templates with placeholders for quotes, pages, backlinks, colors, and authors.',
		gate: { file: 'src/main.ts', text: "proNotice('Custom callout and template formatting')" },
	},
	{
		id: 'incremental-resync',
		line: 'Re-sync updated PDFs into existing digest notes with atomic vault updates while preserving every commentary note written below each quote.',
		gate: { file: 'src/main.ts', text: "proNotice('Incremental re-sync preserving commentary')" },
	},
	{
		id: 'bibtex-frontmatter',
		line: 'Extract PDF document metadata into structured YAML frontmatter with auto-generated citation keys and BibTeX reference blocks.',
		gate: { file: 'src/main.ts', text: "proNotice('BibTeX and YAML metadata extraction')" },
	},
];
