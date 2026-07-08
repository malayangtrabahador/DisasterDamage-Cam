/**
 * offline-queue-dashboard.js
 * ---------------------------------------------------------------------------
 * Standalone, dependency-free Offline Queue Dashboard for the disaster
 * reporting PWA. Drop this file next to your other JS files and include it
 * with a single <script src="offline-queue-dashboard.js"></script> tag —
 * no build step, no CDN, no framework required.
 *
 * WHAT IT DOES
 *  1. Offline/Online badge      -> driven by navigator.onLine + window events
 *                                   (event-driven, no polling => near-zero battery cost)
 *  2. Pending queue counter     -> counts records in your IndexedDB
 *                                   "pending_uploads" object store
 *  3. Warning message           -> shown only when offline AND queue > 0
 *  4. Manual sync button        -> disabled offline, calls your upload function
 *                                   when online and tapped
 *
 * HOW TO WIRE IT INTO YOUR EXISTING PAGE
 * ---------------------------------------------------------------------------
 *  <div id="queue-dashboard"></div>
 *  <script src="offline-queue-dashboard.js"></script>
 *  <script>
 *    const dashboard = new OfflineQueueDashboard({
 *      mountEl: document.getElementById('queue-dashboard'),
 *      dbName: 'DisasterReportsDB',      // <-- your IndexedDB database name
 *      storeName: 'pending_uploads',     // <-- your object store name
 *      onManualSync: async (pendingRecords) => {
 *        // pendingRecords is an array of the raw records from your store.
 *        // Return true on success, false on failure.
 *        return await yourUploadFunction(pendingRecords);
 *      }
 *    });
 *
 *    // Call this right after your camera code saves a new pending photo,
 *    // or after a successful upload deletes one — keeps the counter live
 *    // without any polling loop.
 *    dashboard.notifyChanged();
 *  </script>
 * ---------------------------------------------------------------------------
 */

class OfflineQueueDashboard {
  constructor(options) {
    this.mountEl = options.mountEl;
    this.dbName = options.dbName || 'DisasterReportsDB';
    this.storeName = options.storeName || 'pending_uploads';
    this.onManualSync = options.onManualSync || (async () => true);

    // Optional override: supply your own async () => number function if you
    // store pending items somewhere other than IndexedDB (e.g. OPFS, a plain
    // array in localStorage, etc). Defaults to counting the IndexedDB store.
    this.countPendingFn = options.countPendingFn || (() => this._countIndexedDb());
    this.listPendingFn = options.listPendingFn || (() => this._listIndexedDb());

    this.state = {
      isOnline: navigator.onLine,
      pendingCount: 0,
      isSyncing: false,
      syncError: null
    };

    this._injectStyles();
    this._render();
    this._bindNetworkEvents();
    this.refresh();
  }

  /* ------------------------------------------------------------------ *
   *  Public API
   * ------------------------------------------------------------------ */

  /** Call this after saving or removing a pending photo to refresh the count. */
  async notifyChanged() {
    await this.refresh();
  }

  async refresh() {
    try {
      this.state.pendingCount = await this.countPendingFn();
    } catch (err) {
      console.error('OfflineQueueDashboard: failed to count pending uploads', err);
      this.state.pendingCount = 0;
    }
    this._updateUI();
  }

  /* ------------------------------------------------------------------ *
   *  IndexedDB default implementation (used unless overridden)
   * ------------------------------------------------------------------ */

