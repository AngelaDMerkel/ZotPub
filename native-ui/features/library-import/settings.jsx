import { useCallback, useEffect, useId, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Button, Spinner, Switcher } from 'web-common/components';
import { fetchLibrarySettings, updateLibrarySettings } from '../../actions';

import { SyncSetting } from '../nas-cloud-sync';

function LibrarySwitch({ setting, label, defaultValue }) {
  const id = useId();
  const dispatch = useDispatch();
  const library = useSelector(state => state.current.libraryKey || state.config.defaultLibraryKey);
  const entry = useSelector(state => state.libraries[library]?.settings?.entries?.[setting]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try {
      await dispatch(fetchLibrarySettings(library, setting));
    } catch {
      setError('Could not read the library setting.');
    }
  }, [dispatch, library, setting]);
  useEffect(() => { load(); }, [load]);

  async function save(enabled) {
    setSaving(true);
    setError('');
    try {
      await dispatch(updateLibrarySettings(setting, enabled, library, {}));
    } catch {
      await load();
      setError('Could not confirm the library setting.');
    } finally {
      setSaving(false);
    }
  }

  return <>
    <div className="form-group">
      <label className="col-form-label" htmlFor={id}>{label}</label>
      <div className="switcher-container">
        {entry && !entry.isFetching
          ? <Switcher id={id} checked={entry.value ?? defaultValue} disabled={saving} onToggle={save} />
          : error ? <Button id={id} className="btn-link" onClick={load}>Retry</Button> : <Spinner small />}
      </div>
    </div>
    {error && <p role="status">{error}</p>}
  </>;
}

export default function ImportSettings() {
  return <>
    <LibrarySwitch setting="nasDownloadLinkedPDFs" label="Download Linked PDFs" defaultValue={false} />
    <LibrarySwitch setting="nasDeduplicateImports" label="Deduplicate Imports" defaultValue={true} />
    <LibrarySwitch setting="nasAutomaticallyMergeDuplicates" label="Automatically Merge Duplicates" defaultValue={false} />
    <SyncSetting />
  </>;
}
