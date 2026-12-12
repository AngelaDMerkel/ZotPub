# Chrome Connector

## Install the release

Download `zotero-connector.zip` from the latest GitHub Release and extract it to a permanent directory. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the directory containing `manifest.json`. Disable the stock Zotero Connector if you have both in the same profile.

Right-click the connector toolbar icon, choose **Options**, and open **General → Server connection**. Enter the base address for your Web Library (for example, `http://nas.example.ts.net` through Tailscale Serve or `https://nas.example.ts.net`) and the `LIBRARY_TOKEN` value from your deployment’s `.env`. Click **Connect**. The connector verifies the token before saving it in the extension’s local Chrome profile. Use **Edit connection…** to change servers or **Check connection** to verify access. If you change servers during a save, reload the source page to start a capture on the new server.

**Automatic File Importing** lets you import citation files from websites into the connected library. Use its hostname list to manage sites you have authorized for automatic import. For updates, extract the new ZIP over the same directory and click **Reload** in Chrome.

## Build from source

To build the unpacked Manifest V3 extension yourself, run these commands from the project root. The destination should be a private directory outside the checkout.

```sh
docker build --output type=local,dest="$HOME/nas-zotero-connector" connector
```

Load and connect the generated directory using the instructions above. Existing installations paired with `connector/pair.py` continue to use their private `nas-endpoint.json` until a connection is saved in Options. For scripted pairing, run `python3 connector/pair.py DIRECTORY ORIGIN` and enter the token at the prompt. In an unpacked release, use the included `pair.py`. For internationalized hostnames, use Python 3.10 or newer, or supply the ASCII (Punycode) spelling.

The extension reads its pinned translators from the unpacked directory and sends saves to the paired origin. It uses the browsing session to fetch attachments supplied by the translator, including PDFs. When only generic translators match the page, the Connector also checks the publisher’s same-origin canonical URL for an article translator. For a translated citation with a DOI, the NAS first sends the DOI to Zotero’s public open-access resolver and tries the returned locations. If no complete PDF is available, the Connector tries the translator’s attachment in the browser. For a single article it also checks the current page’s PDF metadata, download links and unambiguous embedded PDF. A standalone PDF opened directly saves the file being viewed. Capture destinations are My Library and its collections. Capture is disabled in personal and group views of the paired Web Library. A failed NAS save cannot fall back to the Zotero online library. The local application handles the supported capture endpoints. Other desktop integrations, such as word processor citation dialogs, require additional server capabilities.

When **Automatically Download PDFs** is enabled, open the publisher in the Chrome profile with the paired Connector and complete any access check there. The Connector checks pending links once a minute. For a citation without a PDF link, open its exact saved article URL. The Connector uses the existing page detector when that page identifies a single PDF on the same origin. For groups, select the linked attachment or reference in the paired Web Library. The NAS verifies discovered documents before filing them. Publisher cookies stay in the browser.

## Source

The Dockerfile pins the [official Connector revision](https://github.com/zotero/zotero-connectors/tree/27ec478f25542a51b2091a388448ccbb407a9308) and [translator revision](https://github.com/zotero/translators/tree/b8ffbf0fae5f4017ecf6250b95072e25ca7f6d5d). The upstream Connector ships its AGPL license in `COPYING`. Each packaged translator retains its original source and license notices. The integration patches are `nas.patch`, `settings.patch`, `page-pdf.patch`, `linked-pdfs.patch`, `library-page.patch` and `open-access-pdf.patch`. The connection settings code lives in `settings/`.

The pairing script validates Unicode hostnames offline with the bundled [uts46 0.2.0 wheel](https://pypi.org/project/uts46/0.2.0/). Its MIT license is included in the wheel. The upstream wheel’s SHA-256 is `78faa09204bba3496b12178ddae48e547393afddc591f3c42fe273a10ba8a6a3`.
