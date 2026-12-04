import { Notice, Plugin, TFile, TFolder, normalizePath } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { WHAT_PRO_TITLE, createGitHubSponsors } from './license/github-obsidian';
import { setupHello } from './hello/index';
import {
	DEFAULT_ANNOTATION_TEMPLATE,
	basenameWithoutExt,
	buildBatchFolderDigest,
	buildSingleDigest,
	extractSourcePdfCandidates,
	extractSourcePdfPath,
	filterAnnotations,
	mergeDigestResync,
	type BatchGroupBy,
	type DigestFormatOptions,
	type HighlightColorName,
} from './digest';
import { BatchFolderDigestModal, DigestWorkbenchModal } from './modals';
import { parsePdfAnnotationsAsync, type ParsedPdfDocument, type PdfAnnotationSubtype } from './pdf-parser';
import { SPONSORS, bindPro, bindWhatPro, isPro, proNotice, resetPro } from './pro';
import {
	DEFAULT_SETTINGS,
	PdfHighlightDigestSettingTab,
	normalizeSettings,
	sanitizeVaultFolder,
	type PdfHighlightDigestSettings,
} from './settings';
import { openWhatPro } from './what-pro';
import WHATS_NEW from './whats-new.json';

/** How often to ask the license state whether a check is due. Sends a request only when signed in and due (7 days). */
const PRO_TICK_MS = 6 * 60 * 60 * 1000;

export interface ExtractFilterOptions {
	colorFilter?: HighlightColorName | 'All';
	typeFilter?: PdfAnnotationSubtype | 'All';
}

export default class PdfHighlightDigestPlugin extends Plugin {
	settings: PdfHighlightDigestSettings = { ...DEFAULT_SETTINGS };
	pro: SponsorsManager | null = null;
	private settingTab: PdfHighlightDigestSettingTab | null = null;
	private disposed = false;

