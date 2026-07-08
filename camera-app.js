/**
 * camera-app.js
 * ---------------------------------------------------------------------------
 * Core camera capture + geotagging + offline queue logic for
 * DisasterDamageCam Recorder.
 *
 * Flow:
 *  1. Request rear camera access and show a live preview.
 *  2. On shutter tap: grab a frame, attach the best available GPS fix,
 *     and save it into IndexedDB (DB: DisasterReportsDB, store: pending_uploads).
 *  3. The Offline Queue Dashboard (offline-queue-dashboard.js) reads from the
 *     same store, so the counter updates the moment a photo is saved.
 *  4. Sync (manual button, or automatically when connectivity returns) POSTs
 *     each queued photo to UPLOAD_ENDPOINT and removes it from the queue on
 *     success.
 *
 * >>> IMPORTANT: set UPLOAD_ENDPOINT to your real backend URL before this
 *     goes to field use. Until then, Sync will simulate success locally so
 *     you can test the full save -> queue -> sync -> clear flow end to end.
 * ---------------------------------------------------------------------------
 */

const DB_NAME = 'DisasterReportsDB';
const STORE_NAME = 'pending_uploads';
const DB_VERSION = 1;

// TODO: point this at your real upload endpoint (e.g. your LEYECO backend).
// Until set, uploads are simulated so you can test the full flow offline.
const UPLOAD_ENDPOINT = null; // e.g. 'https://your-server.example.com/api/reports'

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function savePendingReport(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).add(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function deletePendingReport(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ------------------------------------------------------------------ *
 *  UI helpers
 * ------------------------------------------------------------------ */

const toastEl = document.getElementById('toast');
let toastTimer = null;

function showToast(message, isError = false) {
  clearTimeout(toastTimer);
  toastEl.textContent = message;
  toastEl.className = 'toast show' + (isError ? ' error' : '');
  toastTimer = setTimeout(() => {
    toastEl.className = 'toast';
  }, 2600);
}

const gpsDot = document.getElementById('gps-dot');
const gpsLabel = document.getElementById('gps-label');

// Accuracy thresholds, in meters. "good" is tight enough to trust for
// pinpointing a damage site, "fair" is usable but worth a note, "poor"
// means the pin could be a block or more off.
const ACCURACY_GOOD_M = 15;
const ACCURACY_FAIR_M = 50;

function classifyAccuracy(accuracyMeters) {
  if (accuracyMeters == null) return 'unknown';
  if (accuracyMeters <= ACCURACY_GOOD_M) return 'good';
  if (accuracyMeters <= ACCURACY_FAIR_M) return 'fair';
  return 'poor';
}

function setGpsState(state, accuracyMeters) {
  // state: 'searching' | 'locked' | 'unavailable'
  let dotClass = '';
  let label = 'GPS unavailable';

  if (state === 'searching') {
    dotClass = 'searching';
    label = 'Locating…';
  } else if (state === 'locked') {
    const quality = classifyAccuracy(accuracyMeters);
    const roundedAcc = accuracyMeters != null ? Math.round(accuracyMeters) : '?';
    dotClass = quality === 'good' ? 'locked' : quality === 'fair' ? 'fair' : 'poor';
    const qualityLabel = quality === 'good' ? 'Good' : quality === 'fair' ? 'Fair' : 'Weak';
    label = `${qualityLabel} \u00b1${roundedAcc}m`;
  }

  gpsDot.className = 'gps-dot ' + dotClass;
  gpsLabel.textContent = label;
}

/* ------------------------------------------------------------------ *
 *  Geolocation — grab the best fix available, don't block capture on it
 * ------------------------------------------------------------------ */

let lastKnownPosition = null;

function startWatchingLocation() {
  if (!('geolocation' in navigator)) {
    setGpsState('unavailable');
    return;
  }
  setGpsState('searching');
  navigator.geolocation.watchPosition(
    (pos) => {
      lastKnownPosition = pos;
      setGpsState('locked', pos.coords.accuracy);
    },
    () => {
      setGpsState('unavailable');
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 }
  );
}

/* ------------------------------------------------------------------ *
 *  Camera setup
 * ------------------------------------------------------------------ */

const video = document.getElementById('camera-video');
const canvas = document.getElementById('capture-canvas');
const shutterBtn = document.getElementById('shutter-btn');
const cameraHint = document.getElementById('camera-hint');
const resetLink = document.getElementById('reset-link');

let currentStream = null;

async function startCamera() {
  try {
    currentStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    });
    video.srcObject = currentStream;
    cameraHint.hidden = true;
    shutterBtn.disabled = false;
  } catch (err) {
    cameraHint.hidden = false;
    cameraHint.textContent =
      'Camera access denied or unavailable. Check your browser\'s site permissions and reload.';
    shutterBtn.disabled = true;
    console.error('Camera error:', err);
  }
}

