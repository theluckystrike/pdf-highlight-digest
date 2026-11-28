import { Modal, Notice, TFile, TFolder, type App } from 'obsidian';
import {
	buildSingleDigest,
	classifyColor,
	filterAnnotations,
	subtypeLabel,
	type BatchGroupBy,
	type HighlightColorName,
} from './digest';
import type { ParsedPdfDocument, PdfAnnotationSubtype } from './pdf-parser';
import { isPro, onProChange, renderProUpgradeCard } from './pro';
import type PdfHighlightDigestPlugin from './main';

/**
 * Interactive Highlight Digest Workbench modal.
 * Lets users pick any local vault PDF, filter annotations by color or annotation type,
 * preview the Markdown digest, and create a digest note using the exact active filter.
 */
export class DigestWorkbenchModal extends Modal {
	private plugin: PdfHighlightDigestPlugin;
	private initialPdfPath: string | null;
	private selectedPdfPath: string | null = null;
	private selectedColor: HighlightColorName | 'All' = 'All';
	private selectedType: PdfAnnotationSubtype | 'All' = 'All';
	private parsedDoc: ParsedPdfDocument | null = null;
	private unsubPro: (() => void) | null = null;
	private listEl: HTMLElement | null = null;
	private previewEl: HTMLTextAreaElement | null = null;
	private statusEl: HTMLElement | null = null;
	private proCardEl: HTMLElement | null = null;
	private renderSeq = 0;

