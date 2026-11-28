import { browser, expect } from '@wdio/globals';
import { pluginId, reloadPlugin } from './load';
import { buildSamplePdfBytes } from '../../src/pdf-parser';
import type PdfHighlightDigestPlugin from '../../src/main';

async function setPro(on: boolean): Promise<void> {
	await browser.executeObsidian(
		async ({ app }, id, value) => {
			const p = (
				app as unknown as { plugins: { plugins: Record<string, PdfHighlightDigestPlugin> } }
			).plugins.plugins[id]!;
			if (!value) {
				p.pro!.signOut();
				return;
			}
			const opts = (p.pro as unknown as { opts: { http: unknown } }).opts;
			opts.http = () =>
				Promise.resolve({
					status: 200,
					json: {
						data: {
							viewer: { login: 'demo-reader' },
							user: {
								sponsorshipForViewerAsSponsor: {
									isActive: true,
									isOneTimePayment: false,
									tier: { name: '$5 a month', monthlyPriceInCents: 500 },
								},
							},
						},
					},
				});
			app.secretStorage.setSecret(`${id}-github-token`, 'gho_' + '0'.repeat(36));
			await p.pro!.refreshNow();
		},
		pluginId,
		on,
	);
}

async function writeVaultPdf(path: string, bytes: Uint8Array): Promise<void> {
	const arr = Array.from(bytes);
	await browser.executeObsidian(
		async ({ app }, filePath: string, byteArr: number[]) => {
			const folder = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
			if (folder && !app.vault.getAbstractFileByPath(folder)) {
				await app.vault.createFolder(folder);
			}
			const existing = app.vault.getAbstractFileByPath(filePath);
			const buf = Uint8Array.from(byteArr).buffer;
			if (existing) {
				await app.vault.adapter.writeBinary(filePath, buf);
			} else {
				await app.vault.createBinary(filePath, buf);
			}
		},
		path,
		arr,
	);
}

async function closeAnyModal(): Promise<void> {
	await browser.keys('Escape');
	await browser.pause(200);
}