function stopCamera() {
  if (currentStream) {
    currentStream.getTracks().forEach((t) => t.stop());
    currentStream = null;
  }
}

resetLink.addEventListener('click', (e) => {
  e.preventDefault();
  stopCamera();
  startCamera();
});

/* ------------------------------------------------------------------ *
 *  Geo-stamp — burns timestamp + coordinates into the bottom of the photo
 * ------------------------------------------------------------------ */

function formatTimestamp(ts) {
  const d = new Date(ts);
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
}

function formatCoordsLine(coords) {
  if (coords.lat == null || coords.lng == null) {
    return 'GPS: unavailable at capture time';
  }
  const acc = coords.accuracy != null ? ` (\u00b1${Math.round(coords.accuracy)}m)` : '';
  return `Lat ${coords.lat.toFixed(6)}, Lng ${coords.lng.toFixed(6)}${acc}`;
}

function drawGeoStamp(ctx, width, height, timestamp, coords) {
  const line1 = formatTimestamp(timestamp);
  const line2 = formatCoordsLine(coords);

  const fontSize = Math.max(16, Math.round(width * 0.032));
  const padding = Math.round(fontSize * 0.6);
  const bandHeight = fontSize * 2 + padding * 3;

  // Semi-transparent dark band so text stays readable over any background.
  ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.fillRect(0, height - bandHeight, width, bandHeight);

  ctx.fillStyle = '#ffffff';
  ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
  ctx.textBaseline = 'top';
  ctx.fillText(line1, padding, height - bandHeight + padding, width - padding * 2);
  ctx.fillText(line2, padding, height - bandHeight + padding * 2 + fontSize, width - padding * 2);
}

/* ------------------------------------------------------------------ *
 *  Capture -> geotag -> save
 * ------------------------------------------------------------------ */

function waitForVideoReady() {
  // On some devices the shutter can be tapped a beat before the video
  // element actually has a decoded frame ready (videoWidth is still 0),
  // which produces a blank/invalid canvas and breaks capture downstream.
  if (video.videoWidth > 0 && video.videoHeight > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Camera frame not ready (timed out)')), 3000);
    video.addEventListener('loadedmetadata', () => {
      clearTimeout(timeout);
      resolve();
    }, { once: true });
  });
}

