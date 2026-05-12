import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button, Spinner, Switcher } from 'web-common/components';
import {
  readRenameSetting,
  rememberBatchSetting,
  rememberedBatchSetting,
  writeRenameSetting,
} from './policy';

function RenameSwitch({ value, busy, error, onToggle, retry, settings = false }) {
  const id = useId();
  return (
    <>
      <div
        className={settings ? 'form-group' : 'form-group flex-row justify-content-between align-items-center'}
      >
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
      settings
      value={value}
      busy={busy}
      error={error}
      retry={() => load()}
      onToggle={save}
    />
  );
}

export function useImportNaming(job, reviewing) {
  const id = job?.id;
  const pinned = typeof job?.renameSourceFiles === 'boolean' ? job.renameSourceFiles : null;
  const [draft, setDraft] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const value = pinned ?? (draft?.id === id ? draft?.enabled : null) ?? null;
  const error = value === null && draft?.id === id ? draft?.error : '';

  const choose = useCallback((enabled) => {
    if (!id || pinned !== null) return;
    rememberBatchSetting(id, enabled);
    setDraft({ id, enabled });
  }, [id, pinned]);

  useEffect(() => {
    if (!reviewing || !id || value !== null) return;
    const cached = rememberedBatchSetting(id);
    if (cached !== null) {
      setDraft({ id, enabled: cached });
      return;
    }
    const controller = new AbortController();
    setDraft({ id, enabled: null });
    readRenameSetting(controller.signal).then((enabled) => {
      if (!controller.signal.aborted) choose(enabled);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setDraft({ id, enabled: null, error: 'Could not read the filename setting.' });
      }
    });
    return () => controller.abort();
  }, [reviewing, id, value, choose, attempt]);

  return { value, busy: pinned !== null, error, onToggle: choose, retry: () => setAttempt((x) => x + 1) };
}

export function ImportNaming({ setting }) {
  return <RenameSwitch {...setting} />;
}
