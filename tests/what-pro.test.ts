import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { missingGates, whatProModel, whatProUrl } from '../src/license/github-obsidian';
import { PRO_FEATURES } from '../src/pro-features';
import { PRO_UI, SPONSORS, proUpgradeUrl } from '../src/pro';
import { SAMPLE_PDF_SPECS, whatProFeatures } from '../src/what-pro';
import manifest from '../manifest.json';

const ROOT = join(import.meta.dirname, '..');
const read = (file: string): string | null => {
	try {
		return readFileSync(join(ROOT, file), 'utf8');
	} catch {
		return null;
	}
};
const demo = (id: string): HTMLElement => {
	const el = document.createElement('div');
	const f = whatProFeatures().find((x) => x.id === id);
	if (!f) throw new Error(`no feature ${id}`);
	f.demo(el);
	return el;
};

describe('What Pro adds: feature list', () => {
	it('lists the 4 Pro features of the plugin, one line each', () => {
		expect(PRO_FEATURES.map((f) => f.id)).toEqual([
			'batch-folder-digest',
			'custom-template',
			'incremental-resync',
			'bibtex-frontmatter',
		]);
		for (const f of PRO_FEATURES) expect(f.line).toMatch(/^[A-Z].{20,160}\.$/);
		expect(whatProFeatures().map((f) => f.line)).toEqual(PRO_FEATURES.map((f) => f.line));
	});

	it('each listed feature has its Pro gate in src', () => {
		expect(missingGates(PRO_FEATURES, read)).toEqual([]);
	});

	it('negative control: a listed feature without a gate in src fails the gate check', () => {
		const ghost = {
			id: 'ghost',
			line: 'Sync PDF highlights to an external cloud annotation service.',
			gate: { file: 'src/main.ts', text: "proNotice('Cloud PDF sync')" },
		};
		expect(missingGates([...PRO_FEATURES, ghost], read)).toEqual(['ghost']);
	});

	it('the README Pro section has the same lines and the same price text', () => {
		const readme = read('README.md') ?? '';
		const section = readme.slice(readme.indexOf('\n## Pro\n'));
		expect(section.startsWith('\n## Pro\n')).toBe(true);
		for (const f of PRO_FEATURES) expect(section).toContain(`\n- ${f.line}\n`);
		expect(section).toContain(PRO_UI.priceText);
	});
});

describe('What Pro adds: price, upgrade URL and button', () => {
	it('the Sponsor $15 once button opens the one-time tab with metadata_source=<plugin id>-whatpro', () => {
		const m = whatProModel(
			null,
			{ pluginId: manifest.id, features: whatProFeatures(), priceText: PRO_UI.priceText },
			SPONSORS,
		);
		expect(m.sponsorText).toBe('Sponsor $15 once');
		expect(m.sponsorUrl).toBe(whatProUrl(SPONSORS, manifest.id));
		expect(m.priceText).toBe(PRO_UI.priceText);
	});

	it('builds contextual upgrade URLs routed via /pro/go', () => {
		expect(proUpgradeUrl('workbench-modal')).toBe(
			'https://notemods.com/pro/go?p=pdf-highlight-digest&s=workbench-modal',
		);
		expect(proUpgradeUrl('folder-modal')).toBe(
			'https://notemods.com/pro/go?p=pdf-highlight-digest&s=folder-modal',
		);
	});
});

describe('What Pro adds: demos on in-memory PDFs', () => {
	const codes = (el: HTMLElement): string[] =>
		Array.from(el.querySelectorAll('code')).map((c) => c.textContent ?? '');

	it('batch-folder-digest: compiles literature review across Research PDFs', () => {
		const out = codes(demo('batch-folder-digest'));
		expect(out[0]).toContain('Literature Review Digest');
		expect(out[0]).toContain('Attention Is All You Need');
	});

	it('custom-template: renders custom callout and placeholders', () => {
		const out = codes(demo('custom-template'));
		expect(out[0]).toContain('> [!note] Yellow (Highlight) on [[Research/Attention.pdf#page=1]]');
	});

	it('incremental-resync: preserves commentary note and appends new annotation', () => {
		const out = codes(demo('incremental-resync'));
		expect(out[0]).toContain('My note: compare with recurrent baselines.');
	});

	it('bibtex-frontmatter: extracts YAML frontmatter and BibTeX block', () => {
		const out = codes(demo('bibtex-frontmatter'));
		expect(out[0]).toContain('citekey: vaswani2017attention');
		expect(out[0]).toContain('@article{vaswani2017attention,');
	});

	it('the demos do not mutate sample PDF specs', () => {
		const before = JSON.stringify(SAMPLE_PDF_SPECS);
		for (const f of whatProFeatures()) f.demo(document.createElement('div'));
		expect(JSON.stringify(SAMPLE_PDF_SPECS)).toBe(before);
	});
});

describe('What Pro adds: entry points', () => {
	const main = read('src/main.ts') ?? '';
	it('has one command and opens the window only from a user action', () => {
		expect(main).toContain("id: 'what-pro-adds'");
		const start = main.indexOf('async onload()');
		const end = main.indexOf('onunload()', start);
		const onload = main.slice(start, end);
		expect(onload.match(/openWhatPro\(\)/g)).toHaveLength(2);
		expect(onload).toContain('bindWhatPro(() => this.openWhatPro());');
	});
	it('has the settings button and the notice link', () => {
		expect(read('src/settings.ts')).toContain(
			'sponsorsSettingItemsWithWhatPro(this.plugin.pro, PRO_UI, () => this.plugin.openWhatPro())',
		);
		expect(read('src/pro.ts')).toContain('showProNoticeWithWhatPro(manager, lead, () => whatPro?.());');
	});
});