	constructor(app: App, plugin: PdfHighlightDigestPlugin, initialPdfPath: string | null = null) {
		super(app);
		this.plugin = plugin;
		this.initialPdfPath = initialPdfPath;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('phd-modal');

		contentEl.createEl('h2', { cls: 'phd-modal-title', text: 'Highlight digest workbench' });

		const pdfFiles = this.plugin.getVaultPdfFiles();
		if (pdfFiles.length === 0) {
			contentEl.createEl('p', {
				cls: 'phd-empty-state',
				text: 'No PDF files were found in this vault. Add a local PDF file with highlights or sticky notes, then reopen the workbench.',
			});
			this.proCardEl = contentEl.createDiv({ cls: 'phd-pro-slot' });
			this.renderUpgradeCard();
			this.unsubPro = onProChange(() => {
				this.renderUpgradeCard();
			});
			return;
		}

		const controls = contentEl.createDiv({ cls: 'phd-controls' });

		const fileRow = controls.createDiv({ cls: 'phd-control-row' });
		fileRow.createEl('label', { cls: 'phd-label', text: 'Source PDF' });
		const pdfSelect = fileRow.createEl('select', { cls: 'phd-select phd-pdf-select' });
		for (const file of pdfFiles) {
			pdfSelect.createEl('option', { value: file.path, text: file.path });
		}

		const initialMatch =
			this.initialPdfPath && pdfFiles.some((f) => f.path === this.initialPdfPath)
				? this.initialPdfPath
				: pdfFiles[0]!.path;
		this.selectedPdfPath = initialMatch;
		pdfSelect.value = initialMatch;

		const filterRow = controls.createDiv({ cls: 'phd-control-row' });
		filterRow.createEl('label', { cls: 'phd-label', text: 'Color filter' });
		const colorSelect = filterRow.createEl('select', { cls: 'phd-select phd-color-select' });
		const colorOptions: (HighlightColorName | 'All')[] = [
			'All',
			'Yellow',
			'Green',
			'Blue',
			'Pink',
			'Purple',
			'Orange',
			'Red',
			'Gray',
		];
		for (const c of colorOptions) {
			colorSelect.createEl('option', { value: c, text: c === 'All' ? 'All colors' : c });
		}
		colorSelect.addEventListener('change', () => {
			this.selectedColor = colorSelect.value as HighlightColorName | 'All';
			this.renderParsedView();
		});

		const typeRow = controls.createDiv({ cls: 'phd-control-row' });
		typeRow.createEl('label', { cls: 'phd-label', text: 'Annotation type' });
		const typeSelect = typeRow.createEl('select', { cls: 'phd-select phd-type-select' });
		const typeOptions: { value: PdfAnnotationSubtype | 'All'; label: string }[] = [
			{ value: 'All', label: 'All types' },
			{ value: 'Highlight', label: 'Highlight' },
			{ value: 'Underline', label: 'Underline' },
			{ value: 'Text', label: 'Sticky note' },
			{ value: 'FreeText', label: 'Free text' },
			{ value: 'Squiggly', label: 'Squiggly' },
			{ value: 'StrikeOut', label: 'Strikeout' },
		];
		for (const t of typeOptions) {
			typeSelect.createEl('option', { value: t.value, text: t.label });
		}
		typeSelect.addEventListener('change', () => {
			this.selectedType = typeSelect.value as PdfAnnotationSubtype | 'All';
			this.renderParsedView();
		});

		pdfSelect.addEventListener('change', () => {
			this.selectedPdfPath = pdfSelect.value;
			this.selectedColor = 'All';
			this.selectedType = 'All';
			colorSelect.value = 'All';
			typeSelect.value = 'All';
			void this.loadSelectedPdf();
		});

		const toolbar = contentEl.createDiv({ cls: 'phd-toolbar' });
		const createBtn = toolbar.createEl('button', {
			cls: 'mod-cta',
			text: 'Create digest note',
			attr: { type: 'button' },
		});
		createBtn.addEventListener('click', () => {
			void this.createDigestFromSelected();
		});

		const copyBtn = toolbar.createEl('button', {
			cls: 'phd-btn-secondary',
			text: 'Copy Markdown',
			attr: { type: 'button' },
		});
		copyBtn.addEventListener('click', () => {
			void this.copyPreviewMarkdown();
		});

		const batchBtn = toolbar.createEl('button', {
			cls: 'phd-btn-secondary',
			text: isPro() ? 'Batch folder review' : 'Batch folder review (Pro)',
			attr: { type: 'button' },
		});
		batchBtn.addEventListener('click', () => {
			if (!this.plugin.requireProBatchFolder()) return;
			this.close();
			new BatchFolderDigestModal(this.app, this.plugin).open();
		});

		this.statusEl = contentEl.createDiv({ cls: 'phd-status' });
		this.listEl = contentEl.createDiv({ cls: 'phd-annot-list' });

		const previewWrap = contentEl.createDiv({ cls: 'phd-preview-wrap' });
		previewWrap.createEl('label', { cls: 'phd-label', text: 'Markdown preview' });
		this.previewEl = previewWrap.createEl('textarea', {
			cls: 'phd-preview-textarea',
			attr: { rows: '8', readonly: 'true' },
		});

		this.proCardEl = contentEl.createDiv({ cls: 'phd-pro-slot' });
		this.renderUpgradeCard();

		this.unsubPro = onProChange(() => {
			batchBtn.setText(isPro() ? 'Batch folder review' : 'Batch folder review (Pro)');
			this.renderUpgradeCard();
			this.renderParsedView();
		});

		void this.loadSelectedPdf();
	}

	onClose(): void {
		this.renderSeq += 1;
		this.unsubPro?.();
		this.unsubPro = null;
		this.contentEl.empty();
	}

	private renderUpgradeCard(): void {
		if (!this.proCardEl) return;
		this.proCardEl.empty();
		renderProUpgradeCard(
			this.proCardEl,
			'workbench-modal',
			'Unlock batch literature reviews, custom templates, and commentary-safe re-sync',
			'Compile highlights across folders of PDFs, extract BibTeX and YAML metadata, and re-sync updated PDFs without losing your notes.',
			() => this.plugin.openWhatPro(),
		);
	}

	private async loadSelectedPdf(): Promise<void> {
		if (!this.selectedPdfPath) return;
		const seq = ++this.renderSeq;
		const file = this.app.vault.getAbstractFileByPath(this.selectedPdfPath);
		if (!(file instanceof TFile)) {
			if (this.statusEl) this.statusEl.setText('Selected PDF file was not found.');
			return;
		}
		if (this.statusEl) this.statusEl.setText(`Reading ${file.path}...`);
		try {
			const doc = await this.plugin.parseVaultPdf(file);
			if (seq !== this.renderSeq) return;
			this.parsedDoc = doc;
			this.renderParsedView();
		} catch (err) {
			if (seq !== this.renderSeq) return;
			this.parsedDoc = null;
			this.listEl?.empty();
			if (this.previewEl) this.previewEl.value = '';
			const msg = err instanceof Error ? err.message : 'Unable to parse PDF file.';
			if (this.statusEl) this.statusEl.setText(`Error reading PDF: ${msg}`);
		}
	}