  _openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async _countIndexedDb() {
    const db = await this._openDb();
    return new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(this.storeName)) {
        resolve(0);
        return;
      }
      const tx = db.transaction(this.storeName, 'readonly');
      const store = tx.objectStore(this.storeName);
      const req = store.count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async _listIndexedDb() {
    const db = await this._openDb();
    return new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(this.storeName)) {
        resolve([]);
        return;
      }
      const tx = db.transaction(this.storeName, 'readonly');
      const store = tx.objectStore(this.storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  /* ------------------------------------------------------------------ *
   *  Network status — event-driven, not polled
   * ------------------------------------------------------------------ */

  _bindNetworkEvents() {
    window.addEventListener('online', () => {
      this.state.isOnline = true;
      this.state.syncError = null;
      this._updateUI();
    });
    window.addEventListener('offline', () => {
      this.state.isOnline = false;
      this._updateUI();
    });
  }

  /* ------------------------------------------------------------------ *
   *  Manual sync
   * ------------------------------------------------------------------ */

  async _handleSyncClick() {
    if (!this.state.isOnline || this.state.isSyncing || this.state.pendingCount === 0) return;

    this.state.isSyncing = true;
    this.state.syncError = null;
    this._updateUI();

    try {
      const records = await this.listPendingFn();
      const success = await this.onManualSync(records);
      if (!success) {
        this.state.syncError = 'Sync could not complete. Will retry automatically.';
      }
    } catch (err) {
      this.state.syncError = `Sync failed: ${err.message || 'unknown error'}`;
    } finally {
      this.state.isSyncing = false;
      await this.refresh(); // pick up new count after sync deletes uploaded records
    }
  }

  /* ------------------------------------------------------------------ *
   *  Rendering
   * ------------------------------------------------------------------ */

  _render() {
    this.mountEl.innerHTML = `
      <div class="oqd-root">
        <div class="oqd-badge" id="oqd-badge"></div>
        <div class="oqd-card">
          <div class="oqd-count" id="oqd-count">0</div>
          <div class="oqd-count-label" id="oqd-count-label">Reports Pending Upload</div>
        </div>
        <div class="oqd-warning" id="oqd-warning" hidden></div>
        <div class="oqd-error" id="oqd-error" hidden></div>
        <button class="oqd-sync-btn" id="oqd-sync-btn">
          <span id="oqd-sync-btn-label">Sync Now</span>
        </button>
      </div>
    `;

    this.mountEl.querySelector('#oqd-sync-btn')
      .addEventListener('click', () => this._handleSyncClick());

    this._updateUI();
  }

  _updateUI() {
    const { isOnline, pendingCount, isSyncing, syncError } = this.state;

    // Badge
    const badge = this.mountEl.querySelector('#oqd-badge');
    badge.textContent = isOnline ? 'ONLINE' : 'OFFLINE';
    badge.className = 'oqd-badge ' + (isOnline ? 'oqd-badge-online' : 'oqd-badge-offline');

    // Count
    this.mountEl.querySelector('#oqd-count').textContent = pendingCount;
    this.mountEl.querySelector('#oqd-count-label').textContent =
      pendingCount === 1 ? 'Report Pending Upload' : 'Reports Pending Upload';

    // Warning
    const warning = this.mountEl.querySelector('#oqd-warning');
    if (pendingCount > 0 && !isOnline) {
      warning.hidden = false;
      warning.textContent =
        `${pendingCount} ${pendingCount === 1 ? 'Report' : 'Reports'} saved locally. ` +
        `They will automatically upload the moment you regain cellular signal or Wi-Fi. ` +
        `Please keep your battery safe.`;
    } else {
      warning.hidden = true;
    }

    // Error
    const errorEl = this.mountEl.querySelector('#oqd-error');
    if (syncError) {
      errorEl.hidden = false;
      errorEl.textContent = syncError;
    } else {
      errorEl.hidden = true;
    }

    // Button
    const btn = this.mountEl.querySelector('#oqd-sync-btn');
    const btnLabel = this.mountEl.querySelector('#oqd-sync-btn-label');
    const disabled = !isOnline || isSyncing || pendingCount === 0;
    btn.disabled = disabled;
    btn.className = 'oqd-sync-btn' + (disabled ? ' oqd-sync-btn-disabled' : '');

    if (isSyncing) {
      btnLabel.textContent = 'Syncing…';
    } else if (!isOnline) {
      btnLabel.textContent = 'Sync Unavailable — Offline';
    } else if (pendingCount === 0) {
      btnLabel.textContent = 'Nothing to Sync';
    } else {
      btnLabel.textContent = `Sync Now (${pendingCount})`;
    }
  }

  /* ------------------------------------------------------------------ *
   *  Styles — injected once, high-contrast for outdoor field use
   * ------------------------------------------------------------------ */

  _injectStyles() {
    if (document.getElementById('oqd-styles')) return; // avoid duplicate injection

    const style = document.createElement('style');
    style.id = 'oqd-styles';
    style.textContent = `
      .oqd-root {
        display: flex;
        flex-direction: column;
        gap: 12px;
        font-family: system-ui, -apple-system, Roboto, sans-serif;
        max-width: 480px;
        margin: 0 auto;
      }

      .oqd-badge {
        text-align: center;
        padding: 12px 16px;
        border-radius: 12px;
        font-size: 20px;
        font-weight: 700;
        color: #ffffff;
        letter-spacing: 0.5px;
      }
      .oqd-badge-online  { background-color: #1B7A34; }
      .oqd-badge-offline { background-color: #B3261E; }

      .oqd-card {
        background: #ffffff;
        border: 1px solid #e0e0e0;
        border-radius: 16px;
        padding: 20px;
        text-align: center;
        box-shadow: 0 2px 6px rgba(0,0,0,0.08);
      }
      .oqd-count {
        font-size: 56px;
        font-weight: 800;
        color: #1c1b1f;
        line-height: 1;
      }
      .oqd-count-label {
        font-size: 16px;
        font-weight: 500;
        color: #49454f;
        margin-top: 6px;
      }

      .oqd-warning {
        background-color: #FFF3CD;
        color: #7A5B00;
        border-radius: 12px;
        padding: 14px;
        font-size: 15px;
        font-weight: 500;
        line-height: 1.4;
      }

      .oqd-error {
        color: #B3261E;
        font-size: 14px;
        font-weight: 600;
        padding: 4px 2px;
      }

      .oqd-sync-btn {
        height: 56px;
        border: none;
        border-radius: 14px;
        background-color: #1B7A34;
        color: #ffffff;
        font-size: 17px;
        font-weight: 700;
        cursor: pointer;
      }
      .oqd-sync-btn-disabled {
        background-color: #49454f;
        cursor: not-allowed;
        opacity: 0.85;
      }
    `;
    document.head.appendChild(style);
  }
}
