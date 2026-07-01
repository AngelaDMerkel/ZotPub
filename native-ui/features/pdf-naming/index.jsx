import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button, Spinner, Switcher } from 'web-common/components';
import { readRenameSetting, writeRenameSetting } from './policy';

function RenameSwitch({ value, busy, error, onToggle, retry }) {
  const id = useId();
  return (
    <>
      <div className='form-group'>
        <label className='col-form-label' htmlFor={value === null ? undefined : id}>Rename Source Files</label>
        <div className='switcher-container'>
          {value === null
            ? error ? <Button id={id} className='btn-link' onClick={retry}>Retry</Button> : <Spinner small />
            : <Switcher id={id} checked={value} disabled={busy} onToggle={onToggle} />}
        </div>
      </div>
      {error && <p role='status'>{error}</p>}
    </>
  );
}

export function NamingSettings() {
  const [value, setValue] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const epoch = useRef(0);
  const load = useCallback(async (signal) => {
    const token = ++epoch.current;
    setError('');
    setValue(null);
    try {
      const enabled = await readRenameSetting(signal);
      if (epoch.current === token) setValue(enabled);
    } catch {
      if (epoch.current === token) setError('Could not read the filename setting.');
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => {
      epoch.current++;
      controller.abort();
    };
  }, [load]);

  async function save(enabled) {
    const token = ++epoch.current;
    setBusy(true);
    setError('');
    setValue(enabled);
    try {
      const confirmed = await writeRenameSetting(enabled);
      if (epoch.current === token) setValue(confirmed);
    } catch (err) {
      if (epoch.current !== token) return;
      // A lost response can occur after the NAS has committed the setting.
      setValue(null);
      try {
        const actual = await readRenameSetting();
        if (epoch.current === token) setValue(actual);
      } catch { /* Retry reads the authoritative setting. */ }
      if (epoch.current === token) setError(err.message || 'Could not confirm the filename setting.');
    } finally {
      if (epoch.current === token) setBusy(false);
    }
  }

  return (
    <RenameSwitch
      value={value}
      busy={busy}
      error={error}
      retry={() => load()}
      onToggle={save}
    />
  );
}
