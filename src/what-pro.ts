// "What Pro adds" for this plugin: the Pro lines of pro-features.ts, each with a demo that runs the real parser
// and digest engine on in-memory PDF bytes. Never reads or writes a vault file.
import type { App } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { demoText, showWhatProAdds, type WhatProDemoFeature, type WhatProModal } from './license/github-obsidian';
import { buildBatchFolderDigest, buildSingleDigest, mergeDigestResync } from './digest';
import { buildSamplePdfBytes, parsePdfAnnotations, type SamplePdfSpec } from './pdf-parser';
import { PRO_FEATURES } from './pro-features';
import { PRO_UI, SPONSORS } from './pro';

/** Sample PDF specs kept in memory for the Pro demos. Never touches the vault. */
export const SAMPLE_PDF_SPECS: readonly { filePath: string; spec: SamplePdfSpec }[] = [
	{
		filePath: 'Research/Attention.pdf',
		spec: {
			pageCount: 2,
			metadata: {
				title: 'Attention Is All You Need',
				author: 'Ashish Vaswani',
				subject: 'Transformers',
				keywords: ['attention', 'transformers', 'nlp'],
				year: '2017',
			},
			annotations: [
				{
					page: 1,
					subtype: 'Highlight',
					text: 'We propose a new simple network architecture based solely on attention mechanisms.',
					author: 'Ada',
					date: '2026-11-20',
					colorRgb: [1, 0.92, 0.23],
					rect: [72, 680, 480, 700],
				},
				{
					page: 2,
					subtype: 'Underline',
					text: 'Multi-head attention allows the model to attend to information from different subspaces.',
					author: 'Ada',
					date: '2026-11-21',
					colorRgb: [0.22, 0.52, 0.96],
					rect: [72, 600, 460, 620],
				},
			],
		},
	},
	{
		filePath: 'Research/Scaling.pdf',
		spec: {
			pageCount: 2,
			metadata: {
				title: 'Neural Scaling Laws',
				author: 'Jared Kaplan',
				subject: 'Scaling',
				keywords: ['scaling', 'power-law'],
				year: '2020',
			},
			annotations: [
				{
					page: 1,
					subtype: 'Highlight',
					text: 'Performance depends strongly on scale and weakly on model shape.',
					author: 'Ben',
					date: '2026-11-22',
					colorRgb: [1, 0.92, 0.23],
					rect: [72, 660, 440, 680],
				},
			],
		},
	},
];

function parseSampleDocs() {
	return SAMPLE_PDF_SPECS.map((entry) => parsePdfAnnotations(buildSamplePdfBytes(entry.spec), entry.filePath));
}

const DEMOS: Record<string, (el: HTMLElement) => void> = {
	'batch-folder-digest': (el) => {
		const docs = parseSampleDocs();
		const md = buildBatchFolderDigest(docs, 'Research', 'color', {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		demoText(el, 'Batch folder literature review grouped by color:', md.slice(0, 420));
	},
	'custom-template': (el) => {
		const doc = parseSampleDocs()[0]!;
		const md = buildSingleDigest(doc, {
			includeStickyNotes: true,
			showColorBadges: true,
			calloutType: 'note',
			customTemplate: '> [!{{callout}}] {{color}} ({{type}}) on {{link}}\n{{quote_lines}}\n> — {{author}}',
			isPro: true,
			nowIso: '2026-11-26',
		});
		const preview = md.slice(md.indexOf('<!-- phd:start'));
		demoText(el, 'Custom callout and template output:', preview.slice(0, 380));
	},
	'incremental-resync': (el) => {
		const baseDoc = parseSampleDocs()[0]!;
		const initial = buildSingleDigest(baseDoc, {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		const firstEnd = initial.indexOf('<!-- phd:end');
		const lineEnd = initial.indexOf('\n', firstEnd);
		const withComment = `${initial.slice(0, lineEnd + 1)}\nMy note: compare with recurrent baselines.\n${initial.slice(lineEnd + 1)}`;
		const updatedSpec: SamplePdfSpec = {
			...SAMPLE_PDF_SPECS[0]!.spec,
			annotations: [
				...SAMPLE_PDF_SPECS[0]!.spec.annotations,
				{
					page: 2,
					subtype: 'Text',
					text: 'Check positional encoding ablation.',
					author: 'Ada',
					date: '2026-11-25',
					colorRgb: [0.9, 0.22, 0.22],
					rect: [72, 420, 220, 440],
				},
			],
		};
		const updatedDoc = parsePdfAnnotations(buildSamplePdfBytes(updatedSpec), SAMPLE_PDF_SPECS[0]!.filePath);
		const merged = mergeDigestResync(withComment, updatedDoc, {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		demoText(
			el,
			`Re-sync preserved ${merged.preservedComments} commentary note and added ${merged.addedCount} new annotation:`,
			merged.markdown.slice(merged.markdown.indexOf('My note:'), merged.markdown.indexOf('My note:') + 340),
		);
	},
	'bibtex-frontmatter': (el) => {
		const doc = parseSampleDocs()[0]!;
		const md = buildSingleDigest(doc, {
			includeStickyNotes: true,
			showColorBadges: true,
			includeBibtex: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		const fm = md.slice(0, md.indexOf('---', 4) + 3);
		const bib = md.slice(md.indexOf('## BibTeX'));
		demoText(el, 'Extracted YAML frontmatter and BibTeX entry:', `${fm}\n\n${bib}`);
	},
};

export function whatProFeatures(): WhatProDemoFeature[] {
	return PRO_FEATURES.map((f) => ({
		...f,
		demo: DEMOS[f.id] ?? ((el: HTMLElement) => void el.createEl('p', { text: f.line })),
	}));
}

export function openWhatPro(app: App, pro: SponsorsManager | null, pluginId: string, pluginName: string): WhatProModal {
	return showWhatProAdds(app, pro, { pluginId, pluginName, features: whatProFeatures(), priceText: PRO_UI.priceText }, SPONSORS);
}
