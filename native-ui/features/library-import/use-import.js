import { NasError, request } from '../nas-http.js';
import { waitForRenameSettingSave } from '../nas-pdf-naming/policy';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createJob,
  jobURL,
  pauseForPoll,
  readFolder,
  rememberedJob,
  upload,
} from './transport';

const initial = { page: 'closed', job: null, message: '', percent: 0, label: '' };
const fileURL = (id, path) => jobURL(id, '/file?' + new URLSearchParams({ path }));

export default function useDirectoryImport() {
  const [view, setView] = useState(initial);
  const selectedSource = useRef(null);
  const jobId = useRef(null);
  const active = useRef(null);
  const approvedImport = useRef(null);

  const change = useCallback((update) => setView((previous) => ({ ...previous, ...update })), []);
  const stop = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);

  const run = useCallback(async (operation, onError) => {
    stop();
    const controller = new AbortController();
    active.current = controller;
    try {
      await operation(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        if (err.status === 404) {
          jobId.current = null;
          rememberedJob(null);
        }
        if (onError) onError(err);
        else change({
          page: err.status === 0 && jobId.current ? 'paused' : 'problem',
          message: err.message || 'Import could not continue.',
        });
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, [stop, change]);

  const waitForJob = useCallback(async (job, signal) => {
    while (['scanning', 'importing'].includes(job.phase)) {
      signal.throwIfAborted();
      change({
        page: job.phase === 'scanning' ? 'scan' : 'commit',
        job,
        label: job.phase === 'scanning' ? 'Checking the Zotero database…' : 'Importing and verifying…',
      });
      await pauseForPoll(signal);
      job = await request(jobURL(job.id, '?poll=1'), 'GET', signal);
    }
    signal.throwIfAborted();
    return job;
  }, [change]);

  const showJob = useCallback((job, locating = false) => {
    if (job.phase === 'error') {
      change({
        page: ['interrupted', 'duplicates_changed'].includes(job.error?.code) ? 'paused' : 'problem',
        message: job.error?.message || 'The import could not be verified.',
        job,
      });
    } else if (job.phase === 'done') {
      change({ page: 'done', message: '', job });
    } else if (job.phase === 'review') {
      change({ page: locating && job.missing.length ? 'resolve' : 'review', message: '', job });
    } else {
      change({ page: 'paused', message: 'Select the original Zotero folder to resume.', job });
    }
  }, [change]);

  const open = useCallback(() => {
    const id = jobId.current || rememberedJob();
    if (!id) {
      change({ ...initial, page: 'choose' });
      return;
    }
    jobId.current = id;
    change({ page: 'scan', message: '', label: 'Checking import status…' });
    run(async (signal) => {
      const job = await request(jobURL(id), 'GET', signal);
      showJob(await waitForJob(job, signal));
    }, (err) => change({ page: err.status === 404 ? 'choose' : 'paused', message: err.message }));
  }, [change, run, showJob, waitForJob]);

  const hide = useCallback(() => {
    stop();
    change({ page: 'closed' });
  }, [stop, change]);

  const cancel = useCallback(() => {
    const id = jobId.current;
    if (!id) return;
    jobId.current = null;
    approvedImport.current = null;
    rememberedJob(null);
    selectedSource.current = null;
    // A committed import continues on the NAS even if this tab disconnects.
    request(jobURL(id), 'DELETE').catch(() => {});
  }, []);

  const scan = useCallback(async (id, signal, locating = false) => {
    change({ page: 'scan', label: 'Checking the Zotero database…', message: '' });
    const job = await request(jobURL(id, '/scan'), 'POST', signal);
    showJob(await waitForJob(job, signal), locating);
  }, [change, showJob, waitForJob]);

  const transfer = useCallback(async (id, signal) => {
    const status = await waitForJob(await request(jobURL(id), 'GET', signal), signal);
    const approval = approvedImport.current;
    if (
      status.phase !== 'review' || approval?.id !== id ||
      status.missing.some((file) => !approval.missingKeys.has(file.scopeKey || file.key))
    ) {
      showJob(status);
      return;
    }
    const remaining = status.remaining;
    if (remaining.length && !selectedSource.current) {
      change({ page: 'reselect', job: status, message: 'Select the original Zotero folder to resume.' });
      return;
    }
    const total = status.required.reduce((sum, rec) => sum + rec.size, 0);
    let accepted = Math.max(0, total - remaining.reduce((sum, rec) => sum + rec.size, 0));
    const progress = (bytes) =>
      change({ percent: total ? Math.min(100, Math.floor(100 * bytes / total)) : 0 });
    change({ page: 'progress', label: 'Copying documents', message: '', job: status });
    progress(accepted);
    for (const entry of remaining) {
      signal.throwIfAborted();
      const file = selectedSource.current?.files.get(entry.path);
      if (!file || file.size !== entry.size) {
        selectedSource.current = null;
        change({
          page: 'reselect',
          message: 'The source files changed. Select the original Zotero folder.',
          job: status,
        });
        return;
      }
      await upload(fileURL(id, entry.path), file, signal, (bytes) => progress(accepted + bytes));
      accepted += file.size;
      progress(accepted);
    }
    await waitForRenameSettingSave();
    signal.throwIfAborted();
    change({ page: 'commit', label: 'Importing and verifying…' });
    const options = status.missing.length ? { allowMissing: true } : undefined;
    // Closing the dialog at this point should only stop polling the approved import.
    const job = await request(jobURL(id, '/start'), 'POST', undefined, options);
    showJob(await waitForJob(job, signal));
  }, [change, showJob, waitForJob]);

  const choose = useCallback((files, resume = false) =>
    run(async (signal) => {
      const source = readFolder(files);
      selectedSource.current = source;
      change({ page: 'scan', label: 'Checking the Zotero database…', message: '' });
      if (!resume && jobId.current) {
        await request(jobURL(jobId.current), 'DELETE', signal).catch((err) => {
          if (err.status !== 404) throw err;
        });
        jobId.current = null;
        rememberedJob(null);
      }
      let id = jobId.current;
      if (!id) {
        const created = await createJob(source, signal);
        id = created.id;
        jobId.current = id;
        rememberedJob(id);
      }
      await upload(fileURL(id, 'zotero.sqlite'), source.files.get('zotero.sqlite'), signal);
      if (resume && approvedImport.current?.id === id) await transfer(id, signal);
      else {
        approvedImport.current = null;
        await scan(id, signal);
      }
    }), [change, run, scan, transfer]);

  const start = useCallback((reviewedJob) => {
    // A retry may reuse this tab's choice only for the missing files shown at review.
    approvedImport.current = {
      id: reviewedJob.id,
      missingKeys: new Set(reviewedJob.missing.map((f) => f.scopeKey || f.key)),
    };
    return run((signal) => transfer(reviewedJob.id, signal));
  }, [run, transfer]);
  const pause = useCallback((recovery = false) => {
    stop();
    change(
      recovery
        ? { page: 'resolve', message: 'Transfer paused. Locate the file to retry.' }
        : { page: 'paused', message: 'Transfer paused.' },
    );
  }, [change, stop]);

  const retry = useCallback(() =>
    run(async (signal) => {
      const id = jobId.current;
      if (!id) {
        change({ page: 'choose', message: '' });
        return;
      }
      const job = await request(jobURL(id), 'GET', signal);
      if (job.phase === 'error' && ['interrupted', 'duplicates_changed'].includes(job.error?.code)) {
        // Reuse staged bytes and return to review for fresh import consent.
        approvedImport.current = null;
        await scan(id, signal);
      } else if (job.phase === 'source') {
        if (selectedSource.current) {
          await upload(
            fileURL(id, 'zotero.sqlite'),
            selectedSource.current.files.get('zotero.sqlite'),
            signal,
          );
          await scan(id, signal);
        } else change({ page: 'reselect', job, message: 'Select the original Zotero folder to resume.' });
      } else if (job.phase === 'review' && approvedImport.current?.id === id) {
        await transfer(id, signal);
      } else showJob(await waitForJob(job, signal));
    }), [change, run, scan, transfer, showJob, waitForJob]);

  const recover = useCallback((doc, file) =>
    run(async (signal) => {
      const id = jobId.current;
      const expectedName = doc.kind === 'webdav' ? doc.key + '.zip' : doc.name;
      if (file.name.normalize('NFC') !== expectedName.normalize('NFC')) {
        throw new NasError('Select ' + expectedName + '.');
      }
      const params = new URLSearchParams({
        kind: doc.kind,
        name: file.name.normalize('NFC'),
        size: String(file.size),
      });
      change({ page: 'recovery-upload', label: file.name, percent: 0, message: '' });
      await upload(
        jobURL(id, '/resolutions/' + encodeURIComponent(doc.scopeKey || doc.key) + '?' + params),
        file,
        signal,
        (n) => change({ percent: file.size ? Math.floor(100 * n / file.size) : 0 }),
      );
      await scan(id, signal, true);
    }, (err) => change({ page: 'resolve', message: err.message })), [change, run, scan]);

  useEffect(() => stop, [stop]);

  const rescan = useCallback(() => run((signal) => scan(jobId.current, signal, true)), [run, scan]);

  return { view, change, open, hide, cancel, choose, start, pause, retry, recover, rescan };
}
