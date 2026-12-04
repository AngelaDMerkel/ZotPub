/** The official Web Library consumes its configuration from JSON script elements. */
export function shell(origin: URL, zoteroSyncAvailable = false) {
  const config = {
    userId: 1,
    zoteroSyncAvailable,
    userSlug: 'library',
    apiKey: 'local-session',
    apiConfig: {
      apiAuthorityPart: origin.host,
      apiScheme: origin.protocol.slice(0, -1),
      apiPath: 'zapi/',
      credentials: 'same-origin',
      retry: 0,
    },
    libraries: { includeMyLibrary: true, includeUserGroups: false, include: [] },
    streamingApiUrl: '',
    nasChangesUrl: '/api/changes',
    websiteUrl: origin.origin + '/',
    stylesSourceUrl: '/static/web-library/styles/styles.json',
    stylesBaseUrl: origin.origin + '/static/web-library/styles/',
    isRecognizerAvailable: false,
  };
  const links = [
    { label: 'My Library', href: '/library', active: true },
    { label: 'Import Library', href: '#nas-import' },
    { label: 'Export Library', href: '#nas-export' },
  ];
  const serialize = (data: unknown) => JSON.stringify(data).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>My Library · Zotero</title><link rel="icon" href="/static/web-library/icons/icon-192x192.png">
<link rel="stylesheet" href="/static/web-library/zotero-web-library.css"></head>
<body><div id="zotero-web-library"></div>
<script type="application/json" id="zotero-web-library-config">${serialize(config)}</script>
<script type="application/json" id="zotero-web-library-menu-config">${
    serialize({ desktop: links, mobile: links })
  }</script>
<script src="/static/web-library/zotero-web-library.js"></script></body></html>`;
}
