import { PluginSettingTab, type SettingDefinitionItem } from 'obsidian';
import { sponsorsSettingItemsWithWhatPro } from './license/github-obsidian';
import { helloSettingItems } from './hello/settings';
import { DEFAULT_ANNOTATION_TEMPLATE, type BatchGroupBy } from './digest';
import { PRO_UI, isPro } from './pro';
import type PdfHighlightDigestPlugin from './main';

export interface PdfHighlightDigestSettings {
	/** Default vault folder where generated digest notes are saved. */
	outputFolder: string;
	/** Include sticky-note (/Text) and free-text (/FreeText) annotations alongside highlights and underlines. */
	includeStickyNotes: boolean;
	/** Display named color badges in quote callout titles. */
	showColorBadges: boolean;
	/** Default grouping mode for Pro batch folder literature reviews. */
	batchGroupBy: BatchGroupBy;
	/** Custom Obsidian callout type for annotation blocks (Pro). */
	calloutType: string;
	/** Custom Markdown annotation template with {{placeholders}} (Pro). */
	customTemplate: string;
	/** Extract PDF /Info metadata into YAML frontmatter and append a BibTeX block (Pro). */
	includeBibtex: boolean;
}

export const DEFAULT_SETTINGS: PdfHighlightDigestSettings = {
	outputFolder: 'PDF Digests',
	includeStickyNotes: true,
	showColorBadges: true,
	batchGroupBy: 'color',
	calloutType: 'quote',
	customTemplate: DEFAULT_ANNOTATION_TEMPLATE,
	includeBibtex: false,
};

/** Sanitizes a vault-relative folder path so hand-edited data.json cannot escape the vault. */
export function sanitizeVaultFolder(raw: unknown, fallback: string): string {
	if (typeof raw !== 'string') return fallback;
	return raw
		.replace(/\\/g, '/')
		.split('/')
		.map((seg) => seg.trim())
		.filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
		.join('/');
}

/** Fills missing fields and clamps invalid values so hand-edited data.json never breaks the plugin. */
export function normalizeSettings(
	saved: Partial<PdfHighlightDigestSettings> | null | undefined,
): PdfHighlightDigestSettings {
	const s = saved ?? {};
	const outputFolder = sanitizeVaultFolder(s.outputFolder, DEFAULT_SETTINGS.outputFolder);
	const includeStickyNotes =
		typeof s.includeStickyNotes === 'boolean' ? s.includeStickyNotes : DEFAULT_SETTINGS.includeStickyNotes;
	const showColorBadges =
		typeof s.showColorBadges === 'boolean' ? s.showColorBadges : DEFAULT_SETTINGS.showColorBadges;
	const batchGroupBy: BatchGroupBy =
		s.batchGroupBy === 'topic' || s.batchGroupBy === 'author' || s.batchGroupBy === 'file'
			? s.batchGroupBy
			: 'color';
	const calloutType =
		typeof s.calloutType === 'string' && /^[a-z0-9_-]{1,32}$/i.test(s.calloutType.trim())
			? s.calloutType.trim().toLowerCase()
			: DEFAULT_SETTINGS.calloutType;
	const customTemplate =
		typeof s.customTemplate === 'string' && s.customTemplate.trim().length > 0
			? s.customTemplate
			: DEFAULT_SETTINGS.customTemplate;
	const includeBibtex =
		typeof s.includeBibtex === 'boolean' ? s.includeBibtex : DEFAULT_SETTINGS.includeBibtex;

	return {
		outputFolder,
		includeStickyNotes,
		showColorBadges,
		batchGroupBy,
		calloutType,
		customTemplate,
		includeBibtex,
	};
}

export class PdfHighlightDigestSettingTab extends PluginSettingTab {
	plugin: PdfHighlightDigestPlugin;

	constructor(app: ConstructorParameters<typeof PluginSettingTab>[0], plugin: PdfHighlightDigestPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [...this.productSettingDefinitions(), ...helloSettingItems()];
	}

