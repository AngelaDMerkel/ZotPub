// The upstream snapshot reader resolves relative resources against data.url. Its
// srcdoc inherits the trusted reader document's policy when createReader runs.
export function snapshotReaderData(type, url, readerDocument) {
	const directory = type === 'text/html' && url?.match(/^(?:\/groups\/[1-9]\d*)?\/files\/[\w-]+\/snapshot\//)?.[0];
	if (!directory) return {};
	const origin = readerDocument.location.origin;
	const assets = new URL('/static/web-library/', origin).href;
	const members = new URL(directory, origin).href;
	const sources = assets + ' ' + members;
	const policy = readerDocument.createElement('meta');
	policy.httpEquiv = 'Content-Security-Policy';
	policy.content = [
		"default-src 'none'", "base-uri " + members, "form-action 'none'",
		"script-src " + assets + " 'unsafe-eval' 'wasm-unsafe-eval'",
		"frame-src 'self' blob:", "worker-src " + assets + " blob:",
		"style-src " + sources + " 'unsafe-inline'", "img-src " + sources + " blob: data:",
		"font-src " + sources + " blob: data:", "media-src " + sources + " blob: data:",
		"connect-src " + sources + " blob:",
	].join('; ');
	readerDocument.head.append(policy);
	return { url: new URL(url, origin).href };
}
