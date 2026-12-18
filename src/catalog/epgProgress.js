/**
 * Small event hub for live EPG import progress.
 * Kept separate from the settings screen so background and manual refreshes
 * can report the same real transfer and storage stages.
 */
const listeners = [];

export function onEpgProgress(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.push(listener);
  return () => {
    const index = listeners.indexOf(listener);
    if (index >= 0) listeners.splice(index, 1);
  };
}

export function emitEpgProgress(progress) {
  listeners.slice().forEach((listener) => {
    try { listener(progress); } catch (error) { console.warn('EPG progress listener failed', error); }
  });
}
