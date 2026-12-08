// Runs in the article's content script, where publisher links and open shadow roots are available.
Zotero.PagePDF = {
	async pageURLs(doc, sourcePage) {
		if (doc.location.href !== sourcePage) return [];
		const frames = await Zotero.Connector_Browser.getPDFChildFrames(sourcePage).catch(() => []);
		return doc.location.href === sourcePage ? this.findURLs(doc, frames) : [];
	},

	addURL(group, value, doc) {
		if (!value?.trim()) return;
		try {
			const url = new URL(value, doc.baseURI);
			if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
			url.hash = '';
			if (url.href !== doc.location.href.split('#')[0]) group.add(url.href);
		}
		catch {} // Ignore malformed publisher markup.
	},

	declaredURLs(doc) {
		const metadata = new Set(), alternates = new Set();
		for (const meta of doc.querySelectorAll('head meta[name="citation_pdf_url" i]')) {
			this.addURL(metadata, meta.content, doc);
		}
		for (const link of doc.querySelectorAll('head link[rel~="alternate" i][type="application/pdf" i]')) {
			this.addURL(alternates, link.getAttribute('href'), doc);
		}
		return [metadata, alternates].filter(group => group.size === 1).map(group => group.values().next().value);
	},

	findURLs(doc, frames = []) {
		const downloads = new Set(), embedded = new Set();
		const add = (group, value) => this.addURL(group, value, doc);
		const ignore = 'aside, footer, [role="doc-bibliography"], [role="doc-endnotes"]';
		const pdfLabel = /^(?:(?:download|view|read|open)\s+)?(?:full[- ]text\s+|article\s+|chapter\s+)?PDF(?:\s*\([^)]*\))?$/i;
		const download = /^(?:download|full[- ]text)(?: (?:article|chapter))?$/i;
		function inspect(root) {
			for (const el of root.querySelectorAll('*')) {
				if (el.shadowRoot && !el.closest(ignore)) inspect(el.shadowRoot);
				if (el.closest(ignore)) continue;
				if (['iframe', 'embed', 'object'].includes(el.localName)) {
					const src = el.getAttribute(el.localName === 'object' ? 'data' : 'src');
					if (!src) continue;
					try {
						const url = new URL(src, doc.baseURI);
						url.hash = '';
						const observed = frames.filter(frame => frame.sourceURL === url.href);
						if (observed.length) {
							for (const frame of observed) add(embedded, frame.url);
						}
						else if (/\.pdf$/i.test(url.pathname)
								|| el.getAttribute('type')?.toLowerCase() === 'application/pdf') add(embedded, url.href);
					}
					catch {} // The viewer can have a non-URL source.
					continue;
				}
				const href = el.getAttribute('href');
				if (!href || !(el.localName === 'a' || el.localName.includes('-'))) continue;
				const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('a11y-label') || el.textContent)
					.trim().replace(/\s+/g, ' ');
				if (pdfLabel.test(label) || (download.test(label)
					&& (el.getAttribute('type')?.toLowerCase() === 'application/pdf'
						|| /(?:\/pdf(?:\/|[?#]|$)|\.pdf(?:[?#]|$))/i.test(href)))) {
					add(downloads, href);
				}
			}
		}
		if (doc.body) inspect(doc.body);
		// A repeated download link can name the same file. Several different downloads
		// at one level (e.g. a table of contents) do not identify the current citation.
		const candidates = new Set(this.declaredURLs(doc));
		for (const group of [downloads, embedded]) {
			if (group.size === 1) candidates.add(group.values().next().value);
		}
		return [...candidates];
	},

	matchingURL(attachment, urls, baseURI) {
		if (!urls.length || !attachment.url) return;
		try {
			const url = new URL(attachment.url, baseURI).href.split('#')[0];
			if (urls.includes(url)) return url;
		} catch {} // Ignore malformed translator URLs.
	},

	async saveTranslatorAttachment(attachment, sessionID, retryURLs, sourcePage) {
		try {
			await Zotero.ItemSaver.saveAttachmentToZotero(attachment, sessionID);
		} catch (error) {
			const url = this.matchingURL(attachment, retryURLs, sourcePage);
			if (!url || location.href !== sourcePage || attachment.mimeType?.toLowerCase() !== 'application/pdf') throw error;
			// Retry this file in the publisher tab using its own title and upload receipt.
			await Zotero.ItemSaver.saveAttachmentToZotero({...attachment, url, pagePDFSource:sourcePage}, sessionID);
		}
	},

	// Only substitute an identifiable article PDF. Independently named files and
	// supporting materials must still travel through the normal attachment loop.
	primary(item, urls = [], baseURI, doc) {
		const resolved = item.attachments.find(a => a.isOpenAccess && a.isPrimary);
		if (resolved) return resolved;
		const supporting = /\b(?:suppl?\.?|supplement\w*|supporting|appendix|appendices|dataset)\b|^(?:table|fig(?:ure)?\.?)\s+(?:S?\d+\b|of contents\b)/i;
		const pdfs = item.attachments.filter(a => a.mimeType?.toLowerCase() === 'application/pdf'
			&& a.snapshot !== false && !supporting.test(a.title || ''));
		const named = pdfs.filter(a => a.title === item.title || /\bfull[- ]?text(?: pdf)?$/i.test(a.title)
			|| /^(?:(?:article|publisher|preprint|accepted manuscript|published version)\s*)?pdf$|^(?:pdf version|accepted manuscript|published version|application\/pdf attachment)$/i.test(a.title));
		if (named.length === 1) return named[0];
		// An iframe may show a table alongside the article. Use its URL to disambiguate
		// article editions, or to confirm the sole remaining, site-specific PDF.
		if (!named.length && pdfs.length > 1) {
			if (!urls.length || !doc || doc.location.href !== baseURI) return;
			// With several independently named files, only the article's declared PDF identifies a replacement.
			const declared = this.declaredURLs(doc);
			urls = urls.filter(url => declared.includes(url));
		}
		const advertised = (named.length ? named : pdfs).filter(a => this.matchingURL(a, urls, baseURI));
		return advertised.length === 1 ? advertised[0] : undefined;
	},

	async save(urls, item, sessionID, progress, sourcePage, previous = this.primary(item)) {
		if (location.href !== sourcePage) return false;
		// A translator PDF that failed in the worker can still succeed in the publisher tab.
		const alreadyTried = new Set(item.attachments.filter(a => a !== previous).map(a => this.matchingURL(a, urls, sourcePage)));
		const candidates = urls.filter(url => !alreadyTried.has(url));
		if (!candidates.length) return false;

		const file = {
			id: previous?.id || item.pagePDFID || ('page-pdf-' + item.id),
			pagePDFSource: sourcePage, parentItem: item.id, title: 'Full Text PDF', mimeType: 'application/pdf',
			isPrimary: true,
		};
		let error;
		progress(file, 0);
		for (const url of candidates) {
			file.url = url;
			Zotero.ItemSaver.prototype._setAttachmentReferer(file);
			try {
				await Zotero.ItemSaver.saveAttachmentToZotero(file, sessionID);
			}
			catch (e) {
				error = e;
				continue;
			}
			if (previous) item.attachments[item.attachments.indexOf(previous)] = file;
			else item.attachments.push(file);
			item.hasPrimaryAttachment = true;
			progress(file, 100);
			return true;
		}
		progress(file, false, error);
		return false;
	},
};