	private renderParsedView(): void {
		if (!this.parsedDoc || !this.listEl || !this.previewEl || !this.statusEl) return;
		const baseList = filterAnnotations(
			this.parsedDoc.annotations,
			this.plugin.settings.includeStickyNotes,
		);
		const visible = filterAnnotations(
			this.parsedDoc.annotations,
			this.plugin.settings.includeStickyNotes,
			this.selectedColor,
			this.selectedType,
		);

		this.statusEl.setText(
			`${visible.length} of ${baseList.length} annotations across ${this.parsedDoc.pageCount} ${this.parsedDoc.pageCount === 1 ? 'page' : 'pages'}.`,
		);

		this.listEl.empty();
		if (visible.length === 0) {
			this.listEl.createEl('p', {
				cls: 'phd-empty-state',
				text: 'No annotations match the current filter.',
			});
		} else {
			for (const annot of visible) {
				const color = classifyColor(annot.colorRgb);
				const card = this.listEl.createDiv({ cls: 'phd-annot-item' });
				const meta = card.createDiv({ cls: 'phd-annot-meta' });
				const swatch = meta.createSpan({
					cls: `phd-color-badge phd-color-${color.name.toLowerCase()}`,
					text: color.name,
				});
				swatch.setAttr('data-color', color.name);
				meta.createSpan({ cls: 'phd-annot-type', text: subtypeLabel(annot.subtype) });
				meta.createSpan({ cls: 'phd-annot-page', text: `Page ${annot.page}` });
				if (annot.author) {
					meta.createSpan({ cls: 'phd-annot-author', text: annot.author });
				}
				card.createEl('p', { cls: 'phd-annot-text', text: annot.text });
			}
		}

		this.previewEl.value = buildSingleDigest(
			this.parsedDoc,
			this.plugin.getDigestOptions({
				colorFilter: this.selectedColor,
				typeFilter: this.selectedType,
			}),
		);
	}

	private async createDigestFromSelected(): Promise<void> {
		if (!this.selectedPdfPath) return;
		const file = this.app.vault.getAbstractFileByPath(this.selectedPdfPath);
		if (!(file instanceof TFile)) {
			new Notice('Selected PDF file was not found.');
			return;
		}
		const created = await this.plugin.extractPdfToDigestNote(file, {
			colorFilter: this.selectedColor,
			typeFilter: this.selectedType,
		});
		if (created) {
			this.close();
		}
	}

	private async copyPreviewMarkdown(): Promise<void> {
		if (!this.previewEl || !this.previewEl.value) {
			new Notice('No digest preview available to copy.');
			return;
		}
		try {
			await navigator.clipboard.writeText(this.previewEl.value);
			new Notice('Copied Markdown digest to clipboard.');
		} catch {
			new Notice('Unable to access clipboard in this environment.');
		}
	}
}

/**
 * Pro modal: Batch folder literature-review compiler.
 * Combines highlights across all PDFs inside a chosen vault folder (including subfolders)
 * grouped by color, topic, author, or file.
 */
export class BatchFolderDigestModal extends Modal {
	private plugin: PdfHighlightDigestPlugin;
	private initialFolderPath: string;
	private selectedFolderPath: string;
	private selectedGroupBy: BatchGroupBy;
	private proCardEl: HTMLElement | null = null;
	private unsubPro: (() => void) | null = null;

