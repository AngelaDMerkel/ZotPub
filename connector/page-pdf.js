// Runs in the article's content script, where publisher links and open shadow roots are available.
Zotero.PagePDF = {
	findURLs(doc) {
		const metadata = new Set();
		const alternates = new Set();
		const downloads = new Set();
		function add(group, value) {
			if (!value?.trim()) return;
			try {
				const url = new URL(value, doc.baseURI);
				if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
				url.hash = '';
				if (url.href !== doc.location.href.split('#')[0]) group.add(url.href);
			}
			catch {} // Ignore malformed publisher markup.
		}

		for (const meta of doc.querySelectorAll('head meta[name="citation_pdf_url" i]')) {
			add(metadata, meta.content);
		}
		for (const link of doc.querySelectorAll('head link[rel~="alternate" i][type="application/pdf" i]')) {
			add(alternates, link.getAttribute('href'));
		}

		const ignore = 'aside, footer, [role="doc-bibliography"], [role="doc-endnotes"]';
		const pdfLabel = /^(?:(?:download|view|read|open)\s+)?(?:full[- ]text\s+|article\s+|chapter\s+)?PDF(?:\s*\([^)]*\))?$/i;
		const download = /^(?:download|full[- ]text)(?: (?:article|chapter))?$/i;
		function inspect(root) {
			for (const el of root.querySelectorAll('*')) {
				if (el.shadowRoot && !el.closest(ignore)) inspect(el.shadowRoot);
				const href = el.getAttribute('href');
				if (!href || !(el.localName === 'a' || el.localName.includes('-')) || el.closest(ignore)) continue;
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
		const candidates = new Set();
		for (const group of [metadata, alternates, downloads]) {
			if (group.size === 1) candidates.add(group.values().next().value);
		}
		return [...candidates];
	},

	async save(urls, item, sessionID, progress) {
		// A translator PDF that failed in the worker can still succeed in the publisher tab.
		const alreadyTried = new Set(item.attachments.filter(a => a.snapshot === false || !a.isPrimary).map(a => a.url));
		const candidates = urls.filter(url => !alreadyTried.has(url));
		if (!candidates.length) return false;

		const previous = item.attachments.find(attachment => attachment.isPrimary && attachment.snapshot !== false);
		const file = {
			id: previous?.id || item.pagePDFID || (item.pagePDFID = Zotero.Utilities.randomString(8)),
			pagePDFSource: location.href, parentItem: item.id, title: 'Full Text PDF', mimeType: 'application/pdf',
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
