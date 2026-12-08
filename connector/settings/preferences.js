// The surrounding General pane, including Automatic File Importing, is upstream UI.
(async function () {
  const panel = document.getElementById('nas-server-connection');
  const status = panel.querySelector('[role=status]');
  const server = panel.querySelector('output');
  const actions = panel.querySelector('.nas-actions');
  const form = panel.querySelector('form');
  const address = form.elements.address;
  const token = form.elements.token;
  const edit = panel.querySelector('[data-edit]');
  const check = panel.querySelector('[data-check]');
  const cancel = panel.querySelector('[data-cancel]');
  const connect = form.querySelector('[type=submit]');
  let current = null;
  let generation = 0;

  function showStatus(text, connected = false) {
    status.textContent = text;
    status.dataset.connected = String(connected);
  }

  function editConnection(focus) {
    generation++;
    actions.hidden = true;
    form.hidden = false;
    address.value = current?.origin || '';
    token.value = '';
    cancel.hidden = !current;
    connect.disabled = true;
    if (focus) address.focus();
  }

  async function checkConnection() {
    const attempt = ++generation;
    check.disabled = true;
    showStatus('Checking connection…');
    try {
      const config = await NasConnection.read();
      if (!config) throw new Error('Set up a server connection.');
      await NasConnection.check(config);
      if (attempt === generation) {
        current = config;
        server.textContent = config.origin;
        showStatus('Connected', true);
      }
    } catch (error) {
      if (attempt === generation) showStatus(error.message);
    } finally {
      check.disabled = false;
    }
  }

  edit.onclick = () => editConnection(true);
  cancel.onclick = () => {
    token.value = '';
    form.hidden = true;
    actions.hidden = false;
    edit.focus();
    void checkConnection();
  };
  check.onclick = checkConnection;
  form.oninput = () => { connect.disabled = !(address.value.trim() && token.value); };
  form.onsubmit = async event => {
    event.preventDefault();
    const fields = form.querySelector('fieldset');
    fields.disabled = true;
    try {
      const config = NasConnection.validate(address.value.trim(), token.value);
      showStatus('Checking connection…');
      await NasConnection.check(config);
      await NasConnection.save(config);
      await Zotero.Connector_Browser.refreshLibraryOrigin();
      current = config;
      token.value = '';
      server.textContent = config.origin;
      form.hidden = true;
      actions.hidden = false;
      showStatus('Connected', true);
      edit.focus();
      // Refresh the worker's online state and its file-interception rules.
      Zotero.Connector.checkIsOnline().catch(Zotero.logError);
    } catch (error) {
      showStatus(error.message);
    } finally {
      fields.disabled = false;
    }
  };

  try {
    current = await NasConnection.read();
    if (current) {
      server.textContent = current.origin;
      actions.hidden = false;
      await checkConnection();
    } else {
      showStatus('Not connected');
      editConnection(false);
    }
  } catch (error) {
    showStatus(error.message);
    editConnection(false);
  }
})();
