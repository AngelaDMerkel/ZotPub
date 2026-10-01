# Chrome Connector

## Install the release

Download `zotero-connector.zip` from the latest GitHub Release and extract it to a permanent directory. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the directory containing `manifest.json`. Disable the stock Zotero Connector if you have both in the same profile.

Right-click the connector toolbar icon, choose **Options**, and open **General → Server connection**. Enter your NAS HTTPS address (for example, `https://nas.example.ts.net`) and the library token from `secrets/library-token`. Click **Connect**. The connector verifies the token before saving it in the extension’s local Chrome profile. Use **Edit connection…** to change servers or **Check connection** to verify access. HTTP is available for loopback testing.

**Automatic File Importing** lets you import citation files from websites into the connected library. Use its hostname list to manage sites you have authorized for automatic import. For updates, extract the new ZIP over the same directory and click **Reload** in Chrome.

When upgrading a server that identifies itself as `NAS-1`, reload the updated connector first. It recognizes both `NAS-1` and `zotpub` for automatic file importing.

## Build from source

To build the unpacked Manifest V3 extension yourself, run these commands from the project root. The destination should be a private directory outside the checkout.

```sh
docker build --output type=local,dest="$HOME/nas-zotero-connector" connector
```

Load and connect the generated directory using the instructions above. Existing installations paired with `connector/pair.py` continue to use their private `nas-endpoint.json` until a connection is saved in Options. For scripted pairing, run `python3 connector/pair.py DIRECTORY ORIGIN` and enter the token at the prompt.

The extension reads its pinned translators from the unpacked directory and sends saves to the paired origin. It fetches linked PDFs using the browsing session. A failed NAS save cannot fall back to the Zotero online library. The local application handles the supported capture endpoints. Other desktop integrations, such as word processor citation dialogs, require additional server capabilities.

## Source

The Dockerfile pins the [official Connector revision](https://github.com/zotero/zotero-connectors/tree/27ec478f25542a51b2091a388448ccbb407a9308) and [translator revision](https://github.com/zotero/translators/tree/b8ffbf0fae5f4017ecf6250b95072e25ca7f6d5d). The upstream Connector ships its AGPL license in `COPYING`. Each packaged translator retains its original source and license notices. The integration patches are `nas.patch` and `settings.patch`. The connection settings code lives in `settings/`.
