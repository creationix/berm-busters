// New versions arrive from revision (https://revision.studio). Its service worker keeps the
// whole game on the device for offline play; the page reloads to a new version only at a pause.
const updates = window.appUpdate;
navigator.serviceWorker?.register('/_revision/sw.js?skip=tests/', { scope: '/' }).catch(() => {});

// The game's own service worker (sw.js) once kept these caches; clear them once.
caches?.keys().then(keys => keys.filter(k => k.startsWith('berm-busters-')).forEach(k => caches.delete(k))).catch(() => {});

/** Whether someone is in the middle of something a reload would interrupt. The app says. */
let busy = () => false;
export function setBusy(check) { busy = check; }

/** Reloads to the new version now, if there is one. */
export function updateNow() {
  if (updates?.waiting) void updates.reload();
}

/** Reloads to the new version if there is one, and nobody's in the middle of anything. */
export function updateWhenIdle() {
  if (!busy()) updateNow();
}

updates?.addEventListener('updatefound', updateWhenIdle);