	productSettingDefinitions(): SettingDefinitionItem[] {
		const proActive = isPro();
		return [
			{
				name: 'Digest output folder',
				desc: 'Vault folder where extracted PDF digest notes are saved. Leave blank to save at the vault root.',
				control: {
					type: 'text',
					key: 'outputFolder',
					defaultValue: DEFAULT_SETTINGS.outputFolder,
					placeholder: 'PDF Digests',
				},
			},
			{
				name: 'Include sticky notes',
				desc: 'Include PDF sticky notes and free-text annotations alongside highlights, underlines, and strikeouts.',
				control: {
					type: 'toggle',
					key: 'includeStickyNotes',
					defaultValue: DEFAULT_SETTINGS.includeStickyNotes,
				},
			},
			{
				name: 'Show color badges',
				desc: 'Display named color labels such as Yellow, Blue, or Green in each quote callout header.',
				control: {
					type: 'toggle',
					key: 'showColorBadges',
					defaultValue: DEFAULT_SETTINGS.showColorBadges,
				},
			},
			{
				name: 'Batch literature review grouping',
				desc: proActive
					? 'Default grouping mode when compiling highlights across a folder of PDFs.'
					: 'Default grouping mode when compiling highlights across a folder of PDFs (Pro feature).',
				control: {
					type: 'dropdown',
					key: 'batchGroupBy',
					defaultValue: DEFAULT_SETTINGS.batchGroupBy,
					options: {
						color: 'Color badge',
						topic: 'Topic or subject',
						author: 'Author',
						file: 'Source PDF file',
					},
				},
			},
			{
				name: 'Callout type',
				desc: proActive
					? 'Obsidian callout identifier used for each extracted highlight block.'
					: 'Obsidian callout identifier used for each extracted highlight block (Pro feature).',
				control: {
					type: 'text',
					key: 'calloutType',
					defaultValue: DEFAULT_SETTINGS.calloutType,
					placeholder: 'quote',
				},
			},
			{
				name: 'Custom annotation template',
				desc: proActive
					? 'Multi-line template using {{callout}}, {{page}}, {{link}}, {{color}}, {{type}}, {{author}}, {{date}}, {{file}}, and {{quote_lines}}.'
					: 'Multi-line Markdown template for each extracted annotation block (Pro feature).',
				control: {
					type: 'textarea',
					key: 'customTemplate',
					defaultValue: DEFAULT_SETTINGS.customTemplate,
					placeholder: DEFAULT_ANNOTATION_TEMPLATE,
				},
			},
			{
				name: 'Include BibTeX and YAML metadata',
				desc: proActive
					? 'Extract PDF document metadata into YAML frontmatter with a citation key and BibTeX block.'
					: 'Extract PDF document metadata into YAML frontmatter with a citation key and BibTeX block (Pro feature).',
				control: {
					type: 'toggle',
					key: 'includeBibtex',
					defaultValue: DEFAULT_SETTINGS.includeBibtex,
				},
			},
			...(this.plugin.pro
				? sponsorsSettingItemsWithWhatPro(this.plugin.pro, PRO_UI, () => this.plugin.openWhatPro())
				: []),
		];
	}

	getControlValue(key: string): unknown {
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === 'outputFolder' && typeof value === 'string') {
			this.plugin.settings.outputFolder = value;
			await this.plugin.saveSettings();
			return;
		}
		if (key === 'includeStickyNotes' && typeof value === 'boolean') {
			this.plugin.settings.includeStickyNotes = value;
		} else if (key === 'showColorBadges' && typeof value === 'boolean') {
			this.plugin.settings.showColorBadges = value;
		} else if (
			key === 'batchGroupBy' &&
			(value === 'color' || value === 'topic' || value === 'author' || value === 'file')
		) {
			if (!this.plugin.requireProBatchFolder()) {
				this.update();
				return;
			}
			this.plugin.settings.batchGroupBy = value;
		} else if (key === 'calloutType' && typeof value === 'string') {
			if (!this.plugin.requireProCustomTemplate()) {
				this.update();
				return;
			}
			this.plugin.settings.calloutType = value;
		} else if (key === 'customTemplate' && typeof value === 'string') {
			if (!this.plugin.requireProCustomTemplate()) {
				this.update();
				return;
			}
			this.plugin.settings.customTemplate = value;
		} else if (key === 'includeBibtex' && typeof value === 'boolean') {
			if (!this.plugin.requireProBibtex()) {
				this.update();
				return;
			}
			this.plugin.settings.includeBibtex = value;
		}
		this.plugin.settings = normalizeSettings(this.plugin.settings);
		await this.plugin.saveSettings();
	}
}
