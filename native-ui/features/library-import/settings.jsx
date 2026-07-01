import { useCallback, useEffect, useId, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Button, Spinner, Switcher } from 'web-common/components';
import { fetchLibrarySettings, updateLibrarySettings } from '../../actions';

const key = 'nasDeduplicateImports';

export default function ImportSettings() {
  const id = useId();
  const dispatch = useDispatch();
  const library = useSelector(state => state.config.defaultLibraryKey);
  const entry = useSelector(state => state.libraries[library]?.settings?.entries?.[key]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try {
      await dispatch(fetchLibrarySettings(library, key));
    } catch {
      setError('Could not read the import setting.');
    }
  }, [dispatch, library]);
  useEffect(() => { load(); }, [load]);

  async function save(enabled) {
    setSaving(true);
    setError('');
    try {
      await dispatch(updateLibrarySettings(key, enabled, library, {}));
    } catch {
      await load();
      setError('Could not confirm the import setting.');
    } finally {
      setSaving(false);
    }
  }

  return <>
    <div className="form-group">
      <label className="col-form-label" htmlFor={id}>Deduplicate Imports</label>
      <div className="switcher-container">
        {entry && !entry.isFetching
          ? <Switcher id={id} checked={entry.value !== false} disabled={saving} onToggle={save} />
          : error ? <Button id={id} className="btn-link" onClick={load}>Retry</Button> : <Spinner small />}
      </div>
    </div>
    {error && <p role="status">{error}</p>}
  </>;
}
