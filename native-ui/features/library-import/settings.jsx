import { useCallback, useEffect, useId, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Button, Spinner, Switcher } from 'web-common/components';
import { fetchLibrarySettings, updateLibrarySettings } from '../../actions';

import { SyncSetting } from '../nas-cloud-sync';

function LibrarySwitch({ setting, label, defaultValue }) {
  const id = useId();
  const compact = useSelector(state => state.device.isTouchOrSmall);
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
      <label className="col-form-label" style={compact ? {
        display:'flex', alignItems:'center', flexShrink:1, minWidth:0, minHeight:42, lineHeight:1.3, whiteSpace:'normal',
      } : undefined} htmlFor={id}>{label}</label>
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
  const compact = useSelector(state => state.device.isTouchOrSmall);
  return <>
    <LibrarySwitch setting="nasDownloadLinkedPDFs" label="Automatically Download PDFs" defaultValue={false} />
    <LibrarySwitch setting="nasRetrieveMetadata" label="Automatically Retrieve Citation Metadata" defaultValue={false} />
    <LibrarySwitch setting="nasDeduplicateImports" label="Deduplicate Imports" defaultValue={true} />
    <LibrarySwitch setting="nasAutomaticallyMergeDuplicates" label="Automatically Merge Duplicate Records" defaultValue={false} />
    <LibrarySwitch setting="nasTrashDuplicateFiles" label="Automatically Trash Duplicate Files" defaultValue={false} />
    <p style={{fontSize:12,lineHeight:1.4,margin:'8px 0 12px',opacity:0.8,paddingInline:compact ? 8 : 0}}>
      Automation applies to existing and new items in this library. You can restore duplicate files until you empty Trash. Notes and annotations stay with the kept file.
    </p>
    <SyncSetting />
  </>;
}