	constructor(app: App, plugin: PdfHighlightDigestPlugin, initialFolderPath = '') {
		super(app);
		this.plugin = plugin;
		this.initialFolderPath = initialFolderPath;
		this.selectedFolderPath = initialFolderPath;
		this.selectedGroupBy = plugin.settings.batchGroupBy;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('phd-modal');

		contentEl.createEl('h2', { cls: 'phd-modal-title', text: 'Batch folder literature review' });

		const folders = this.collectFoldersWithPdfs();
		if (folders.length === 0) {
			contentEl.createEl('p', {
				cls: 'phd-empty-state',
				text: 'No vault folders contain PDF files yet.',
			});
			return;
		}

		if (!folders.includes(this.selectedFolderPath)) {
			this.selectedFolderPath = folders[0]!;
		}

		const controls = contentEl.createDiv({ cls: 'phd-controls' });

		const folderRow = controls.createDiv({ cls: 'phd-control-row' });
		folderRow.createEl('label', { cls: 'phd-label', text: 'PDF folder' });
		const folderSelect = folderRow.createEl('select', { cls: 'phd-select phd-folder-select' });
		for (const f of folders) {
			folderSelect.createEl('option', { value: f, text: f || '(Vault root)' });
		}
		folderSelect.value = this.selectedFolderPath;
		folderSelect.addEventListener('change', () => {
			this.selectedFolderPath = folderSelect.value;
		});

		const groupRow = controls.createDiv({ cls: 'phd-control-row' });
		groupRow.createEl('label', { cls: 'phd-label', text: 'Group highlights by' });
		const groupSelect = groupRow.createEl('select', { cls: 'phd-select phd-group-select' });
		const groups: { value: BatchGroupBy; label: string }[] = [
			{ value: 'color', label: 'Color badge' },
			{ value: 'topic', label: 'Topic or subject' },
			{ value: 'author', label: 'Author' },
			{ value: 'file', label: 'Source PDF file' },
		];
		for (const g of groups) {
			groupSelect.createEl('option', { value: g.value, text: g.label });
		}
		groupSelect.value = this.selectedGroupBy;
		groupSelect.addEventListener('change', () => {
			this.selectedGroupBy = groupSelect.value as BatchGroupBy;
		});

		const toolbar = contentEl.createDiv({ cls: 'phd-toolbar' });
		const compileBtn = toolbar.createEl('button', {
			cls: 'mod-cta',
			text: 'Compile literature review',
			attr: { type: 'button' },
		});
		compileBtn.addEventListener('click', () => {
			void this.runCompile();
		});

		this.proCardEl = contentEl.createDiv({ cls: 'phd-pro-slot' });
		this.renderUpgradeCard();

		this.unsubPro = onProChange(() => {
			this.renderUpgradeCard();
		});
	}

	onClose(): void {
		this.unsubPro?.();
		this.unsubPro = null;
		this.contentEl.empty();
	}

	private renderUpgradeCard(): void {
		if (!this.proCardEl) return;
		this.proCardEl.empty();
		renderProUpgradeCard(
			this.proCardEl,
			'folder-modal',
			'Batch folder compilation is a Pro feature',
			'Sponsor once to combine highlights across entire research folders grouped by color, topic, or author.',
			() => this.plugin.openWhatPro(),
		);
	}

	/** Collects every folder containing PDFs directly or in any nested subfolder, plus vault root. */
	private collectFoldersWithPdfs(): string[] {
		const folderSet = new Set<string>();
		for (const file of this.plugin.getVaultPdfFiles()) {
			const parent = file.parent instanceof TFolder ? file.parent.path : '';
			const clean = parent === '/' ? '' : parent;
			folderSet.add(clean);
			if (clean) {
				const segments = clean.split('/');
				for (let i = 1; i < segments.length; i += 1) {
					folderSet.add(segments.slice(0, i).join('/'));
				}
				folderSet.add('');
			}
		}
		const sorted = [...folderSet].sort((a, b) => a.localeCompare(b));
		if (this.initialFolderPath && folderSet.has(this.initialFolderPath)) {
			return [this.initialFolderPath, ...sorted.filter((f) => f !== this.initialFolderPath)];
		}
		return sorted;
	}

	private async runCompile(): Promise<void> {
		if (!this.plugin.requireProBatchFolder()) return;
		const created = await this.plugin.compileFolderDigest(this.selectedFolderPath, this.selectedGroupBy);
		if (created) {
			this.close();
		}
	}
}