describe(`${pluginId} smoke and E2E`, function () {
	const paper1Bytes = buildSamplePdfBytes({
		pageCount: 2,
		metadata: {
			title: 'Attention Study',
			author: 'Ada Lovelace',
			subject: 'Transformers',
			keywords: ['attention', 'nlp'],
			year: '2026',
		},
		annotations: [
			{
				page: 1,
				subtype: 'Highlight',
				text: 'Self-attention connects all sequence positions in constant operations.',
				author: 'Ada',
				date: '2026-11-20',
				colorRgb: [1, 0.92, 0.23],
				rect: [72, 680, 460, 700],
			},
			{
				page: 2,
				subtype: 'Underline',
				text: 'Multi-head projections capture distinct representation subspaces.',
				author: 'Ada',
				date: '2026-11-21',
				colorRgb: [0.22, 0.52, 0.96],
				rect: [72, 600, 440, 620],
			},
		],
	});

	const paper2Bytes = buildSamplePdfBytes({
		pageCount: 1,
		metadata: {
			title: 'Scaling Study',
			author: 'Grace Hopper',
			subject: 'Scaling',
			keywords: ['scaling'],
			year: '2025',
		},
		annotations: [
			{
				page: 1,
				subtype: 'Highlight',
				text: 'Loss improves predictably as a power law with compute.',
				author: 'Grace',
				date: '2026-11-22',
				colorRgb: [1, 0.92, 0.23],
				rect: [72, 650, 420, 670],
			},
		],
	});

	before(async function () {
		await setPro(false);
		await writeVaultPdf('Research/Attention.pdf', paper1Bytes);
		await writeVaultPdf('Research/Scaling.pdf', paper2Bytes);
	});

	after(async function () {
		await closeAnyModal();
		await setPro(false);
	});

	it('is enabled and reloads with no console errors', async function () {
		const state = await reloadPlugin(pluginId);
		expect(state).toEqual({ enabled: true, reloaded: true, errors: [] });
	});

	it('renders the plugin settings tab with free and Pro controls without error', async function () {
		const text = await browser.executeObsidian(async ({ app }, id) => {
			const setting = (
				app as unknown as {
					setting: { open(): void; openTabById(tabId: string): void; close(): void };
				}
			).setting;
			setting.open();
			setting.openTabById(id);
			try {
				for (let i = 0; i < 40; i += 1) {
					const el = activeDocument.querySelector(
						'.modal.mod-settings .vertical-tab-content, .vertical-tab-content',
					);
					const t = el?.textContent ?? '';
					if (t.includes('Digest output folder') && t.includes('Pro')) return t;
					await new Promise((r) => setTimeout(r, 100));
				}
				const el = activeDocument.querySelector(
					'.modal.mod-settings .vertical-tab-content, .vertical-tab-content',
				);
				return el?.textContent ?? '';
			} finally {
				setting.close();
			}
		}, pluginId);
		expect(text).toContain('Digest output folder');
		expect(text).toContain('Include sticky notes');
		expect(text).toContain('Show color badges');
		expect(text).toContain('Batch literature review grouping');
		expect(text).toContain('Include BibTeX and YAML metadata');
		expect(text).toContain('Pro');
	});

	it('opens Highlight Digest Workbench in free mode, shows /pro/go upgrade card, and creates digest note', async function () {
		await setPro(false);
		await browser.executeObsidianCommand(`${pluginId}:open-digest-workbench`);
		await browser.$('.modal .phd-modal').waitForExist({ timeout: 5000 });

		await browser.waitUntil(
			async () => {
				const txt = await browser.execute(() => document.querySelector('.modal .phd-modal')?.textContent ?? '');
				return txt.includes('Self-attention connects') && txt.includes('Upgrade to Pro');
			},
			{ timeout: 5000, timeoutMsg: 'Workbench modal did not render extracted highlights and Pro upgrade card' },
		);

		const upgradeHref = await browser.execute(
			() => document.querySelector<HTMLAnchorElement>('.modal .phd-pro-upgrade-link')?.href ?? '',
		);
		expect(upgradeHref).toContain('https://notemods.com/pro/go?p=pdf-highlight-digest&s=workbench-modal');

		const createBtn = await browser.$('.modal .phd-toolbar button.mod-cta');
		await createBtn.click();
		await browser.$('.modal .phd-modal').waitForExist({ timeout: 5000, reverse: true });

		const digestContent = await browser.executeObsidian(async ({ app }) => {
			const f = app.vault.getAbstractFileByPath('PDF Digests/Attention - Highlights.md');
			if (!f) return '';
			return app.vault.adapter.read('PDF Digests/Attention - Highlights.md');
		});
		expect(digestContent).toContain('[[Research/Attention.pdf#page=1]]');
		expect(digestContent).toContain('[[Research/Attention.pdf#page=2]]');
		expect(digestContent).toContain('Yellow');
		expect(digestContent).toContain('Blue');
		expect(digestContent).toContain('> [!quote]');
	});

	it('compiles a Pro batch folder literature review and preserves commentary on incremental re-sync', async function () {
		await setPro(true);

		// 1. Add user commentary below the first marker block in Attention - Highlights.md, then add a 3rd annotation to PDF and re-sync
		await browser.executeObsidian(async ({ app }) => {
			const path = 'PDF Digests/Attention - Highlights.md';
			const text = await app.vault.adapter.read(path);
			const endIdx = text.indexOf('<!-- phd:end');
			const nl = text.indexOf('\n', endIdx);
			const updated = `${text.slice(0, nl + 1)}\nE2E preserved user reflection note.\n${text.slice(nl + 1)}`;
			await app.vault.adapter.write(path, updated);
			const f = app.vault.getAbstractFileByPath(path);
			if (f) {
				await app.workspace.getLeaf(false).openFile(f as never);
			}
		});

		const updatedPaper1Bytes = buildSamplePdfBytes({
			pageCount: 2,
			metadata: {
				title: 'Attention Study',
				author: 'Ada Lovelace',
				subject: 'Transformers',
				keywords: ['attention', 'nlp'],
				year: '2026',
			},
			annotations: [
				{
					page: 1,
					subtype: 'Highlight',
					text: 'Self-attention connects all sequence positions in constant operations.',
					author: 'Ada',
					date: '2026-11-20',
					colorRgb: [1, 0.92, 0.23],
					rect: [72, 680, 460, 700],
				},
				{
					page: 2,
					subtype: 'Underline',
					text: 'Multi-head projections capture distinct representation subspaces.',
					author: 'Ada',
					date: '2026-11-21',
					colorRgb: [0.22, 0.52, 0.96],
					rect: [72, 600, 440, 620],
				},
				{
					page: 2,
					subtype: 'Text',
					text: 'New sticky note added before re-sync.',
					author: 'Ada',
					date: '2026-11-26',
					colorRgb: [0.9, 0.22, 0.22],
					rect: [72, 420, 140, 450],
				},
			],
		});
		await writeVaultPdf('Research/Attention.pdf', updatedPaper1Bytes);

		await browser.executeObsidianCommand(`${pluginId}:resync-digest-note`);
		await browser.waitUntil(
			async () => {
				const txt = await browser.executeObsidian(async ({ app }) =>
					app.vault.adapter.read('PDF Digests/Attention - Highlights.md'),
				);
				return txt.includes('New sticky note added before re-sync.');
			},
			{ timeout: 5000, timeoutMsg: 'Incremental re-sync did not append the new annotation' },
		);

		const resynced = await browser.executeObsidian(async ({ app }) =>
			app.vault.adapter.read('PDF Digests/Attention - Highlights.md'),
		);
		expect(resynced).toContain('E2E preserved user reflection note.');
		expect(resynced).toContain('New sticky note added before re-sync.');

		// 2. Run Pro batch folder literature review compiler
		await browser.executeObsidianCommand(`${pluginId}:compile-folder-digest`);
		await browser.$('.modal .phd-modal').waitForExist({ timeout: 5000 });
		await browser.execute(() => {
			const sel = document.querySelector<HTMLSelectElement>('.modal .phd-folder-select');
			if (sel) {
				sel.value = 'Research';
				sel.dispatchEvent(new Event('change', { bubbles: true }));
			}
		});
		const compileBtn = await browser.$('.modal .phd-toolbar button.mod-cta');
		await compileBtn.click();
		await browser.$('.modal .phd-modal').waitForExist({ timeout: 5000, reverse: true });

		const reviewContent = await browser.executeObsidian(async ({ app }) =>
			app.vault.adapter.read('PDF Digests/Research - Literature Review.md'),
		);
		expect(reviewContent).toContain('Literature Review Digest');
		expect(reviewContent).toContain('[[Research/Attention.pdf#page=1]]');
		expect(reviewContent).toContain('[[Research/Scaling.pdf#page=1]]');
	});
});
