# Chrome Connector

Build the unpacked Manifest V3 extension from the project root. The destination should be a private directory outside the checkout.

```sh
docker build --output type=local,dest="$HOME/nas-zotero-connector" connector
python3 connector/pair.py "$HOME/nas-zotero-connector" https://nas.example.ts.net
```

Enter the library's bearer token when prompted. For a local test, use the loopback HTTP origin printed by the app. To read the token from a file, append `--token-file /path/to/token`. Pairing creates a private `nas-endpoint.json` in the unpacked directory. Keep this paired copy on your computer. Run the pairing command again after a token or hostname change and reload the extension.

In Chrome, open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the generated directory. The extension uses the existing Zotero Connector toolbar and collection chooser. Disable the stock Connector in that browser profile if both extensions are installed.

The extension reads its pinned translators from the unpacked directory and sends saves to the paired origin. It fetches linked PDFs using the browsing session. A failed NAS save cannot fall back to the Zotero online library. The local application handles the supported capture endpoints. Other desktop integrations, such as word processor citation dialogs, require additional server capabilities.

## Source

The Dockerfile pins the [official Connector revision](https://github.com/zotero/zotero-connectors/tree/27ec478f25542a51b2091a388448ccbb407a9308) and [translator revision](https://github.com/zotero/translators/tree/b8ffbf0fae5f4017ecf6250b95072e25ca7f6d5d). The upstream Connector ships its AGPL license in `COPYING`. Each packaged translator retains its original source and license notices. The local changes to the Connector are in `nas.patch`.
