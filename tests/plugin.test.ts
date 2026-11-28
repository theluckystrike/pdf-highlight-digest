import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, Modal, TFile } from 'obsidian';
import PdfHighlightDigestPlugin from '../src/main';
import { DigestWorkbenchModal } from '../src/modals';
import { buildSamplePdfBytes } from '../src/pdf-parser';
import { DEFAULT_SETTINGS, PdfHighlightDigestSettingTab, normalizeSettings } from '../src/settings';
import manifest from '../manifest.json';

function createPlugin(): { app: App; plugin: PdfHighlightDigestPlugin } {
	const app = new App();
	const plugin = new PdfHighlightDigestPlugin(app, manifest);
	return { app, plugin };
}

function makeMockTFile(path: string): TFile {
	const file = Object.create(TFile.prototype) as TFile;
	const parts = path.split('/');
	const name = parts[parts.length - 1] ?? path;
	const dot = name.lastIndexOf('.');
	const basename = dot === -1 ? name : name.slice(0, dot);
	const extension = dot === -1 ? '' : name.slice(dot + 1);
	return Object.assign(file, { path, name, basename, extension });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

describe('PdfHighlightDigestPlugin lifecycle and settings', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('normalizes malformed settings safely and defaults includeBibtex to false', () => {
		expect(DEFAULT_SETTINGS.includeBibtex).toBe(false);
		const norm = normalizeSettings({
			outputFolder: '../escape//Digests/./Sub',
			includeStickyNotes: 'yes' as unknown as boolean,
			batchGroupBy: 'invalid' as unknown as 'color',
			calloutType: 'bad callout!',
			customTemplate: '   ',
		});
		expect(norm.outputFolder).toBe('escape/Digests/Sub');
		expect(norm.includeStickyNotes).toBe(DEFAULT_SETTINGS.includeStickyNotes);
		expect(norm.batchGroupBy).toBe('color');
		expect(norm.calloutType).toBe('quote');
		expect(norm.customTemplate).toBe(DEFAULT_SETTINGS.customTemplate);
		expect(norm.includeBibtex).toBe(false);
	});

	it('registers all 5 plugin commands on load and gates Pro settings in free mode', async () => {
		const { app, plugin } = createPlugin();
		const addCommandSpy = vi.spyOn(plugin, 'addCommand');
		await plugin.onload();

		const ids = addCommandSpy.mock.calls.map((c) => c[0].id);
		expect(ids).toEqual(
			expect.arrayContaining([
				'extract-active-pdf',
				'open-digest-workbench',
				'compile-folder-digest',
				'resync-digest-note',
				'what-pro-adds',
			]),
		);

		const tab = new PdfHighlightDigestSettingTab(app, plugin);
		const updateSpy = vi.spyOn(tab, 'update').mockImplementation(() => undefined);
		await tab.setControlValue('calloutType', 'note');
		await tab.setControlValue('includeBibtex', true);
		expect(plugin.settings.calloutType).toBe('quote');
		expect(plugin.settings.includeBibtex).toBe(false);
		expect(updateSpy).toHaveBeenCalledTimes(2);

		plugin.onunload();
		expect(plugin.pro).toBeNull();
	});

	it('extracts a vault PDF without overwriting existing notes in free mode and disambiguates cross-folder collisions', async () => {
		const { app, plugin } = createPlugin();
		await plugin.onload();

		const pdfBytes = buildSamplePdfBytes({
			pageCount: 2,
			metadata: { title: 'Test Paper', author: 'Ada Lovelace', year: '2026' },
			annotations: [
				{
					page: 1,
					subtype: 'Highlight',
					text: 'Key finding from page one.',
					author: 'Ada',
					date: '2026-11-20',
					colorRgb: [1, 0.92, 0.23],
					rect: [72, 680, 400, 700],
				},
			],
		});

		const filesByPath = new Map<string, { file: TFile; content: string }>();
		vi.spyOn(app.vault, 'readBinary').mockResolvedValue(toArrayBuffer(pdfBytes));
		vi.spyOn(app.vault, 'getAbstractFileByPath').mockImplementation((p) => filesByPath.get(p)?.file ?? null);
		vi.spyOn(app.vault, 'read').mockImplementation(async (f) => filesByPath.get(f.path)?.content ?? '');
		vi.spyOn(app.vault, 'createFolder').mockResolvedValue(undefined as unknown as never);
		vi.spyOn(app.vault, 'create').mockImplementation(async (path, data) => {
			const f = makeMockTFile(path);
			filesByPath.set(path, { file: f, content: data });
			return f;
		});
		const leaf = { openFile: vi.fn().mockResolvedValue(undefined) };
		vi.spyOn(app.workspace, 'getLeaf').mockReturnValue(leaf as unknown as ReturnType<typeof app.workspace.getLeaf>);

		const pdfA = makeMockTFile('CourseA/Lecture1.pdf');
		const first = await plugin.extractPdfToDigestNote(pdfA);
		expect(first?.path).toBe('PDF Digests/Lecture1 - Highlights.md');

		// Re-extracting same PDF in Free mode writes a non-destructive copy instead of overwriting
		const second = await plugin.extractPdfToDigestNote(pdfA);
		expect(second?.path).toBe('PDF Digests/Lecture1 - Highlights (2).md');

		// Extracting a different PDF with the same basename disambiguates using its folder path
		const pdfB = makeMockTFile('CourseB/Lecture1.pdf');
		const third = await plugin.extractPdfToDigestNote(pdfB);
		expect(third?.path).toBe('PDF Digests/CourseB - Lecture1 - Highlights.md');

		plugin.onunload();
	});

	it('opens the Highlight Digest Workbench modal and renders contextual Pro upgrade card for free users', async () => {
		const { app, plugin } = createPlugin();
		await plugin.onload();

		const pdfFile = makeMockTFile('Papers/Sample.pdf');
		vi.spyOn(app.vault, 'getFiles').mockReturnValue([pdfFile]);
		vi.spyOn(app.vault, 'getAbstractFileByPath').mockReturnValue(pdfFile);
		vi.spyOn(app.vault, 'readBinary').mockResolvedValue(
			toArrayBuffer(
				buildSamplePdfBytes({
					pageCount: 1,
					annotations: [
						{
							page: 1,
							subtype: 'Highlight',
							text: 'Workbench preview text.',
							colorRgb: [0.2, 0.8, 0.35],
							rect: [72, 680, 400, 700],
						},
					],
				}),
			),
		);

		let openedModal: Modal | null = null;
		vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
			openedModal = this;
			this.onOpen();
		});

		const modal = new DigestWorkbenchModal(app, plugin, pdfFile.path);
		modal.open();
		await new Promise((r) => setTimeout(r, 15));

		expect(openedModal).toBe(modal);
		const upgradeLink = modal.contentEl.querySelector<HTMLAnchorElement>('.phd-pro-upgrade-link');
		expect(upgradeLink?.getAttribute('href')).toBe(
			'https://notemods.com/pro/go?p=pdf-highlight-digest&s=workbench-modal',
		);
		expect(modal.contentEl.textContent).toContain('Workbench preview text.');

		modal.close();
		plugin.onunload();
	});
});