shutterBtn.addEventListener('click', async () => {
  if (!currentStream) return;
  shutterBtn.disabled = true;

  try {
    await waitForVideoReady();

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    const timestamp = Date.now();
    const coords = lastKnownPosition
      ? {
          lat: lastKnownPosition.coords.latitude,
          lng: lastKnownPosition.coords.longitude,
          accuracy: lastKnownPosition.coords.accuracy
        }
      : { lat: null, lng: null, accuracy: null };

    // Burn the timestamp + coordinates into the image itself, below the photo.
    drawGeoStamp(ctx, canvas.width, canvas.height, timestamp, coords);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) resolve(b); else reject(new Error('Canvas produced an empty image'));
      }, 'image/jpeg', 0.85);
    });

    // Store as an ArrayBuffer rather than a raw Blob. Some Android WebViews
    // (older OEM builds especially) throw a DataCloneError when a Blob is
    // put directly into IndexedDB — ArrayBuffers are universally safe to
    // store and are just as easy to turn back into a Blob when uploading.
    const buffer = await blob.arrayBuffer();
    const filename = `report_${timestamp}.jpg`;

    await savePendingReport({
      filename,
      imageBuffer: buffer,
      mimeType: 'image/jpeg',
      timestamp,
      ...coords
    });

    if (coords.lat === null) {
      showToast('Saved — no GPS fix yet, location missing.', true);
    } else {
      const quality = classifyAccuracy(coords.accuracy);
      showToast(
        quality === 'poor'
          ? 'Saved. GPS accuracy is weak — consider retaking outdoors.'
          : 'Report saved locally. Queued for upload.'
      );
    }

    if (window.disasterQueueDashboard) {
      window.disasterQueueDashboard.notifyChanged();
    }

    // Try an opportunistic sync if we're already online — harmless no-op
    // if UPLOAD_ENDPOINT isn't configured yet.
    if (navigator.onLine) {
      syncPendingUploads();
    }
  } catch (err) {
    console.error('Capture failed:', err);
    // Surface the real reason so it can be reported back precisely, instead
    // of a generic message that hides what actually broke.
    showToast(`Capture failed: ${err.message || 'unknown error'}`, true);
  } finally {
    shutterBtn.disabled = false;
  }
});

/* ------------------------------------------------------------------ *
 *  Sync logic — shared by the manual button and auto-sync-on-reconnect
 * ------------------------------------------------------------------ */

let isSyncing = false;

async function syncPendingUploads(records) {
  if (isSyncing) return true;
  isSyncing = true;

  try {
    const db = await openDb();
    const pending = records || await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    if (pending.length === 0) return true;

    let allSucceeded = true;

    for (const record of pending) {
      try {
        if (UPLOAD_ENDPOINT) {
          const blob = new Blob([record.imageBuffer], { type: record.mimeType || 'image/jpeg' });
          const formData = new FormData();
          formData.append('file', blob, record.filename);
          formData.append('timestamp', record.timestamp);
          formData.append('lat', record.lat ?? '');
          formData.append('lng', record.lng ?? '');
          formData.append('accuracy', record.accuracy ?? '');

          const res = await fetch(UPLOAD_ENDPOINT, { method: 'POST', body: formData });
          if (!res.ok) throw new Error(`Server responded ${res.status}`);
        } else {
          // No backend configured yet — simulate a short upload delay so the
          // sync UI can be tested end to end.
          await new Promise((r) => setTimeout(r, 400));
        }

        await deletePendingReport(record.id);
      } catch (err) {
        console.error('Upload failed for', record.filename, err);
        allSucceeded = false;
      }
    }

    return allSucceeded;
  } finally {
    isSyncing = false;
    if (window.disasterQueueDashboard) {
      window.disasterQueueDashboard.notifyChanged();
    }
  }
}

// Auto-attempt sync the moment connectivity returns, per the dashboard's
// promise to the user ("automatically upload the moment you regain signal").
window.addEventListener('online', () => {
  syncPendingUploads();
});

/* ------------------------------------------------------------------ *
 *  Wire up the Offline Queue Dashboard
 * ------------------------------------------------------------------ */

window.disasterQueueDashboard = new OfflineQueueDashboard({
  mountEl: document.getElementById('queue-dashboard'),
  dbName: DB_NAME,
  storeName: STORE_NAME,
  onManualSync: (records) => syncPendingUploads(records)
});

/* ------------------------------------------------------------------ *
 *  Boot
 * ------------------------------------------------------------------ */

startWatchingLocation();
startCamera();

// Register the service worker for basic offline app-shell caching.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((err) => {
      console.warn('Service worker registration failed:', err);
    });
  });
}