	async onload(): Promise<void> {
		this.disposed = false;
		setupHello(this, WHATS_NEW);
		await this.loadSettings();
		if (this.disposed) return;

		const pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		pro.init();
		this.pro = pro;
		bindPro(pro);
		bindWhatPro(() => this.openWhatPro());
		this.register(
			pro.onChange(() => {
				this.settingTab?.update();
			}),
		);

		this.settingTab = new PdfHighlightDigestSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.app.workspace.onLayoutReady(() => {
			if (this.disposed) return;
			void pro.refresh();
			this.registerInterval(window.setInterval(() => void pro.refresh(), PRO_TICK_MS));
		});

		this.addCommand({
			id: 'extract-active-pdf',
			name: 'Extract highlights from active PDF',
			callback: () => {
				const active = this.app.workspace.getActiveFile();
				if (active && active.extension.toLowerCase() === 'pdf') {
					void this.extractPdfToDigestNote(active);
				} else {
					new DigestWorkbenchModal(this.app, this).open();
				}
			},
		});

		this.addCommand({
			id: 'open-digest-workbench',
			name: 'Open highlight digest workbench',
			callback: () => {
				const active = this.app.workspace.getActiveFile();
				const initialPath = active && active.extension.toLowerCase() === 'pdf' ? active.path : null;
				new DigestWorkbenchModal(this.app, this, initialPath).open();
			},
		});

		this.addCommand({
			id: 'compile-folder-digest',
			name: 'Compile folder literature review (Pro)',
			callback: () => {
				if (!this.requireProBatchFolder()) return;
				const active = this.app.workspace.getActiveFile();
				const folder = active?.parent && active.parent.path !== '/' ? active.parent.path : '';
				new BatchFolderDigestModal(this.app, this, folder).open();
			},
		});

		this.addCommand({
			id: 'resync-digest-note',
			name: 'Re-sync digest note preserving commentary (Pro)',
			callback: () => {
				if (!this.requireProIncrementalResync()) return;
				void this.resyncActiveDigestNote();
			},
		});

		this.addCommand({
			id: 'what-pro-adds',
			name: WHAT_PRO_TITLE,
			callback: () => {
				this.openWhatPro();
			},
		});

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (file instanceof TFile && file.extension.toLowerCase() === 'pdf') {
					menu.addItem((item) => {
						item
							.setTitle('Extract highlights to digest')
							.setIcon('highlighter')
							.onClick(() => {
								void this.extractPdfToDigestNote(file);
							});
					});
				} else if (file instanceof TFolder) {
					menu.addItem((item) => {
						item
							.setTitle(isPro() ? 'Compile folder highlights' : 'Compile folder highlights (Pro)')
							.setIcon('files')
							.onClick(() => {
								if (!this.requireProBatchFolder()) return;
								const folderPath = file.path === '/' ? '' : file.path;
								new BatchFolderDigestModal(this.app, this, folderPath).open();
							});
					});
				}
			}),
		);
	}

	onunload(): void {
		this.disposed = true;
		resetPro();
		this.pro = null;
		this.settingTab = null;
	}

	async loadSettings(): Promise<void> {
		const raw = (await this.loadData()) as Partial<PdfHighlightDigestSettings> | null;
		this.settings = normalizeSettings(raw);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	openWhatPro(): void {
		openWhatPro(this.app, this.pro, this.manifest.id, this.manifest.name);
	}

	requireProBatchFolder(): boolean {
		if (isPro()) return true;
		proNotice('Batch folder literature review compiler');
		return false;
	}

	requireProCustomTemplate(): boolean {
		if (isPro()) return true;
		proNotice('Custom callout and template formatting');
		return false;
	}

	requireProIncrementalResync(): boolean {
		if (isPro()) return true;
		proNotice('Incremental re-sync preserving commentary');
		return false;
	}

	requireProBibtex(): boolean {
		if (isPro()) return true;
		proNotice('BibTeX and YAML metadata extraction');
		return false;
	}

	getVaultPdfFiles(): TFile[] {
		return this.app.vault
			.getFiles()
			.filter((f) => f.extension.toLowerCase() === 'pdf')
			.sort((a, b) => a.path.localeCompare(b.path));
	}

	getDigestOptions(filter?: ExtractFilterOptions): DigestFormatOptions {
		const proActive = isPro();
		const hasCustomTemplate =
			proActive && this.settings.customTemplate.trim() !== DEFAULT_ANNOTATION_TEMPLATE.trim();
		return {
			includeStickyNotes: this.settings.includeStickyNotes,
			showColorBadges: this.settings.showColorBadges,
			colorFilter: filter?.colorFilter ?? 'All',
			typeFilter: filter?.typeFilter ?? 'All',
			calloutType: proActive ? this.settings.calloutType : 'quote',
			customTemplate: hasCustomTemplate ? this.settings.customTemplate : undefined,
			includeBibtex: proActive && this.settings.includeBibtex,
			isPro: proActive,
		};
	}

	async parseVaultPdf(file: TFile): Promise<ParsedPdfDocument> {
		const buffer = await this.app.vault.readBinary(file);
		return parsePdfAnnotationsAsync(new Uint8Array(buffer), file.path);
	}

	private async ensureFolderExists(folderPath: string): Promise<boolean> {
		const clean = sanitizeVaultFolder(folderPath, '');
		if (!clean) return true;
		const segments = clean.split('/');
		let current = '';
		for (const seg of segments) {
			current = current ? `${current}/${seg}` : seg;
			const existing = this.app.vault.getAbstractFileByPath(current);
			if (!existing) {
				await this.app.vault.createFolder(current);
			} else if (existing instanceof TFile) {
				new Notice(`Cannot create digest folder "${current}" because a file already exists at that path.`);
				return false;
			}
		}
		return true;
	}

	/** Finds a non-colliding path `<dir>/<stem> (N).md` when a target file already exists. */
	private findNextUniquePath(folder: string, stem: string): string {
		const prefix = folder ? `${folder}/` : '';
		for (let n = 2; n <= 999; n += 1) {
			const candidate = normalizePath(`${prefix}${stem} (${n}).md`);
			if (!this.app.vault.getAbstractFileByPath(candidate)) {
				return candidate;
			}
		}
		return normalizePath(`${prefix}${stem} (${Date.now()}).md`);
	}

	/**
	 * Resolves a collision-safe target path for a single PDF digest note.
	 * Prevents cross-folder filename collisions (e.g. CourseA/Lecture1.pdf vs CourseB/Lecture1.pdf)
	 * and avoids silent overwrites of existing notes.
	 */
	private async resolveSingleDigestTarget(
		pdfFile: TFile,
	): Promise<{ path: string; existingForSamePdf: TFile | null }> {
		const folder = sanitizeVaultFolder(this.settings.outputFolder, '');
		const prefix = folder ? `${folder}/` : '';
		const base = basenameWithoutExt(pdfFile.path);
		const defaultStem = `${base} - Highlights`;
		const defaultPath = normalizePath(`${prefix}${defaultStem}.md`);

		const existingDefault = this.app.vault.getAbstractFileByPath(defaultPath);
		if (!existingDefault) {
			return { path: defaultPath, existingForSamePdf: null };
		}

		if (existingDefault instanceof TFile) {
			const existingText = await this.app.vault.read(existingDefault);
			const existingSource = extractSourcePdfPath(existingText);
			if (existingSource === pdfFile.path) {
				return { path: defaultPath, existingForSamePdf: existingDefault };
			}
		}

		// Collision with a different PDF or a folder: disambiguate using the PDF's parent folder path
		const parentPath = pdfFile.path.includes('/') ? pdfFile.path.slice(0, pdfFile.path.lastIndexOf('/')) : '';
		const folderSlug = parentPath ? parentPath.replace(/\//g, ' - ') : 'Root';
		const disambiguatedStem = `${folderSlug} - ${base} - Highlights`;
		const disambiguatedPath = normalizePath(`${prefix}${disambiguatedStem}.md`);
		const existingDisambig = this.app.vault.getAbstractFileByPath(disambiguatedPath);

		if (!existingDisambig) {
			return { path: disambiguatedPath, existingForSamePdf: null };
		}
		if (existingDisambig instanceof TFile) {
			const text = await this.app.vault.read(existingDisambig);
			if (extractSourcePdfPath(text) === pdfFile.path) {
				return { path: disambiguatedPath, existingForSamePdf: existingDisambig };
			}
		}

		return { path: this.findNextUniquePath(folder, disambiguatedStem), existingForSamePdf: null };
	}

	async extractPdfToDigestNote(pdfFile: TFile, filter?: ExtractFilterOptions): Promise<TFile | null> {
		let doc: ParsedPdfDocument;
		try {
			doc = await this.parseVaultPdf(pdfFile);
		} catch (err) {
			const msg = err instanceof Error ? err.message : 'Unable to read PDF file.';
			new Notice(`Failed to parse PDF: ${msg}`);
			return null;
		}

		const folderReady = await this.ensureFolderExists(this.settings.outputFolder);
		if (!folderReady) return null;

		const options = this.getDigestOptions(filter);
		const filteredCount = filterAnnotations(
			doc.annotations,
			options.includeStickyNotes,
			options.colorFilter ?? 'All',
			options.typeFilter ?? 'All',
		).length;

		const hasActiveFilter =
			(filter?.colorFilter !== undefined && filter.colorFilter !== 'All') ||
			(filter?.typeFilter !== undefined && filter.typeFilter !== 'All');

		let noteFile: TFile;

		if (hasActiveFilter) {
			// Filtered exports from the workbench always create a dedicated note matching the preview,
			// never merging into or corrupting the full digest note's annotation_count.
			const folder = sanitizeVaultFolder(this.settings.outputFolder, '');
			const base = basenameWithoutExt(pdfFile.path);
			const filterTags: string[] = [];
			if (filter?.colorFilter && filter.colorFilter !== 'All') filterTags.push(filter.colorFilter);
			if (filter?.typeFilter && filter.typeFilter !== 'All') filterTags.push(filter.typeFilter);
			const filterStem = `${base} - Highlights (${filterTags.join(', ')})`;
			const defaultFilteredPath = normalizePath(folder ? `${folder}/${filterStem}.md` : `${filterStem}.md`);
			const filteredPath = this.app.vault.getAbstractFileByPath(defaultFilteredPath)
				? this.findNextUniquePath(folder, filterStem)
				: defaultFilteredPath;
			const markdown = buildSingleDigest(doc, options);
			noteFile = await this.app.vault.create(filteredPath, markdown);
			new Notice(`Created filtered digest note ${filteredPath} (${filteredCount} annotations).`);
		} else {
			const { path: targetPath, existingForSamePdf } = await this.resolveSingleDigestTarget(pdfFile);
			if (existingForSamePdf) {
				if (isPro()) {
					let summary = { updatedCount: 0, addedCount: 0, preservedComments: 0 };
					await this.app.vault.process(existingForSamePdf, (content) => {
						const merged = mergeDigestResync(content, doc, options);
						summary = {
							updatedCount: merged.updatedCount,
							addedCount: merged.addedCount,
							preservedComments: merged.preservedComments,
						};
						return merged.markdown;
					});
					noteFile = existingForSamePdf;
					new Notice(
						`Re-synced ${pdfFile.basename}: ${summary.updatedCount} updated, ${summary.addedCount} added, ${summary.preservedComments} commentary notes preserved.`,
					);
				} else {
					// Never silently overwrite user edits in Free mode: write a non-destructive copy
					const folder = sanitizeVaultFolder(this.settings.outputFolder, '');
					const stem = targetPath.slice(folder ? folder.length + 1 : 0).replace(/\.md$/i, '');
					const uniquePath = this.findNextUniquePath(folder, stem);
					const markdown = buildSingleDigest(doc, options);
					noteFile = await this.app.vault.create(uniquePath, markdown);
					new Notice(
						`Created new digest copy ${uniquePath} (${filteredCount} annotations) to preserve your existing note.`,
					);
				}
			} else {
				const markdown = buildSingleDigest(doc, options);
				noteFile = await this.app.vault.create(targetPath, markdown);
				new Notice(`Created digest note ${targetPath} (${filteredCount} annotations).`);
			}
		}

		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(noteFile);
		return noteFile;
	}

	async compileFolderDigest(folderPath: string, groupBy: BatchGroupBy): Promise<TFile | null> {
		if (!this.requireProBatchFolder()) return null;
		const cleanFolder = sanitizeVaultFolder(folderPath, '');
		const pdfFiles = this.getVaultPdfFiles().filter((file) => {
			if (!cleanFolder) return true;
			return file.path === cleanFolder || file.path.startsWith(`${cleanFolder}/`);
		});

		if (pdfFiles.length === 0) {
			new Notice(`No PDF files found in ${cleanFolder || 'vault root'}.`);
			return null;
		}

		const docs: ParsedPdfDocument[] = [];
		let skippedCount = 0;
		for (const pdf of pdfFiles) {
			try {
				docs.push(await this.parseVaultPdf(pdf));
			} catch {
				skippedCount += 1;
			}
		}

		if (docs.length === 0) {
			new Notice('Unable to parse any PDF files in the selected folder.');
			return null;
		}

		const folderReady = await this.ensureFolderExists(this.settings.outputFolder);
		if (!folderReady) return null;

		const markdown = buildBatchFolderDigest(docs, cleanFolder, groupBy, this.getDigestOptions());
		const outFolder = sanitizeVaultFolder(this.settings.outputFolder, '');
		// Use full sanitized folder path slug so identically named subfolders (e.g. 2024/Papers vs 2025/Papers) never collide
		const folderSlug = cleanFolder ? cleanFolder.replace(/\//g, ' - ') : 'Vault';
		const stem = `${folderSlug} - Literature Review`;
		const defaultPath = normalizePath(outFolder ? `${outFolder}/${stem}.md` : `${stem}.md`);
		const targetPath = this.app.vault.getAbstractFileByPath(defaultPath)
			? this.findNextUniquePath(outFolder, stem)
			: defaultPath;

		const noteFile = await this.app.vault.create(targetPath, markdown);
		const skipSuffix = skippedCount > 0 ? ` (${skippedCount} unreadable or encrypted skipped)` : '';
		new Notice(`Compiled literature review from ${docs.length} PDFs into ${targetPath}${skipSuffix}.`);
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(noteFile);
		return noteFile;
	}

	async resyncActiveDigestNote(): Promise<boolean> {
		if (!this.requireProIncrementalResync()) return false;
		const active = this.app.workspace.getActiveFile();
		if (!active || active.extension.toLowerCase() !== 'md') {
			new Notice('Open a Markdown digest note first to re-sync its source PDF.');
			return false;
		}

		const currentContent = await this.app.vault.read(active);
		const candidates = extractSourcePdfCandidates(currentContent);
		if (candidates.length === 0) {
			new Notice('Active note does not contain a source PDF frontmatter link.');
			return false;
		}

		let pdfFile: TFile | null = null;
		for (const cand of candidates) {
			const direct = this.app.vault.getAbstractFileByPath(normalizePath(cand));
			if (direct instanceof TFile && direct.extension.toLowerCase() === 'pdf') {
				pdfFile = direct;
				break;
			}
			const resolved = this.app.metadataCache.getFirstLinkpathDest(cand, active.path);
			if (resolved instanceof TFile && resolved.extension.toLowerCase() === 'pdf') {
				pdfFile = resolved;
				break;
			}
		}
		if (!pdfFile) {
			new Notice(`Source PDF not found in vault: ${candidates[0]}`);
			return false;
		}

		let doc: ParsedPdfDocument;
		try {
			doc = await this.parseVaultPdf(pdfFile);
		} catch (err) {
			const msg = err instanceof Error ? err.message : 'Unable to parse PDF.';
			new Notice(`Failed to parse source PDF: ${msg}`);
			return false;
		}

		const options = this.getDigestOptions();
		let summary = { updatedCount: 0, addedCount: 0, preservedComments: 0 };
		await this.app.vault.process(active, (latestContent) => {
			const merged = mergeDigestResync(latestContent, doc, options);
			summary = {
				updatedCount: merged.updatedCount,
				addedCount: merged.addedCount,
				preservedComments: merged.preservedComments,
			};
			return merged.markdown;
		});

		new Notice(
			`Re-synced ${pdfFile.basename}: ${summary.updatedCount} updated, ${summary.addedCount} added, ${summary.preservedComments} commentary notes preserved.`,
		);
		return true;
	}
}

export const NOTEMODS_TIER2_META = { cutoff: '2026-12-04T00:00:00Z', oneTimeTier: 690565, monthlyTier: 690564, oneTimeUsd: 29, monthlyUsd: 9 };
