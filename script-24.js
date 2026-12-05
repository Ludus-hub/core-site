// Capture the native window.open reference before any sandboxed iframe
// (which has allow-scripts + allow-same-origin) can escape and overwrite it.
// NOTE: Do NOT use .bind() here — pre-bound wrappers break Chromium's user-gesture
// popup trust check. Use .call(window, ...) at the call site instead.
const _nativeOpen = window.open;

(function() {
    const consoleOutput = document.getElementById('console-output');
    if (!consoleOutput) return;

    if (window._customConsoleInitialized) return;
    window._customConsoleInitialized = true;

    const originalConsole = {
        log: console.log,
        warn: console.warn,
        error: console.error,
        info: console.info
    };

    function formatArgs(args) {
        return Array.from(args).map(arg => {
            if (arg instanceof Error) return arg.stack || arg.message;
            if (typeof arg === 'object') {
                try { return JSON.stringify(arg, null, 2); } catch(e) { return String(arg); }
            }
            return String(arg);
        }).join(' ');
    }

    function appendLog(level, source, message) {
        const el = document.createElement('div');
        el.style.borderBottom = '1px solid rgba(255,255,255,0.05)';
        el.style.padding = '4px 0';
        el.style.wordBreak = 'break-word';
        el.style.display = 'flex';
        el.style.gap = '12px';
        el.style.fontFamily = 'monospace';

        let color = '#fff';
        if (level === 'error') color = '#ff453a';
        else if (level === 'warn') color = '#ffd60a';
        else if (level === 'info') color = '#00aeff';
        el.style.color = color;

        const sourceSpan = document.createElement('span');
        sourceSpan.style.opacity = '0.5';
        sourceSpan.style.minWidth = '80px';
        sourceSpan.style.flexShrink = '0';
        sourceSpan.textContent = source;

        const msgSpan = document.createElement('span');
        msgSpan.style.whiteSpace = 'pre-wrap';
        msgSpan.textContent = message;

        el.appendChild(sourceSpan);
        el.appendChild(msgSpan);
        consoleOutput.appendChild(el);
        consoleOutput.scrollTop = consoleOutput.scrollHeight;
    }

    function getSourceLine() {
        try { throw new Error(); } catch(e) {
            const stack = e.stack.split('\n');
            if (stack[3]) {
                const match = stack[3].match(/\/([^\/]+\.(?:js|html):\d+)/);
                if (match) return match[1];
            }
        }
        return 'app';
    }

    ['log', 'warn', 'error', 'info'].forEach(method => {
        console[method] = function(...args) {
            originalConsole[method].apply(console, args);
            appendLog(method, getSourceLine(), formatArgs(args));
        };
    });

    window.addEventListener('error', function(e) {
        if (e.target && (e.target.tagName === 'SCRIPT' || e.target.tagName === 'LINK' || e.target.tagName === 'IMG')) {
            const src = e.target.src || e.target.href;
            const file = src ? src.split('/').pop() : e.target.tagName.toLowerCase();
            appendLog('error', `${file}:1`, `Failed to load resource: the server responded with a status of 404 (Not Found)`);
        } else {
            const source = e.filename ? `${e.filename.split('/').pop()}:${e.lineno}` : 'window';
            appendLog('error', source, e.message);
        }
    }, true); 

    window.addEventListener('unhandledrejection', function(e) {
        const reason = e.reason;
        const msg = reason instanceof Error ? reason.stack : String(reason);
        appendLog('error', 'Uncaught (in promise)', msg);
    });

    window.pipeLogToParent = function(level, source, message) {
        appendLog(level, `[iframe] ${source}`, message);
    };

    const origFetch = window.fetch;
    window.fetch = async (...args) => {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : 'unknown');
        try {
            const res = await origFetch(...args);
            if (!res.ok) appendLog('error', 'NETWORK', `GET ${url} net::ERR_FAILED ${res.status}`);
            return res;
        } catch (err) {
            appendLog('error', 'NETWORK', `Access to fetch at '${url}' has been blocked by CORS policy or net::ERR_FAILED`);
            throw err;
        }
    };

    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
        this.addEventListener('error', () => { appendLog('error', 'NETWORK', `${method} ${url} net::ERR_FAILED (CORS or Network Error)`); });
        this.addEventListener('load', () => { if(this.status >= 400) appendLog('error', 'NETWORK', `${method} ${url} ${this.status} (${this.statusText})`); });
        origOpen.apply(this, arguments);
    };
})();

// Register the proxy worker from the main app before apps need it.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(err => console.warn('Proxy service worker unavailable:', err)));
}

// === GLOBAL VARIABLES (Hoisted to prevent crashes) ===
let currentSrc = ""; // MUST be defined before UI tries to render!
const frame = document.getElementById("gameFrame");
const viewer = document.getElementById("viewer");
const grid = document.getElementById("gameGrid");

// Games are isolated from the Ludus page: no popups, top-level navigation, or
// access to parent controls.  Same-origin is deliberately retained so local
// games can keep their existing save data; removing it makes localStorage and
// many game engines fail entirely.
const GAME_SANDBOX = "allow-scripts allow-same-origin allow-pointer-lock allow-forms allow-modals allow-downloads";

function _isSocialEmbed(url) {
    if (!url) return false;
    const localSocialApps = new Set(['yt.html', 'tiky.html', 'insta.html']);
    if (localSocialApps.has(String(url).replace(/^\.\//, '').toLowerCase())) return true;
    try {
        const h = new URL(url, window.location.href).hostname.replace(/^www\./, '');
        return h === 'tiktok.com' || h === 'youtube.com' || h === 'youtu.be' || h === 'instagram.com';
    } catch(e) { return false; }
}

// === PREMIUM & DEV UI CONTROL ===

window.checkDevAndPremiumUI = function() {
    const isPremium = localStorage.getItem("mathmaster_premium") === "true";
    // This value is set by auth.js only after the signed-in user's Firestore
    // profile confirms isDev === true. The code app uses the same flag.
    const isDev = sessionStorage.getItem("mathmaster_dev_unlocked") === "true";

    const devAppBtn = document.getElementById('devControlsBtn'); // The 'app-files' dock button
    const proxyAppBtn = document.getElementById('proxyBtn');
    const chatbotAppBtn = document.getElementById('chatbotBtn');

    // 1. Handle Dev Controls App
    if (devAppBtn) {
        // Unhide the dock button if they are a developer
        devAppBtn.style.display = isDev ? 'flex' : 'none';
    }
    const devConsole = document.getElementById('global-dev-console');
    if (devConsole && !isDev) devConsole.style.display = 'none';
    if (!devAppBtn) {
        // If this fires, '#devControlsBtn' doesn't exist in the DOM yet (or the id
        // in the HTML doesn't match) — the isDev flag can be perfectly correct and
        // the button will still never appear. Check the actual id on the dock button.
        console.warn("checkDevAndPremiumUI: no element with id 'devControlsBtn' found — dev controls button can't be shown/hidden.");
    }

    // 2. Handle Premium Apps (Proxy / Chatbot) — same hidden-unless-unlocked
    // treatment as Dev Controls above, so non-premium users never see them.
    if (proxyAppBtn) proxyAppBtn.style.display = isPremium ? 'flex' : 'none';
    if (chatbotAppBtn) chatbotAppBtn.style.display = isPremium ? 'flex' : 'none';

    // 3. Home page: devs see the Time Machine; everyone else sees the
    //    Unblocked Domains list in that same spot.
    const timeMachineWidget = document.getElementById('timeMachineWidget');
    const homeDomainsWidget = document.getElementById('homeDomainsWidget');
    if (timeMachineWidget) timeMachineWidget.style.display = isDev ? '' : 'none';
    if (homeDomainsWidget) homeDomainsWidget.style.display = isDev ? 'none' : '';
};

// --- NEW ROUTING LOGIC ---
// --- NEW ROUTING LOGIC ---

window.handlePremiumUpgradeClick = function() {
    // In auth.js, 'mathmaster_premium' is added on login and removed on logout.
    // So if it exists at all (even as "false"), the user is signed in.
    const isLoggedIn = localStorage.getItem('mathmaster_premium') !== null;

    if (isLoggedIn) {
        // They are logged in, show the payment details directly
        showPremiumInfo();
    } else {
        // They need to sign up first. Route to the actual auth modal.
        const authModal = document.getElementById('authModal');
        if (authModal) authModal.style.display = 'flex';
    }
};

window.completeSignup = function() {
    // Hide the sign-up modal
    document.getElementById('authModal').style.display = 'none';
    
    // Immediately forward them to the premium info modal
    showPremiumInfo();
};

window.showPremiumInfo = function() {
    const infoModal = document.getElementById('premiumInfoModal');
    if (infoModal) infoModal.style.display = 'block';
};
window.completeSignup = function() {
    // Basic local storage flag to simulate a successful sign-up/login
    localStorage.setItem('mathmaster_logged_in', 'true');
    
    // Hide the sign-up modal
    document.getElementById('premiumSignupModal').style.display = 'none';
    
    // Immediately forward them to the premium info modal
    showPremiumInfo();
};

window.showPremiumInfo = function() {
    const infoModal = document.getElementById('premiumInfoModal');
    if (infoModal) infoModal.style.display = 'block';
};

// Triggered when a user clicks a locked premium app/asset
window.openPremiumApp = function(appId, btnElement) {
    const isPremium = localStorage.getItem('mathmaster_premium') === 'true';
    
    if (!isPremium) {
        // If not premium, trigger the sign-up/payment routing
        handlePremiumUpgradeClick();
        return;
    }
    
    if (typeof switchSection === 'function') {
        switchSection(appId, btnElement);
    }
};

// Run the check when the page initially loads
document.addEventListener('DOMContentLoaded', window.checkDevAndPremiumUI);
// === Unified Settings & Canvas System ===
let viewerControlsConfig = JSON.parse(localStorage.getItem('mathmaster_controls')) || [
    { id: 'dashboard', label: '← Dashboard', action: 'goHome()', key: 'h' },
    { id: 'reload', label: 'Reload', action: 'reloadGame()', key: 'r' },
    { id: 'fullscreen', label: 'Fullscreen', action: 'toggleFullscreen()', key: 'f' },
    { id: 'newtab', label: 'Open New Tab', action: 'openInNewTab()', key: 'n' }
];

let viewerControlsVisibility = JSON.parse(localStorage.getItem('mathmaster_controls_vis')) || {
    'dashboard': true, 'reload': true, 'fullscreen': true, 'newtab': true
};

// These are core viewer actions, not optional extras. Older saved settings may
// have hidden or removed them, which left players without a way to fill the
// screen or open a game directly.
const REQUIRED_VIEWER_CONTROLS = [
    { id: 'fullscreen', label: 'Fullscreen', action: 'toggleFullscreen()', key: 'f' },
    { id: 'newtab', label: 'Open New Tab', action: 'openInNewTab()', key: 'n' }
];
REQUIRED_VIEWER_CONTROLS.forEach(required => {
    const existing = viewerControlsConfig.find(control => control.id === required.id);
    if (existing) Object.assign(existing, required);
    else viewerControlsConfig.push(required);
    viewerControlsVisibility[required.id] = true;
});
localStorage.setItem('mathmaster_controls', JSON.stringify(viewerControlsConfig));
localStorage.setItem('mathmaster_controls_vis', JSON.stringify(viewerControlsVisibility));

let favControl = viewerControlsConfig.find(c => c.id === 'favorite');
if (!favControl) {
    viewerControlsConfig.push({ id: 'favorite', label: 'Favorite', action: 'toggleFavorite()', key: 'v' });
} else if (favControl.label === '⭐ Favorite') {
    favControl.label = 'Favorite';
    localStorage.setItem('mathmaster_controls', JSON.stringify(viewerControlsConfig));
}

if (viewerControlsVisibility['favorite'] === undefined) {
    viewerControlsVisibility['favorite'] = true;
    localStorage.setItem('mathmaster_controls_vis', JSON.stringify(viewerControlsVisibility));
}

function toggleFavorite() {
    if (!currentSrc) return;
    let favoriteGames = JSON.parse(localStorage.getItem('mathmaster_favs')) || [];

    if (favoriteGames.includes(currentSrc)) {
        favoriteGames = favoriteGames.filter(src => src !== currentSrc);
    } else {
        favoriteGames.push(currentSrc);
    }

    localStorage.setItem('mathmaster_favs', JSON.stringify(favoriteGames));
    renderViewerButtons(); 
    
    const filterDropdown = document.getElementById('filterDropdown');
    if (filterDropdown && filterDropdown.value === 'favs') {
        if (typeof renderGamesGrid === 'function') renderGamesGrid();
    }
}

// SVG icons for each viewer control — matched by id
const _VIEWER_ICONS = {
    dashboard: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline></svg>`,
    reload:     `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>`,
    fullscreen: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"></path></svg>`,
    newtab:     `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>`,
};

// These button ids go in the top-bar (quickControlsContainer); all others go in the dropdown
const _QUICK_CTRL_IDS = ['dashboard', 'fullscreen'];

function _makeViewerBtn(ctrl, index, isFav) {
    const btn = document.createElement('button');
    btn.className = `viewer-btn-spot spot-${index}`;
    btn.setAttribute('onclick', ctrl.action);
    btn.title = ctrl.label;
    btn.dataset.iconized = 'true'; // prevent the MutationObserver from re-processing
    // Icon button shared styles
    Object.assign(btn.style, {
        padding: '8px', borderRadius: '8px', display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center',
        width: '36px', height: '36px', minWidth: '36px',
        flexShrink: '0', margin: '0',
        background: 'rgba(255,255,255,0.05)',
        border: '1px solid rgba(255,255,255,0.1)',
        position: 'relative', top: 'auto', bottom: 'auto',
        left: 'auto', right: 'auto', transform: 'none',
        cursor: 'pointer',
    });

    if (ctrl.id === 'favorite') {
        const filled   = isFav ? '#FFD700' : 'none';
        const stroked  = isFav ? '#FFD700' : 'white';
        btn.innerHTML  = `<svg width="18" height="18" viewBox="0 0 24 24" fill="${filled}" stroke="${stroked}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;
        btn.title = isFav ? 'Unfavorite' : 'Favorite';
    } else {
        btn.innerHTML = _VIEWER_ICONS[ctrl.id] || `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-2.82 1.17V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-2.82-1.17l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 9H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 4.6l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 3.09V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 2.82 1.17l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 15z"></path></svg>`;
    }
    return btn;
}

function renderViewerButtons() {
    const container      = document.getElementById('viewerControlsContainer');
    const quickContainer = document.getElementById('quickControlsContainer');
    if (!container) return;

    // Wipe both zones cleanly — no stale buttons, no duplicates
    container.innerHTML = '';
    if (quickContainer) quickContainer.innerHTML = '';

    const favoriteGames = JSON.parse(localStorage.getItem('mathmaster_favs')) || [];
    const isFav = favoriteGames.includes(currentSrc);

    viewerControlsConfig.forEach((ctrl, index) => {
        if (!viewerControlsVisibility[ctrl.id]) return;
        const btn = _makeViewerBtn(ctrl, index, isFav);
        if (_QUICK_CTRL_IDS.includes(ctrl.id) && quickContainer) {
            quickContainer.appendChild(btn);
        } else {
            container.appendChild(btn);
        }
    });
}

function renderSettingsList() {
    const list = document.getElementById('controlsList');
    if (!list) return;
    
    const positionLabels = ["Top Left", "Bottom Left", "Bottom Middle", "Bottom Right"];
    
    let html = '';
    viewerControlsConfig.forEach((ctrl, index) => {
        const isVisible = viewerControlsVisibility[ctrl.id];
        const upDisabled = index === 0;
        const downDisabled = index === viewerControlsConfig.length - 1;
        const currentPosition = positionLabels[index] || "Unassigned";

        html += `
            <div class="settings-row">
                <div style="display: flex; align-items: center; gap: 15px;">
                    <div class="settings-arrows" style="display: flex; flex-direction: column; gap: 4px;">
                        <svg onclick="event.stopPropagation(); ${upDisabled ? '' : `moveControl(${index}, -1)`}" class="settings-arrow-icon ${upDisabled ? 'disabled' : ''}" viewBox="0 0 24 24" style="width:16px; height:16px; stroke:white; stroke-width:2; fill:none; cursor:pointer; opacity:0.6;"><polyline points="18 15 12 9 6 15"></polyline></svg>
                        <svg onclick="event.stopPropagation(); ${downDisabled ? '' : `moveControl(${index}, 1)`}" class="settings-arrow-icon ${downDisabled ? 'disabled' : ''}" viewBox="0 0 24 24" style="width:16px; height:16px; stroke:white; stroke-width:2; fill:none; cursor:pointer; opacity:0.6;"><polyline points="6 9 12 15 18 9"></polyline></svg>
                    </div>
                    <div class="settings-info">
                        <span class="settings-label">${ctrl.label}</span>
                        <span class="settings-desc" style="color: var(--accent-color); font-size: 11px; font-weight: 600; text-transform: uppercase;">${currentPosition}</span>
                    </div>
                </div>
                
                <div style="display: flex; align-items: center; gap: 15px;">
                    <input type="text" class="settings-input" maxlength="1" value="${ctrl.key || ''}" 
                           onchange="updateControlKey('${ctrl.id}', this.value)" 
                           placeholder="Key" 
                           style="width: 45px; text-align: center; font-weight: bold; text-transform: lowercase;">
                    <label class="ios-switch">
                        <input type="checkbox" onchange="toggleControlVis('${ctrl.id}', this.checked)" ${isVisible ? 'checked' : ''}>
                        <span class="slider"></span>
                    </label>
                </div>
            </div>
        `;
    });
    list.innerHTML = html;
}

function moveControl(index, direction) {
    const target = viewerControlsConfig[index];
    viewerControlsConfig.splice(index, 1); 
    viewerControlsConfig.splice(index + direction, 0, target); 
    saveAndRenderControls();
}

function toggleControlVis(id, isVisible) {
    viewerControlsVisibility[id] = isVisible;
    saveAndRenderControls();
    checkSecretTrigger(); 
}

function updateControlKey(id, newKey) {
    const ctrl = viewerControlsConfig.find(c => c.id === id);
    if (ctrl) {
        ctrl.key = newKey.toLowerCase();
        localStorage.setItem('mathmaster_controls', JSON.stringify(viewerControlsConfig));
    }
}

function saveAndRenderControls() {
    localStorage.setItem('mathmaster_controls', JSON.stringify(viewerControlsConfig));
    localStorage.setItem('mathmaster_controls_vis', JSON.stringify(viewerControlsVisibility));
    renderSettingsList();
    renderViewerButtons();
}

function toggleSettingsUI() {
    const settingsPanel = document.getElementById('settingsPanel');
    const settingsBtn = document.getElementById('settingsBtn');
    const isActive = settingsPanel.classList.contains("active");
    
    closePopups(); 
    
    if (!isActive) {
        settingsPanel.classList.add("active");
        settingsBtn.classList.add("active-mode");
        renderSettingsList(); 
    }
}

renderViewerButtons();

/* ================= LOGIC ================= */

async function exportSave() {
    if (typeof window.createLudusBackup !== "function") {
        alert("Save tools are still loading. Please try again in a moment.");
        return;
    }

    try {
        const saveData = await window.createLudusBackup(false);
        const blob = new Blob([JSON.stringify(saveData, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        const url = URL.createObjectURL(blob);
        a.href = url;
        a.download = `ludus_backup_${Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 0);
    } catch (error) {
        console.error("Could not create backup:", error);
        alert("Could not create the backup. Please try again.");
    }
}

function importSave(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async function(e) {
        try {
            const data = JSON.parse(e.target.result);
            if (!data.storage) throw new Error("Invalid Backup Format");

            if (confirm("This will replace all of your saved games and settings, then reload. Continue?")) {
                if (typeof window.restoreLudusBackup === "function") {
                    await window.restoreLudusBackup(data, false, true);
                    alert("Restore successful! Reloading site...");
                    window.location.reload();
                    return;
                }
                alert("Save tools are still loading. Please try again in a moment.");
            }
        } catch (err) {
            alert("Error: Invalid or unrecognised .json backup file.");
            console.error(err);
        }
    };
    reader.readAsText(file);
    event.target.value = '';
}
const searchBar = document.getElementById('spotlightSearch');
const searchBtn = document.getElementById('searchBtn');
const searchInput = document.getElementById('searchInput');
const suggestionsEl = document.getElementById('suggestions');
const settingsPanel = document.getElementById('settingsPanel');
const settingsBtn = document.getElementById('settingsBtn');

function closePopups() {
    if (typeof searchBar !== 'undefined' && searchBar) searchBar.classList.remove('active');
    if (typeof searchBtn !== 'undefined' && searchBtn) searchBtn.classList.remove('active-mode');
    if (settingsPanel) settingsPanel.classList.remove('active');
    if (settingsBtn) settingsBtn.classList.remove('active-mode');
}

function toggleSearch() {
    const isActive = searchBar.classList.contains("active");
    closePopups(); 
    if (!isActive) {
        searchBar.classList.add("active");
        searchBtn.classList.add("active-mode");
        searchInput.focus();
    } else {
        searchInput.value = "";
        searchInput.dispatchEvent(new Event('input')); 
    }
}

function levenshtein(a, b) {
  const m = [];
  for (let i = 0; i <= b.length; i++) {
    m[i] = [i];
    if (i === 0) for (let j = 1; j <= a.length; j++) m[0][j] = j;
  }
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      m[i][j] = b[j - 1] === a[i - 1]
        ? m[i - 1][j - 1]
        : 1 + Math.min(m[i - 1][j - 1], m[i][j - 1], m[i - 1][j]);
    }
  }
  return m[b.length][a.length];
}

function scoreMatch(query, name) {
  const q = query.toLowerCase();
  const n = name.toLowerCase();
  if (n.includes(q)) return 0;
  const dist = levenshtein(q, n);
  return dist + (n.startsWith(q[0]) ? -1 : 0);
}

// 1. Define the debounce helper
function debounce(func, wait) {
    let timeout;
    return function(...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(this, args), wait);
    };
}

// 2. Apply it to the search input
if (searchInput) {
    searchInput.addEventListener('input', debounce(e => filterGames(e.target.value), 250));
}

function filterGames(query) {
  const q = query.toLowerCase().trim();
  const cards = [...document.querySelectorAll('#gameGrid .card')];
  if (suggestionsEl) suggestionsEl.innerHTML = "";

  if (!q) {
    cards.forEach(c => c.style.display = 'block');
    return;
  }

  let visible = cards.filter(c =>
    c.querySelector('h3').textContent.toLowerCase().includes(q)
  );

  if (visible.length === 0 && typeof games !== "undefined") {
    const guesses = games.map(g => ({
      name: g.name,
      score: scoreMatch(q, g.name)
    })).sort((a, b) => a.score - b.score).slice(0, 3);

    if (suggestionsEl) {
        suggestionsEl.innerHTML = "Did you mean:<br>" + guesses.map(g => `<b>${g.name}</b>`).join("<br>");
    }

    const best = guesses.map(g => g.name.toLowerCase());
    visible = cards.filter(c => best.includes(c.querySelector('h3').textContent.toLowerCase()));
  }

  cards.forEach(c => c.style.display = 'none');
  visible.forEach(c => c.style.display = 'block');
}

document.addEventListener('click', (e) => {
    const isDock = e.target.closest('.dock-container');
    const isTour = e.target.closest('#tourWelcomeModal') || e.target.closest('#tourTooltip');
    const isVersion = e.target.closest('.version-container'); 

    if (!isDock && !isTour) closePopups();

    if (!isVersion) {
        const bubble = document.getElementById('versionInputBubble');
        if (bubble && bubble.style.display === 'flex') {
            bubble.style.display = 'none';
        }
    }
});

const cloudOverwriteToggle = document.getElementById("settingsCloudOverwriteToggle");
const cloudOverwriteKey = "ludus_cloud_overwrite_enabled";
if (localStorage.getItem(cloudOverwriteKey) === null) localStorage.setItem(cloudOverwriteKey, "true");
let allowCloudOverwrite = localStorage.getItem(cloudOverwriteKey) !== "false";

if (cloudOverwriteToggle) {
    cloudOverwriteToggle.checked = allowCloudOverwrite;
    cloudOverwriteToggle.addEventListener('change', (e) => {
        allowCloudOverwrite = e.target.checked;
        localStorage.setItem(cloudOverwriteKey, allowCloudOverwrite);
    });
}

const tourWelcomeModal = document.getElementById('tourWelcomeModal');
const tourOverlay = document.getElementById('tourOverlay');
const tourTooltip = document.getElementById('tourTooltip');
const tourTextEl = document.getElementById('tourText');
const tourNextBtn = document.getElementById('tourNextBtn');
const tourEndBtn = document.getElementById('tourEndBtn');
if (tourNextBtn) tourNextBtn.addEventListener("click", nextTourStep);

let currentStep = 0;

const tourSteps = [
    { element: 'h1 .version', text: 'This is the **Version Number (v2.8)**, check here for update information!', position: 'bottom', adjust: {y: 10, x: 0} },
    { element: '.header p a:nth-child(1)', text: 'The **Game Request** link is where you can request new games to be added!', position: 'bottom', adjust: {y: 10, x: 0} },
    { element: '.header p a:nth-child(2)', text: 'The **Contact Us** link is where you can send a message, primarily for **Game Requests**!', position: 'bottom', adjust: {y: 10, x: 0} },
    { element: '.header p a:nth-child(3)', text: 'The **Unblock Form** is a way to request access if the site is blocked.', position: 'bottom', adjust: {y: 10, x: 0} },
    { element: '.header p a:nth-child(4)', text: 'The **Github** link is where you can view the source code and contribute!', position: 'bottom', adjust: {y: 10, x: 0} },
    { element: '.collapsible-header', text: 'This is the **Credits Panel**. Click it to see the original creators of the games.', position: 'left', adjust: {y: 0, x: -10} },
    { element: '#searchBtn', text: 'This is the **Search** button. It opens a quick search bar above the dock.', position: 'top', adjust: {y: -10, x: 0} },
    { element: '#settingsBtn', text: 'This is **Site Settings**. Click it to open the settings panel, where the canvas mode, export and import buttons, and viewer controls can be customized!', position: 'top', adjust: {y: -10, x: 0} }
];

function checkSecretTrigger() {
    const allButtonsOff = Object.values(viewerControlsVisibility).every(val => val === false);
    if (isCanvasMode && allButtonsOff) {
        document.getElementById("loginGate").style.display = "flex";
        closePopups();
    }
}

function startTour() {
    tourWelcomeModal.style.display = 'none';
    tourOverlay.style.display = 'block';
    currentStep = 0;
    showTourStep(currentStep);
}

function nextTourStep() {
    if (currentStep < tourSteps.length - 1) {
        currentStep++;
        showTourStep(currentStep);
    } else {
        endTour(true);
    }
}

function endTour(completed) {
    localStorage.setItem("mathmaster_tour_completed", "true");
    if(tourWelcomeModal) tourWelcomeModal.style.display = 'none';
    if(tourOverlay) tourOverlay.style.display = 'none';
    if(tourTooltip) tourTooltip.style.opacity = '0';
    const highlight = document.querySelector('.tour-highlight');
    if (highlight) highlight.remove();
}

function showTourStep(stepIndex) {
    const step = tourSteps[stepIndex];
    const targetElement = document.querySelector(step.element);

    if (!targetElement) {
        nextTourStep(); 
        return;
    }
    
    tourTextEl.innerHTML = step.text;
    if (stepIndex === tourSteps.length - 1) {
        tourNextBtn.style.display = 'none';
        tourEndBtn.style.display = 'block';
    } else {
        tourNextBtn.style.display = 'block';
        tourEndBtn.style.display = 'none';
    }

    targetElement.scrollIntoView({ behavior: 'smooth', block: 'center' });

    setTimeout(() => {
        const rect = targetElement.getBoundingClientRect();
        let highlight = document.querySelector('.tour-highlight');
        if (!highlight) {
            highlight = document.createElement('div');
            highlight.className = 'tour-highlight';
            tourOverlay.appendChild(highlight);
        }

        highlight.style.width = `${rect.width + 10}px`;
        highlight.style.height = `${rect.height + 10}px`;
        highlight.style.top = `${rect.top + window.scrollY - 5}px`;
        highlight.style.left = `${rect.left + window.scrollX - 5}px`;
        
        let tooltipX, tooltipY;
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        
        switch (step.position) {
            case 'top': tooltipX = centerX - tourTooltip.offsetWidth / 2; tooltipY = rect.top - tourTooltip.offsetHeight - 15 + (step.adjust.y || 0); break;
            case 'bottom': tooltipX = centerX - tourTooltip.offsetWidth / 2; tooltipY = rect.bottom + 15 + (step.adjust.y || 0); break;
            case 'left': tooltipX = rect.left - tourTooltip.offsetWidth - 15 + (step.adjust.x || 0); tooltipY = centerY - tourTooltip.offsetHeight / 2; break;
            case 'right': tooltipX = rect.right + 15 + (step.adjust.x || 0); tooltipY = centerY - tourTooltip.offsetHeight / 2; break;
            default: tooltipX = centerX - tourTooltip.offsetWidth / 2; tooltipY = rect.bottom + 15;
        }
        
        if (tooltipX < 10) tooltipX = 10;
        if (tooltipX + tourTooltip.offsetWidth > window.innerWidth - 10) {
            tooltipX = window.innerWidth - tourTooltip.offsetWidth - 10;
        }
        
        tourTooltip.style.left = `${tooltipX + window.scrollX}px`;
        tourTooltip.style.top = `${tooltipY + window.scrollY}px`;
        tourTooltip.style.opacity = '1';
    }, 400); 
}

// Patch script injected before ytgame.js / PixiJS in srcdoc games.
// Fixes: (1) /undefined/ in CDN fetch/XHR/script-tag paths, (2) WebGL crash via forceCanvas.
const GAME_PATCH_SCRIPT = `<script>
(function(){
  var LOCALE = 'en';
  var UNDEF_RE = /\\/undefined\\//g;

  // --- Fix 1a: Patch fetch + XHR (catches most requests) ---
  var _fetch = window.fetch;
  window.fetch = function(url, opts) {
    if (typeof url === 'string') url = url.replace(UNDEF_RE, '/' + LOCALE + '/');
    return _fetch.call(this, url, opts);
  };
  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(m, url) {
    if (typeof url === 'string') arguments[1] = url.replace(UNDEF_RE, '/' + LOCALE + '/');
    return _open.apply(this, arguments);
  };

  // --- Fix 1b: Patch dynamically created <script>/<link>/<img> src/href ---
  // ytgame.js loads its home page via an injected <script src> tag which bypasses fetch/XHR.
  var _createElement = document.createElement.bind(document);
  document.createElement = function(tag) {
    var el = _createElement(tag);
    var t = (tag || '').toLowerCase();
    if (t === 'script' || t === 'link' || t === 'img') {
      ['src', 'href'].forEach(function(attr) {
        var proto = Object.getPrototypeOf(el);
        // Walk prototype chain to find the real descriptor
        var desc;
        var p = proto;
        while (p && !desc) { desc = Object.getOwnPropertyDescriptor(p, attr); p = Object.getPrototypeOf(p); }
        if (!desc || !desc.set) return;
        Object.defineProperty(el, attr, {
          get: desc.get ? desc.get.bind(el) : undefined,
          set: function(v) {
            if (typeof v === 'string') v = v.replace(UNDEF_RE, '/' + LOCALE + '/');
            desc.set.call(el, v);
          },
          configurable: true
        });
      });
    }
    return el;
  };

  // --- Fix 1c: Synthetic ytgame locale dispatch ---
  // ytgame.js waits for a postMessage from YouTube with {type:'ytgame:set_data', hl:'en'}.
  // That message never arrives in our iframe, so hl stays undefined.
  // We dispatch it after a tick (once ytgame.js has registered its 'message' listener).
  setTimeout(function() {
    var payload = JSON.stringify({ type: 'ytgame:set_data', hl: LOCALE, countryCode: 'US' });
    window.dispatchEvent(new MessageEvent('message', { data: payload, origin: window.location.origin }));
    // Some ytgame versions parse the object directly (not JSON-stringified)
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ytgame:set_data', hl: LOCALE, countryCode: 'US' }, origin: window.location.origin }));
  }, 0);

  // --- Fix 2: Force PixiJS canvas renderer (WebGL unavailable in sandboxed iframe) ---
  var _PIXI;
  Object.defineProperty(window, 'PIXI', {
    get: function() { return _PIXI; },
    set: function(v) {
      _PIXI = v;
      if (!v || !v.Application) return;
      var OrigApp = v.Application;
      v.Application = function(opts) {
        opts = Object.assign({}, opts || {}, { forceCanvas: true });
        return new OrigApp(opts);
      };
      Object.setPrototypeOf(v.Application, OrigApp);
      v.Application.prototype = OrigApp.prototype;
    },
    configurable: true
  });
})();
<\/script>`;

// ── Content Warning System ─────────────────────────────────────────────────────
const CONTENT_WARNINGS = (() => {
    const map = {};

    // Violence / disturbing content
    const violent = [
        "Versions/Assets/Game Data/Five Nights at Epsteins.html",
        "Versions/Assets/Game Data/Five Nights at Last Breath.html",
        "./Versions/Assets/Game Data/751.html",
        "./Versions/Assets/Game Data/187.html",
        "./Versions/Assets/Game Data/687.html",
        "./Versions/Assets/Game Data/554.html",
        "./Versions/Assets/Game Data/445.html",
        "./Versions/Assets/Game Data/446.html",
        "./Versions/Assets/Game Data/501.html",
        "./Versions/Assets/Game Data/205-f.html",
        "./Versions/Assets/Game Data/308.html",
        "./Versions/Assets/Game Data/706-fix.html",
        "./Versions/Assets/Game Data/617-a.html",
        "./Versions/Assets/Game Data/426.html",
        "./Versions/Assets/Game Data/434.html",
        "./Versions/Assets/Game Data/814.html",
    ];
    violent.forEach(p => { map[p] = "violence"; });

    // Self-harm / suicide themes
    const selfharm = [
        "./Versions/Assets/Game Data/708-fix.html",
        "./Versions/Assets/Game Data/427-z.html",
        "./Versions/Assets/Game Data/650-f.html",
        "./Versions/Assets/Game Data/651.html",
        "./Versions/Assets/Game Data/778.html",
        "./Versions/Assets/Game Data/433.html",
    ];
    selfharm.forEach(p => { map[p] = "selfharm"; });

    return map;
})();

// Normalise path so both "./foo" and "foo" hit the map
function _normPath(p) {
    return p.replace(/^\.\//,'');
}

function loadGameSafe(p) {
    const key = CONTENT_WARNINGS[p] || CONTENT_WARNINGS['./' + _normPath(p)] || CONTENT_WARNINGS[_normPath(p)];
    if (!key) { loadGame(p); return; }

    const modal = document.getElementById('contentWarnModal');
    const bodyViolence = document.getElementById('cwBodyViolence');
    const bodySelfharm = document.getElementById('cwBodySelfharm');
    const proceedBtn = document.getElementById('cwProceedBtn');

    if (!modal) { loadGame(p); return; }

    // Show the right body
    bodyViolence.style.display = key === 'violence' ? 'block' : 'none';
    bodySelfharm.style.display = key === 'selfharm' ? 'block' : 'none';

    // Wire the proceed button for this specific path
    proceedBtn.onclick = () => {
        modal.style.display = 'none';
        loadGame(p);
    };

    modal.style.display = 'flex';
}

// Bumped every time a game is opened or closed. Any async work started by an
// earlier loadGame() checks this before touching the iframe, so closing a game
// (or opening a different one) while a fetch is in flight can't resurrect it.
let _loadToken = 0;

async function loadGame(p) {
    const token = ++_loadToken;
    currentSrc = p;
    // Save scroll position so we can restore it when returning to the game grid
    try { localStorage.setItem('mathmaster_scroll_pos', window.scrollY); } catch(e) {}

    grid.style.display = "none"; viewer.style.display = "flex";
    document.querySelector('.dock-container').style.transform = "translate(-50%, 200%)"; 
    window.scrollTo({ top: viewer.offsetTop - 20, behavior: "smooth" });

    let recentlyPlayed = JSON.parse(localStorage.getItem('mathmaster_recent')) || [];
    recentlyPlayed = recentlyPlayed.filter(src => src !== p);
    recentlyPlayed.unshift(p); 
    if (recentlyPlayed.length > 50) recentlyPlayed.pop(); 
    localStorage.setItem('mathmaster_recent', JSON.stringify(recentlyPlayed));

    // Apply sandbox to game frames; exempt social-media embeds that need full browser access.
    if (_isSocialEmbed(p)) {
        frame.removeAttribute('sandbox');
    } else {
        frame.setAttribute('sandbox', GAME_SANDBOX);
    }

    // Attempt srcdoc injection for ytgame/Pixi games so patches run before those libs.
    // Falls back to direct src= if the file can't be fetched (e.g. cross-origin blob URLs).
    let usedSrcdoc = false;
    try {
        const resp = await fetch(p);
        if (token !== _loadToken) return; // closed or replaced while fetching
        if (resp.ok) {
            let html = await resp.text();
            if (token !== _loadToken) return; // closed or replaced while reading body
            if (html.includes('ytgame.js') || html.includes('pixi') || html.includes('PIXI')) {
                html = html.replace(/(<head[^>]*>)/i, '$1' + GAME_PATCH_SCRIPT);
                frame.removeAttribute('src');
                frame.srcdoc = html;
                usedSrcdoc = true;
            }
        }
    } catch(e) { /* fetch failed — fall through to direct src */ }

    if (token !== _loadToken) return; // closed or replaced while loading

    if (!usedSrcdoc) {
        frame.removeAttribute('srcdoc');
        frame.src = p;
    }

    renderViewerButtons(); 
}

function goHome() {
    _loadToken++; // cancel any loadGame() that is still fetching
    // The Google Sites build uses a tab-filling fullscreen helper. Release it
    // directly before checking native fullscreen, otherwise its overlay can
    // remain above Home after a game is closed.
    const tabFullscreen = window.__ludusTabFullscreen;
    if (tabFullscreen?.element) tabFullscreen.exit();
    else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    viewer.style.display = "none";
    grid.style.display = "grid";
    frame.removeAttribute('srcdoc');
    frame.src = 'about:blank'; // Kill immediately — no background execution
    // Save once a player finishes a game instead of waiting for the next
    // minute-long background sync or an unreliable page-close event.
    window.saveDataToCloud?.(true);
    document.querySelector('.dock-container').style.transform = "translateX(-50%)";
    // Restore the scroll position saved when the user opened this game
    try {
        const saved = localStorage.getItem('mathmaster_scroll_pos');
        if (saved !== null) {
            requestAnimationFrame(() => window.scrollTo(0, parseInt(saved)));
        }
    } catch(e) {}
}

function isSecretUnlocked() {
    const deviceId = localStorage.getItem("mathmaster_device_id");
    const list = JSON.parse(localStorage.getItem("mathmaster_registered_devices") || "[]");
    const sessionUnlocked = sessionStorage.getItem("mathmaster_session_unlocked") === "true";
    return sessionUnlocked || (deviceId && list.includes(deviceId));
}

function getCustomGames() {
    return new Promise((resolve) => {
        if (!window.indexedDB) { resolve([]); return; }
        try {
            const request = indexedDB.open("GlassExplorerDB", 1);
            request.onupgradeneeded = () => resolve([]); 
            request.onsuccess = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains("files")) { resolve([]); return; }
                const transaction = db.transaction(["files"], "readonly");
                const store = transaction.objectStore("files");
                const getAllRequest = store.getAll();
                getAllRequest.onsuccess = () => {
                    const files = getAllRequest.result || [];
                    resolve(files.filter(f => f.path && f.path.startsWith("Games/") && f.name.endsWith(".html")));
                };
                getAllRequest.onerror = () => resolve([]);
            };
            request.onerror = () => resolve([]);
        } catch (error) { resolve([]); }
    });
}

const PASSWORD = "CabinTime2026!";
const MAX_DEVICES = 10;
const DEVICE_KEY = "mathmaster_device_id";
const MASTER_LIST_KEY = "mathmaster_registered_devices";

function checkPassword() {
    const input = document.getElementById("passwordInput").value;
    const remember = document.getElementById("rememberToggle").checked;
    const error = document.getElementById("loginError");
    const limit = document.getElementById("loginLimit");
    error.style.display = "none"; limit.style.display = "none";

    if (input !== PASSWORD) { error.style.display = "block"; return; }

    let deviceId = localStorage.getItem(DEVICE_KEY);
    let list = JSON.parse(localStorage.getItem(MASTER_LIST_KEY) || "[]");

    if (remember) {
        if (!deviceId || !list.includes(deviceId)) {
            if (list.length >= MAX_DEVICES) { limit.style.display = "block"; return; }
            deviceId = crypto.randomUUID();
            list.push(deviceId);
            localStorage.setItem(DEVICE_KEY, deviceId);
            localStorage.setItem(MASTER_LIST_KEY, JSON.stringify(list));
        }
    } else {
        sessionStorage.setItem("mathmaster_session_unlocked", "true");
    }

    document.getElementById("loginGate").style.display = "none";
    renderGamesGrid(); 
}

function toggleCredits() {
    const panel = document.getElementById("creditsPanel");
    if (panel) panel.style.display = (panel.style.display === "block") ? "none" : "block";
}

function reloadGame() {
    if (currentSrc) {
        loadGame(currentSrc); // re-runs fetch+srcdoc injection
    } else {
        const gameFrame = document.getElementById("gameFrame");
        if (gameFrame && gameFrame.src) gameFrame.src = gameFrame.src;
    }
}

function toggleFullscreen() {
    const viewerElement = document.getElementById("viewer");
    if (!document.fullscreenElement) viewerElement.requestFullscreen().catch(err => console.error(err));
    else document.exitFullscreen();
}

function openInNewTab() {
    // Resolve the URL from currentSrc (always set by loadGame, works for both
    // direct-src and srcdoc-injected games where gameFrame.src would be blank).
    if (!currentSrc) return;
    const url = new URL(currentSrc, window.location.href).href;
    // Use .call(window, ...) rather than the pre-bound form so Chromium's
    // user-gesture popup trust check sees a direct window.open invocation.
    // _nativeOpen is still the reference captured before any iframe could
    // clobber window.open, so we keep that protection too.
    _nativeOpen.call(window, url, '_blank');
}

// ==============================================
// === PASTE YOUR ENTIRE GAMES ARRAY HERE! ======
// ==============================================
const games = [
 
  {name:"Your Mom's House", path:"Versions/Assets/Game Data/Five Nights at Epsteins.html", logo:"Versions/Assets/Pictures/Non-edited/FNAE.webp", secret: true},
  {name:"Your Mom's House 2", path:"Versions/Assets/Game Data/Five Nights at Last Breath.html", logo:"Versions/Assets/Pictures/Non-edited/Mom21-n.webp", secret: true},
  {name:"Your Mom's Basics", path:"./Versions/Assets/Game Data/751.html", logo:"./Versions/Assets/Pictures/Non-edited/Basics-n.webp", secret: true},
 {name:"Papers, Please", path:"./Versions/Assets/Game Data/187.html", logo:"./Versions/Assets/Pictures/Non-edited/187.webp", secret: true},
 {name:"Pico's School (1999)", path:"./Versions/Assets/Game Data/687.html", logo:"./Versions/Assets/Pictures/Non-edited/687.webp", secret: true},
{name:"Yandere Simulator", path:"./Versions/Assets/Game Data/554.html", logo:"./Versions/Assets/Pictures/Non-edited/554.webp", secret: true},
 {name:"Kindergarten", path:"./Versions/Assets/Game Data/445.html", logo:"./Versions/Assets/Pictures/Non-edited/445.webp", secret: true},
  {name:"Kindergarten 2", path:"./Versions/Assets/Game Data/446.html", logo:"./Versions/Assets/Pictures/Non-edited/446.webp", secret: true},
  {name:"Kindergarten 3", path:"./Versions/Assets/Game Data/501.html", logo:"./Versions/Assets/Pictures/Non-edited/501.webp", secret: true},
{name:"Buckshot Roulette", path:"./Versions/Assets/Game Data/205-f.html", logo:"./Versions/Assets/Pictures/Non-edited/205.webp", secret: true},
  {name:"Nazi Zombies: Portable", path:"./Versions/Assets/Game Data/308.html", logo:"./Versions/Assets/Pictures/Non-edited/308.webp", secret: true},
{name:"Fear & Hunger", path:"./Versions/Assets/Game Data/706-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/706.webp", secret: true},
 {name:"Postal", path:"./Versions/Assets/Game Data/617-a.html", logo:"./Versions/Assets/Pictures/Non-edited/617.webp", secret: true},
 {name:"Andy's Apple Farm", path:"./Versions/Assets/Game Data/426.html", logo:"./Versions/Assets/Pictures/Non-edited/426.webp", secret: true},
  {name:"God's Flesh", path:"./Versions/Assets/Game Data/434.html", logo:"./Versions/Assets/Pictures/Non-edited/434.webp", secret: true}, 
 {name:"MiSide", path:"./Versions/Assets/Game Data/814.html", logo:"./Versions/Assets/Pictures/Non-edited/814.webp", secret: true},
{name:"Needy Streamer Overload", path:"./Versions/Assets/Game Data/708-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/708.webp", secret: true},
{name:"OMORI", path:"./Versions/Assets/Game Data/427-z.html", logo:"./Versions/Assets/Pictures/Non-edited/427.webp", secret: true},
{name:"Milk Inside a Bag of Milk Inside a Bag of Milk", path:"./Versions/Assets/Game Data/650-f.html", logo:"./Versions/Assets/Pictures/Non-edited/650.webp", secret: true},
  {name:"Yume Nikki", path:"./Versions/Assets/Game Data/433.html", logo:"./Versions/Assets/Pictures/Non-edited/433.webp", secret: true},
  {name:"Tiktok",path:"tiky.html", logo:"Versions/Assets/Pictures/Non-edited/tok-n.webp", isApp: true, appColor: "#ff0050",secret: true},
  {name:"Instagram",path:"insta.html",logo:"Versions/Assets/Pictures/Non-edited/insta.avif",isApp: true, appColor: "#E1306C", external:true,secret: true},
  {name:"Love Meter", path:"Versions/Assets/Game Data/love_meter.html", logo:"Versions/Assets/Pictures/Non-edited/LoveMeter-n.webp"},
  {name:"12 Mini Battles", path:"Versions/Assets/Game Data/12 Mini Battles.html", logo:"Versions/Assets/Pictures/Non-edited/12MiniBattles-n.webp"},
  {name:"1v1.lol", path:"Versions/Assets/Game Data/1v1.LoL.html", logo:"Versions/Assets/Pictures/Non-edited/1v1.lol-n.webp"},
  {name:"2048", path:"Versions/Assets/Game Data/2048.html", logo:"Versions/Assets/Pictures/Non-edited/2048-n.webp"},
  {name:"Among Us", path:"Versions/Assets/Game Data/Among Us.html", logo:"Versions/Assets/Pictures/Non-edited/AmongUs-n.webp"},
  {name:"Arthur's Nightmare", path:"Versions/Assets/Game Data/Arthur Nightmare.html", logo:"Versions/Assets/Pictures/Non-edited/Arthur-Nightmare-n.webp"},
  {name:"Backrooms", path:"Versions/Assets/Game Data/Backrooms.html", logo:"Versions/Assets/Pictures/Non-edited/Backrooms-n.webp"},
  {name:"Brawl Stars", path:"Versions/Assets/Game Data/Brawl Simulator 3D.html", logo:"Versions/Assets/Pictures/Non-edited/Brawl-n.webp"},
  {name:"Bad Ice Cream", path:"Versions/Assets/Game Data/Bad Ice Cream.html", logo:"Versions/Assets/Pictures/Non-edited/BadIceCream-n.webp"},
  {name:"Baseball Bros", path:"Versions/Assets/Game Data/Baseball Bros.html", logo:"Versions/Assets/Pictures/Non-edited/Baseball-n.webp"},
  {name: "Basket Bros", path: "Versions/Assets/Game Data/Basket Bros.html", logo: "Versions/Assets/Pictures/Non-edited/Basket-n.webp"},
  {name:"Basketball Stars", path:"Versions/Assets/Game Data/Basketball Stars.html", logo:"Versions/Assets/Pictures/Non-edited/BasketballStars-n.webp"},
  {name:"Block Blast", path:"Versions/Assets/Game Data/Block Blast.html", logo:"Versions/Assets/Pictures/Non-edited/BlockBlast-n.webp"},
  {name:"Bridge Race", path:"Versions/Assets/Game Data/Bridge Race.html", logo:"Versions/Assets/Pictures/Non-edited/BridgeRace-n.webp"},
  {name:"Candy Crush", path: "Versions/Assets/Game Data/Candy Crush.html", logo: "Versions/Assets/Pictures/Non-edited/CandyCrush-n.webp"},
  {name:"Clash Royale", path: "Versions/Assets/Game Data/trash/index.html", logo: "Versions/Assets/Pictures/Non-edited/trash-n.png"},
    {name:"Curveball", path: "Versions/Assets/Game Data/curve.html", logo: "Versions/Assets/Pictures/Non-edited/curve-n.png"},
  {name:"Cluster Rush", path:"Versions/Assets/Game Data/Cluster Rush.html", logo:"Versions/Assets/Pictures/Non-edited/ClusterTruck-n.webp"},
  {name:"Cookie Clicker", path:"Versions/Assets/Game Data/Cookie Clicker.html", logo:"Versions/Assets/Pictures/Non-edited/CookieClicker-n.ico", external:true},
  {name:"Coreball",path:"Versions/Assets/Game Data/Coreball.html", logo:"Versions/Assets/Pictures/Non-edited/Core-n.webp"},
  {name:"Crossyroad", path:"Versions/Assets/Game Data/Crossy Road.html", logo:"Versions/Assets/Pictures/Non-edited/CrossyRoad-n.webp"},
  {name:"Dinosaur Game",path:"Versions/Assets/Game Data/Chrome Dino.html", logo:"Versions/Assets/Pictures/Non-edited/DinosaurGame-n.webp"},
  {name:"Drift Hunters",path:"Versions/Assets/Game Data/Drift Hunters.html", logo:"Versions/Assets/Pictures/Non-edited/Drift-Hunters-n.webp"},
  {name:"Drive Mad", path:"Versions/Assets/Game Data/Drive Mad.html", logo:"Versions/Assets/Pictures/Non-edited/DriveMad-n.webp"},
  {name:"Duck Life 4", path:"Versions/Assets/Game Data/Duck Life 4.html", logo:"Versions/Assets/Pictures/Non-edited/DuckLife4-n.webp"},
  {name:"Five Nights at Freddy's", path:"Versions/Assets/Game Data/Five Nights at Freddys.html", logo:"Versions/Assets/Pictures/Non-edited/FNAF-n.webp"},
  {name:"Five Nights at Freddy's 2", path:"Versions/Assets/Game Data/Five Nights at Freddys 2.html", logo:"Versions/Assets/Pictures/Non-edited/FNAF2-n.webp"},
  {name:"Five Nights at Freddy's 3", path:"Versions/Assets/Game Data/Five Nights at Freddys 3.html", logo:"Versions/Assets/Pictures/Non-edited/FNAF3-n.webp"},
  {name:"Five Nights at Freddy's 4", path:"Versions/Assets/Game Data/Five Nights at Freddys 4.html", logo:"Versions/Assets/Pictures/Non-edited/FNAF4-n.webp"},
  {name:"Five Nights at Freddy's Sister Location", path:"Versions/Assets/Game Data/Five Nights at Freddys Sister Location.html", logo: "Versions/Assets/Pictures/Non-edited/Sister-Location-n.webp"},
  {name:"Five Nights at Freddy's Ultimate Customs Night", path:"Versions/Assets/Game Data/Five Nights at Freddys Ultimate Custom Night.html", logo: "Versions/Assets/Pictures/Non-edited/Customs-Night-n.webp"},
  {name: "Five Nights at Winston's", path: "Versions/Assets/Game Data/Five Nights at Winstons.html", logo: "Versions/Assets/Pictures/Non-edited/Winston-n.webp"},
  {name:"FNAF World", path:"Versions/Assets/Game Data/FNAF World.html", logo:"Versions/Assets/Pictures/Non-edited/FNAF-World.webp"},
  {name: "Free Rider Jumps", path: "Versions/Assets/Game Data/free_rider_jumps/index.html", logo: "Versions/Assets/Pictures/Non-edited/Free-n.webp"},
  {name:"Fruit Ninja", path:"Versions/Assets/Game Data/Fruit Ninja.html", logo:"Versions/Assets/Pictures/Non-edited/FruitNinja-n.webp"},
  {name:"Football Bros", path:"Versions/Assets/Game Data/Football Bros (1).html", logo:"Versions/Assets/Pictures/Non-edited/Football-n.webp"},
  {name:"Granny", path:"Versions/Assets/Game Data/Granny.html", logo:"Versions/Assets/Pictures/Non-edited/Granny-n.webp"},
  {name:"Granny 2", path:"Versions/Assets/Game Data/Granny 2.html", logo:"Versions/Assets/Pictures/Non-edited/Granny-2-n.webp"},
  {name:"Granny 3", path:"Versions/Assets/Game Data/Granny 3.html", logo:"Versions/Assets/Pictures/Non-edited/Granny-3-n.webp"},
  {name:"Hill Climb Racing Lite", path:"Versions/Assets/Game Data/Hill Climb Racing Lite.html", logo:"Versions/Assets/Pictures/Non-edited/Hill-n.webp", external:true},
  {name:"Idle Lumber Inc.", path:"Versions/Assets/Game Data/Idle Lumber Inc.html", logo:"Versions/Assets/Pictures/Non-edited/Lumber-n.webp"},
  {name:"Line Rider", path:"Versions/Assets/Game Data/Line Rider.html", logo: "Versions/Assets/Pictures/Non-edited/Line-Rider-n.webp"},
  {name:"Mario", path:"Versions/Assets/Game Data/Mario.html", logo: "Versions/Assets/Pictures/Non-edited/Mario-n.webp"},
  {name:"Minecraft", path:"Versions/Assets/Game Data/Minecraft 1.8.8.html", logo:"Versions/Assets/Pictures/Non-edited/Minecraft-n.webp",external:true},
  {name:"Moto X3M 2", path:"Versions/Assets/Game Data/motox3m2/index.html", logo:"Versions/Assets/Pictures/Non-edited/Motox3m2-n.webp"},
  {name:"Moto X3M Pool Party", path:"Versions/Assets/Game Data/Moto X3M Pool Party.html", logo:"Versions/Assets/Pictures/Non-edited/Motox3mPool-n.webp"},
  {name:"Moto X3M Spooky", path:"Versions/Assets/Game Data/Moto X3M Spooky.html", logo:"Versions/Assets/Pictures/Non-edited/Motox3mSpooky-n.webp"},
  {name:"Moto X3M Winter", path:"Versions/Assets/Game Data/Moto X3M Winter.html", logo:"Versions/Assets/Pictures/Non-edited/Motox3mWinter-n.webp"},
  {name:"Ovo 2", path:"Versions/Assets/Game Data/OvO 2.html", logo:"Versions/Assets/Pictures/Non-edited/OvO-2-n.webp"},
  {name:"Pac-man", path:"Versions/Assets/Game Data/Pac-Man.html", logo:"Versions/Assets/Pictures/Non-edited/Pacman-n.webp"},
  {name:"Plants Vs Zombies", path:"Versions/Assets/Game Data/Plants vs Zombies.html", logo:"Versions/Assets/Pictures/Non-edited/PlantsVsZombies-n.webp"},
  {name: "Poly Track", path: "Versions/Assets/Game Data/Poly Track Real.html", logo: "Versions/Assets/Pictures/Non-edited/Poly-n.webp"},
  {name:"Red Ball 4", path:"Versions/Assets/Game Data/Red Ball 4.html", logo:"Versions/Assets/Pictures/Non-edited/RedBall4-n.webp"},
  {name:"Red Ball 4 Vol. 2", path:"Versions/Assets/Game Data/Red Ball 4 Vol. 2.html", logo:"Versions/Assets/Pictures/Non-edited/RedBall4-2-n.webp"},
  {name:"Red Ball 4 Vol. 3", path:"Versions/Assets/Game Data/Red Ball 4 Vol. 3.html", logo:"Versions/Assets/Pictures/Non-edited/RedBall4-3-n.webp"},
  {name:"Retro Bowl", path:"Versions/Assets/Game Data/Retro Bowl.html", logo:"Versions/Assets/Pictures/Non-edited/Retrobowl-n.webp"},
  {name:"Riddle School", path:"Versions/Assets/Game Data/Riddle School.html", logo:"Versions/Assets/Pictures/Non-edited/Riddle-n.webp"},
  {name:"Riddle School 2", path:"Versions/Assets/Game Data/Riddle School 2.html", logo:"Versions/Assets/Pictures/Non-edited/Riddle-2-n.webp"},
  {name:"Riddle School 3", path:"Versions/Assets/Game Data/Riddle School 3.html", logo:"Versions/Assets/Pictures/Non-edited/Riddle-3-n.webp"},
  {name:"Riddle School 4", path:"Versions/Assets/Game Data/Riddle School 4.html", logo:"Versions/Assets/Pictures/Non-edited/Riddle-4-n.webp"},
  {name:"Riddle School 5", path:"Versions/Assets/Game Data/Riddle School 5.html", logo:"Versions/Assets/Pictures/Non-edited/Riddle-5-n.webp"},
  {name:"Riddle School 6", path:"Versions/Assets/Game Data/Riddle Transfer.html", logo:"Versions/Assets/Pictures/Non-edited/Riddle-6-n.webp"},
  {name:"Riddle School 7", path:"Versions/Assets/Game Data/Riddle Transfer 2.html", logo:"Versions/Assets/Pictures/Non-edited/Riddle-7-n.webp"},
  {name:"Rolly Vortex", path:"Versions/Assets/Game Data/Rolly Vortex.html", logo:"Versions/Assets/Pictures/Non-edited/RollyVortex-n.webp"},
  {name:"Rooftop Snipers", path:"Versions/Assets/Game Data/Rooftop Snipers.html", logo:"Versions/Assets/Pictures/Non-edited/RooftopSnipers-n.webp"},
  {name:"Run", path:"Versions/Assets/Game Data/Run 1.html", logo:"Versions/Assets/Pictures/Non-edited/Run1-n.webp"},
  {name: "Run 2", path: "Versions/Assets/Game Data/Run 2.html", logo: "Versions/Assets/Pictures/Non-edited/Run-2-n.webp"},
  {name:"Run 3", path:"Versions/Assets/Game Data/Run 3.html", logo:"Versions/Assets/Pictures/Non-edited/Run3-n.webp"},
  {name: "Space Invaders", path: "Versions/Assets/Game Data/Space Invaders.html", logo: "Versions/Assets/Pictures/Non-edited/SpaceInvaders-n.webp"},
  {name: "Schoolboy Runaway", path: "Versions/Assets/Game Data/Schoolboy Runaway.html", logo: "Versions/Assets/Pictures/Non-edited/Runaway-n.webp", external:true},
  {name: "Soccer Random", path: "Versions/Assets/Game Data/Soccer Random.html", logo: "Versions/Assets/Pictures/Non-edited/SoccerRandom-n.webp"},
  {name: "Soundboard", path: "Versions/Assets/Game Data/Soundboard.html", logo: "Versions/Assets/Pictures/Non-edited/Soundboard-n.webp"},
  {name:"Slope 2", path:"Versions/Assets/Game Data/Slope 2.html", logo:"Versions/Assets/Pictures/Non-edited/Slope2-n.webp"},
  {name:"Solar Smash", path:"Versions/Assets/Game Data/Solar Smash.html", logo:"Versions/Assets/Pictures/Non-edited/SolarSmash-n.webp"},
  {name:"Station Saturn", path:"Versions/Assets/Game Data/Station Saturn.html", logo:"Versions/Assets/Pictures/Non-edited/StationSaturn-n.webp"},
  {name:"Steal A Brainrot", path:"Versions/Assets/Game Data/Steal A Brainrot.html", logo:"Versions/Assets/Pictures/Non-edited/StealABrainrot-n.webp"},
  {name:"Subway Surfers", path:"Versions/Assets/Game Data/subway-surfers/index.html", logo:"Versions/Assets/Pictures/Non-edited/SubwaySurfers-n.webp"},
  {name:"Stickman Hook", path:"Versions/Assets/Game Data/Stickman Hook.html", logo:"Versions/Assets/Pictures/Non-edited/Stickman-n.webp"},
  {name:"Space Waves", path:"Versions/Assets/Game Data/Space Waves.html", logo:"Versions/Assets/Pictures/Non-edited/Space-Waves-n.webp"},
  {name:"Temple Run 2", path:"Versions/Assets/Game Data/Temple Run 2.html", logo:"Versions/Assets/Pictures/Non-edited/TempleRun2-n.webp"},
  {name:"Tunnel Rush", path: "Versions/Assets/Game Data/Tunnel Rush.html", logo: "Versions/Assets/Pictures/Non-edited/TunnelRush-n.webp"},
  {name:"The Impossible Quiz", path:"Versions/Assets/Game Data/The Impossible Quiz.html", logo:"Versions/Assets/Pictures/Non-edited/ImpossibleQuiz-n.webp"},
  {name:"The Man In The Window", path:"Versions/Assets/Game Data/The Man In The Window.html", logo:"Versions/Assets/Pictures/Non-edited/ManFromWindow-n.webp"},
  {name:"Tomb of the Mask", path:"Versions/Assets/Game Data/Tomb Of The Mask.html", logo:"Versions/Assets/Pictures/Non-edited/TombOfMask-n.webp"},
  {name:"Volleyball Random", path:"Versions/Assets/Game Data/Volley Random.html", logo:"Versions/Assets/Pictures/Non-edited/VolleyRandom-n.webp"},
  {name:"Wrestle Bros", path:"Versions/Assets/Game Data/Wrestle Bros.html", logo:"Versions/Assets/Pictures/Non-edited/wrestle-n.webp"},
  {name:"Wordle", path:"Versions/Assets/Game Data/Wordle.html", logo:"Versions/Assets/Pictures/Non-edited/Wordle-n.webp"},
  {name:"Yohoho.io", path:"Versions/Assets/Game Data/yo.html", logo: "Versions/Assets/Pictures/Non-edited/yohoho-n.webp"},
  {name:"Bowmasters", path:"./Versions/Assets/Game Data/0.html", logo:"./Versions/Assets/Pictures/Non-edited/0.webp", external:true},
  {name:"OvO", path:"./Versions/Assets/Game Data/1-fde.html", logo:"./Versions/Assets/Pictures/Non-edited/1.webp"},
  {name:"Gladihoppers", path:"./Versions/Assets/Game Data/4.html", logo:"./Versions/Assets/Pictures/Non-edited/4.webp"},
  {name:"Ice Dodo", path:"./Versions/Assets/Game Data/5.html", logo:"./Versions/Assets/Pictures/Non-edited/5.webp"},
  {name:"Jetpack Joyride", path:"./Versions/Assets/Game Data/7.html", logo:"./Versions/Assets/Pictures/Non-edited/7.webp"},
  {name:"Friday Night Funkin", path:"./Versions/Assets/Game Data/8-wow.html", logo:"./Versions/Assets/Pictures/Non-edited/8.webp"},
  {name:"Sprunki", path:"./Versions/Assets/Game Data/9.html", logo:"./Versions/Assets/Pictures/Non-edited/9.webp"},
  {name:"Attack Hole", path:"./Versions/Assets/Game Data/13.html", logo:"./Versions/Assets/Pictures/Non-edited/13.webp", external:true},
  {name:"Color Water Sort 3D", path:"./Versions/Assets/Game Data/15.html", logo:"./Versions/Assets/Pictures/Non-edited/15.webp", external:true},
  {name:"Magic Tiles 3", path:"./Versions/Assets/Game Data/17.html", logo:"./Versions/Assets/Pictures/Non-edited/17.webp", external:true},
  {name:"Stacky Dash", path:"./Versions/Assets/Game Data/18.html", logo:"./Versions/Assets/Pictures/Non-edited/18.webp", external:true},
  {name:"Turbo Stars", path:"./Versions/Assets/Game Data/21.html", logo:"./Versions/Assets/Pictures/Non-edited/21.webp", external:true},
  {name:"Basket Battle", path:"./Versions/Assets/Game Data/25.html", logo:"./Versions/Assets/Pictures/Non-edited/25.webp"},
  {name:"Amaze", path:"./Versions/Assets/Game Data/26.html", logo:"./Versions/Assets/Pictures/Non-edited/26.webp", external:true},
  {name:"Basketball Frvr", path:"./Versions/Assets/Game Data/28.html", logo:"./Versions/Assets/Pictures/Non-edited/28.webp"},
  {name:"Bazooka Boy", path:"./Versions/Assets/Game Data/29.html", logo:"./Versions/Assets/Pictures/Non-edited/29.webp", external:true},
  {name:"Bottle Jump 3D", path:"./Versions/Assets/Game Data/30.html", logo:"./Versions/Assets/Pictures/Non-edited/30.webp", external:true},
  {name:"Color Match", path:"./Versions/Assets/Game Data/31.html", logo:"./Versions/Assets/Pictures/Non-edited/31.webp"},
  {name:"Retro Bowl College", path:"./Versions/Assets/Game Data/Retro Bowl College.html", logo:"./Versions/Assets/Pictures/Non-edited/34.webp"},
  {name:"Monster Tracks", path:"./Versions/Assets/Game Data/36.html", logo:"./Versions/Assets/Pictures/Non-edited/36.webp"},
  {name:"Gobble", path:"./Versions/Assets/Game Data/37.html", logo:"./Versions/Assets/Pictures/Non-edited/37.webp"},
  {name:"Road of Fury", path:"./Versions/Assets/Game Data/42.html", logo:"./Versions/Assets/Pictures/Non-edited/42.webp"},
  {name:"Driven Wild", path:"./Versions/Assets/Game Data/43.html", logo:"./Versions/Assets/Pictures/Non-edited/43.webp"},
  {name:"Ragdoll Hit", path:"./Versions/Assets/Game Data/44-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/44.webp"},
  {name:"Vex 1", path:"./Versions/Assets/Game Data/45.html", logo:"./Versions/Assets/Pictures/Non-edited/45.webp"},
  {name:"Vex 2", path:"./Versions/Assets/Game Data/46.html", logo:"./Versions/Assets/Pictures/Non-edited/46.webp"},
  {name:"Vex 3", path:"./Versions/Assets/Game Data/47.html", logo:"./Versions/Assets/Pictures/Non-edited/47.webp"},
  {name:"Vex 3 XMAS", path:"./Versions/Assets/Game Data/48.html", logo:"./Versions/Assets/Pictures/Non-edited/48.webp"},
  {name:"Vex 5", path:"./Versions/Assets/Game Data/50.html", logo:"./Versions/Assets/Pictures/Non-edited/50.webp"},
  {name:"Vex 6", path:"./Versions/Assets/Game Data/51.html", logo:"./Versions/Assets/Pictures/Non-edited/51.webp"},
  {name:"Vex 7", path:"./Versions/Assets/Game Data/52.html", logo:"./Versions/Assets/Pictures/Non-edited/52.webp"},
  {name:"Vex 8", path:"./Versions/Assets/Game Data/53.html", logo:"./Versions/Assets/Pictures/Non-edited/53.webp"},
  {name:"Vex Challenges", path:"./Versions/Assets/Game Data/54.html", logo:"./Versions/Assets/Pictures/Non-edited/54.webp"},
  {name:"Vex X3M", path:"./Versions/Assets/Game Data/55.html", logo:"./Versions/Assets/Pictures/Non-edited/55.webp"},
  {name:"Vex X3M 2", path:"./Versions/Assets/Game Data/56.html", logo:"./Versions/Assets/Pictures/Non-edited/56.webp"},
  {name:"A Dance of Fire and Ice", path:"./Versions/Assets/Game Data/59.html", logo:"./Versions/Assets/Pictures/Non-edited/59.webp"},
  {name:"Achievement Unlocked", path:"./Versions/Assets/Game Data/60.html", logo:"./Versions/Assets/Pictures/Non-edited/60.webp"},
  {name:"Achievement Unlocked 2", path:"./Versions/Assets/Game Data/61.html", logo:"./Versions/Assets/Pictures/Non-edited/61.webp"},
  {name:"Achievement Unlocked 3", path:"./Versions/Assets/Game Data/62.html", logo:"./Versions/Assets/Pictures/Non-edited/62.webp"},
  {name:"Baldi's Basics", path:"./Versions/Assets/Game Data/65-fixed.html", logo:"./Versions/Assets/Pictures/Non-edited/65.webp"},
  {name:"Basket Random", path:"./Versions/Assets/Game Data/66.html", logo:"./Versions/Assets/Pictures/Non-edited/66.webp"},
  {name:"Big NEON Tower Tiny Square", path:"./Versions/Assets/Game Data/68.html", logo:"./Versions/Assets/Pictures/Non-edited/68.webp"},
  {name:"Big ICE Tower Tiny Square", path:"./Versions/Assets/Game Data/69.html", logo:"./Versions/Assets/Pictures/Non-edited/69.webp"},
  {name:"BitLife", path:"./Versions/Assets/Game Data/70.html", logo:"./Versions/Assets/Pictures/Non-edited/70.webp"},
  {name:"Bloons TD 2", path:"./Versions/Assets/Game Data/72.html", logo:"./Versions/Assets/Pictures/Non-edited/72.webp"},
  {name:"Bloons TD 4", path:"./Versions/Assets/Game Data/74.html", logo:"./Versions/Assets/Pictures/Non-edited/74.webp"},
  {name:"Bloons TD 5", path:"./Versions/Assets/Game Data/75-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/75.webp"},
  {name:"Bob The Robber 2", path:"./Versions/Assets/Game Data/76-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/76.webp"},
  {name:"Boxing Random", path:"./Versions/Assets/Game Data/77.html", logo:"./Versions/Assets/Pictures/Non-edited/77.webp"},
  {name:"Burrito Bison: Launcha Libre", path:"./Versions/Assets/Game Data/78.html", logo:"./Versions/Assets/Pictures/Non-edited/78.webp"},
  {name:"Cannon Basketball", path:"./Versions/Assets/Game Data/79.html", logo:"./Versions/Assets/Pictures/Non-edited/79.webp"},
  {name:"Cannon Basketball 2", path:"./Versions/Assets/Game Data/80.html", logo:"./Versions/Assets/Pictures/Non-edited/80.webp"},
  {name:"Cubefield", path:"./Versions/Assets/Game Data/84.html", logo:"./Versions/Assets/Pictures/Non-edited/84.webp"},
  {name:"Cut the Rope", path:"./Versions/Assets/Game Data/85-f.html", logo:"./Versions/Assets/Pictures/Non-edited/85.webp"},
  {name:"Gunspin", path:"./Versions/Assets/Game Data/91.html", logo:"./Versions/Assets/Pictures/Non-edited/91.webp"},
  {name:"Highway Racer 2", path:"./Versions/Assets/Game Data/92.html", logo:"./Versions/Assets/Pictures/Non-edited/92.webp"},
  {name:"Johnny Trigger", path:"./Versions/Assets/Game Data/93.html", logo:"./Versions/Assets/Pictures/Non-edited/93.webp"},
  {name:"Moto X3M", path:"./Versions/Assets/Game Data/96.html", logo:"./Versions/Assets/Pictures/Non-edited/96.webp"},
  {name:"Ninja vs EvilCorp", path:"./Versions/Assets/Game Data/101.html", logo:"./Versions/Assets/Pictures/Non-edited/101.webp"},
  {name:"Paper.io 2", path:"./Versions/Assets/Game Data/102.html", logo:"./Versions/Assets/Pictures/Non-edited/102.webp"},
  {name:"The World's Hardest Game", path:"./Versions/Assets/Game Data/103.html", logo:"./Versions/Assets/Pictures/Non-edited/103.webp"},
  {name:"The World's Hardest Game 3", path:"./Versions/Assets/Game Data/104.html", logo:"./Versions/Assets/Pictures/Non-edited/104.webp"},
  {name:"The World's Hardest Game 4", path:"./Versions/Assets/Game Data/105.html", logo:"./Versions/Assets/Pictures/Non-edited/105.webp"},
  {name:"This Is The Only Level", path:"./Versions/Assets/Game Data/106.html", logo:"./Versions/Assets/Pictures/Non-edited/106.webp"},
  {name:"This Is The Only Level 2", path:"./Versions/Assets/Game Data/107.html", logo:"./Versions/Assets/Pictures/Non-edited/107.webp"},
  {name:"Tiny Fishing", path:"./Versions/Assets/Game Data/108.html", logo:"./Versions/Assets/Pictures/Non-edited/108.webp"},
  {name:"Toss The Turtle", path:"./Versions/Assets/Game Data/110-f.html", logo:"./Versions/Assets/Pictures/Non-edited/110.webp"},
  {name:"Tube Jumpers", path:"./Versions/Assets/Game Data/111.html", logo:"./Versions/Assets/Pictures/Non-edited/111.webp"},
  {name:"Ruffle", path:"./Versions/Assets/Game Data/113.html", logo:"./Versions/Assets/Pictures/Non-edited/113.webp"},
  {name:"8 Ball Pool", path:"./Versions/Assets/Game Data/115.html", logo:"./Versions/Assets/Pictures/Non-edited/115.webp"},
  {name:"Snow Rider 3D", path:"./Versions/Assets/Game Data/119.html", logo:"./Versions/Assets/Pictures/Non-edited/119.webp"},
  {name:"Fashion Battle", path:"./Versions/Assets/Game Data/127.html", logo:"./Versions/Assets/Pictures/Non-edited/127.webp", external:true},
  {name:"Slice it All", path:"./Versions/Assets/Game Data/128.html", logo:"./Versions/Assets/Pictures/Non-edited/128.webp"},
  {name:"Flappy Bird", path:"./Versions/Assets/Game Data/129.html", logo:"./Versions/Assets/Pictures/Non-edited/129.webp"},
  {name:"osu!", path:"./Versions/Assets/Game Data/130.html", logo:"./Versions/Assets/Pictures/Non-edited/130.webp"},
  {name:"8 Ball Classic", path:"./Versions/Assets/Game Data/146.html", logo:"./Versions/Assets/Pictures/Non-edited/146.webp", external:true},
  {name:"Angry Birds Showdown", path:"./Versions/Assets/Game Data/147.html", logo:"./Versions/Assets/Pictures/Non-edited/147.webp", external:true},
  {name:"Archery World Tour", path:"./Versions/Assets/Game Data/148.html", logo:"./Versions/Assets/Pictures/Non-edited/148.webp", external:true},
  {name:"Ball Blast", path:"./Versions/Assets/Game Data/149.html", logo:"./Versions/Assets/Pictures/Non-edited/149.webp", external:true},
  {name:"Cannon Balls 3D", path:"./Versions/Assets/Game Data/150.html", logo:"./Versions/Assets/Pictures/Non-edited/150.webp"},
  {name:"Chess Classic", path:"./Versions/Assets/Game Data/151.html", logo:"./Versions/Assets/Pictures/Non-edited/151.webp"},
  {name:"Draw the Line", path:"./Versions/Assets/Game Data/152.html", logo:"./Versions/Assets/Pictures/Non-edited/152.webp"},
  {name:"Flappy Dunk", path:"./Versions/Assets/Game Data/153.html", logo:"./Versions/Assets/Pictures/Non-edited/153.webp", external:true},
  {name:"Guess Their Answer", path:"./Versions/Assets/Game Data/155.html", logo:"./Versions/Assets/Pictures/Non-edited/155.webp", external:true},
  {name:"Harvest.io", path:"./Versions/Assets/Game Data/156.html", logo:"./Versions/Assets/Pictures/Non-edited/156.webp", external:true},
  {name:"State.io", path:"./Versions/Assets/Game Data/161.html", logo:"./Versions/Assets/Pictures/Non-edited/161.webp", external:true},
  {name:"Tower Crash 3D", path:"./Versions/Assets/Game Data/162.html", logo:"./Versions/Assets/Pictures/Non-edited/162.webp", external:true},
  {name:"Trivia Crack", path:"./Versions/Assets/Game Data/163.html", logo:"./Versions/Assets/Pictures/Non-edited/163.webp", external:true},
  {name:"Crazy Cattle 3D", path:"./Versions/Assets/Game Data/164-temp2.html", logo:"./Versions/Assets/Pictures/Non-edited/164.webp"},
  {name:"Bad Parenting 1", path:"./Versions/Assets/Game Data/166.html", logo:"./Versions/Assets/Pictures/Non-edited/166.webp"},
  {name:"Blade Ball", path:"./Versions/Assets/Game Data/167.html", logo:"./Versions/Assets/Pictures/Non-edited/167.webp"},
  {name:"Blocky Snakes", path:"./Versions/Assets/Game Data/168.html", logo:"./Versions/Assets/Pictures/Non-edited/168.webp"},
  {name:"Bloxorz", path:"./Versions/Assets/Game Data/169.html", logo:"./Versions/Assets/Pictures/Non-edited/169.webp"},
  {name:"Big Tower Tiny Square 2", path:"./Versions/Assets/Game Data/170.html", logo:"./Versions/Assets/Pictures/Non-edited/170.webp"},
  {name:"Melon Playground", path:"./Versions/Assets/Game Data/172.html", logo:"./Versions/Assets/Pictures/Non-edited/172.webp"},
  {name:"World Box", path:"./Versions/Assets/Game Data/174.html", logo:"./Versions/Assets/Pictures/Non-edited/174.webp"},
  {name:"Run 1", path:"./Versions/Assets/Game Data/175.html", logo:"./Versions/Assets/Pictures/Non-edited/175.webp"},
  {name:"Swords and Souls", path:"./Versions/Assets/Game Data/178.html", logo:"./Versions/Assets/Pictures/Non-edited/178.webp"},
  {name:"n-gon", path:"./Versions/Assets/Game Data/180.html", logo:"./Versions/Assets/Pictures/Non-edited/180.webp"},
  {name:"Five Nights at Freddy's: Sister Location", path:"./Versions/Assets/Game Data/185.html", logo:"./Versions/Assets/Pictures/Non-edited/185.webp"},
  {name:"Ragdoll Archers", path:"./Versions/Assets/Game Data/186.html", logo:"./Versions/Assets/Pictures/Non-edited/186.webp"},
  {name:"Scrap Metal 3", path:"./Versions/Assets/Game Data/188e.html", logo:"./Versions/Assets/Pictures/Non-edited/188.webp"},
  {name:"Five Nights at Freddy's: World", path:"./Versions/Assets/Game Data/190.html", logo:"./Versions/Assets/Pictures/Non-edited/190.webp"},
  {name:"Five Nights at Freddy's: Pizza Simulator", path:"./Versions/Assets/Game Data/191.html", logo:"./Versions/Assets/Pictures/Non-edited/191.webp"},
  {name:"Do NOT Take This Cat Home", path:"./Versions/Assets/Game Data/193.html", logo:"./Versions/Assets/Pictures/Non-edited/193.webp"},
  {name:"People Playground", path:"./Versions/Assets/Game Data/194-a.html", logo:"./Versions/Assets/Pictures/Non-edited/194-m.webp", external:true},
  {name:"R.E.P.O", path:"./Versions/Assets/Game Data/195.html", logo:"./Versions/Assets/Pictures/Non-edited/195.webp"},
  {name:"ULTRAKILL", path:"./Versions/Assets/Game Data/196-fixed.html", logo:"./Versions/Assets/Pictures/Non-edited/196.webp", external:true},
  {name:"Elastic Man", path:"./Versions/Assets/Game Data/197.html", logo:"./Versions/Assets/Pictures/Non-edited/197.webp"},
  {name:"Slope", path:"./Versions/Assets/Game Data/198.html", logo:"./Versions/Assets/Pictures/Non-edited/198.webp"},
  {name:"Time Shooter 1", path:"./Versions/Assets/Game Data/199.html", logo:"./Versions/Assets/Pictures/Non-edited/199.webp"},
  {name:"Time Shooter 2", path:"./Versions/Assets/Game Data/200.html", logo:"./Versions/Assets/Pictures/Non-edited/200.webp"},
  {name:"Time Shooter 3: SWAT", path:"./Versions/Assets/Game Data/201.html", logo:"./Versions/Assets/Pictures/Non-edited/201.webp"},
  {name:"DOOM", path:"./Versions/Assets/Game Data/203-a.html", logo:"./Versions/Assets/Pictures/Non-edited/203.webp"},
  {name:"Snowbattle.io", path:"./Versions/Assets/Game Data/207.html", logo:"./Versions/Assets/Pictures/Non-edited/207.webp"},
  {name:"Dragon vs Bricks", path:"./Versions/Assets/Game Data/210.html", logo:"./Versions/Assets/Pictures/Non-edited/210.webp"},
  {name:"Death Run 3D", path:"./Versions/Assets/Game Data/211.html", logo:"./Versions/Assets/Pictures/Non-edited/211.webp"},
  {name:"Cut the Rope", path:"./Versions/Assets/Game Data/212-f.html", logo:"./Versions/Assets/Pictures/Non-edited/212.webp"},
  {name:"Cut the Rope: Time Travel", path:"./Versions/Assets/Game Data/213-f.html", logo:"./Versions/Assets/Pictures/Non-edited/213.webp"},
  {name:"Cut the Rope: Holiday Gift", path:"./Versions/Assets/Game Data/214-fi.html", logo:"./Versions/Assets/Pictures/Non-edited/214.webp"},
  {name:"Bendy and the Ink Machine", path:"./Versions/Assets/Game Data/215.html", logo:"./Versions/Assets/Pictures/Non-edited/215.webp"},
  {name:"That's Not My Neighbor", path:"./Versions/Assets/Game Data/216.html", logo:"./Versions/Assets/Pictures/Non-edited/216.webp"},
  {name:"Hotline Miami", path:"./Versions/Assets/Game Data/217-c.html", logo:"./Versions/Assets/Pictures/Non-edited/217.webp"},
  {name:"Papa's Bakeria", path:"./Versions/Assets/Game Data/218.html", logo:"./Versions/Assets/Pictures/Non-edited/218.webp"},
  {name:"Papa's Burgeria", path:"./Versions/Assets/Game Data/219.html", logo:"./Versions/Assets/Pictures/Non-edited/219.webp"},
  {name:"Papa's Cheeseria", path:"./Versions/Assets/Game Data/220.html", logo:"./Versions/Assets/Pictures/Non-edited/220.webp"},
  {name:"Papa's Cupcakeria", path:"./Versions/Assets/Game Data/221.html", logo:"./Versions/Assets/Pictures/Non-edited/221.webp"},
  {name:"Papa's Donuteria", path:"./Versions/Assets/Game Data/222.html", logo:"./Versions/Assets/Pictures/Non-edited/222.webp"},
  {name:"Papa's Freezeria", path:"./Versions/Assets/Game Data/223.html", logo:"./Versions/Assets/Pictures/Non-edited/223.webp"},
  {name:"Papa's Hot Doggeria", path:"./Versions/Assets/Game Data/224.html", logo:"./Versions/Assets/Pictures/Non-edited/224.webp"},
  {name:"Papa's Pancakeria", path:"./Versions/Assets/Game Data/225.html", logo:"./Versions/Assets/Pictures/Non-edited/225.webp"},
  {name:"Papa's Pastaria", path:"./Versions/Assets/Game Data/226.html", logo:"./Versions/Assets/Pictures/Non-edited/226.webp"},
  {name:"Papa's Pizeria", path:"./Versions/Assets/Game Data/227.html", logo:"./Versions/Assets/Pictures/Non-edited/227.webp"},
  {name:"Papa's Scooperia", path:"./Versions/Assets/Game Data/228.html", logo:"./Versions/Assets/Pictures/Non-edited/228.webp"},
  {name:"Papa's Sushiria", path:"./Versions/Assets/Game Data/229.html", logo:"./Versions/Assets/Pictures/Non-edited/229.webp"},
  {name:"Papa's Taco Mia", path:"./Versions/Assets/Game Data/230.html", logo:"./Versions/Assets/Pictures/Non-edited/230.webp"},
  {name:"Papa's Wingeria", path:"./Versions/Assets/Game Data/231.html", logo:"./Versions/Assets/Pictures/Non-edited/231.webp"},
  {name:"Superhot", path:"./Versions/Assets/Game Data/233.html", logo:"./Versions/Assets/Pictures/Non-edited/233.webp"},
  {name:"Duck Life", path:"./Versions/Assets/Game Data/234.html", logo:"./Versions/Assets/Pictures/Non-edited/234.webp"},
  {name:"Duck Life 2", path:"./Versions/Assets/Game Data/235.html", logo:"./Versions/Assets/Pictures/Non-edited/235.webp"},
  {name:"Duck Life 3", path:"./Versions/Assets/Game Data/236.html", logo:"./Versions/Assets/Pictures/Non-edited/236.webp"},
  {name:"Duck Life 5", path:"./Versions/Assets/Game Data/238.html", logo:"./Versions/Assets/Pictures/Non-edited/238.webp"},
  {name:"Red Ball 3", path:"./Versions/Assets/Game Data/241.html", logo:"./Versions/Assets/Pictures/Non-edited/241.webp"},
  {name:"Wheely", path:"./Versions/Assets/Game Data/245.html", logo:"./Versions/Assets/Pictures/Non-edited/245.webp"},
  {name:"Wheely 2", path:"./Versions/Assets/Game Data/246.html", logo:"./Versions/Assets/Pictures/Non-edited/246.webp"},
  {name:"Wheely 3", path:"./Versions/Assets/Game Data/247.html", logo:"./Versions/Assets/Pictures/Non-edited/247.webp"},
  {name:"Wheely 4", path:"./Versions/Assets/Game Data/248.html", logo:"./Versions/Assets/Pictures/Non-edited/248.webp"},
  {name:"Wheely 5", path:"./Versions/Assets/Game Data/249.html", logo:"./Versions/Assets/Pictures/Non-edited/249.webp"},
  {name:"Wheely 6", path:"./Versions/Assets/Game Data/250.html", logo:"./Versions/Assets/Pictures/Non-edited/250.webp"},
  {name:"Wheely 7", path:"./Versions/Assets/Game Data/251.html", logo:"./Versions/Assets/Pictures/Non-edited/251.webp"},
  {name:"Wheely 8", path:"./Versions/Assets/Game Data/252.html", logo:"./Versions/Assets/Pictures/Non-edited/252.webp"},
  {name:"Crazy Kitty 3D", path:"./Versions/Assets/Game Data/256.html", logo:"./Versions/Assets/Pictures/Non-edited/256.webp"},
  {name:"Google Baseball", path:"./Versions/Assets/Game Data/257.html", logo:"./Versions/Assets/Pictures/Non-edited/257.webp"},
  {name:"A Bite at Freddy's", path:"./Versions/Assets/Game Data/258.html", logo:"./Versions/Assets/Pictures/Non-edited/258.webp"},
  {name:"Class of '09", path:"./Versions/Assets/Game Data/259.html", logo:"./Versions/Assets/Pictures/Non-edited/259.webp"},
  {name:"RE:RUN", path:"./Versions/Assets/Game Data/260.html", logo:"./Versions/Assets/Pictures/Non-edited/260.webp"},
  {name:"Half Life", path:"./Versions/Assets/Game Data/262.html", logo:"./Versions/Assets/Pictures/Non-edited/262.webp"},
  {name:"Escape Road", path:"./Versions/Assets/Game Data/264.html", logo:"./Versions/Assets/Pictures/Non-edited/264.webp"},
  {name:"Escape Road 2", path:"./Versions/Assets/Game Data/265-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/265.webp"},
  {name:"Pizza Tower", path:"./Versions/Assets/Game Data/267.html", logo:"./Versions/Assets/Pictures/Non-edited/267.webp"},
  {name:"Bacon May Die", path:"./Versions/Assets/Game Data/268.html", logo:"./Versions/Assets/Pictures/Non-edited/268.webp"},
  {name:"Bad Ice Cream 2", path:"./Versions/Assets/Game Data/270.html", logo:"./Versions/Assets/Pictures/Non-edited/270.webp"},
  {name:"Bad Ice Cream 3", path:"./Versions/Assets/Game Data/271.html", logo:"./Versions/Assets/Pictures/Non-edited/271.webp"},
  {name:"BlockPost", path:"./Versions/Assets/Game Data/273.html", logo:"./Versions/Assets/Pictures/Non-edited/273.webp"},
  {name:"CircloO", path:"./Versions/Assets/Game Data/274.html", logo:"./Versions/Assets/Pictures/Non-edited/274.webp"},
  {name:"CircloO 2", path:"./Versions/Assets/Game Data/275.html", logo:"./Versions/Assets/Pictures/Non-edited/275.webp"},
  {name:"Evil Glitch", path:"./Versions/Assets/Game Data/277.html", logo:"./Versions/Assets/Pictures/Non-edited/277.webp"},
  {name:"Madalin Stunt Cars 2", path:"./Versions/Assets/Game Data/278.html", logo:"./Versions/Assets/Pictures/Non-edited/278.webp"},
  {name:"Madalin Stunt Cars 3", path:"./Versions/Assets/Game Data/279.html", logo:"./Versions/Assets/Pictures/Non-edited/279.webp"},
  {name:"Papery Planes", path:"./Versions/Assets/Game Data/280.html", logo:"./Versions/Assets/Pictures/Non-edited/280.webp"},
  {name:"Pixel Gun Survival", path:"./Versions/Assets/Game Data/281.html", logo:"./Versions/Assets/Pictures/Non-edited/281.webp"},
  {name:"Protektor", path:"./Versions/Assets/Game Data/282.html", logo:"./Versions/Assets/Pictures/Non-edited/282.webp"},
  {name:"War The Knights", path:"./Versions/Assets/Game Data/284.html", logo:"./Versions/Assets/Pictures/Non-edited/284.webp"},
  {name:"Endoparasitic", path:"./Versions/Assets/Game Data/286.html", logo:"./Versions/Assets/Pictures/Non-edited/286.webp"},
  {name:"Riddle Transfer", path:"./Versions/Assets/Game Data/292.html", logo:"./Versions/Assets/Pictures/Non-edited/292.webp"},
  {name:"Riddle Transfer 2", path:"./Versions/Assets/Game Data/293.html", logo:"./Versions/Assets/Pictures/Non-edited/293.webp"},
  {name:"Idle Dice", path:"./Versions/Assets/Game Data/294.html", logo:"./Versions/Assets/Pictures/Non-edited/294.webp"},
  {name:"Little Runmo", path:"./Versions/Assets/Game Data/302.html", logo:"./Versions/Assets/Pictures/Non-edited/302.webp"},
  {name:"Territorial.io", path:"./Versions/Assets/Game Data/303.html", logo:"./Versions/Assets/Pictures/Non-edited/303.webp", external:true},
  {name:"Alien Hominid", path:"./Versions/Assets/Game Data/304.html", logo:"./Versions/Assets/Pictures/Non-edited/304.webp"},
  {name:"Tanuki Sunset", path:"./Versions/Assets/Game Data/305.html", logo:"./Versions/Assets/Pictures/Non-edited/305.webp"},
  {name:"Shipo.io", path:"./Versions/Assets/Game Data/306.html", logo:"./Versions/Assets/Pictures/Non-edited/306.webp"},
  {name:"Sandboxels", path:"./Versions/Assets/Game Data/309.html", logo:"./Versions/Assets/Pictures/Non-edited/309.webp"},
  {name:"Dreadhead Parkour", path:"./Versions/Assets/Game Data/310.html", logo:"./Versions/Assets/Pictures/Non-edited/310.webp"},
  {name:"Sandtris", path:"./Versions/Assets/Game Data/311.html", logo:"./Versions/Assets/Pictures/Non-edited/311.webp"},
  {name:"BlackJack", path:"./Versions/Assets/Game Data/312.html", logo:"./Versions/Assets/Pictures/Non-edited/312.webp"},
  {name:"Minesweeper Mania", path:"./Versions/Assets/Game Data/313.html", logo:"./Versions/Assets/Pictures/Non-edited/313.webp"},
  {name:"Jelly Mario", path:"./Versions/Assets/Game Data/315.html", logo:"./Versions/Assets/Pictures/Non-edited/315.webp"},
  {name:"Angry Birds Chrome", path:"./Versions/Assets/Game Data/316.html", logo:"./Versions/Assets/Pictures/Non-edited/316.webp", external:true},
  {name:"sandspiel", path:"./Versions/Assets/Game Data/317.html", logo:"./Versions/Assets/Pictures/Non-edited/317.webp"},
  {name:"Side Effects", path:"./Versions/Assets/Game Data/318.html", logo:"./Versions/Assets/Pictures/Non-edited/318.webp", external:true},
  {name:"Build a Queen", path:"./Versions/Assets/Game Data/319.html", logo:"./Versions/Assets/Pictures/Non-edited/319.webp"},
  {name:"3D Bowling", path:"./Versions/Assets/Game Data/320.html", logo:"./Versions/Assets/Pictures/Non-edited/320.webp", external:true},
  {name:"Sushi Roll", path:"./Versions/Assets/Game Data/322.html", logo:"./Versions/Assets/Pictures/Non-edited/322.webp", external:true},
  {name:"Find the Alien", path:"./Versions/Assets/Game Data/323.html", logo:"./Versions/Assets/Pictures/Non-edited/323.webp", external:true},
  {name:"Kitchen Bazar", path:"./Versions/Assets/Game Data/325.html", logo:"./Versions/Assets/Pictures/Non-edited/325.webp"},
  {name:"Pokey Ball", path:"./Versions/Assets/Game Data/326.html", logo:"./Versions/Assets/Pictures/Non-edited/326.webp", external:true},
  {name:"Slime.io", path:"./Versions/Assets/Game Data/327.html", logo:"./Versions/Assets/Pictures/Non-edited/327.webp", external:true},
  {name:"Om Nom Run", path:"./Versions/Assets/Game Data/328.html", logo:"./Versions/Assets/Pictures/Non-edited/328.webp", external:true},
  {name:"TileTopia", path:"./Versions/Assets/Game Data/329a.html", logo:"./Versions/Assets/Pictures/Non-edited/329.webp"},
  {name:"BitPlanes", path:"./Versions/Assets/Game Data/330.html", logo:"./Versions/Assets/Pictures/Non-edited/330.webp"},
  {name:"Crazy Cars", path:"./Versions/Assets/Game Data/331.html", logo:"./Versions/Assets/Pictures/Non-edited/331.webp"},
  {name:"Fancy Pants Adventure 2", path:"./Versions/Assets/Game Data/334.html", logo:"./Versions/Assets/Pictures/Non-edited/334.webp"},
  {name:"Fancy Pants Adventure 4 Part 2", path:"./Versions/Assets/Game Data/337.html", logo:"./Versions/Assets/Pictures/Non-edited/337.webp"},
  {name:"Getaway Shootout", path:"./Versions/Assets/Game Data/338.html", logo:"./Versions/Assets/Pictures/Non-edited/338.webp"},
  {name:"Learn to Fly", path:"./Versions/Assets/Game Data/340.html", logo:"./Versions/Assets/Pictures/Non-edited/340.webp"},
  {name:"Learn to Fly 3", path:"./Versions/Assets/Game Data/342.html", logo:"./Versions/Assets/Pictures/Non-edited/342.webp"},
  {name:"Learn to Fly Idle", path:"./Versions/Assets/Game Data/343.html", logo:"./Versions/Assets/Pictures/Non-edited/343.webp"},
  {name:"Raft Wars", path:"./Versions/Assets/Game Data/Raft Wars.html", logo:"./Versions/Assets/Pictures/Non-edited/344.webp"},
  {name:"Raft Wars 2", path:"./Versions/Assets/Game Data/345.html", logo:"./Versions/Assets/Pictures/Non-edited/345.webp"},
  {name:"Sort the Court", path:"./Versions/Assets/Game Data/346.html", logo:"./Versions/Assets/Pictures/Non-edited/346.webp"},
  {name:"They Are Coming", path:"./Versions/Assets/Game Data/348.html", logo:"./Versions/Assets/Pictures/Non-edited/348.webp"},
  {name:"Spiral Roll", path:"./Versions/Assets/Game Data/349.html", logo:"./Versions/Assets/Pictures/Non-edited/349.webp"},
  {name:"Binding of Issac: Wrath of the Lamb", path:"./Versions/Assets/Game Data/350.html", logo:"./Versions/Assets/Pictures/Non-edited/350.webp"},
  {name:"DON'T YOU LECTURE ME", path:"./Versions/Assets/Game Data/352.html", logo:"./Versions/Assets/Pictures/Non-edited/352.webp"},
  {name:"Adventure Capatalist", path:"./Versions/Assets/Game Data/354-a.html", logo:"./Versions/Assets/Pictures/Non-edited/354.webp"},
  {name:"Dadish 2", path:"./Versions/Assets/Game Data/355.html", logo:"./Versions/Assets/Pictures/Non-edited/355.webp"},
  {name:"Dadish 3", path:"./Versions/Assets/Game Data/356.html", logo:"./Versions/Assets/Pictures/Non-edited/356.webp"},
  {name:"Dadish", path:"./Versions/Assets/Game Data/357.html", logo:"./Versions/Assets/Pictures/Non-edited/357.webp"},
  {name:"Dadish 3D", path:"./Versions/Assets/Game Data/358.html", logo:"./Versions/Assets/Pictures/Non-edited/358.webp"},
  {name:"Daily Dadish", path:"./Versions/Assets/Game Data/359.html", logo:"./Versions/Assets/Pictures/Non-edited/359.webp"},
  {name:"Google Feud", path:"./Versions/Assets/Game Data/361.html", logo:"./Versions/Assets/Pictures/Non-edited/361.webp"},
  {name:"Idle Breakout", path:"./Versions/Assets/Game Data/362.html", logo:"./Versions/Assets/Pictures/Non-edited/362.webp"},
  {name:"Idle Mining Empire", path:"./Versions/Assets/Game Data/364.html", logo:"./Versions/Assets/Pictures/Non-edited/364.webp"},
  {name:"JustFall.lol", path:"./Versions/Assets/Game Data/365.html", logo:"./Versions/Assets/Pictures/Non-edited/365.webp"},
  {name:"Slowroads", path:"./Versions/Assets/Game Data/369.html", logo:"./Versions/Assets/Pictures/Non-edited/369.webp"},
  {name:"Smash Karts", path:"./Versions/Assets/Game Data/370-f.html", logo:"./Versions/Assets/Pictures/Non-edited/370.webp"},
  {name:"Stickman Fight Ragdoll", path:"./Versions/Assets/Game Data/371e.html", logo:"./Versions/Assets/Pictures/Non-edited/371.webp"},
  {name:"Stickman Boost", path:"./Versions/Assets/Game Data/372.html", logo:"./Versions/Assets/Pictures/Non-edited/372.webp"},
  {name:"Stickman Climb", path:"./Versions/Assets/Game Data/373.html", logo:"./Versions/Assets/Pictures/Non-edited/373.webp"},
  {name:"Stickman Golf", path:"./Versions/Assets/Game Data/374e.html", logo:"./Versions/Assets/Pictures/Non-edited/374.webp"},
  {name:"Build a Big Army", path:"./Versions/Assets/Game Data/376.html", logo:"./Versions/Assets/Pictures/Non-edited/376.webp"},
  {name:"Build a Plane", path:"./Versions/Assets/Game Data/377.html", logo:"./Versions/Assets/Pictures/Non-edited/377.webp"},
  {name:"Camouflage and Sniper", path:"./Versions/Assets/Game Data/378.html", logo:"./Versions/Assets/Pictures/Non-edited/378.webp"},
  {name:"Car Survival 3D", path:"./Versions/Assets/Game Data/379.html", logo:"./Versions/Assets/Pictures/Non-edited/379.webp"},
  {name:"City Defense", path:"./Versions/Assets/Game Data/380.html", logo:"./Versions/Assets/Pictures/Non-edited/380.webp"},
  {name:"Clothing Shop 3D", path:"./Versions/Assets/Game Data/381.html", logo:"./Versions/Assets/Pictures/Non-edited/381.webp"},
  {name:"Cool Cars Run 3D", path:"./Versions/Assets/Game Data/382.html", logo:"./Versions/Assets/Pictures/Non-edited/382.webp"},
  {name:"Crush Cars 3D", path:"./Versions/Assets/Game Data/383.html", logo:"./Versions/Assets/Pictures/Non-edited/383.webp"},
  {name:"Destiny Run 3D", path:"./Versions/Assets/Game Data/384.html", logo:"./Versions/Assets/Pictures/Non-edited/384.webp"},
  {name:"Destroy The Car 3D", path:"./Versions/Assets/Game Data/385.html", logo:"./Versions/Assets/Pictures/Non-edited/385.webp"},
  {name:"Draw Joust", path:"./Versions/Assets/Game Data/387.html", logo:"./Versions/Assets/Pictures/Non-edited/387.webp"},
  {name:"Evolving Bombs 3D", path:"./Versions/Assets/Game Data/388.html", logo:"./Versions/Assets/Pictures/Non-edited/388.webp"},
  {name:"Fire and Frost Master", path:"./Versions/Assets/Game Data/389.html", logo:"./Versions/Assets/Pictures/Non-edited/389.webp", external:true},
  {name:"Fitness Empire", path:"./Versions/Assets/Game Data/390.html", logo:"./Versions/Assets/Pictures/Non-edited/390.webp"},
  {name:"Flick Goal", path:"./Versions/Assets/Game Data/391.html", logo:"./Versions/Assets/Pictures/Non-edited/391.webp"},
  {name:"Flip Master", path:"./Versions/Assets/Game Data/392.html", logo:"./Versions/Assets/Pictures/Non-edited/392.webp"},
  {name:"Giant Wanted", path:"./Versions/Assets/Game Data/393.html", logo:"./Versions/Assets/Pictures/Non-edited/393.webp"},
  {name:"Gun Clone", path:"./Versions/Assets/Game Data/394.html", logo:"./Versions/Assets/Pictures/Non-edited/394.webp"},
  {name:"Gun Runner", path:"./Versions/Assets/Game Data/395.html", logo:"./Versions/Assets/Pictures/Non-edited/395.webp"},
  {name:"Make a SuperBoat", path:"./Versions/Assets/Game Data/397.html", logo:"./Versions/Assets/Pictures/Non-edited/397.webp"},
  {name:"Makeover Run", path:"./Versions/Assets/Game Data/398.html", logo:"./Versions/Assets/Pictures/Non-edited/398.webp"},
  {name:"Mega Car Jumps", path:"./Versions/Assets/Game Data/399.html", logo:"./Versions/Assets/Pictures/Non-edited/399.webp"},
  {name:"Money Rush", path:"./Versions/Assets/Game Data/400.html", logo:"./Versions/Assets/Pictures/Non-edited/400.webp"},
  {name:"Office Fight", path:"./Versions/Assets/Game Data/402.html", logo:"./Versions/Assets/Pictures/Non-edited/402.webp"},
  {name:"Robot Invasion", path:"./Versions/Assets/Game Data/403.html", logo:"./Versions/Assets/Pictures/Non-edited/403.webp"},
  {name:"Shooting Master", path:"./Versions/Assets/Game Data/405.html", logo:"./Versions/Assets/Pictures/Non-edited/405.webp"},
  {name:"Supermarket 3D", path:"./Versions/Assets/Game Data/406.html", logo:"./Versions/Assets/Pictures/Non-edited/406.webp"},
  {name:"Survive to Victory", path:"./Versions/Assets/Game Data/407.html", logo:"./Versions/Assets/Pictures/Non-edited/407.webp"},
  {name:"Telekinesis Car", path:"./Versions/Assets/Game Data/409.html", logo:"./Versions/Assets/Pictures/Non-edited/409.webp"},
  {name:"Telekinesis Drive", path:"./Versions/Assets/Game Data/410.html", logo:"./Versions/Assets/Pictures/Non-edited/410.webp"},
  {name:"Telekinesis", path:"./Versions/Assets/Game Data/411.html", logo:"./Versions/Assets/Pictures/Non-edited/411.webp"},
  {name:"Tug of War with Cars", path:"./Versions/Assets/Game Data/413.html", logo:"./Versions/Assets/Pictures/Non-edited/413.webp"},
  {name:"Twerk Race 3D", path:"./Versions/Assets/Game Data/414.html", logo:"./Versions/Assets/Pictures/Non-edited/414.webp"},
  {name:"Wall Crawler", path:"./Versions/Assets/Game Data/416.html", logo:"./Versions/Assets/Pictures/Non-edited/416.webp"},
  {name:"Weapon Craft Run", path:"./Versions/Assets/Game Data/418.html", logo:"./Versions/Assets/Pictures/Non-edited/418.webp"},
  {name:"Weapon Upgrade Rush", path:"./Versions/Assets/Game Data/419.html", logo:"./Versions/Assets/Pictures/Non-edited/419.webp"},
  {name:"Weapon Scale", path:"./Versions/Assets/Game Data/420.html", logo:"./Versions/Assets/Pictures/Non-edited/420.webp", external:true},
  {name:"Rich Run 3D", path:"./Versions/Assets/Game Data/421.html", logo:"./Versions/Assets/Pictures/Non-edited/421.webp"},
  {name:"High Heels", path:"./Versions/Assets/Game Data/422.html", logo:"./Versions/Assets/Pictures/Non-edited/422.webp"},
  {name:"WebFishing", path:"./Versions/Assets/Game Data/423.html", logo:"./Versions/Assets/Pictures/Non-edited/423.webp"},
  {name:"Five Nights at Freddy's 4: Halloween", path:"./Versions/Assets/Game Data/428.html", logo:"./Versions/Assets/Pictures/Non-edited/428.webp"},
  {name:"10 Minutes Till Dawn", path:"./Versions/Assets/Game Data/430.html", logo:"./Versions/Assets/Pictures/Non-edited/430.webp"},
  {name:"99 Balls", path:"./Versions/Assets/Game Data/431.html", logo:"./Versions/Assets/Pictures/Non-edited/431.webp"},
  {name:"Abandoned", path:"./Versions/Assets/Game Data/432.html", logo:"./Versions/Assets/Pictures/Non-edited/432.webp"},
  {name:"A Small World Cup", path:"./Versions/Assets/Game Data/435.html", logo:"./Versions/Assets/Pictures/Non-edited/435.webp"},
  {name:"Awesome Tanks", path:"./Versions/Assets/Game Data/436.html", logo:"./Versions/Assets/Pictures/Non-edited/436.webp"},
  {name:"Bouncemasters", path:"./Versions/Assets/Game Data/437.html", logo:"./Versions/Assets/Pictures/Non-edited/437.webp"},
  {name:"Awesome Tanks 2", path:"./Versions/Assets/Game Data/438.html", logo:"./Versions/Assets/Pictures/Non-edited/438.webp"},
  {name:"Bank Robbery 2", path:"./Versions/Assets/Game Data/439.html", logo:"./Versions/Assets/Pictures/Non-edited/439.webp"},
  {name:"Celeste PICO", path:"./Versions/Assets/Game Data/440.html", logo:"./Versions/Assets/Pictures/Non-edited/440.webp"},
  {name:"Kitty Toy", path:"./Versions/Assets/Game Data/441.html", logo:"./Versions/Assets/Pictures/Non-edited/441.webp"},
  {name:"Infinimoes", path:"./Versions/Assets/Game Data/442.html", logo:"./Versions/Assets/Pictures/Non-edited/442.webp"},
  {name:"Adventure Drivers", path:"./Versions/Assets/Game Data/443.html", logo:"./Versions/Assets/Pictures/Non-edited/443.webp"},
  {name:"Ages of Conflict", path:"./Versions/Assets/Game Data/444.html", logo:"./Versions/Assets/Pictures/Non-edited/444.webp"},
  {name:"Aquapark.io", path:"./Versions/Assets/Game Data/448.html", logo:"./Versions/Assets/Pictures/Non-edited/448.webp", external:true},
  {name:"Slender: The 8 Pages", path:"./Versions/Assets/Game Data/451.html", logo:"./Versions/Assets/Pictures/Non-edited/451.webp"},
  {name:"Station 141", path:"./Versions/Assets/Game Data/452.html", logo:"./Versions/Assets/Pictures/Non-edited/452.webp"},
  {name:"BLOODMONEY!", path:"./Versions/Assets/Game Data/454.html", logo:"./Versions/Assets/Pictures/Non-edited/454.webp"},
  {name:"BERGENTRUCK 201x", path:"./Versions/Assets/Game Data/455.html", logo:"./Versions/Assets/Pictures/Non-edited/455.webp"},
  {name:"Undertale Yellow", path:"./Versions/Assets/Game Data/456.html", logo:"./Versions/Assets/Pictures/Non-edited/456.webp"},
  {name:"Raft", path:"./Versions/Assets/Game Data/457.html", logo:"./Versions/Assets/Pictures/Non-edited/457.webp"},
  {name:"The Deadseat", path:"./Versions/Assets/Game Data/458.html", logo:"./Versions/Assets/Pictures/Non-edited/458.webp"},
  {name:"Fears to Fathom: Home Alone", path:"./Versions/Assets/Game Data/460.html", logo:"./Versions/Assets/Pictures/Non-edited/460.webp"},
  {name:"DEAD PLATE", path:"./Versions/Assets/Game Data/462.html", logo:"./Versions/Assets/Pictures/Non-edited/462.webp"},
  {name:"Choppy Orc", path:"./Versions/Assets/Game Data/464.html", logo:"./Versions/Assets/Pictures/Non-edited/464.webp"},
  {name:"Cuphead", path:"./Versions/Assets/Game Data/465-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/465.webp"},
  {name:"Baldi's Basics Classic Remastered", path:"./Versions/Assets/Game Data/466.html", logo:"./Versions/Assets/Pictures/Non-edited/466.webp"},
  {name:"Baldi's Basics Plus", path:"./Versions/Assets/Game Data/467-updatee.html", logo:"./Versions/Assets/Pictures/Non-edited/467.webp"},
  {name:"Doodle Jump", path:"./Versions/Assets/Game Data/470.html", logo:"./Versions/Assets/Pictures/Non-edited/470.webp"},
  {name:"Madness Combat: Project Nexus (classic)", path:"./Versions/Assets/Game Data/471.html", logo:"./Versions/Assets/Pictures/Non-edited/471.webp"},
  {name:"Bad Time Simulator", path:"./Versions/Assets/Game Data/472.html", logo:"./Versions/Assets/Pictures/Non-edited/472.webp"},
  {name:"Spacebar Clicker", path:"./Versions/Assets/Game Data/473.html", logo:"./Versions/Assets/Pictures/Non-edited/473.webp"},
  {name:"Friday Night Funkin': V.S. Whitty", path:"./Versions/Assets/Game Data/474.html", logo:"./Versions/Assets/Pictures/Non-edited/474.webp"},
  {name:"Friday Night Funkin': B-Sides", path:"./Versions/Assets/Game Data/475.html", logo:"./Versions/Assets/Pictures/Non-edited/475.webp"},
  {name:"Friday Night Funkin': Vs. Hex", path:"./Versions/Assets/Game Data/476.html", logo:"./Versions/Assets/Pictures/Non-edited/476.webp"},
  {name:"Friday Night Funkin': Vs. Hatsune Miku", path:"./Versions/Assets/Game Data/477.html", logo:"./Versions/Assets/Pictures/Non-edited/477.webp"},
  {name:"Friday Night Funkin': Neo", path:"./Versions/Assets/Game Data/478.html", logo:"./Versions/Assets/Pictures/Non-edited/478.webp"},
  {name:"Friday Night Funkin': Sarvente's Mid-Fight Masses", path:"./Versions/Assets/Game Data/480.html", logo:"./Versions/Assets/Pictures/Non-edited/480.webp"},
  {name:"Friday Night Funkin': vs. Tricky", path:"./Versions/Assets/Game Data/481.html", logo:"./Versions/Assets/Pictures/Non-edited/481.webp"},
  {name:"Human Expenditure Program", path:"./Versions/Assets/Game Data/482-2.html", logo:"./Versions/Assets/Pictures/Non-edited/482.webp"},
  {name:"Friday Night Funkin': Hit Single Real", path:"./Versions/Assets/Game Data/483.html", logo:"./Versions/Assets/Pictures/Non-edited/483.webp"},
  {name:"Friday Night Funkin': Creepypasta JP", path:"./Versions/Assets/Game Data/484.html", logo:"./Versions/Assets/Pictures/Non-edited/484.webp"},
  {name:"Friday Night Funkin': vs. Garcello", path:"./Versions/Assets/Game Data/485.html", logo:"./Versions/Assets/Pictures/Non-edited/485.webp"},
  {name:"Friday Night Funkin': Sonic Legacy", path:"./Versions/Assets/Game Data/486.html", logo:"./Versions/Assets/Pictures/Non-edited/486.webp"},
  {name:"Friday Night Funkin': vs. QT", path:"./Versions/Assets/Game Data/487.html", logo:"./Versions/Assets/Pictures/Non-edited/487.webp"},
  {name:"Friday Night Funkin': Mistful Crimson Morning Reboot", path:"./Versions/Assets/Game Data/488.html", logo:"./Versions/Assets/Pictures/Non-edited/488.webp"},
  {name:"Friday Night Funkin': Indie Cross", path:"./Versions/Assets/Game Data/489.html", logo:"./Versions/Assets/Pictures/Non-edited/489.webp"},
  {name:"Rooftop Snipers 2", path:"./Versions/Assets/Game Data/490.html", logo:"./Versions/Assets/Pictures/Non-edited/490.webp"},
  {name:"RigBMX", path:"./Versions/Assets/Game Data/493.html", logo:"./Versions/Assets/Pictures/Non-edited/493.webp"},
  {name:"RigBMX 2", path:"./Versions/Assets/Game Data/494.html", logo:"./Versions/Assets/Pictures/Non-edited/494.webp"},
  {name:"groon groon, babey!", path:"./Versions/Assets/Game Data/495.html", logo:"./Versions/Assets/Pictures/Non-edited/495.webp"},
  {name:"Friday Night Funkin': Jeffy's Endless Aethos", path:"./Versions/Assets/Game Data/496.html", logo:"./Versions/Assets/Pictures/Non-edited/496.webp"},
  {name:"Friday Night Funkin': vs. BOPCITY", path:"./Versions/Assets/Game Data/497.html", logo:"./Versions/Assets/Pictures/Non-edited/497.webp"},
  {name:"Friday Night Funkin': 17 Bucks: Floor 1", path:"./Versions/Assets/Game Data/498.html", logo:"./Versions/Assets/Pictures/Non-edited/498.webp"},
  {name:"Friday Night Funkin': FIRE IN THE HOLE: Lobotomy Dash Funkin'", path:"./Versions/Assets/Game Data/499.html", logo:"./Versions/Assets/Pictures/Non-edited/499.webp"},
  {name:"Friday Night Funkin': TWIDDLEFINGER", path:"./Versions/Assets/Game Data/500.html", logo:"./Versions/Assets/Pictures/Non-edited/500.webp"},
  {name:"Stick With It", path:"./Versions/Assets/Game Data/502-fixed.html", logo:"./Versions/Assets/Pictures/Non-edited/502.webp", external:true},
  {name:"Five Nights at Candy's", path:"./Versions/Assets/Game Data/503.html", logo:"./Versions/Assets/Pictures/Non-edited/503.webp"},
  {name:"Five Nights at Candy's 2", path:"./Versions/Assets/Game Data/504.html", logo:"./Versions/Assets/Pictures/Non-edited/504.webp"},
  {name:"Pokemon Red", path:"./Versions/Assets/Game Data/505.html", logo:"./Versions/Assets/Pictures/Non-edited/505.webp"},
  {name:"Pokemon Emerald", path:"./Versions/Assets/Game Data/506.html", logo:"./Versions/Assets/Pictures/Non-edited/506.webp"},
  {name:"Super Mario Bros", path:"./Versions/Assets/Game Data/508.html", logo:"./Versions/Assets/Pictures/Non-edited/508.webp"},
  {name:"Friday Night Funkin’ Soft", path:"./Versions/Assets/Game Data/509.html", logo:"./Versions/Assets/Pictures/Non-edited/509.webp"},
  {name:"Tomodachi Collection", path:"./Versions/Assets/Game Data/510.html", logo:"./Versions/Assets/Pictures/Non-edited/510.webp"},
  {name:"Doge Miner", path:"./Versions/Assets/Game Data/511.html", logo:"./Versions/Assets/Pictures/Non-edited/511.webp"},
  {name:"Final Earth 2", path:"./Versions/Assets/Game Data/512.html", logo:"./Versions/Assets/Pictures/Non-edited/512.webp"},
  {name:"Swordfight!!", path:"./Versions/Assets/Game Data/513.html", logo:"./Versions/Assets/Pictures/Non-edited/513.webp"},
  {name:"PortaBoy+", path:"./Versions/Assets/Game Data/514.html", logo:"./Versions/Assets/Pictures/Non-edited/514.webp"},
  {name:"Oshi Oshi Punch!", path:"./Versions/Assets/Game Data/516.html", logo:"./Versions/Assets/Pictures/Non-edited/516.webp"},
  {name:"Nubby's Number Factory", path:"./Versions/Assets/Game Data/517.html", logo:"./Versions/Assets/Pictures/Non-edited/517.webp"},
  {name:"Touhou: Luminous Strike", path:"./Versions/Assets/Game Data/518.html", logo:"./Versions/Assets/Pictures/Non-edited/518.webp"},
  {name:"Bust a Loop", path:"./Versions/Assets/Game Data/521.html", logo:"./Versions/Assets/Pictures/Non-edited/521.webp"},
  {name:"Bad Monday Simulator", path:"./Versions/Assets/Game Data/522.html", logo:"./Versions/Assets/Pictures/Non-edited/522.webp"},
  {name:"Touhou Mother", path:"./Versions/Assets/Game Data/523-f.html", logo:"./Versions/Assets/Pictures/Non-edited/523.webp"},
  {name:"Friday Night Funkin': Darkness Takeover", path:"./Versions/Assets/Game Data/525.html", logo:"./Versions/Assets/Pictures/Non-edited/525.webp"},
  {name:"SpongeBob SquarePants: Land Ho!", path:"./Versions/Assets/Game Data/526.html", logo:"./Versions/Assets/Pictures/Non-edited/526.webp", external:true},
  {name:"SpongeBob SquarePants: Sandy's Sponge Stacker", path:"./Versions/Assets/Game Data/529.html", logo:"./Versions/Assets/Pictures/Non-edited/529.webp", external:true},
  {name:"SpongeBob SquarePants: WereSquirrel", path:"./Versions/Assets/Game Data/532.html", logo:"./Versions/Assets/Pictures/Non-edited/532.webp"},
  {name:"Teen Titans GO!: Jump Jousts", path:"./Versions/Assets/Game Data/534.html", logo:"./Versions/Assets/Pictures/Non-edited/534.webp"},
  {name:"Chiikawa Puzzle", path:"./Versions/Assets/Game Data/539.html", logo:"./Versions/Assets/Pictures/Non-edited/539.webp"},
  {name:"myTeardrop", path:"./Versions/Assets/Game Data/540.html", logo:"./Versions/Assets/Pictures/Non-edited/540.webp", external:true},
  {name:"Friday Night Funkin': Pibby: Apocalypse", path:"./Versions/Assets/Game Data/541.html", logo:"./Versions/Assets/Pictures/Non-edited/541.webp"},
  {name:"Karlson", path:"./Versions/Assets/Game Data/542-a.html", logo:"./Versions/Assets/Pictures/Non-edited/542.webp"},
  {name:"Jelly Drift", path:"./Versions/Assets/Game Data/543-a.html", logo:"./Versions/Assets/Pictures/Non-edited/543.webp"},
  {name:"Plinko", path:"./Versions/Assets/Game Data/544.html", logo:"./Versions/Assets/Pictures/Non-edited/544.webp"},
  {name:"Clash Of Vikings", path:"./Versions/Assets/Game Data/545.html", logo:"./Versions/Assets/Pictures/Non-edited/545.webp"},
  {name:"Recoil", path:"./Versions/Assets/Game Data/546.html", logo:"./Versions/Assets/Pictures/Non-edited/546.webp"},
  {name:"Sonic the Hedgehog 2: Community's Cut", path:"./Versions/Assets/Game Data/549.html", logo:"./Versions/Assets/Pictures/Non-edited/549.webp"},
  {name:"Sonic the Hedgehog 3: Angel Island Remastered", path:"./Versions/Assets/Game Data/550.html", logo:"./Versions/Assets/Pictures/Non-edited/550.webp", external:true},
  {name:"Aviamasters", path:"./Versions/Assets/Game Data/552.html", logo:"./Versions/Assets/Pictures/Non-edited/552.webp"},
  {name:"Friday Night Funkin VS. KAPI", path:"./Versions/Assets/Game Data/555.html", logo:"./Versions/Assets/Pictures/Non-edited/555.webp"},
  {name:"Friday Night Funkin VS. Sky", path:"./Versions/Assets/Game Data/556.html", logo:"./Versions/Assets/Pictures/Non-edited/556.webp"},
  {name:"Getting Over It with Bennett Foddy", path:"./Versions/Assets/Game Data/557.html", logo:"./Versions/Assets/Pictures/Non-edited/557.webp"},
  {name:"Friday Night Funkin Vs. Cyber Sensation", path:"./Versions/Assets/Game Data/558.html", logo:"./Versions/Assets/Pictures/Non-edited/558.webp"},
  {name:"Friday Night Funkin vs Shaggy", path:"./Versions/Assets/Game Data/559.html", logo:"./Versions/Assets/Pictures/Non-edited/559.webp"},
  {name:"Deltatraveler", path:"./Versions/Assets/Game Data/560.html", logo:"./Versions/Assets/Pictures/Non-edited/560.webp"},
  {name:"Boom Slingers: Reboom", path:"./Versions/Assets/Game Data/562.html", logo:"./Versions/Assets/Pictures/Non-edited/562.webp"},
  {name:"Count Masters: Stickman Games", path:"./Versions/Assets/Game Data/564.html", logo:"./Versions/Assets/Pictures/Non-edited/564.webp"},
  {name:"Dalgona Candy Honeycomb Cookie", path:"./Versions/Assets/Game Data/565.html", logo:"./Versions/Assets/Pictures/Non-edited/565.webp"},
  {name:"Highway Racer", path:"./Versions/Assets/Game Data/567.html", logo:"./Versions/Assets/Pictures/Non-edited/567.webp"},
  {name:"Highway Racer 2 REMASTERED", path:"./Versions/Assets/Game Data/568.html", logo:"./Versions/Assets/Pictures/Non-edited/568.webp"},
  {name:"Hula Hoop Race", path:"./Versions/Assets/Game Data/569.html", logo:"./Versions/Assets/Pictures/Non-edited/569.webp"},
  {name:"Jelly Restaurant", path:"./Versions/Assets/Game Data/570.html", logo:"./Versions/Assets/Pictures/Non-edited/570.webp"},
  {name:"Layers Roll", path:"./Versions/Assets/Game Data/571.html", logo:"./Versions/Assets/Pictures/Non-edited/571.webp", external:true},
  {name:"Lazy Jumper", path:"./Versions/Assets/Game Data/572.html", logo:"./Versions/Assets/Pictures/Non-edited/572.webp"},
  {name:"Man Runner 2048", path:"./Versions/Assets/Game Data/573.html", logo:"./Versions/Assets/Pictures/Non-edited/573.webp", external:true},
  {name:"Pottery Master", path:"./Versions/Assets/Game Data/574.html", logo:"./Versions/Assets/Pictures/Non-edited/574.webp", external:true},
  {name:"Sky Riders", path:"./Versions/Assets/Game Data/576.html", logo:"./Versions/Assets/Pictures/Non-edited/576.webp"},
  {name:"Super Star Car", path:"./Versions/Assets/Game Data/579.html", logo:"./Versions/Assets/Pictures/Non-edited/579.webp"},
  {name:"BuildNow.gg", path:"./Versions/Assets/Game Data/581.html", logo:"./Versions/Assets/Pictures/Non-edited/581.webp"},
  {name:"Friday Night Funkin': Mario's Madness", path:"./Versions/Assets/Game Data/582.html", logo:"./Versions/Assets/Pictures/Non-edited/582.webp"},
  {name:"Friday Night Funkin' vs Hypno Lullaby", path:"./Versions/Assets/Game Data/583.html", logo:"./Versions/Assets/Pictures/Non-edited/583.webp"},
  {name:"Fallout", path:"./Versions/Assets/Game Data/585.html", logo:"./Versions/Assets/Pictures/Non-edited/585.webp"},
  {name:"The Oregon Trail", path:"./Versions/Assets/Game Data/586.html", logo:"./Versions/Assets/Pictures/Non-edited/586.webp"},
  {name:"Newgrounds Rumble", path:"./Versions/Assets/Game Data/587.html", logo:"./Versions/Assets/Pictures/Non-edited/587.webp"},
  {name:"Super Mario 64", path:"./Versions/Assets/Game Data/588.html", logo:"./Versions/Assets/Pictures/Non-edited/588.webp"},
  {name:"Sonic CD", path:"./Versions/Assets/Game Data/589-f.html", logo:"./Versions/Assets/Pictures/Non-edited/589.webp"},
  {name:"Sonic Mania", path:"./Versions/Assets/Game Data/590-f.html", logo:"./Versions/Assets/Pictures/Non-edited/590.webp", external:true},
  {name:"Slime Rancher", path:"./Versions/Assets/Game Data/591-awe.html", logo:"./Versions/Assets/Pictures/Non-edited/591.webp"},
  {name:"Pac Man World", path:"./Versions/Assets/Game Data/592.html", logo:"./Versions/Assets/Pictures/Non-edited/592.webp"},
  {name:"Pac Man World 2", path:"./Versions/Assets/Game Data/593-f.html", logo:"./Versions/Assets/Pictures/Non-edited/593.webp"},
  {name:"Waterworks!", path:"./Versions/Assets/Game Data/594.html", logo:"./Versions/Assets/Pictures/Non-edited/594.webp"},
  {name:"Shapez.io", path:"./Versions/Assets/Game Data/595.html", logo:"./Versions/Assets/Pictures/Non-edited/595.webp"},
  {name:"Plants vs. Zombies 2 Gardenless", path:"./Versions/Assets/Game Data/597-a.html", logo:"./Versions/Assets/Pictures/Non-edited/597.webp"},
  {name:"Sonic.EXE", path:"./Versions/Assets/Game Data/598.html", logo:"./Versions/Assets/Pictures/Non-edited/598.webp"},
  {name:"FNF Vs. Hypno's Lullaby v2", path:"./Versions/Assets/Game Data/600.html", logo:"./Versions/Assets/Pictures/Non-edited/600.webp"},
  {name:"FNF Vs. Sonic.EXE 3.0/4.0", path:"./Versions/Assets/Game Data/601.html", logo:"./Versions/Assets/Pictures/Non-edited/601.webp"},
  {name:"Doom 2", path:"./Versions/Assets/Game Data/602.html", logo:"./Versions/Assets/Pictures/Non-edited/602.webp"},
  {name:"Growden.io", path:"./Versions/Assets/Game Data/603-aa.html", logo:"./Versions/Assets/Pictures/Non-edited/603.webp"},
  {name:"Minesweeper Plus", path:"./Versions/Assets/Game Data/604-a.html", logo:"./Versions/Assets/Pictures/Non-edited/604.webp"},
  {name:"Sonic.EXE (ORIGINAL)", path:"./Versions/Assets/Game Data/606-e.html", logo:"./Versions/Assets/Pictures/Non-edited/606.webp"},
  {name:"Tattletail", path:"./Versions/Assets/Game Data/607-e.html", logo:"./Versions/Assets/Pictures/Non-edited/607.webp"},
  {name:"Friday Night Funkin VS Impostor v4", path:"./Versions/Assets/Game Data/608.html", logo:"./Versions/Assets/Pictures/Non-edited/608.webp"},
  {name:"Friday Night Funkin vs Sunday Remastered HD", path:"./Versions/Assets/Game Data/609-a.html", logo:"./Versions/Assets/Pictures/Non-edited/609.webp"},
  {name:"Friday Night Funkin vs Carol V2", path:"./Versions/Assets/Game Data/610.html", logo:"./Versions/Assets/Pictures/Non-edited/610.webp"},
  {name:"The Legend of Zelda Ocarina of Time", path:"./Versions/Assets/Game Data/611.html", logo:"./Versions/Assets/Pictures/Non-edited/611.webp"},
  {name:"The Legend of Zelda Majora's Mask", path:"./Versions/Assets/Game Data/612.html", logo:"./Versions/Assets/Pictures/Non-edited/612.webp"},
  {name:"Friday Night Funkin' Drop and Roll, but Playable", path:"./Versions/Assets/Game Data/613.html", logo:"./Versions/Assets/Pictures/Non-edited/613.webp"},
  {name:"Toy Rider", path:"./Versions/Assets/Game Data/614.html", logo:"./Versions/Assets/Pictures/Non-edited/614.webp", external:true},
  {name:"Friday Night Funkin Vs. Dave and Bambi v3", path:"./Versions/Assets/Game Data/615-a.html", logo:"./Versions/Assets/Pictures/Non-edited/615.webp"},
  {name:"Friday Night Funkin’ Wednesday's Infidelity", path:"./Versions/Assets/Game Data/616.html", logo:"./Versions/Assets/Pictures/Non-edited/616.webp"},
  {name:"FNF vs Bob v2.0 (Bob’s Onslaught)", path:"./Versions/Assets/Game Data/618.html", logo:"./Versions/Assets/Pictures/Non-edited/618.webp"},
  {name:"Friday Night Funkin': Rev-Mixed", path:"./Versions/Assets/Game Data/619.html", logo:"./Versions/Assets/Pictures/Non-edited/619.webp"},
  {name:"Three Goblets", path:"./Versions/Assets/Game Data/620.html", logo:"./Versions/Assets/Pictures/Non-edited/620.webp"},
  {name:"Friday Night Funkin': Gumballs", path:"./Versions/Assets/Game Data/621.html", logo:"./Versions/Assets/Pictures/Non-edited/621.webp"},
  {name:"Oneshot (LEGACY)", path:"./Versions/Assets/Game Data/622.html", logo:"./Versions/Assets/Pictures/Non-edited/622.webp"},
  {name:"Celeste", path:"./Versions/Assets/Game Data/623-work.html", logo:"./Versions/Assets/Pictures/Non-edited/623.webp"},
  {name:"Happy Wheels", path:"./Versions/Assets/Game Data/624.html", logo:"./Versions/Assets/Pictures/Non-edited/624.webp"},
  {name:"Get Yoked", path:"./Versions/Assets/Game Data/625.html", logo:"./Versions/Assets/Pictures/Non-edited/625.webp"},
  {name:"Tag", path:"./Versions/Assets/Game Data/627.html", logo:"./Versions/Assets/Pictures/Non-edited/627.webp"},
  {name:"Off", path:"./Versions/Assets/Game Data/629.html", logo:"./Versions/Assets/Pictures/Non-edited/629.webp"},
  {name:"Space Funeral", path:"./Versions/Assets/Game Data/630.html", logo:"./Versions/Assets/Pictures/Non-edited/630.webp"},
  {name:"Endroll", path:"./Versions/Assets/Game Data/631-a.html", logo:"./Versions/Assets/Pictures/Non-edited/631.webp"},
  {name:"Cave Story", path:"./Versions/Assets/Game Data/632-a.html", logo:"./Versions/Assets/Pictures/Non-edited/632.webp"},
  {name:"Friday Night Funkin': VS. Impostor: Alternated", path:"./Versions/Assets/Game Data/633.html", logo:"./Versions/Assets/Pictures/Non-edited/633.webp"},
  {name:"Friday Night Funkin': Chaos Nightmare - Sonic Vs. Fleetway", path:"./Versions/Assets/Game Data/634.html", logo:"./Versions/Assets/Pictures/Non-edited/634.webp"},
  {name:"Friday Night Funkin' D-Sides", path:"./Versions/Assets/Game Data/636.html", logo:"./Versions/Assets/Pictures/Non-edited/636.webp"},
  {name:"BFDIA 5b: 5*30", path:"./Versions/Assets/Game Data/638-f.html", logo:"./Versions/Assets/Pictures/Non-edited/638.gif"},
  {name:"Friday Night Funkin' VS Impostor B-Sides", path:"./Versions/Assets/Game Data/639.html", logo:"./Versions/Assets/Pictures/Non-edited/639.webp"},
  {name:"Mutilate a Doll 2", path:"./Versions/Assets/Game Data/640.html", logo:"./Versions/Assets/Pictures/Non-edited/640.webp"},
  {name:"Godzilla Daikaiju Battle Royale", path:"./Versions/Assets/Game Data/641.html", logo:"./Versions/Assets/Pictures/Non-edited/641.webp"},
  {name:"Friday Night Funkin' Sunday Night Suicide: Rookies Edition", path:"./Versions/Assets/Game Data/642.html", logo:"./Versions/Assets/Pictures/Non-edited/642.webp"},
  {name:"Friday Night Funkin vs Nonsense", path:"./Versions/Assets/Game Data/644.html", logo:"./Versions/Assets/Pictures/Non-edited/644.webp"},
  {name:"Super Smash Flash", path:"./Versions/Assets/Game Data/647.html", logo:"./Versions/Assets/Pictures/Non-edited/647.webp"},
  {name:"Mindwave", path:"./Versions/Assets/Game Data/648-el.html", logo:"./Versions/Assets/Pictures/Non-edited/648.webp"},
  {name:"Look Outside", path:"./Versions/Assets/Game Data/649.html", logo:"./Versions/Assets/Pictures/Non-edited/649.webp"},
  {name:"1 Date Danger", path:"./Versions/Assets/Game Data/653-f.html", logo:"./Versions/Assets/Pictures/Non-edited/653.webp"},
  {name:"Rogue Sergeant The Final Operation", path:"./Versions/Assets/Game Data/656.html", logo:"./Versions/Assets/Pictures/Non-edited/656.webp"},
  {name:"Friday Night Funkin vs Undertale", path:"./Versions/Assets/Game Data/657.html", logo:"./Versions/Assets/Pictures/Non-edited/657.webp"},
  {name:"Midnight Shift", path:"./Versions/Assets/Game Data/658.html", logo:"./Versions/Assets/Pictures/Non-edited/658.webp"},
  {name:"Orange Roulette", path:"./Versions/Assets/Game Data/659.html", logo:"./Versions/Assets/Pictures/Non-edited/659.webp"},
  {name:"Please Dont Touch Anything", path:"./Versions/Assets/Game Data/660.html", logo:"./Versions/Assets/Pictures/Non-edited/660.webp"},
  {name:"Tall.io", path:"./Versions/Assets/Game Data/664.html", logo:"./Versions/Assets/Pictures/Non-edited/664.webp", external:true},
  {name:"Match Triple 3D", path:"./Versions/Assets/Game Data/665.html", logo:"./Versions/Assets/Pictures/Non-edited/665.webp"},
  {name:"In Stars and Time", path:"./Versions/Assets/Game Data/667-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/667.webp"},
  {name:"Gorilla Tag", path:"./Versions/Assets/Game Data/668-fix2.html", logo:"./Versions/Assets/Pictures/Non-edited/668.webp"},
  {name:"Terraria", path:"./Versions/Assets/Game Data/669.html", logo:"./Versions/Assets/Pictures/Non-edited/669.webp", external:true},
  {name:"Raldi's Crackhouse", path:"./Versions/Assets/Game Data/670.html", logo:"./Versions/Assets/Pictures/Non-edited/670.webp"},
  {name:"We Become What We Behold", path:"./Versions/Assets/Game Data/671.html", logo:"./Versions/Assets/Pictures/Non-edited/671.webp"},
  {name:"A Difficult Game About Climbing", path:"./Versions/Assets/Game Data/672-2.html", logo:"./Versions/Assets/Pictures/Non-edited/672.webp"},
  {name:"Hobo 1", path:"./Versions/Assets/Game Data/673.html", logo:"./Versions/Assets/Pictures/Non-edited/673.webp"},
  {name:"Hobo 2", path:"./Versions/Assets/Game Data/674.html", logo:"./Versions/Assets/Pictures/Non-edited/674.webp"},
  {name:"Hobo 3", path:"./Versions/Assets/Game Data/675.html", logo:"./Versions/Assets/Pictures/Non-edited/675.webp"},
  {name:"Hobo 4", path:"./Versions/Assets/Game Data/676.html", logo:"./Versions/Assets/Pictures/Non-edited/676.webp"},
  {name:"Hobo 5", path:"./Versions/Assets/Game Data/677.html", logo:"./Versions/Assets/Pictures/Non-edited/677.webp"},
  {name:"Hobo 6", path:"./Versions/Assets/Game Data/678.html", logo:"./Versions/Assets/Pictures/Non-edited/678.webp"},
  {name:"Hobo 7", path:"./Versions/Assets/Game Data/679.html", logo:"./Versions/Assets/Pictures/Non-edited/679.webp"},
  {name:"Kirby Super Star Ultra", path:"./Versions/Assets/Game Data/680.html", logo:"./Versions/Assets/Pictures/Non-edited/680.webp"},
  {name:"Cooking Mama", path:"./Versions/Assets/Game Data/681.html", logo:"./Versions/Assets/Pictures/Non-edited/681.webp"},
  {name:"Cooking Mama 2", path:"./Versions/Assets/Game Data/682.html", logo:"./Versions/Assets/Pictures/Non-edited/682.webp"},
  {name:"Cooking Mama 3", path:"./Versions/Assets/Game Data/683.html", logo:"./Versions/Assets/Pictures/Non-edited/683.webp"},
  {name:"Kirby Squeak Squad", path:"./Versions/Assets/Game Data/684.html", logo:"./Versions/Assets/Pictures/Non-edited/684.webp"},
  {name:"FIFA 11", path:"./Versions/Assets/Game Data/685.html", logo:"./Versions/Assets/Pictures/Non-edited/685.webp"},
  {name:"FIFA 10", path:"./Versions/Assets/Game Data/686.html", logo:"./Versions/Assets/Pictures/Non-edited/686.webp"},
  {name:"Peggle", path:"./Versions/Assets/Game Data/688.html", logo:"./Versions/Assets/Pictures/Non-edited/688.webp"},
  {name:"Meatboy", path:"./Versions/Assets/Game Data/689.html", logo:"./Versions/Assets/Pictures/Non-edited/689.webp"},
  {name:"Friday Night Funkin': AKAGE", path:"./Versions/Assets/Game Data/690.html", logo:"./Versions/Assets/Pictures/Non-edited/690.webp"},
  {name:"Friday Night Funkin': Heartbreak Havoc [Vs. Sky: REDUX]", path:"./Versions/Assets/Game Data/691.html", logo:"./Versions/Assets/Pictures/Non-edited/691.webp"},
  {name:"Kirby ~ Soft & Wet", path:"./Versions/Assets/Game Data/692.html", logo:"./Versions/Assets/Pictures/Non-edited/692.webp"},
  {name:"Half Life: Opposing Force", path:"./Versions/Assets/Game Data/693.html", logo:"./Versions/Assets/Pictures/Non-edited/693.webp", external:true},
  {name:"Pokemon Firered", path:"./Versions/Assets/Game Data/694.html", logo:"./Versions/Assets/Pictures/Non-edited/694.webp"},
  {name:"Duck Life 8", path:"./Versions/Assets/Game Data/695.html", logo:"./Versions/Assets/Pictures/Non-edited/695.webp"},
  {name:"Pokemon HeartGold", path:"./Versions/Assets/Game Data/696.html", logo:"./Versions/Assets/Pictures/Non-edited/696.webp"},
  {name:"Bank Robbery", path:"./Versions/Assets/Game Data/697.html", logo:"./Versions/Assets/Pictures/Non-edited/697.webp"},
  {name:"Bank Robbery 3", path:"./Versions/Assets/Game Data/698.html", logo:"./Versions/Assets/Pictures/Non-edited/698.webp"},
  {name:"FNF vs Pibby Corrupted", path:"./Versions/Assets/Game Data/700.html", logo:"./Versions/Assets/Pictures/Non-edited/700.webp"},
  {name:"Real Flight Simulator", path:"./Versions/Assets/Game Data/701.html", logo:"./Versions/Assets/Pictures/Non-edited/701.webp"},
  {name:"VS Rewrite: ROUND 2", path:"./Versions/Assets/Game Data/703.html", logo:"./Versions/Assets/Pictures/Non-edited/703.webp"},
  {name:"Iron Lung", path:"./Versions/Assets/Game Data/705-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/705.webp"},
  {name:"Traffic Racer", path:"./Versions/Assets/Game Data/707-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/707.webp"},
  {name:"Survivor.io", path:"./Versions/Assets/Game Data/709-fixagain.html", logo:"./Versions/Assets/Pictures/Non-edited/709.webp"},
  {name:"Monkey Mart",path:"Versions/Assets/Game Data/Monkey Mart.html", logo:"Versions/Assets/Pictures/Non-edited/monkeymart-n.avif"},
  {name:"Antonblast", path:"./Versions/Assets/Game Data/711.html", logo:"./Versions/Assets/Pictures/Non-edited/711.webp"},
  {name:"Jumbo Mario", path:"./Versions/Assets/Game Data/712-f.html", logo:"./Versions/Assets/Pictures/Non-edited/712.webp"},
  {name:"Friday Night Funkin vs Tabi", path:"./Versions/Assets/Game Data/714.html", logo:"./Versions/Assets/Pictures/Non-edited/714.webp"},
  {name:"Friday Night Funkin vs Zardy", path:"./Versions/Assets/Game Data/715.html", logo:"./Versions/Assets/Pictures/Non-edited/715.webp"},
  {name:"Clover Pit", path:"./Versions/Assets/Game Data/716-fix2.html", logo:"./Versions/Assets/Pictures/Non-edited/716.webp"},
  {name:"Peaks of Yore", path:"./Versions/Assets/Game Data/717-fix2.html", logo:"./Versions/Assets/Pictures/Non-edited/717.webp"},
  {name:"Untitled Goose Game", path:"./Versions/Assets/Game Data/718.html", logo:"./Versions/Assets/Pictures/Non-edited/718.webp"},
  {name:"A Game About Feeding A Black Hole", path:"./Versions/Assets/Game Data/719.html", logo:"./Versions/Assets/Pictures/Non-edited/719.webp"},
  {name:"Roulette Hero", path:"./Versions/Assets/Game Data/720.html", logo:"./Versions/Assets/Pictures/Non-edited/720.webp"},
  {name:"Shift at Midnight", path:"./Versions/Assets/Game Data/721.html", logo:"./Versions/Assets/Pictures/Non-edited/721.webp"},
  {name:"Fused 240", path:"./Versions/Assets/Game Data/722.html", logo:"./Versions/Assets/Pictures/Non-edited/722.webp"},
  {name:"Brotato", path:"./Versions/Assets/Game Data/723.html", logo:"./Versions/Assets/Pictures/Non-edited/723.webp"},
  {name:"Endoparasitic 2", path:"./Versions/Assets/Game Data/724.html", logo:"./Versions/Assets/Pictures/Non-edited/724.webp"},
  {name:"ShredSauce", path:"./Versions/Assets/Game Data/725-ff.html", logo:"./Versions/Assets/Pictures/Non-edited/725.webp"},
  {name:"Dimension Incident", path:"./Versions/Assets/Game Data/727.html", logo:"./Versions/Assets/Pictures/Non-edited/727.webp"},
  {name:"Fear Assessment", path:"./Versions/Assets/Game Data/728.html", logo:"./Versions/Assets/Pictures/Non-edited/728.webp"},
  {name:"game inside a game inside a game inside a game inside a game inside a game", path:"./Versions/Assets/Game Data/729.html", logo:"./Versions/Assets/Pictures/Non-edited/729.webp"},
  {name:"Cell Machine", path:"./Versions/Assets/Game Data/730.html", logo:"./Versions/Assets/Pictures/Non-edited/730.webp"},
  {name:"Undertale: Last Breath", path:"./Versions/Assets/Game Data/731.html", logo:"./Versions/Assets/Pictures/Non-edited/731.webp"},
  {name:"64 in 1 NES", path:"./Versions/Assets/Game Data/732.html", logo:"./Versions/Assets/Pictures/Non-edited/732.webp"},
  {name:"Tetris", path:"./Versions/Assets/Game Data/733.html", logo:"./Versions/Assets/Pictures/Non-edited/733.webp"},
  {name:"Christmas Massacre", path:"./Versions/Assets/Game Data/734.html", logo:"./Versions/Assets/Pictures/Non-edited/734.webp"},
  {name:"Famidash", path:"./Versions/Assets/Game Data/735.html", logo:"./Versions/Assets/Pictures/Non-edited/735.webp"},
  {name:"Super Mario Bros. Remastered", path:"./Versions/Assets/Game Data/736.html", logo:"./Versions/Assets/Pictures/Non-edited/736.webp"},
  {name:"Saihate Station (さいはて駅)", path:"./Versions/Assets/Game Data/737.html", logo:"./Versions/Assets/Pictures/Non-edited/737.webp", external:true},
  {name:"Dumb Ways to Die", path:"./Versions/Assets/Game Data/738-u.html", logo:"./Versions/Assets/Pictures/Non-edited/738.webp"},
  {name:"Bart Blast", path:"./Versions/Assets/Game Data/740.html", logo:"./Versions/Assets/Pictures/Non-edited/740.webp"},
  {name:"Resident Evil", path:"./Versions/Assets/Game Data/741.html", logo:"./Versions/Assets/Pictures/Non-edited/741.webp"},
  {name:"Resident Evil 2", path:"./Versions/Assets/Game Data/742.html", logo:"./Versions/Assets/Pictures/Non-edited/742.webp"},
  {name:"Power Hover", path:"./Versions/Assets/Game Data/743.html", logo:"./Versions/Assets/Pictures/Non-edited/743.webp"},
  {name:"Escape Road City 2", path:"./Versions/Assets/Game Data/744-a.html", logo:"./Versions/Assets/Pictures/Non-edited/744.webp"},
  {name:"Tetris", path:"./Versions/Assets/Game Data/745.html", logo:"./Versions/Assets/Pictures/Non-edited/745.webp"},
  {name:"Fundamental Paper Novel", path:"./Versions/Assets/Game Data/746.html", logo:"./Versions/Assets/Pictures/Non-edited/746.webp"},
  {name:"Worst Time Simulator", path:"./Versions/Assets/Game Data/747.html", logo:"./Versions/Assets/Pictures/Non-edited/747.webp"},
  {name:"Undertale Last Breath PHASE THREE", path:"./Versions/Assets/Game Data/748.html", logo:"./Versions/Assets/Pictures/Non-edited/748.webp"},
  {name:"Super Monkey Ball 1&2", path:"./Versions/Assets/Game Data/749.html", logo:"./Versions/Assets/Pictures/Non-edited/749.webp"},
  {name:"Bad Piggies", path:"./Versions/Assets/Game Data/752.html", logo:"./Versions/Assets/Pictures/Non-edited/752.webp"},
  {name:"Breaklock", path:"./Versions/Assets/Game Data/753.html", logo:"./Versions/Assets/Pictures/Non-edited/753.webp"},
  {name:"Minecraft Pocket Edition", path:"./Versions/Assets/Game Data/754.html", logo:"./Versions/Assets/Pictures/Non-edited/754.webp", external:true},
  {name:"Witch's Heart", path:"./Versions/Assets/Game Data/756-f.html", logo:"./Versions/Assets/Pictures/Non-edited/756.webp"},
  {name:"Ultrapool", path:"./Versions/Assets/Game Data/757.html", logo:"./Versions/Assets/Pictures/Non-edited/757.webp"},
  {name:"CaseOh's Basics in Eating and Fast Food", path:"./Versions/Assets/Game Data/758a.html", logo:"./Versions/Assets/Pictures/Non-edited/758.webp"},
  {name:"Dice a Million", path:"./Versions/Assets/Game Data/759.html", logo:"./Versions/Assets/Pictures/Non-edited/759.webp"},
  {name:"Overburden", path:"./Versions/Assets/Game Data/760.html", logo:"./Versions/Assets/Pictures/Non-edited/760.webp"},
  {name:"FISH", path:"./Versions/Assets/Game Data/761.html", logo:"./Versions/Assets/Pictures/Non-edited/761.webp"},
  {name:"Cheese Rolling", path:"./Versions/Assets/Game Data/762.html", logo:"./Versions/Assets/Pictures/Non-edited/762.webp"},
  {name:"Flying Gorilla 3D", path:"./Versions/Assets/Game Data/763.html", logo:"./Versions/Assets/Pictures/Non-edited/763.webp"},
  {name:"Five Night's at Shrek's Hotel", path:"./Versions/Assets/Game Data/764.html", logo:"./Versions/Assets/Pictures/Non-edited/764.webp", external:true},
  {name:"Scary Shawarma Kiosk: the ANOMALY", path:"./Versions/Assets/Game Data/765.html", logo:"./Versions/Assets/Pictures/Non-edited/765.webp"},
  {name:"Suika Game", path:"./Versions/Assets/Game Data/766.html", logo:"./Versions/Assets/Pictures/Non-edited/766.webp"},
  {name:"Stick Slasher", path:"./Versions/Assets/Game Data/767.html", logo:"./Versions/Assets/Pictures/Non-edited/767.webp"},
  {name:"Stickman Duel", path:"./Versions/Assets/Game Data/769.html", logo:"./Versions/Assets/Pictures/Non-edited/769.webp"},
  {name:"Sonic Robo Blast 2", path:"./Versions/Assets/Game Data/770-update.html", logo:"./Versions/Assets/Pictures/Non-edited/770.webp", external:true},
  {name:"Sam & Max Hit the Road", path:"./Versions/Assets/Game Data/772.html", logo:"./Versions/Assets/Pictures/Non-edited/772.webp"},
  {name:"Mountain Bike Racer", path:"./Versions/Assets/Game Data/774.html", logo:"./Versions/Assets/Pictures/Non-edited/774.webp"},
  {name:"Bart Bash", path:"./Versions/Assets/Game Data/775.html", logo:"./Versions/Assets/Pictures/Non-edited/775.webp"},
  {name:"Your Only Move Is HUSTLE", path:"./Versions/Assets/Game Data/776.html", logo:"./Versions/Assets/Pictures/Non-edited/776.webp"},
  {name:"Outhold", path:"./Versions/Assets/Game Data/777.html", logo:"./Versions/Assets/Pictures/Non-edited/777.webp"},
  {name:"Thing-Thing Arena 3", path:"./Versions/Assets/Game Data/780.html", logo:"./Versions/Assets/Pictures/Non-edited/780.webp"},
  {name:"Scratch Inc", path:"./Versions/Assets/Game Data/781.html", logo:"./Versions/Assets/Pictures/Non-edited/781.webp"},
  {name:"Apes vs Helium", path:"./Versions/Assets/Game Data/783.html", logo:"./Versions/Assets/Pictures/Non-edited/783.webp"},
  {name:"Gabriel's Awesome Schoolhouse (GASH)", path:"./Versions/Assets/Game Data/784.html", logo:"./Versions/Assets/Pictures/Non-edited/784.webp"},
  {name:"Geometry Dash", path:"./Versions/Assets/Game Data/geometrydash/index.html", logo:"./Versions/Assets/Pictures/Non-edited/785.webp"},
  {name:"BeatBlock", path:"./Versions/Assets/Game Data/787.html", logo:"./Versions/Assets/Pictures/Non-edited/787.webp"},
  {name:"Stardew Valley", path:"./Versions/Assets/Game Data/789-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/789.webp"},
  {name:"Who's Your Daddy", path:"./Versions/Assets/Game Data/791.html", logo:"./Versions/Assets/Pictures/Non-edited/791.webp", external:true},
  {name:"Escape Road 3", path:"./Versions/Assets/Game Data/792.html", logo:"./Versions/Assets/Pictures/Non-edited/792.webp"},
  {name:"Lethal Ape", path:"./Versions/Assets/Game Data/793.html", logo:"./Versions/Assets/Pictures/Non-edited/793.webp"},
  {name:"UvuvwevwevweOnyetenvewveUgwemubwemOssas", path:"./Versions/Assets/Game Data/795.html", logo:"./Versions/Assets/Pictures/Non-edited/795.webp"},
  {name:"Fih", path:"./Versions/Assets/Game Data/797.html", logo:"./Versions/Assets/Pictures/Non-edited/797.webp"},
  {name:"Hungry Lamu", path:"./Versions/Assets/Game Data/798.html", logo:"./Versions/Assets/Pictures/Non-edited/798.webp"},
  {name:"Rocket Goal.io", path:"./Versions/Assets/Game Data/800-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/800.webp"},
  {name:"Vampire Survivors", path:"./Versions/Assets/Game Data/804.html", logo:"./Versions/Assets/Pictures/Non-edited/804.webp"},
  {name:"Slendytubbies 2", path:"./Versions/Assets/Game Data/806.html", logo:"./Versions/Assets/Pictures/Non-edited/806.webp"},
  {name:"Slendytubbies 2D", path:"./Versions/Assets/Game Data/807.html", logo:"./Versions/Assets/Pictures/Non-edited/807.webp"},
  {name:"Spaceflight Simulator", path:"./Versions/Assets/Game Data/808.html", logo:"./Versions/Assets/Pictures/Non-edited/808.webp"},
  {name:"Rhythm Heaven", path:"./Versions/Assets/Game Data/809.html", logo:"./Versions/Assets/Pictures/Non-edited/809.webp"},
  {name:"Need For Speed: Carbon", path:"./Versions/Assets/Game Data/810-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/810.webp"},
  {name:"Need For Speed: Most Wanted", path:"./Versions/Assets/Game Data/811.html", logo:"./Versions/Assets/Pictures/Non-edited/811.webp"},
  {name:"Need For Speed: Underground 2", path:"./Versions/Assets/Game Data/812.html", logo:"./Versions/Assets/Pictures/Non-edited/812.webp"},
  {name:"Baldi's Basics The Ultra Decompile", path:"./Versions/Assets/Game Data/815.html", logo:"./Versions/Assets/Pictures/Non-edited/815.webp"},
  {name:"-3", path:"./Versions/Assets/Game Data/816.html", logo:"./Versions/Assets/Pictures/Non-edited/816.webp"},
  {name:"-b", path:"./Versions/Assets/Game Data/817-f.html", logo:"./Versions/Assets/Pictures/Non-edited/817.webp"},
  {name:"t³ (T cubed)", path:"./Versions/Assets/Game Data/818.html", logo:"./Versions/Assets/Pictures/Non-edited/818.webp"},
  {name:"20 Minutes Till Dawn", path:"./Versions/Assets/Game Data/819-fix2.html", logo:"./Versions/Assets/Pictures/Non-edited/819.webp"},
  {name:"Phoenix Wright - Ace Attorney", path:"./Versions/Assets/Game Data/820-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/820.webp"},
  {name:"Apollo Justice - Ace Attorney", path:"./Versions/Assets/Game Data/821-fix.html", logo:"./Versions/Assets/Pictures/Non-edited/821.webp"},
  {name:"Phoenix Wright - Ace Attorney - Justice for All", path:"./Versions/Assets/Game Data/822.html", logo:"./Versions/Assets/Pictures/Non-edited/822.webp"},
  {name:"Phoenix Wright - Ace Attorney - Trials and Tribulations", path:"./Versions/Assets/Game Data/824.html", logo:"./Versions/Assets/Pictures/Non-edited/824.webp"},
  {name:"Just Shapes & Beats", path:"./Versions/Assets/Game Data/826-f.html", logo:"./Versions/Assets/Pictures/Non-edited/826.webp"},
  {name:"Animal Crossing (GAMECUBE)", path:"./Versions/Assets/Game Data/828.html", logo:"./Versions/Assets/Pictures/Non-edited/828.webp"},
  {name:"Touhou 1 Touhou-Reiiden", path:"./Versions/Assets/Game Data/829.html", logo:"./Versions/Assets/Pictures/Non-edited/829.webp"},
  {name:"Touhou 2 Touhou-Fuumaroku", path:"./Versions/Assets/Game Data/830.html", logo:"./Versions/Assets/Pictures/Non-edited/830.webp"},
  {name:"Touhou 3 Touhou-Yumejikuu", path:"./Versions/Assets/Game Data/831.html", logo:"./Versions/Assets/Pictures/Non-edited/831.webp"},
  {name:"Touhou 4 Touhou-Gensokyou", path:"./Versions/Assets/Game Data/832.html", logo:"./Versions/Assets/Pictures/Non-edited/832.webp"},
  {name:"Touhou 5 Touhou-Kaikidan", path:"./Versions/Assets/Game Data/833.html", logo:"./Versions/Assets/Pictures/Non-edited/833.webp"},
  {name:"I Wanna Be The Guy", path:"./Versions/Assets/Game Data/834.html", logo:"./Versions/Assets/Pictures/Non-edited/834.webp"},
  {name:"Friday Night Funkin vs Shucks v2", path:"./Versions/Assets/Game Data/836.html", logo:"./Versions/Assets/Pictures/Non-edited/836.webp"},
  {name:"Into Space 2", path:"./Versions/Assets/Game Data/837.html", logo:"./Versions/Assets/Pictures/Non-edited/837.webp"},
  {name:"My Talking Baby Hippo", path:"./Versions/Assets/Game Data/840-fix2.html", logo:"./Versions/Assets/Pictures/Non-edited/840.webp"},
  {name:"WarioWare: Touched!", path:"./Versions/Assets/Game Data/841.html", logo:"./Versions/Assets/Pictures/Non-edited/841.webp"},
  
];
// ==============================================

function toggleVersionInput(event) {
  event.stopPropagation(); 
  const bubble = document.getElementById("versionInputBubble");
  if (bubble.style.display === "none" || bubble.style.display === "") {
    bubble.style.display = "block";
  } else {
    bubble.style.display = "none";
  }
}

// === 1. Disguise & Security Logic ===
let isCanvasMode = localStorage.getItem("mathmaster_canvas_mode") === "true";
let panicKey = localStorage.getItem("mathmaster_panic_key") || "`";
let inGamePanicKey = localStorage.getItem("mathmaster_ingame_panic_key") || "]"; 
let panicURL = localStorage.getItem("mathmaster_panic_url") || "https://www.google.com";
let customTitle = localStorage.getItem("mathmaster_title") || "Math Master";
let customFavicon = localStorage.getItem("mathmaster_favicon") || "Versions/Assets/Pictures/Non-edited/Math-n.webp";

function changeFavicon(src) {
    const oldLink = document.getElementById("favicon");
    if (oldLink) oldLink.remove();
    const newLink = document.createElement("link");
    newLink.id = "favicon";
    newLink.rel = "icon";
    newLink.href = src;
    document.head.appendChild(newLink);
}

function applyTabIdentity() {
    if (isCanvasMode) {
        document.title = "Quizzes 2";
        changeFavicon("Versions/Assets/Pictures/Non-edited/canvas-n.webp");
    } else {
        document.title = customTitle;
        changeFavicon(customFavicon);
    }
}

window.addEventListener('beforeunload', function (e) {
    const blockToggle = document.getElementById('settingsBlockCloseToggle');
    if (blockToggle && blockToggle.checked) {
        e.preventDefault();
        e.returnValue = ''; 
    }
});
applyTabIdentity();

const settingsCanvasToggle = document.getElementById("settingsCanvasToggle");
if (settingsCanvasToggle) {
    settingsCanvasToggle.checked = isCanvasMode;
    settingsCanvasToggle.addEventListener('change', (e) => {
        isCanvasMode = e.target.checked;
        localStorage.setItem("mathmaster_canvas_mode", isCanvasMode);
        applyTabIdentity();
        if (typeof checkSecretTrigger === 'function') checkSecretTrigger();
    });
}

const titleInput = document.getElementById("settingsTabTitle");
if (titleInput) {
    titleInput.value = (customTitle !== "Math Master") ? customTitle : "";
    titleInput.addEventListener("input", (e) => {
        customTitle = e.target.value || "Math Master";
        localStorage.setItem("mathmaster_title", customTitle);
        applyTabIdentity();
    });
}

const iconInput = document.getElementById("settingsTabIcon");
if (iconInput) {
    iconInput.addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = function(event) {
            customFavicon = event.target.result; 
            localStorage.setItem("mathmaster_favicon", customFavicon);
            applyTabIdentity();
        };
        reader.readAsDataURL(file);
    });
}

const panicInput = document.getElementById("settingsPanicKey");
const panicURLInput = document.getElementById("settingsPanicURL");

if (panicInput) {
    panicInput.value = panicKey;
    panicInput.addEventListener("input", (e) => {
        panicKey = e.target.value || "`";
        localStorage.setItem("mathmaster_panic_key", panicKey);
    });
}

if (panicURLInput) {
    panicURLInput.value = panicURL;
    panicURLInput.addEventListener("input", (e) => {
        panicURL = e.target.value || "https://www.google.com";
        localStorage.setItem("mathmaster_panic_url", panicURL);
    });
}

const inGamePanicInput = document.getElementById("settingsInGamePanicKey");
if (inGamePanicInput) {
    inGamePanicInput.value = inGamePanicKey;
    inGamePanicInput.addEventListener("input", (e) => {
        inGamePanicKey = e.target.value || "]";
        localStorage.setItem("mathmaster_ingame_panic_key", inGamePanicKey);
    });
}

function savePanicMapping() {
    const select = document.getElementById("panicGameSelect");
    const altFile = document.getElementById("panicAltFile");
    if (!select || !select.value) return alert("Select a game first!");
    
    const mappings = JSON.parse(localStorage.getItem("mathmaster_game_panic_maps") || "{}");
    
    if (altFile.value.trim() === "") {
        delete mappings[select.value];
        alert("Alternative file cleared for this game.");
    } else {
        mappings[select.value] = altFile.value.trim();
        alert("Alt file saved! Press your In-Game Swap Key while playing this game to switch.");
    }
    localStorage.setItem("mathmaster_game_panic_maps", JSON.stringify(mappings));
}

function populatePanicGames() {
    const select = document.getElementById("panicGameSelect");
    if (!select || typeof games === "undefined") return;
    
    games.filter(g => !g.external).forEach(g => {
        const opt = document.createElement("option");
        opt.value = g.path;
        opt.textContent = g.name;
        select.appendChild(opt);
    });

    select.addEventListener("change", (e) => {
        const mappings = JSON.parse(localStorage.getItem("mathmaster_game_panic_maps") || "{}");
        const altInput = document.getElementById("panicAltFile");
        if (altInput) altInput.value = mappings[e.target.value] || "";
    });
}

document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    
    if (e.key === panicKey) {
        if (document.fullscreenElement) document.exitFullscreen();
        window.location.href = panicURL;
        return;
    }

    if (e.key === inGamePanicKey) {
        const viewerElement = document.getElementById("viewer");
        const gameFrameElement = document.getElementById("gameFrame");
        if (viewerElement && viewerElement.style.display === "flex" && typeof currentSrc !== 'undefined') {
            const mappings = JSON.parse(localStorage.getItem("mathmaster_game_panic_maps") || "{}");
            if (mappings[currentSrc]) {
                const panicTarget = mappings[currentSrc];
                if (_isSocialEmbed(panicTarget)) {
                    gameFrameElement.removeAttribute('sandbox');
                } else {
                    gameFrameElement.setAttribute('sandbox', GAME_SANDBOX);
                }
                gameFrameElement.src = panicTarget;
            }
        }
    }

    const viewerElement = document.getElementById("viewer");
    if (viewerElement && viewerElement.style.display === "flex") {
        const matchedControl = viewerControlsConfig.find(c => c.key === e.key.toLowerCase());
        
        if (matchedControl && viewerControlsVisibility[matchedControl.id]) {
            e.preventDefault(); 
            new Function(matchedControl.action)(); 
        }
    }
});

function cloakDoc() {
    const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const iconElement = document.getElementById("favicon");
    return `
        <!DOCTYPE html>
        <html>
        <head>
            <title>${esc(document.title)}</title>
            <link rel="icon" type="image/png" href="${esc(iconElement ? iconElement.href : "")}">
            <style>
                body { margin: 0; overflow: hidden; background: #000; }
                iframe { width: 100vw; height: 100vh; border: none; margin: 0; display: block; }
            </style>
        </head>
        <body>
            <iframe src="${esc(window.location.href)}"></iframe>
        </body>
        </html>
    `;
}

function openAboutBlank() {
    let win = window.open('about:blank', '_blank');
    if (!win) return alert("Please allow pop-ups for this site!");

    win.document.write(cloakDoc());
    
    win.document.close();
    window.location.replace('https://classroom.google.com'); 
}

function openBlob() {
    const url = URL.createObjectURL(new Blob([cloakDoc()], { type: 'text/html' }));
    const win = window.open(url, '_blank');
    if (!win) { URL.revokeObjectURL(url); return alert("Please allow pop-ups for this site!"); }
    window.location.replace('https://classroom.google.com');
}

function resolveGameUrl(rawUrl) {
    if (!rawUrl) return rawUrl;
    if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) return rawUrl;
    if (rawUrl.startsWith("/iframe.html?url=")) return decodeURIComponent(rawUrl.slice(17));
    return rawUrl;
}

async function importGameCollection() {
    try {
        const response = await fetch('collection.json');
        if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
        
        const contentType = response.headers.get("content-type");
        if (!contentType || !contentType.includes("application/json")) throw new TypeError("Oops, we didn't get JSON!");
        
        const data = await response.json();
        const formattedGames = data.games.map(game => ({
            title: game.label,
            image: game.imageUrl,
            url: resolveGameUrl(game.url),
            categories: game.categories || []
        }));

        games.push(...formattedGames);
        renderGamesGrid(); 
    } catch (error) { }
}

document.addEventListener('DOMContentLoaded', () => {
    if (window.LudusNet && LudusNet.light) window.__collectionPending = true; else importGameCollection();
});

const gameIframe = document.getElementById("gameFrame");
if (gameIframe) {
    gameIframe.addEventListener("load", () => {
        try {
            gameIframe.contentWindow.document.addEventListener("keydown", (e) => {
                if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
                
                if (e.key === panicKey) {
                    if (document.fullscreenElement) document.exitFullscreen();
                    if (gameIframe.contentWindow.document.fullscreenElement) {
                        gameIframe.contentWindow.document.exitFullscreen();
                    }
                    window.top.location.href = panicURL;
                    return;
                }

                const viewerElement = document.getElementById("viewer");
                if (viewerElement && viewerElement.style.display === "flex") {
                    const matchedControl = viewerControlsConfig.find(c => c.key === e.key.toLowerCase());
                    if (matchedControl && viewerControlsVisibility[matchedControl.id]) {
                        e.preventDefault(); 
                        new Function(matchedControl.action)(); 
                    }
                }

                if (e.key === inGamePanicKey) {
                    const mappings = JSON.parse(localStorage.getItem("mathmaster_game_panic_maps") || "{}");
                    if (typeof currentSrc !== 'undefined' && mappings[currentSrc]) {
                        const panicTarget = mappings[currentSrc];
                        if (_isSocialEmbed(panicTarget)) {
                            gameIframe.removeAttribute('sandbox');
                        } else {
                            gameIframe.setAttribute('sandbox', GAME_SANDBOX);
                        }
                        gameIframe.src = panicTarget;
                    }
                }
            });
        } catch (err) {}
    });
}

function initCountdown() {
    const timerDisplay = document.getElementById("countdownTimer");
    const timerContainer = document.getElementById("v3Countdown");
    if (!timerDisplay || !timerContainer) return;

    if (localStorage.getItem("mathmaster_v3_intro_played") === "true") {
        timerContainer.style.display = "none";
        return;
    }

    const targetDate = new Date("April 1, 2026 22:26:00").getTime();

    const interval = setInterval(() => {
        const now = new Date().getTime();
        const distance = targetDate - now;

        if (distance <= 0) {
            clearInterval(interval);
            timerDisplay.innerHTML = "IT IS LIVE!";
            setTimeout(() => { triggerV3Intro(); }, 1000);
            return;
        }

        const days = Math.floor(distance / (1000 * 60 * 60 * 24));
        const hours = Math.floor((distance % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
        const minutes = Math.floor((distance % (1000 * 60 * 60)) / (1000 * 60));
        const seconds = Math.floor((distance % (1000 * 60)) / 1000);

        timerDisplay.innerHTML = `${days}d ${hours.toString().padStart(2, '0')}h ${minutes.toString().padStart(2, '0')}m ${seconds.toString().padStart(2, '0')}s`;
    }, 1000); 
}

window.onload = function() {
    renderGamesGrid();
    populatePanicGames();
    initCountdown();

    // Ensure dock is visible on index (mirrors goHome() — nothing else sets this on fresh load)
    const dockConEl = document.querySelector('.dock-container');
    if (dockConEl) dockConEl.style.transform = 'translateX(-50%)';

    if (localStorage.getItem("mathmaster_tour_completed") !== "true") {
        setTimeout(() => {
            const modal = document.getElementById("tourWelcomeModal");
            if (modal) modal.style.display = "flex";
        }, 500); 
    }
}; 

function switchSection(targetAppId, clickedBtn) {
    if (typeof closePopups === 'function') closePopups();

    // The code app is developer-only. Keeping this check here also prevents
    // programmatic navigation from bypassing the hidden dock button.
    if (targetAppId === 'app-files' && sessionStorage.getItem('mathmaster_dev_unlocked') !== 'true') {
        console.warn('Developer access is required to open the code app.');
        return;
    }

    const previousSection = document.querySelector('.app-section.active-section');
    _idleOnSectionChange(previousSection?.id, targetAppId);

    if (targetAppId === 'app-games' && window.__collectionPending) { window.__collectionPending = false; importGameCollection(); }

    // Home closes the game that is open, so it does not keep running in the background.
    if (targetAppId === 'app-home' && typeof goHome === 'function' && typeof viewer !== 'undefined' && viewer && viewer.style.display !== 'none') goHome();

    const allSections = document.querySelectorAll('.app-section');
    allSections.forEach(section => {
        section.classList.remove('active-section');
        section.style.display = 'none';
    });

    const targetSection = document.getElementById(targetAppId);
    if (targetSection) {
        targetSection.classList.add('active-section');
        targetSection.style.display = 'block';

        // LAZY LOAD LOGIC ADDED HERE:
        const frame = targetSection.querySelector('.app-frame');
        if (frame && frame.getAttribute('data-src')) {
            if (frame.tagName === 'OBJECT') {
                if (frame.data.includes('about:blank')) frame.data = frame.getAttribute('data-src');
            } else {
                if (frame.src.includes('about:blank')) frame.src = frame.getAttribute('data-src');
            }
        }
    }


    const allDockBtns = document.querySelectorAll('.bottom-dock .dock-btn[data-app]');
    allDockBtns.forEach(btn => {
        btn.classList.remove('active-mode');
    });

    if (clickedBtn) {
        clickedBtn.classList.add('active-mode');
    }

    if (targetAppId === 'app-settings' && typeof renderSettingsList === 'function') {
        renderSettingsList();
    }
}

let isDockCollapsed = localStorage.getItem('mathmaster_dock_collapsed') === 'true';

function initDockState() {
    const dock = document.getElementById('bottomDock');
    const container = document.getElementById('dockContainer');
    if (!dock || !container) return;

    if (isDockCollapsed) dock.classList.add('collapsed');

    const savedLeft = localStorage.getItem('mathmaster_dock_x');
    const savedTop = localStorage.getItem('mathmaster_dock_y');

    if (savedLeft && savedTop) {
        container.classList.add('dragged');
        
        let x = parseFloat(savedLeft);
        let y = parseFloat(savedTop);
        
        const dockWidth = container.offsetWidth || 300;
        const dockHeight = container.offsetHeight || 80;
        
        x = Math.max(0, Math.min(window.innerWidth - dockWidth, x));
        y = Math.max(0, Math.min(window.innerHeight - dockHeight, y));

        container.style.left = x + 'px';
        container.style.top = y + 'px';
        container.style.bottom = 'auto'; 
    }
}

function toggleDock() {
    const dock = document.getElementById('bottomDock');
    if (!dock) return;
    isDockCollapsed = !isDockCollapsed;
    dock.classList.toggle('collapsed', isDockCollapsed);
    localStorage.setItem('mathmaster_dock_collapsed', isDockCollapsed);
}

const dragHandle = document.getElementById('dockDragHandle');
const dockContainer = document.getElementById('dockContainer');

let isDraggingDock = false;
let dockOffsetX = 0;
let dockOffsetY = 0;

function startDrag(e) {
    if (!dockContainer) return;
    isDraggingDock = true;
    dockContainer.style.bottom = 'auto';

    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;

    const rect = dockContainer.getBoundingClientRect();
    dockOffsetX = clientX - rect.left;
    dockOffsetY = clientY - rect.top;

    e.preventDefault();
}

function moveDrag(e) {
    if (!isDraggingDock || !dockContainer) return;
    e.preventDefault(); 
    
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;

    let newX = clientX - dockOffsetX;
    let newY = clientY - dockOffsetY;

    const rect = dockContainer.getBoundingClientRect();
    newX = Math.max(0, Math.min(window.innerWidth - rect.width, newX));
    newY = Math.max(0, Math.min(window.innerHeight - rect.height, newY));

    dockContainer.style.left = newX + 'px';
    dockContainer.style.top = newY + 'px';
}

function endDrag() {
    if (isDraggingDock && dockContainer) {
        isDraggingDock = false;
        localStorage.setItem('mathmaster_dock_x', dockContainer.style.left.replace('px', ''));
        localStorage.setItem('mathmaster_dock_y', dockContainer.style.top.replace('px', ''));
    }
}

if (dragHandle) {
    dragHandle.addEventListener('mousedown', startDrag);
    dragHandle.addEventListener('touchstart', startDrag, { passive: false });
    
    document.addEventListener('mousemove', moveDrag);
    document.addEventListener('touchmove', moveDrag, { passive: false });
    
    document.addEventListener('mouseup', endDrag);
    document.addEventListener('touchend', endDrag);
}

document.addEventListener('DOMContentLoaded', initDockState);

function launchDropdownVersion() {
    const select = document.getElementById('versionSelect');
    const url = select.value;
    
    if (!url) {
        alert("Please select a version from the dropdown first!");
        return;
    }
    
    const overlay = document.getElementById('versionRunnerOverlay');
    const versionFrame = document.getElementById('versionFrame');
    
    versionFrame.src = url;
    overlay.style.display = 'block';
}

const knownVersions = ["Beta v1.0.html", "Beta v1.1.html","Beta v1.2.html","v1.0.html","v1.1.html", "v1.2.html","Beta v2.0.html","v2.0.html","v2.1.html","v2.2.html","v2.3.html","index_christmas.html","v2.4.html","v2.5.html","v2.6.html","v2.7.html", ];

function initTimeMachine() {
    const dropdown = document.getElementById('versionDropdown');
    if (!dropdown) return;

    dropdown.innerHTML = '<option value="" disabled selected>Select a version...</option>';

    knownVersions.forEach(file => {
        let displayName = file.replace('.html', '').replace('v', 'Version ');
        displayName = displayName.charAt(0).toUpperCase() + displayName.slice(1);

        const opt = document.createElement('option');
        opt.value = `Versions/${file}`;
        opt.textContent = displayName;
        dropdown.appendChild(opt);
    });
}

function launchSelectedVersion() {
    const url = document.getElementById('versionDropdown').value;
    if (!url) return;

    const overlay = document.getElementById('versionRunnerOverlay');
    const versionFrame = document.getElementById('versionFrame');
    
    versionFrame.src = url;
    overlay.style.display = 'block';
    
    document.body.style.overflow = 'hidden';
}

function exitVersion() {
    const overlay = document.getElementById('versionRunnerOverlay');
    const versionFrame = document.getElementById('versionFrame');
    
    overlay.style.display = 'none';
    versionFrame.src = 'about:blank'; // Kill immediately
    
    document.body.style.overflow = 'auto';
}

window.addEventListener('DOMContentLoaded', initTimeMachine);

function triggerV3Intro() {
    if (localStorage.getItem("mathmaster_v3_intro_played") === "true") {
        document.getElementById("v3Countdown").style.display = "none";
        return;
    }

    const timer = document.getElementById("v3Countdown");
    const flash = document.getElementById("introFlash");
    
    const uiElements = document.querySelectorAll('.home-widget, .home-card, .dock-btn, .header h1, .header div');
    
    uiElements.forEach(el => el.classList.add('ui-hidden'));

    timer.classList.add("zoom-out-of-bounds");

    setTimeout(() => {
        flash.style.opacity = "1"; 
        
        setTimeout(() => {
            timer.style.display = "none"; 
        }, 300);

        setTimeout(() => {
            flash.style.opacity = "0"; 
            
            let delay = 0;
            uiElements.forEach((el) => {
                setTimeout(() => {
                    el.classList.remove('ui-hidden');
                    el.classList.add('ui-reveal');
                }, delay);
                delay += 80; 
            });

            localStorage.setItem("mathmaster_v3_intro_played", "true");
            
        }, 600); 
    }, 2200); 
}

// Light mode: game pictures are not downloaded (a plain tile is shown) until the person taps "Load pictures".
const _gamePicture = (src, style) => (window.LudusNet && LudusNet.light && !LudusNet.images)
    ? '<div class="card-noimg"' + (style ? ' style="' + style + '"' : '') + '></div>'
    : '<img src="' + src + '" loading="lazy" decoding="async"' + (style ? ' style="' + style + '"' : '') + '>';
async function renderGamesGrid() {
    const gridEl = document.getElementById("gameGrid");
    if (!gridEl) return;
    gridEl.innerHTML = "";
    const _bar = document.getElementById('lightImgBar');
    if (window.LudusNet && LudusNet.light && !LudusNet.images) {
        if (!_bar && gridEl.parentNode) {
            const bar = document.createElement('div'); bar.id = 'lightImgBar'; bar.className = 'light-img-bar';
            bar.innerHTML = '<span>Light mode: pictures are off to save data.</span><button type="button">Load pictures</button>';
            bar.querySelector('button').onclick = () => { LudusNet.images = true; renderGamesGrid(); };
            gridEl.parentNode.insertBefore(bar, gridEl);
        }
    } else if (_bar) _bar.remove();
    if (window.__gameGridObserver) { window.__gameGridObserver.disconnect(); window.__gameGridObserver = null; }
    if (window.__gameGridSentinel && window.__gameGridSentinel.parentNode) {
        window.__gameGridSentinel.parentNode.removeChild(window.__gameGridSentinel);
        window.__gameGridSentinel = null;
    } 
    
    const sortDropdown = document.getElementById('sortDropdown');
    const filterDropdown = document.getElementById('filterDropdown');
    const srchInput = document.getElementById('searchInput');

    // Combine your old password unlock check with the Firebase premium check
    const isPremium = localStorage.getItem('mathmaster_premium') === 'true';
    const unlocked = (typeof isSecretUnlocked === 'function' ? isSecretUnlocked() : false) || isPremium;

    const sortMethod = sortDropdown ? sortDropdown.value : 'az';
    const filterMethod = filterDropdown ? filterDropdown.value : 'all';
    const searchText = srchInput ? srchInput.value.toLowerCase().trim() : '';

    // Render helper
    function appendGameCard(g, isLocked = false) {
        const c = document.createElement("div");
        c.className = "card";
        
        if (g.secret) c.style.border = "1px solid var(--accent-color)"; 
        if (g.isApp) c.style.border = `2px solid ${g.appColor || '#fff'}`;

if (isLocked) {
            // Render Locked State
            c.style.position = "relative";
            const lockedImg = _gamePicture(g.logo, "opacity: 0.4;");
            c.innerHTML = `
                <div style="position: absolute; top: 10px; right: 10px; background: rgba(0,0,0,0.6); padding: 5px; border-radius: 6px; backdrop-filter: blur(4px);">
                    <svg fill="none" height="16" stroke="#FFD700" stroke-width="2" viewBox="0 0 24 24" width="16"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
                </div>
                ${lockedImg}
                <h3 style="color: rgba(255,255,255,0.5);">${g.name}</h3>
                <button class="btn" onclick="handlePremiumUpgradeClick(event)" style="background: rgba(255,215,0,0.2); color: #FFD700; border: 1px solid rgba(255,215,0,0.4);">Unlock</button>
            `;
        } else {
            // Normal Render
            const cardImg = _gamePicture(g.logo, "");
            c.innerHTML = `${cardImg}<h3>${g.name}</h3>`;
            c.innerHTML += g.external 
                ? `<button class="btn" onclick="window.open('${g.path}','_blank')">Open</button>`
                : g.newtab
                    ? `<button class="btn" onclick="window.open('${g.path}','_blank')" title="Opens in a new tab">Open in Tab</button>`
                    : `<button class="btn" onclick="loadGameSafe('${g.path}')">Play</button>`;
        }
        gridEl.appendChild(c);
    }
    
    // Custom Games Logic
    if (typeof getCustomGames === 'function') {
        const customGames = await getCustomGames();
        if (customGames && customGames.length > 0) {
            const controllerIcon = "Versions/Assets/Pictures/Non-edited/Placeholder.webp";
            for (const cg of customGames) {
                let rawName = cg.name || "Custom Game";
                const displayName = rawName.split('/').pop().replace(/\.html$/i, '').trim(); 
                
                if (searchText && !displayName.toLowerCase().includes(searchText)) continue;

                const c = document.createElement("div");
                c.className = "card";
                c.style.border = "1px dashed var(--accent-color)"; 
                c.innerHTML = _gamePicture(controllerIcon, "object-fit: contain; padding: 10px;") + `<h3>${displayName}</h3>`;
                
                const playBtn = document.createElement("button");
                playBtn.className = "btn";
                playBtn.textContent = "Play";
                playBtn.onclick = () => {
                    const blobUrl = URL.createObjectURL(cg.fileData);
                    loadGame(blobUrl);
                };
                c.appendChild(playBtn);
                gridEl.appendChild(c);
            }
        }
    }

    // Pass the lock state into the secret games rendering
    // Only render secret games at all once unlocked — no teaser/locked
    // cards for non-premium, non-password-unlocked users.
    if (unlocked) {
        let secretGames = games.filter(g => g.secret);
        secretGames.forEach(g => {
            if (searchText && !g.name.toLowerCase().includes(searchText)) return;
            appendGameCard(g);
        });
    }

    let standardGames = games.filter(g => !g.secret);

    if (searchText) {
        standardGames = standardGames.filter(g => g.name.toLowerCase().includes(searchText));
    }

    if (filterMethod === 'dev') {
        const startIdx = games.findIndex(g => g.name === "Love Meter");
        const endIdx = games.findIndex(g => g.name === "Yohoho.io");
        if (startIdx !== -1 && endIdx !== -1) {
            const devFavPaths = games.slice(startIdx, endIdx + 1).map(g => g.path);
            standardGames = standardGames.filter(g => devFavPaths.includes(g.path));
        }
    } else if (filterMethod === 'favs') {
        const favoriteGames = JSON.parse(localStorage.getItem('mathmaster_favs')) || [];
        standardGames = standardGames.filter(g => favoriteGames.includes(g.path));
    }

    // Apply Standard Sort (A-Z is the default whenever "Recent" isn't picked)
    if (sortMethod === 'recent') {
        const recent = JSON.parse(localStorage.getItem('mathmaster_recent')) || [];
        standardGames.sort((a, b) => {
            let idxA = recent.indexOf(a.path);
            let idxB = recent.indexOf(b.path);
            if (idxA === -1) idxA = 99999;
            if (idxB === -1) idxB = 99999;
            return idxA - idxB;
        });
    } else {
        standardGames.sort((a, b) => a.name.localeCompare(b.name));
    }

    // --- Lazy-batch render: only build cards (and fire their <img> requests)
    // for the next batch when the user actually scrolls near the bottom ---
    const GAMES_BATCH_SIZE = 40;
    let batchIndex = 0;

    function renderNextGameBatch() {
        const next = standardGames.slice(batchIndex, batchIndex + GAMES_BATCH_SIZE);
        next.forEach(g => appendGameCard(g, false));
        batchIndex += GAMES_BATCH_SIZE;

        if (batchIndex >= standardGames.length) {
            if (window.__gameGridObserver) {
                window.__gameGridObserver.disconnect();
                window.__gameGridObserver = null;
            }
            if (window.__gameGridSentinel && window.__gameGridSentinel.parentNode) {
                window.__gameGridSentinel.parentNode.removeChild(window.__gameGridSentinel);
                window.__gameGridSentinel = null;
            }
        }
    }

    renderNextGameBatch(); // render the first screenful immediately

    if (batchIndex < standardGames.length) {
        const sentinel = document.createElement("div");
        sentinel.setAttribute("aria-hidden", "true");
        sentinel.style.height = "1px";
        gridEl.insertAdjacentElement("afterend", sentinel);
        window.__gameGridSentinel = sentinel;

        window.__gameGridObserver = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting) renderNextGameBatch();
        }, { rootMargin: "400px" });
        window.__gameGridObserver.observe(sentinel);
    }
}

function initGameFilters() {
    const sortDropdown = document.getElementById('sortDropdown');
    const filterDropdown = document.getElementById('filterDropdown');
    const srchInput = document.getElementById('searchInput');

    const savedFilter = localStorage.getItem('mathmaster_default_filter') || 'all';
    const savedSort = localStorage.getItem('mathmaster_default_sort') || 'az';

    if (filterDropdown) {
        filterDropdown.value = savedFilter;
        filterDropdown.onchange = (e) => {
            localStorage.setItem('mathmaster_default_filter', e.target.value);
            syncSettingsUI();
            renderGamesGrid();
        };
    }
    
    if (sortDropdown) {
        sortDropdown.value = savedSort;
        sortDropdown.onchange = (e) => {
            localStorage.setItem('mathmaster_default_sort', e.target.value);
            syncSettingsUI();
            renderGamesGrid();
        };
    }
    
    if (srchInput) srchInput.oninput = () => renderGamesGrid();
    
    syncSettingsUI();
}

function syncSettingsUI() {
    const filter = localStorage.getItem('mathmaster_default_filter') || 'all';
    const sort = localStorage.getItem('mathmaster_default_sort') || 'az';
    
    const setFilter = document.getElementById('settingsDefaultFilter');
    const setSort = document.getElementById('settingsDefaultSort');
    
    if (setFilter) setFilter.value = filter;
    if (setSort) setSort.value = sort;
}

function saveDefaultFilters() {
    const setFilter = document.getElementById('settingsDefaultFilter');
    const setSort = document.getElementById('settingsDefaultSort');
    
    if (setFilter) localStorage.setItem('mathmaster_default_filter', setFilter.value);
    if (setSort) localStorage.setItem('mathmaster_default_sort', setSort.value);
    
    const filterDropdown = document.getElementById('filterDropdown');
    const sortDropdown = document.getElementById('sortDropdown');
    if (filterDropdown && setFilter) filterDropdown.value = setFilter.value;
    if (sortDropdown && setSort) sortDropdown.value = setSort.value;
    
    renderGamesGrid();
}

initGameFilters();
document.addEventListener('DOMContentLoaded', initGameFilters);

// Settings > Viewing Controls > Movie Player
function saveCinemaDockSetting(moves) { try { localStorage.setItem('ludus_cinema_dock', moves ? 'true' : 'false'); } catch (e) {} }
// Phones open the mobile proxy (p/mobile.html, a separate file); everything else keeps the desktop proxy (p/index.html).
document.addEventListener('DOMContentLoaded', () => {
    try {
        const frame = document.getElementById('proxyFrame');
        if (frame && window.matchMedia('(pointer: coarse) and (max-width: 820px)').matches && frame.getAttribute('data-src') === 'p/index.html') frame.setAttribute('data-src', 'p/mobile.html');
    } catch (e) {}
});

// Settings > Viewing Controls > Connection (Auto / Light / Full). LudusNet is created by the first script in index.html.
function saveDataMode(value) {
    try { localStorage.setItem('ludus_data_mode', value); localStorage.removeItem('ludus_slow_boot'); } catch (e) {}
    const note = document.getElementById('settingsDataModeNote'), button = document.getElementById('settingsDataModeReload');
    if (note) note.textContent = 'Saved. Reload the page to apply it.';
    if (button) button.style.display = '';
}
function syncDataModeSetting() {
    const select = document.getElementById('settingsDataMode'), net = window.LudusNet || { mode: 'auto', light: false };
    if (select) select.value = net.mode;
    const note = document.getElementById('settingsDataModeNote');
    if (note && !document.getElementById('settingsDataModeReload')?.offsetParent) note.textContent = net.light ? 'Light mode is on right now' + (net.why ? ' (' + net.why + ').' : '.') : 'Light mode is off right now.';
}
document.addEventListener('DOMContentLoaded', syncDataModeSetting);
function syncCinemaDockSetting() { const box = document.getElementById('settingsCinemaDockToggle'); if (box) box.checked = localStorage.getItem('ludus_cinema_dock') !== 'false'; }
document.addEventListener('DOMContentLoaded', syncCinemaDockSetting);
syncCinemaDockSetting();

function switchSettingsTab(event, tabId) {
    const tabContents = document.querySelectorAll('.settings-tab-content');
    tabContents.forEach(content => {
        content.classList.remove('active');
    });

    const tabButtons = document.querySelectorAll('.settings-tab-btn');
    tabButtons.forEach(btn => {
        btn.classList.remove('active');
    });

    document.getElementById(tabId).classList.add('active');
    event.currentTarget.classList.add('active');

    // Sync p/app settings UI whenever App Settings tab is opened
    if (tabId === 'tab-app-settings' && typeof syncProxySettingsUI === 'function') {
        syncProxySettingsUI();
    }
    if (tabId === 'tab-app-settings') syncCinemaDockSetting();
    if (tabId === 'tab-app-settings') syncDataModeSetting();
    if (tabId === 'tab-credits') window.filterCredits(document.getElementById('creditsSearch')?.value || '');
    if (tabId === 'tab-disguise') window.renderTabPresets?.();
}

// === GLOBAL DEV CONSOLE & OMNISCIENT TRACKER ===
const globalConsole = document.getElementById('global-dev-console');
const consoleOutputInner = document.getElementById('console-output');
const consoleHandle = document.getElementById('console-drag-handle');

function renderGlobalLog(msg, level = 'log', source = 'MAIN') {
    if (sessionStorage.getItem('mathmaster_dev_unlocked') !== 'true' || !consoleOutputInner) return;
    const div = document.createElement('div');
    div.style.borderBottom = '1px solid rgba(255,255,255,0.05)';
    div.style.paddingBottom = '4px';
    div.style.wordWrap = 'break-word';
    
    let color = '#0f0'; 
    if(level === 'warn') color = '#ffcc00';
    if(level === 'error') color = '#ff4a4a';
    if(level === 'network') color = '#ff00ff'; 
    
    let cleanSource = source.split('/').pop() || source;
    if(cleanSource.length > 20) cleanSource = cleanSource.substring(0, 17) + '...';

    div.style.color = color;
    div.innerHTML = `<span style="color: #666;">[${cleanSource}]</span> <span style="font-weight:bold; opacity: 0.8;">[${level.toUpperCase()}]</span> ${msg}`;
    consoleOutputInner.appendChild(div);
    consoleOutputInner.scrollTop = consoleOutputInner.scrollHeight;
}

const origLog = console.log, origWarn = console.warn, origError = console.error;
console.log = (...args) => { origLog(...args); renderGlobalLog(args.join(' '), 'log'); };
console.warn = (...args) => { origWarn(...args); renderGlobalLog(args.join(' '), 'warn'); };
console.error = (...args) => { origError(...args); renderGlobalLog(args.join(' '), 'error'); };

window.addEventListener('error', (e) => renderGlobalLog(`${e.message} at ${e.filename}:${e.lineno}`, 'error'));
window.addEventListener('unhandledrejection', (e) => renderGlobalLog(`Unhandled Promise: ${e.reason}`, 'error'));

const iframePayload = function() {
    if (window.__ludusTrackerInjected) return;
    window.__ludusTrackerInjected = true;

    const sourceName = window.location.pathname.split('/').pop() || 'iframe';
    const sendLog = (level, args) => {
        const msg = Array.from(args).map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
        window.parent.postMessage({ type: 'IFRAME_LOG', level, source: sourceName, message: msg }, '*');
    };

    const oLog = console.log, oWarn = console.warn, oErr = console.error;
    console.log = (...args) => { oLog(...args); sendLog('log', args); };
    console.warn = (...args) => { oWarn(...args); sendLog('warn', args); };
    console.error = (...args) => { oErr(...args); sendLog('error', args); };

    window.addEventListener('error', (e) => sendLog('error', [`Global Error: ${e.message} at ${e.filename}:${e.lineno}`]));
    window.addEventListener('unhandledrejection', (e) => sendLog('error', [`Unhandled Promise: ${e.reason}`]));

    const origFetch = window.fetch;
    window.fetch = async (...args) => {
        try {
            const res = await origFetch(...args);
            if (!res.ok) sendLog('network', [`Fetch failed: ${args[0]} (Status: ${res.status})`]);
            return res;
        } catch (err) {
            sendLog('network', [`Fetch BLOCKED or FAILED: ${args[0]} - ${err.message}`]);
            throw err;
        }
    };
    
    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
        this.addEventListener('error', () => sendLog('network', [`XHR BLOCKED: ${url}`]));
        this.addEventListener('load', () => { if(this.status >= 400) sendLog('network', [`XHR Error: ${url} (Status: ${this.status})`]) });
        origOpen.apply(this, arguments);
    };
};

function attachTrackerToIframe(iframe) {
    try {
        const doc = iframe.contentDocument || iframe.contentWindow.document;
        if (!doc) return;
        
        const script = doc.createElement('script');
        script.textContent = `(${iframePayload.toString()})();`;
        doc.head.appendChild(script);
        
        renderGlobalLog(`Tracker attached to: ${iframe.id || 'Unnamed App'}`, 'log', 'SYSTEM');
    } catch (e) { }
}

document.querySelectorAll('iframe, embed[type="text/html"]').forEach(frame => {
    frame.addEventListener('load', () => attachTrackerToIframe(frame));
});

const observer = new MutationObserver(mutations => {
    mutations.forEach(m => {
        m.addedNodes.forEach(node => {
            if (node.tagName === 'IFRAME' || (node.tagName === 'EMBED' && node.type === 'text/html')) {
                node.addEventListener('load', () => attachTrackerToIframe(node));
            }
        });
    });
});
observer.observe(document.body, { childList: true, subtree: true });

let _youtubeMixerWindow = null;
let _movieMixerTarget = 'movie';

function isYouTubeMixerActive() {
    return _movieMixerTarget === 'youtube' ||
        document.getElementById('app-youtube')?.classList.contains('active-section');
}

function sendMovieMixerCommand(action, extra = {}) {
    const youtubeWindow = _youtubeMixerWindow || document.getElementById('youtubeFrame')?.contentWindow;
    if (isYouTubeMixerActive() && youtubeWindow) {
        // Asleep (unloaded after idling)? Wake it and deliver the command once it has loaded.
        if (window.LudusCore?.apps.deliver('app-youtube', { target: 'youtube', action, ...extra })) return true;
        youtubeWindow.postMessage({ target: 'youtube', action, ...extra }, '*');
        return true;
    }
    const frame = document.getElementById('moviesFrame');
    if (!frame?.contentWindow) return false;
    if (window.LudusCore?.apps.deliver('app-movies', { target: 'movie', action, ...extra })) return true;
    frame.contentWindow.postMessage({ target: 'movie', action, ...extra }, '*');
    return true;
}

window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data) return;

    if (data.type === 'IFRAME_LOG') {
        renderGlobalLog(data.message, data.level, data.source);
    }
    
    if (data.type === 'BATCHED_IFRAME_LOGS') {
        data.logs.forEach(log => {
            renderGlobalLog(log.message, log.level, data.source);
        });
    }
    
    if (data.type === 'CONSOLE_CMD') {
        if (data.action === 'TOGGLE' || data.action === 'SHOW') {
            globalConsole.style.display = globalConsole.style.display === 'none' || globalConsole.style.display === '' ? 'flex' : 'none';
        }
        if (data.action === 'DOCK' && globalConsole.style.display === 'flex') {
            globalConsole.style.transition = 'all 0.3s ease';
            globalConsole.style.left = '240px';
            globalConsole.style.bottom = '0px';
            globalConsole.style.top = 'auto';
            globalConsole.style.right = '0px';
            globalConsole.style.width = 'calc(100vw - 240px)';
            globalConsole.style.height = '200px';
            globalConsole.style.borderRadius = '12px 0 0 0';
            setTimeout(() => { globalConsole.style.transition = 'none'; }, 300);
        }
    }
});

let isDraggingConsole = false;
let consoleOffsetX = 0, consoleOffsetY = 0;

if (consoleHandle && globalConsole) {
    consoleHandle.addEventListener('mousedown', (e) => {
        isDraggingConsole = true;
        const rect = globalConsole.getBoundingClientRect();
        consoleOffsetX = e.clientX - rect.left;
        consoleOffsetY = e.clientY - rect.top;
        consoleHandle.style.cursor = 'grabbing';
        
        globalConsole.style.width = '450px';
        globalConsole.style.height = '300px';
        globalConsole.style.borderRadius = '12px';
    });

    document.addEventListener('mousemove', (e) => {
        if (!isDraggingConsole) return;
        e.preventDefault();
        let newX = e.clientX - consoleOffsetX;
        let newY = e.clientY - consoleOffsetY;

        newX = Math.max(0, Math.min(window.innerWidth - globalConsole.offsetWidth, newX));
        newY = Math.max(0, Math.min(window.innerHeight - globalConsole.offsetHeight, newY));

        globalConsole.style.left = newX + 'px';
        globalConsole.style.top = newY + 'px';
        globalConsole.style.right = 'auto';
        globalConsole.style.bottom = 'auto';
    });

    document.addEventListener('mouseup', () => {
        isDraggingConsole = false;
        if (consoleHandle) consoleHandle.style.cursor = 'grab';
    });
}

// === Volume Mixer & Independent Media Controller ===

window.changeVolume = function(target, value) {
    let frameId = target === 'music' ? 'musicFrame' : 
                  target === 'movie' ? 'moviesFrame' : null;
                  
    if (!frameId) return;

    let tgtFrame = document.getElementById(frameId);
    if (tgtFrame && tgtFrame.contentWindow) {
        tgtFrame.contentWindow.postMessage({ 
            target: target, 
            action: 'setVolume', 
            volume: parseFloat(value) 
        }, '*');
    }
};

window.mediaAction = function(target, action) {
    let frameId = target === 'music' ? 'musicFrame' : 
                  target === 'movie' ? 'moviesFrame' : null;
                  
    if (!frameId) return;
    if (window.LudusCore?.apps.deliver(target === 'music' ? 'app-music' : 'app-movies', { target, action })) return;

    let tgtFrame = document.getElementById(frameId);
    if (tgtFrame && tgtFrame.contentWindow) {
        tgtFrame.contentWindow.postMessage({ 
            target: target, 
            action: action 
        }, '*');
    }
};

const playIcon = `<svg width="24" height="24" viewBox="0 0 24 24" fill="black"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`;
const pauseIcon = `<svg width="24" height="24" viewBox="0 0 24 24" fill="black"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>`;

function setMixerPlayIcon(button, paused) {
    if (!button) return;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', button.id.startsWith('game-') ? '18' : '24');
    svg.setAttribute('height', button.id.startsWith('game-') ? '18' : '24');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'black');
    if (paused) {
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', 'M8 5.5v13l10-6.5z');
        svg.appendChild(path);
    } else {
        for (const x of ['6', '14']) {
            const rect = document.createElementNS(svgNS, 'rect');
            rect.setAttribute('x', x === '6' ? '7' : '13.5'); rect.setAttribute('y', '5');
            rect.setAttribute('width', '3.5'); rect.setAttribute('height', '14');
            svg.appendChild(rect);
        }
    }
    button.replaceChildren(svg);
    button.setAttribute('aria-label', paused ? 'Play' : 'Pause');
}

function mixerClock(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function syncMixerMusicProgress(currentTime, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return;
    const now = Math.max(0, Math.min(Number(currentTime) || 0, duration));
    const progress = (now / duration) * 100;
    ['seek-music', 'game-seek-music'].forEach(id => {
        const slider = document.getElementById(id);
        if (slider && !slider.dataset.isDragging) {
            slider.value = progress;
            slider.dataset.duration = String(duration);
            slider.style.setProperty('--music-progress', `${progress}%`);
        }
    });
    ['mix-music-elapsed', 'game-mix-music-elapsed'].forEach(id => {
        const time = document.getElementById(id); if (time) time.textContent = mixerClock(now);
    });
    ['mix-music-remaining', 'game-mix-music-remaining'].forEach(id => {
        const time = document.getElementById(id); if (time) time.textContent = `−${mixerClock(duration - now)}`;
    });
}

window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data) return;

    if (data.source === 'movie' || data.target === 'movie') {
        const titleEl = document.getElementById('mix-movie-title'); 
        const playBtn = document.getElementById('mix-movie-play');  
        
        if (titleEl && data.title && data.title !== "Playing Movie") {
            titleEl.textContent = data.title;
        }
        
        if (playBtn && typeof data.paused !== 'undefined') {
            setMixerPlayIcon(playBtn, Boolean(data.paused));
        }
    }

    if (data.source === 'music' || data.target === 'music') {
        const playBtn = document.getElementById('mix-music-play');
        if (playBtn && typeof data.paused !== 'undefined') {
            setMixerPlayIcon(playBtn, Boolean(data.paused));
        }
    }
});

document.getElementById('vol-game')?.addEventListener('input', function(e) {
    const gFrame = document.getElementById('gameFrame');
    if (gFrame && gFrame.contentWindow) {
        const vol = parseFloat(e.target.value);
        
        gFrame.contentWindow.postMessage({ action: 'setGameVolume', volume: vol }, '*');
        
        try {
            const mediaEls = gFrame.contentDocument.querySelectorAll('audio, video');
            mediaEls.forEach(media => media.volume = vol);
        } catch(err) { }
    }
});
document.addEventListener('DOMContentLoaded', () => {
    const menuContainer = document.getElementById('game-menu-container');
    const dragHandle = document.getElementById('game-menu-header');
    const toggleBtn = document.getElementById('menuToggleBtn');
    const dropdown = document.getElementById('dropdownMenu');

    // 1. Dropdown Toggle (null-checked to prevent crash if element is missing)
    if (toggleBtn) toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dropdown.classList.toggle('hidden');
    });

    // 2. Dragging Logic
    let isDragging = false;
    let offsetX, offsetY;

if (dragHandle) {
    dragHandle.addEventListener('mousedown', (e) => {
        if (e.target.tagName === 'BUTTON') return; 
        isDragging = true;
        offsetX = e.clientX - menuContainer.offsetLeft;
        offsetY = e.clientY - menuContainer.offsetTop;
    });
}

    document.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        menuContainer.style.left = (e.clientX - offsetX) + 'px';
        menuContainer.style.top = (e.clientY - offsetY) + 'px';
        menuContainer.style.right = 'auto'; // Disable 'right: 20px' once moved
    });

    document.addEventListener('mouseup', () => isDragging = false);

    // 3. Audio Logic (Re-hooking your sliders)
    const gameSlider = document.getElementById('vol-game');
    const musicSlider = document.getElementById('vol-music');
    const sysSlider = document.getElementById('vol-system');

    gameSlider?.addEventListener('input', (e) => {
        const volume = parseFloat(e.target.value);
        const gameFrame = document.getElementById('game-frame');
        gameFrame?.contentWindow.postMessage({ action: 'setGameVolume', volume: volume }, '*');
    });

    musicSlider?.addEventListener('input', (e) => {
        const bgMusic = document.getElementById('bg-music');
        if (bgMusic) bgMusic.volume = e.target.value;
    });
    
    // Add logic for dashboard, refresh, etc. here...
});
// === LAG RECOVERY / MEMORY RELIEF ===
// Now handled by ludus-core.js (LudusCore.apps). One policy for every app: frame-lag and heap-pressure
// detection, background apps are freed unless they are actually playing audio/video, and every app is asked
// to drop its caches. See ludus-core.js section 4.

// =====================================================================
// === CINEMA MODE — triggered when movie.html opens/closes its player ===
// =====================================================================
(function () {
    let _active = false;
    let _preMixerVisible = false;
    let _preDockCollapsed = false;
    let _preDockLeft = null;
    let _preDockTop = null;
    let _preDockHadDragged = false;
    let _dockMoved = false;

    function enterCinemaMode() {
        if (_active) return;
        _active = true;

        // 1. Pause music ------------------------------------------------
        try {
            const mf = document.getElementById('musicFrame');
            if (mf) {
                const doc = mf.contentDocument || (mf.contentWindow && mf.contentWindow.document);
                if (doc) {
                    const media = doc.querySelector('audio, video');
                    if (media && !media.paused) media.pause();
                } else { throw new Error('cross-origin'); }
            }
        } catch (e) {
            const mf = document.getElementById('musicFrame');
            if (mf && mf.contentWindow)
                mf.contentWindow.postMessage({ target: 'music', action: 'togglePlay' }, '*');
        }

        // 2. Slide mixer dock away --------------------------------------
        const mixer = document.getElementById('mixer-dock');
        if (mixer) {
            _preMixerVisible = (mixer.style.display !== 'none' && mixer.style.display !== '');
            if (_preMixerVisible) {
                mixer.style.transition = 'opacity 0.35s ease, transform 0.35s ease';
                mixer.style.opacity = '0';
                mixer.style.transform = (mixer.style.transform || '') + ' translateX(130%)';
                setTimeout(() => {
                    mixer.style.display = 'none';
                    mixer.style.opacity = '';
                    mixer.style.transform = '';
                    mixer.style.transition = '';
                }, 360);
            }
        }

        // 3. Collapse + move dock to top-center (Settings > Viewing Controls can turn this off) ------
        if (localStorage.getItem('ludus_cinema_dock') === 'false') {
            // No animation: the movie simply covers the dock while it plays, and the dock comes back when it closes.
            _dockMoved = false; document.body.classList.add('ludus-cinema-cover');
            return;
        }
        _dockMoved = true;
        const dock      = document.getElementById('bottomDock');
        const container = document.getElementById('dockContainer');
        if (dock && container) {
            _preDockCollapsed   = dock.classList.contains('collapsed');
            _preDockHadDragged  = container.classList.contains('dragged');
            _preDockLeft        = container.style.left;
            _preDockTop         = container.style.top;

            // Collapse it
            if (!_preDockCollapsed) dock.classList.add('collapsed');

            // Animate to top-center
            container.style.transition = 'all 0.4s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
            container.style.bottom    = 'auto';
            container.style.top       = '16px';
            container.style.left      = '50%';
            container.style.transform = 'translateX(-50%)';
            container.classList.add('dragged');  // prevent auto-snap on resize
            setTimeout(() => { container.style.transition = ''; }, 420);
        }
    }

    function exitCinemaMode() {
        if (!_active) return;
        _active = false;
        document.body.classList.remove('ludus-cinema-cover');

        // 1. Restore mixer dock -----------------------------------------
        const mixer = document.getElementById('mixer-dock');
        if (mixer && _preMixerVisible) {
            mixer.style.display    = 'block';
            mixer.style.opacity    = '0';
            mixer.style.transform  = 'translateX(130%)';
            mixer.style.transition = 'opacity 0.35s ease, transform 0.35s ease';
            // Let the DOM paint the hidden state first, then animate in
            requestAnimationFrame(() => requestAnimationFrame(() => {
                mixer.style.opacity   = '1';
                mixer.style.transform = '';
                setTimeout(() => { mixer.style.transition = ''; }, 360);
            }));
        }

        // 2. Restore dock position + collapse state ---------------------
        if (!_dockMoved) return;
        const dock      = document.getElementById('bottomDock');
        const container = document.getElementById('dockContainer');
        if (dock && container) {
            // Restore collapse state
            if (!_preDockCollapsed) dock.classList.remove('collapsed');

            container.style.transition = 'all 0.4s cubic-bezier(0.175, 0.885, 0.32, 1.275)';

            if (_preDockHadDragged && _preDockLeft && _preDockTop) {
                // Was previously dragged to a custom spot — go back there
                container.style.left      = _preDockLeft;
                container.style.top       = _preDockTop;
                container.style.bottom    = 'auto';
                container.style.transform = '';
            } else {
                // Default: bottom center
                container.classList.remove('dragged');
                container.style.left      = '50%';
                container.style.top       = 'auto';
                container.style.bottom    = '20px';
                container.style.transform = 'translateX(-50%)';
            }

            setTimeout(() => { container.style.transition = ''; }, 420);
        }
    }

    // Listen for movie player events
    window.addEventListener('message', (event) => {
        const data = event.data;
        if (!data || data.source !== 'ludus-movie') return;
        if (data.action === 'playerOpened') enterCinemaMode();
        else if (data.action === 'playerClosed') exitCinemaMode();
    });
})();
// ── Credits (extracted from index.html) ──────────────────────────────────
// -- Credits: the list lives in credits-data.js and is only fetched when the Credits tab is opened (keeps the first load small) --
(function () {
    const esc = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const row = g => {
        const button = g.l ? '<a href="' + esc(g.l) + '" target="_blank" rel="noopener" class="settings-btn" style="white-space:nowrap;flex-shrink:0;">Visit</a>' : '<span class="settings-btn" style="opacity:0.4;cursor:default;white-space:nowrap;flex-shrink:0;">No Link</span>';
        return '<div class="settings-row" style="gap:10px;"><div class="settings-info" style="min-width:0;"><span class="settings-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(g.n) + '</span><span class="settings-desc">' + esc(g.a) + '</span></div>' + button + '</div>';
    };
    let loading = null;
    const load = () => window.LUDUS_CREDITS ? Promise.resolve() : (loading = loading || new Promise((resolve, reject) => {
        const tag = document.getElementById('credits-src'), script = document.createElement('script');
        script.src = tag && tag.src ? tag.src : 'credits-data.js'; script.onload = resolve;
        script.onerror = () => { loading = null; reject(new Error('credits')); };
        document.head.appendChild(script);
    }));
    window.filterCredits = function (query) {
        const list = document.getElementById('creditsList'), count = document.getElementById('creditsCount'); if (!list) return;
        load().then(() => {
            const all = window.LUDUS_CREDITS || [], q = String(query || '').toLowerCase();
            const found = q ? all.filter(g => g.n.toLowerCase().includes(q) || g.a.toLowerCase().includes(q)) : all;
            list.innerHTML = found.map(row).join(''); if (count) count.textContent = found.length + ' of ' + all.length + ' entries';
        }).catch(() => { list.innerHTML = '<div class="settings-row"><div class="settings-info"><span class="settings-desc">The credits could not be loaded. Check your connection and open this tab again.</span></div></div>'; });
    };
})();


// ── Inline scripts extracted from index.html ──────────────────────────────

// === OMNISCIENT DOM SCANNER & MIXER ===
// Relay YouTube Playables game API messages from the iframe
window.addEventListener('message', function(e) {
    const gameFrame = document.getElementById('gameFrame');
    if (!gameFrame || e.source !== gameFrame.contentWindow) return;
    const d = e.data;
    if (!d || typeof d !== 'object') return;

    // Respond to game-ready handshake so ytgame.js initializes
    if (d.type === 'GAME_READY' || d.type === 'ytgame:ready') {
        e.source.postMessage({ type: 'HOST_READY' }, '*');
    }
if (d.type === 'ytgame:get_data') {
        // FIXED: Provide explicit locale data so the game can build its file paths
        e.source.postMessage({ 
            type: 'ytgame:set_data', 
            data: { 
                language: 'en', 
                hl: 'en', 
                gl: 'US' 
            } 
        }, '*');
    }
}, false);
// Setup Settings Mixer Toggle
function toggleSystemMixer() {
    const isChecked = document.getElementById('settingsMixerToggle').checked;
    document.getElementById('mixer-dock').style.display = isChecked ? 'block' : 'none';
    localStorage.setItem('ludus_show_mixer', isChecked);
}

// Game Controls Dropdown Toggle
function toggleGameDropdown() {
    const dropdown = document.getElementById('game-dock-dropdown');
    const chevron = document.getElementById('game-dock-chevron');
    if(dropdown.style.display === 'none') {
        dropdown.style.display = 'flex'; // PREVENTS OVERRIDING FLEXBOX CSS
        chevron.style.transform = 'rotate(180deg)';
    } else {
        dropdown.style.display = 'none';
        chevron.style.transform = 'rotate(0deg)';
    }
}

document.addEventListener('DOMContentLoaded', () => {
    
    // Initialize Mixer Toggle Settings
    const showMixer = localStorage.getItem('ludus_show_mixer') === 'true'; // Default is false
    document.getElementById('settingsMixerToggle').checked = showMixer;
    document.getElementById('mixer-dock').style.display = showMixer ? 'block' : 'none';

   // 1. Touch- and mouse-friendly draggable mixer. Dropping it locks it to
    // the closest viewport corner, just like a compact window.
    const mixer = document.getElementById('mixer-dock');
    const mixerHeader = document.getElementById('mixer-header');
    const MIXER_POSITION_KEY = 'ludus_mixer_position';
    const mixerGap = 18;
    let mixerDrag = null;
    const clampMixer = (left, top) => ({
        left: Math.max(mixerGap, Math.min(left, window.innerWidth - mixer.offsetWidth - mixerGap)),
        top: Math.max(mixerGap, Math.min(top, window.innerHeight - mixer.offsetHeight - mixerGap))
    });
    const placeMixer = (left, top, { persist = true, animate = true } = {}) => {
        const point = clampMixer(left, top);
        mixer.style.transition = animate ? 'left .2s ease, top .2s ease' : 'none';
        mixer.style.left = `${point.left}px`; mixer.style.top = `${point.top}px`;
        mixer.style.right = 'auto'; mixer.style.bottom = 'auto'; mixer.style.transform = 'none';
        if (persist) localStorage.setItem(MIXER_POSITION_KEY, JSON.stringify(point));
    };
    const snapMixer = ({ persist = true } = {}) => {
        const rect = mixer.getBoundingClientRect();
        const left = rect.left + rect.width / 2 < window.innerWidth / 2 ? mixerGap : window.innerWidth - rect.width - mixerGap;
        const top = rect.top + rect.height / 2 < window.innerHeight / 2 ? mixerGap : window.innerHeight - rect.height - mixerGap;
        placeMixer(left, top, { persist, animate: true });
    };
    const restoreMixerPosition = () => {
        try {
            const point = JSON.parse(localStorage.getItem(MIXER_POSITION_KEY));
            if (Number.isFinite(point?.left) && Number.isFinite(point?.top)) placeMixer(point.left, point.top, { persist: false, animate: false });
        } catch (_) { /* use the dock's default corner */ }
    };
    if (mixer && mixerHeader) {
        restoreMixerPosition();
        mixerHeader.addEventListener('pointerdown', event => {
            if (event.target.closest('button')) return;
            const rect = mixer.getBoundingClientRect();
            mixerDrag = { pointerId: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top };
            mixerHeader.setPointerCapture?.(event.pointerId); mixer.classList.add('is-dragging');
            placeMixer(rect.left, rect.top, { persist: false, animate: false });
            event.preventDefault();
        });
        mixerHeader.addEventListener('pointermove', event => {
            if (!mixerDrag || event.pointerId !== mixerDrag.pointerId) return;
            placeMixer(event.clientX - mixerDrag.dx, event.clientY - mixerDrag.dy, { persist: false, animate: false });
        });
        const finishMixerDrag = event => {
            if (!mixerDrag || (event && event.pointerId !== mixerDrag.pointerId)) return;
            mixerHeader.releasePointerCapture?.(mixerDrag.pointerId); mixerDrag = null; mixer.classList.remove('is-dragging'); snapMixer();
        };
        mixerHeader.addEventListener('pointerup', finishMixerDrag); mixerHeader.addEventListener('pointercancel', finishMixerDrag);
        document.getElementById('mixer-snap-corner')?.addEventListener('click', () => snapMixer());
        document.getElementById('mixer-reset-position')?.addEventListener('click', () => { localStorage.removeItem(MIXER_POSITION_KEY); mixer.style.left = ''; mixer.style.top = ''; mixer.style.right = '20px'; mixer.style.bottom = '80px'; mixer.style.transform = ''; });
        window.addEventListener('resize', () => { if (mixer.style.left) placeMixer(parseFloat(mixer.style.left), parseFloat(mixer.style.top), { persist: true, animate: false }); });
    }

    // 1b. Drag and Drop Logic (Game Dock Controls)
    const gameDock = document.getElementById('game-floating-dock');
    const gameDockDrag = document.getElementById('game-dock-header');
    let gIsDragging = false, gInitialX, gInitialY, gXOffset = 0, gYOffset = 0;

    if(gameDockDrag) {
        gameDockDrag.addEventListener('mousedown', (e) => {
            // Check if user clicked a button inside header to skip drag
            if(e.target.closest('button')) return; 
            gInitialX = e.clientX - gXOffset;
            gInitialY = e.clientY - gYOffset;
            gIsDragging = true;
        });
        document.addEventListener('mousemove', (e) => {
            if (gIsDragging) {
                e.preventDefault();
                gXOffset = e.clientX - gInitialX;
                gYOffset = e.clientY - gInitialY;
                gameDock.style.transform = `translate3d(${gXOffset}px, ${gYOffset}px, 0)`;
            }
        });
        document.addEventListener('mouseup', () => {
            gIsDragging = false;
        });
    }

    // --- FULLSCREEN PROXY OVERRIDE ---
    // Ensure the #viewer goes fullscreen (bringing the dock with it) instead of just the iframe
    const gameFrame = document.getElementById('gameFrame');
    const viewer = document.getElementById('viewer');
    
    if (gameFrame && viewer) {
        gameFrame.requestFullscreen = function(options) {
            return viewer.requestFullscreen ? viewer.requestFullscreen(options) : viewer.webkitRequestFullscreen(options);
        };
        gameFrame.webkitRequestFullscreen = function(options) {
            return viewer.webkitRequestFullscreen ? viewer.webkitRequestFullscreen(options) : viewer.requestFullscreen(options);
        };
    }
    
    // --- INJECTED BUTTON TO ICON CONVERTER ---
    const controlsContainer = document.getElementById('viewerControlsContainer');
    if (controlsContainer) {
        const iconObserver = new MutationObserver((mutations) => {
            mutations.forEach((mutation) => {
                mutation.addedNodes.forEach((node) => {
                    // Check if node is button itself or contains buttons
                    if (node.tagName === 'BUTTON' || node.classList?.contains('settings-btn')) {
                        convertToIcon(node);
                    } else if (node.nodeType === 1) {
                        node.querySelectorAll('button, .settings-btn').forEach(convertToIcon);
                    }
                });
            });
        });
        
        iconObserver.observe(controlsContainer, { childList: true, subtree: true });
        
        // Convert any that loaded instantly
        controlsContainer.querySelectorAll('button, .settings-btn').forEach(convertToIcon);
    }

    function convertToIcon(btn) {
        if (btn.dataset.iconized) return;
        const text = btn.innerText.toLowerCase().trim() || btn.title.toLowerCase().trim();
        if(!text) return; // If it's already an icon or empty, skip
        
        btn.dataset.iconized = "true";
        btn.style.padding = '8px';
        btn.style.borderRadius = '8px';
        btn.style.display = 'inline-flex';
        btn.style.alignItems = 'center';
        btn.style.justifyContent = 'center';
        btn.style.width = '36px';
        btn.style.height = '36px';
        btn.style.minWidth = '36px';
        btn.style.flexShrink = '0';
        btn.style.margin = '0';
        btn.style.background = 'rgba(255,255,255,0.05)';
        btn.style.border = '1px solid rgba(255,255,255,0.1)';
        btn.title = btn.innerText || text; // Keep original text as tooltip
        
        // --- FIX FOR OVERLAPPING UI ---
        // Strip absolute positioning inherited from CSS spot classes
        btn.style.position = 'relative';
        btn.style.top = 'auto';
        btn.style.bottom = 'auto';
        btn.style.left = 'auto';
        btn.style.right = 'auto';
        btn.style.transform = 'none';

        let svg = '';
        if (text.includes('home') || text.includes('dashboard') || text.includes('dash')) {
            svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline></svg>`;
            document.getElementById('quickControlsContainer').appendChild(btn);
        } else if (text.includes('full') || text.includes('screen')) {
            svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"></path></svg>`;
            document.getElementById('quickControlsContainer').appendChild(btn); // Put Fullscreen in top bar
        } else if (text.includes('fav') || text.includes('star') || text.includes('favorite')) {
             svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;
             // Leave Favorite inside the Viewer Controls dropdown
        } else if (text.includes('reload') || text.includes('refresh') || text.includes('restart')) {
            svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>`;
        } else if (text.includes('link') || text.includes('copy') || text.includes('share')) {
             svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>`;
        } else if (text.includes('back') || text.includes('exit')) {
             svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>`;
        } else if (text.includes('new tab') || text.includes('newtab') || text.includes('open')) {
             svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>`;
        } else {
             // Fallback default icon
             svg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`;
        }
        btn.innerHTML = svg;
    }

// 2. Event-Driven Audio Stream Detection
window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data) return;
    // Queue / search traffic for the mini music panel isn't a now-playing update; it has its own handler.
    if (data.source === 'music' && (data.kind === 'queue' || data.kind === 'searchResults')) return;

    // Accept both the structured MEDIA_STATE_UPDATE type AND the music app's
    // native broadcast format (source: 'music')
    let target = null;
    if (data.type === 'MEDIA_STATE_UPDATE') {
        target = data.target;
    } else if (data.source === 'music') {
        target = 'music';
    } else if (data.source === 'movie') {
        target = 'movie';
        _movieMixerTarget = 'movie';
        _youtubeMixerWindow = null;
    } else if (data.source === 'youtube') {
        // YouTube is launched in the existing game frame, so it deliberately
        // uses the Movie strip instead of adding a duplicate mixer panel.
        target = 'movie';
        _movieMixerTarget = 'youtube';
        _youtubeMixerWindow = event.source;
    }
    if (!target) return;

    // --- Main Mixer (dock section) ---
    const section  = document.getElementById(target === 'music' ? 'mixer-music-section'  : 'mixer-movie-section');
    const title    = document.getElementById(target === 'music' ? 'mix-music-title'       : 'mix-movie-title');
    const artist   = document.getElementById(target === 'music' ? 'mix-music-artist'      : null);
    const playBtn  = document.getElementById(target === 'music' ? 'mix-music-play'        : 'mix-movie-play');
    const thumb    = document.getElementById(target === 'music' ? 'mix-music-thumb'       : null);
    const pholder  = document.getElementById(target === 'music' ? 'mix-music-placeholder' : null);

    if (section && title) {
        section.style.display = 'flex';
        title.innerText = data.title || 'Unknown Media';
        if (artist && data.artist) artist.innerText = data.artist;
        setMixerPlayIcon(playBtn, Boolean(data.paused));
        if (thumb && data.artwork && !data.artwork.includes('appicon')) {
            thumb.src = data.artwork; thumb.style.display = 'block';
            if (pholder) pholder.style.display = 'none';
        }
    }

    // --- In-Game Mixer (viewer overlay) ---
    const gSection = document.getElementById(target === 'music' ? 'game-mixer-music-section' : 'game-mixer-movie-section');
    const gTitle   = document.getElementById(target === 'music' ? 'game-mix-music-title'      : 'game-mix-movie-title');
    const gArtist  = document.getElementById(target === 'music' ? 'game-mix-music-artist'     : null);
    const gPlayBtn = document.getElementById(target === 'music' ? 'game-mix-music-play'       : 'game-mix-movie-play');
    const gThumb   = document.getElementById(target === 'music' ? 'game-mix-music-thumb'      : null);
    const gPholder = document.getElementById(target === 'music' ? 'game-mix-music-placeholder': null);

    if (gSection && gTitle) {
        gSection.style.display = 'flex';
        gTitle.innerText = data.title || 'Unknown Media';
        if (gArtist && data.artist) gArtist.innerText = data.artist;
        setMixerPlayIcon(gPlayBtn, Boolean(data.paused));
        if (gThumb && data.artwork && !data.artwork.includes('appicon')) {
            gThumb.src = data.artwork; gThumb.style.display = 'block';
            if (gPholder) gPholder.style.display = 'none';
        }
    }

    if (target === 'movie' && Number.isFinite(data.duration) && data.duration > 0) {
        const progress = Math.max(0, Math.min(100, (Number(data.currentTime) / data.duration) * 100));
        ['seek-movie', 'game-seek-movie'].forEach(id => {
            const slider = document.getElementById(id);
            if (slider && !slider.dataset.isDragging) slider.value = progress;
        });
    }
    if (target === 'music' && Number.isFinite(data.duration) && data.duration > 0) {
        syncMixerMusicProgress(Number(data.currentTime), Number(data.duration));
    }
    if (target === 'movie' && Number.isFinite(data.volume)) {
        ['vol-movie', 'game-vol-movie'].forEach(id => {
            const slider = document.getElementById(id);
            if (slider && !slider.matches(':active')) slider.value = data.volume;
        });
    }
});

    function scanAndSyncState(target, frameId, sectionId, titleId, artistId, thumbId, playBtnId, seekId) {
        const frame = document.getElementById(frameId);
        const section = document.getElementById(sectionId);
        if (!frame || !section) return;

        try {
            const innerDoc = frame.contentDocument || (frame.contentWindow && frame.contentWindow.document);
            if (!innerDoc) return;

            const mediaEl = innerDoc.querySelector('audio, video');
            
            if (mediaEl && mediaEl.src && !mediaEl.error) {
                section.style.display = 'flex';

                // Visually toggle play/pause svg
                const playBtn = document.getElementById(playBtnId);
                if (playBtn) {
                    setMixerPlayIcon(playBtn, mediaEl.paused);
                }

                // Sync Metadata
                if (target === 'music') {
                    const titleEl = innerDoc.querySelector('.now-playing-bar .title');
                    const artistEl = innerDoc.querySelector('.now-playing-bar .artist');
                    const imgEl = innerDoc.querySelector('.now-playing-bar .cover');

                    const titleText = titleEl ? titleEl.innerText.trim() : "Unknown Audio";
                    
                    if (titleText !== "Select a song" && titleText !== "") {
                        document.getElementById(titleId).innerText = titleText;
                        if (artistEl && artistId) document.getElementById(artistId).innerText = artistEl.innerText || "Unknown Artist";
                        
                        if (imgEl && imgEl.src && !imgEl.src.includes('appicon.png') && thumbId) {
                            const thumb = document.getElementById(thumbId);
                            thumb.src = imgEl.src;
                            thumb.style.display = 'block';
                            const placeholderId = thumbId.replace('thumb', 'placeholder');
                            if(document.getElementById(placeholderId)) {
                                document.getElementById(placeholderId).style.display = 'none';
                            }
                        }
                    }
                } else if (target === 'movie') {
                    const movieTitle = innerDoc.querySelector('.details-title, #detail-title');
                    document.getElementById(titleId).innerText = movieTitle ? movieTitle.innerText : (innerDoc.title || "Unknown Movie");
                    
                    // Sync Movie Seek Slider
                    const seekSlider = document.getElementById(seekId);
                    if (seekSlider && mediaEl.duration && !seekSlider.dataset.isDragging) {
                        const progress = (mediaEl.currentTime / mediaEl.duration) * 100;
                        seekSlider.value = progress;
                    }
                }
            } else {
                section.style.display = 'none';
            }
        } catch (e) {
            // Fails silently if cross-origin boundary is hit
        }
    }

    // 3. Direct Audio Forcing & Transport Controls
    window.directControlMedia = function(target, action) {
        if (target === 'movie' && isYouTubeMixerActive()) {
            sendMovieMixerCommand(action);
            return;
        }
        const frameId = target === 'music' ? 'musicFrame' : 'moviesFrame';
        const frame = document.getElementById(frameId);
        if (!frame) return;
        if (window.LudusCore?.apps.deliver(target === 'music' ? 'app-music' : 'app-movies', { target, action })) return;

        try {
            const innerDoc = frame.contentDocument || (frame.contentWindow && frame.contentWindow.document);
            if (!innerDoc) return;

            const mediaEl = innerDoc.querySelector('audio, video');

            if (action === 'togglePlay' && mediaEl) {
                mediaEl.paused ? mediaEl.play() : mediaEl.pause();
            } else if (action === 'seekForward' && mediaEl) {
                mediaEl.currentTime = Math.min(mediaEl.duration, mediaEl.currentTime + 10);
            } else if (action === 'seekBack' && mediaEl) {
                mediaEl.currentTime = Math.max(0, mediaEl.currentTime - 10);
            } else if (action === 'playNext' || action === 'playPrev') {
                if (frame.contentWindow) {
                    frame.contentWindow.postMessage({ target, action }, '*');
                }
            }
        } catch (e) {
            if (frame.contentWindow) frame.contentWindow.postMessage({ target, action }, '*');
        }
    };

    // 4. Input Sliders (Volume & Seek) -- Main Mixer
    document.getElementById('vol-music')?.addEventListener('input', function(e) {
        const frame = document.getElementById('musicFrame');
        if (frame && frame.contentDocument) {
            const media = frame.contentDocument.querySelector('audio, video');
            if (media) media.volume = parseFloat(e.target.value);
        }
        if(document.getElementById('game-vol-music')) document.getElementById('game-vol-music').value = e.target.value;
    });

    const bindMusicSeek = (id, mirrorId) => {
        const seek = document.getElementById(id); if (!seek) return;
        seek.addEventListener('pointerdown', () => seek.dataset.isDragging = 'true');
        seek.addEventListener('pointerup', () => setTimeout(() => delete seek.dataset.isDragging, 100));
        seek.addEventListener('input', event => {
            const frame = document.getElementById('musicFrame');
            const media = frame?.contentDocument?.querySelector('audio, video');
            if (media?.duration) media.currentTime = Number(event.target.value) / 100 * media.duration;
            else frame?.contentWindow?.postMessage({ target: 'music', action: 'seekTo', progress: Number(event.target.value) }, '*');
            event.target.style.setProperty('--music-progress', `${event.target.value}%`);
            const mirror = document.getElementById(mirrorId); if (mirror) { mirror.value = event.target.value; mirror.style.setProperty('--music-progress', `${event.target.value}%`); }
            const duration = Number(event.target.dataset.duration || mirror?.dataset.duration || 0);
            if (duration) syncMixerMusicProgress(duration * Number(event.target.value) / 100, duration);
        });
    };
    bindMusicSeek('seek-music', 'game-seek-music');

    document.getElementById('vol-movie')?.addEventListener('input', function(e) {
        if (isYouTubeMixerActive()) {
            sendMovieMixerCommand('setVolume', { volume: parseFloat(e.target.value) });
            if(document.getElementById('game-vol-movie')) document.getElementById('game-vol-movie').value = e.target.value;
            return;
        }
        const frame = document.getElementById('moviesFrame');
        if (frame && frame.contentWindow) {
            frame.contentWindow.postMessage({ target: 'movie', action: 'setVolume', volume: parseFloat(e.target.value) }, '*');
        }
        if(document.getElementById('game-vol-movie')) document.getElementById('game-vol-movie').value = e.target.value;
    });

    // Seek Drag for Movie -- Main Mixer
    const movieSeek = document.getElementById('seek-movie');
    if (movieSeek) {
        movieSeek.addEventListener('mousedown', () => movieSeek.dataset.isDragging = 'true');
        movieSeek.addEventListener('mouseup', () => setTimeout(() => movieSeek.dataset.isDragging = 'false', 100));
        movieSeek.addEventListener('input', function(e) {
            if (isYouTubeMixerActive()) {
                sendMovieMixerCommand('seekTo', { progress: parseFloat(e.target.value) });
                return;
            }
            const frame = document.getElementById('moviesFrame');
            if (frame && frame.contentDocument) {
                const media = frame.contentDocument.querySelector('audio, video');
                if (media && media.duration) {
                    media.currentTime = (parseFloat(e.target.value) / 100) * media.duration;
                }
            }
        });
    }

    // 4b. Input Sliders -- Game Mixer
    document.getElementById('game-vol-music')?.addEventListener('input', function(e) {
        const frame = document.getElementById('musicFrame');
        if (frame && frame.contentDocument) {
            const media = frame.contentDocument.querySelector('audio, video');
            if (media) media.volume = parseFloat(e.target.value);
        }
        if(document.getElementById('vol-music')) document.getElementById('vol-music').value = e.target.value;
    });
    bindMusicSeek('game-seek-music', 'seek-music');

    document.getElementById('game-vol-movie')?.addEventListener('input', function(e) {
        if (isYouTubeMixerActive()) {
            sendMovieMixerCommand('setVolume', { volume: parseFloat(e.target.value) });
            if(document.getElementById('vol-movie')) document.getElementById('vol-movie').value = e.target.value;
            return;
        }
        const frame = document.getElementById('moviesFrame');
        if (frame && frame.contentWindow) {
            frame.contentWindow.postMessage({ target: 'movie', action: 'setVolume', volume: parseFloat(e.target.value) }, '*');
        }
        if(document.getElementById('vol-movie')) document.getElementById('vol-movie').value = e.target.value;
    });

    // Seek Drag for Movie -- Game Mixer
    const gameMovieSeek = document.getElementById('game-seek-movie');
    if (gameMovieSeek) {
        gameMovieSeek.addEventListener('mousedown', () => gameMovieSeek.dataset.isDragging = 'true');
        gameMovieSeek.addEventListener('mouseup', () => setTimeout(() => gameMovieSeek.dataset.isDragging = 'false', 100));
        gameMovieSeek.addEventListener('input', function(e) {
            if (isYouTubeMixerActive()) {
                sendMovieMixerCommand('seekTo', { progress: parseFloat(e.target.value) });
                return;
            }
            const frame = document.getElementById('moviesFrame');
            if (frame && frame.contentDocument) {
                const media = frame.contentDocument.querySelector('audio, video');
                if (media && media.duration) {
                    media.currentTime = (parseFloat(e.target.value) / 100) * media.duration;
                }
            }
        });
    }

    // 5. Game Volume Control (Main Mixer)
    const volGame = document.getElementById('vol-game');
    if (volGame) {
        volGame.addEventListener('input', function(e) {
            const gameFrame = document.getElementById('gameFrame');
            if (!gameFrame) return;

            const newVolume = parseFloat(e.target.value);
            if(document.getElementById('game-vol-game')) document.getElementById('game-vol-game').value = newVolume;

            if (gameFrame.contentWindow) {
                gameFrame.contentWindow.postMessage({ action: 'setGameVolume', volume: newVolume }, '*');
            }
            try {
                const innerDoc = gameFrame.contentDocument || gameFrame.contentWindow.document;
                if (innerDoc) {
                    const mediaElements = innerDoc.querySelectorAll('audio, video');
                    mediaElements.forEach(media => media.volume = newVolume);
                }
            } catch (err) {}
        });
    }

    // 5b. Game Volume Control (Game Mixer)
    const gameVolGame = document.getElementById('game-vol-game');
    if (gameVolGame) {
        gameVolGame.addEventListener('input', function(e) {
            const gameFrame = document.getElementById('gameFrame');
            if (!gameFrame) return;

            const newVolume = parseFloat(e.target.value);
            if(document.getElementById('vol-game')) document.getElementById('vol-game').value = newVolume;

            if (gameFrame.contentWindow) {
                gameFrame.contentWindow.postMessage({ action: 'setGameVolume', volume: newVolume }, '*');
            }
            try {
                const innerDoc = gameFrame.contentDocument || gameFrame.contentWindow.document;
                if (innerDoc) {
                    const mediaElements = innerDoc.querySelectorAll('audio, video');
                    mediaElements.forEach(media => media.volume = newVolume);
                }
            } catch (err) {}
        });
    }
});


// Idle auto-close was removed: apps stay loaded; games are closed by the Home button (see switchSection).
function _idleOnSectionChange(previousAppId, nextAppId) { window.LudusCore?.apps.onSectionChange(previousAppId, nextAppId); }

// ── Tab Disguise Presets ──────────────────────────────────────────────────
// Built-in presets (the tab title the real page shows + that site's favicon) plus presets the person saves
// themselves (localStorage key 'mathmaster_custom_presets'). Cards are drawn the first time the Disguise tab opens.
(function () {
    const CUSTOM_KEY = 'mathmaster_custom_presets';
    const ACTIVE_KEY = 'mathmaster_active_preset';
    const DEFAULT_TITLE = 'Math Master';
    const DEFAULT_ICON = 'Versions/Assets/Pictures/Non-edited/Math-n.webp';
    // Icons are local files: one PNG per site in TAB_ICON_DIR, named by iconSlug() (Google Classroom ->
    // google-classroom.png). Nothing is requested from the sites themselves or from a favicon service, so presets
    // keep working on networks that block them. Fill the folder once with get-tab-icons.js (node get-tab-icons.js),
    // or drop your own PNGs in with those names. A site with no file yet shows a coloured letter tile in the list
    // and on the tab, so a preset still changes the tab title.
    const TAB_ICON_DIR = 'Versions/Assets/Pictures/Tab-Icons/';
    const iconSlug = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    // Stable colour per name, used for the letter tile (card fallback and tab icon fallback).
    const tileColor = text => { let h = 0; for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) % 360; return 'hsl(' + h + ',55%,42%)'; };
    function letterIconDataUrl(label) {
        try {
            const c = document.createElement('canvas'); c.width = c.height = 64;
            const g = c.getContext('2d'); g.fillStyle = tileColor(label); g.beginPath();
            if (g.roundRect) g.roundRect(0, 0, 64, 64, 14); else g.rect(0, 0, 64, 64);
            g.fill(); g.fillStyle = '#fff'; g.font = '700 38px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
            g.fillText((String(label).trim()[0] || '?').toUpperCase(), 32, 35);
            return c.toDataURL('image/png');
        } catch (e) { return ''; }
    }

    // [name, kind, tab title, page the icon was taken from (only get-tab-icons.js reads this last one)]
    const SITES = [
        ['Google Classroom', 'School portal', 'Classroom', 'https://classroom.google.com/'],
        ['Canvas', 'Learning platform', 'Dashboard', 'https://canvas.instructure.com/'],
        ['Schoology', 'Learning platform', 'Home | Schoology', 'https://app.schoology.com/'],
        ['Clever', 'School portal', 'Clever | Portal', 'https://clever.com/'],
        ['PowerSchool', 'School portal', 'Student and Parent Sign In', 'https://www.powerschool.com/'],
        ['Skyward', 'School portal', 'Skyward Family Access', 'https://www.skyward.com/'],
        ['Infinite Campus', 'School portal', 'Campus Student', 'https://www.infinitecampus.com/'],
        ['Naviance', 'School portal', 'Naviance Student', 'https://student.naviance.com/'],
        ['Texas Gateway', 'Learning platform', 'Texas Gateway', 'https://www.texasgateway.org/'],
        ['Seesaw', 'Learning platform', 'Seesaw', 'https://app.seesaw.me/'],
        ['Microsoft Teams', 'Video call', 'Microsoft Teams', 'https://teams.microsoft.com/'],
        ['Zoom', 'Video call', 'Zoom', 'https://zoom.us/'],
        ['Google Meet', 'Video call', 'Google Meet', 'https://meet.google.com/'],
        ['Gmail', 'Email', 'Gmail', 'https://mail.google.com/'],
        ['Outlook', 'Email', 'Outlook', 'https://outlook.office.com/'],
        ['Google Docs', 'Google Workspace', 'Untitled document - Google Docs', 'https://docs.google.com/document/'],
        ['Google Slides', 'Google Workspace', 'Untitled presentation - Google Slides', 'https://docs.google.com/presentation/'],
        ['Google Sheets', 'Google Workspace', 'Untitled spreadsheet - Google Sheets', 'https://docs.google.com/spreadsheets/'],
        ['Google Forms', 'Google Workspace', 'Untitled form - Google Forms', 'https://docs.google.com/forms/'],
        ['Google Drive', 'Google Workspace', 'My Drive - Google Drive', 'https://drive.google.com/'],
        ['Google Calendar', 'Google Workspace', 'Google Calendar', 'https://calendar.google.com/'],
        ['Google Translate', 'Google Workspace', 'Google Translate', 'https://translate.google.com/'],
        ['Google Keep', 'Google Workspace', 'Google Keep', 'https://keep.google.com/'],
        ['Google Maps', 'Google Workspace', 'Google Maps', 'https://www.google.com/maps'],
        ['Google Account', 'Google Workspace', 'Google Account', 'https://myaccount.google.com/'],
        ['Google', 'Search', 'Google', 'https://www.google.com/'],
        ['Khan Academy', 'Study tool', 'Khan Academy | Free Online Courses, Lessons & Practice', 'https://www.khanacademy.org/'],
        ['IXL', 'Study tool', 'IXL | Math, Language Arts, Science, Social Studies, and Spanish', 'https://www.ixl.com/'],
        ['Quizlet', 'Study tool', 'Quizlet', 'https://quizlet.com/'],
        ['Kahoot!', 'Study tool', 'Kahoot!', 'https://kahoot.com/'],
        ['Desmos', 'Study tool', 'Desmos | Graphing Calculator', 'https://www.desmos.com/calculator'],
        ['Edpuzzle', 'Study tool', 'Edpuzzle', 'https://edpuzzle.com/'],
        ['Newsela', 'Study tool', 'Newsela', 'https://newsela.com/'],
        ['DeltaMath', 'Study tool', 'DeltaMath', 'https://www.deltamath.com/'],
        ['Wolfram Alpha', 'Study tool', 'Wolfram|Alpha: Computational Intelligence', 'https://www.wolframalpha.com/'],
        ['Savvas Realize', 'Study tool', 'Savvas Realize', 'https://www.savvasrealize.com/'],
        ['McGraw Hill', 'Study tool', 'McGraw Hill', 'https://www.mheducation.com/'],
        ['Nearpod', 'Study tool', 'Nearpod', 'https://nearpod.com/'],
        ['Turnitin', 'Study tool', 'Turnitin', 'https://www.turnitin.com/'],
        ['Grammarly', 'Study tool', 'Grammarly', 'https://www.grammarly.com/'],
        ['CommonLit', 'Study tool', 'CommonLit | Free Reading Passages and Literacy Resources', 'https://www.commonlit.org/'],
        ['Padlet', 'Study tool', 'Padlet', 'https://padlet.com/'],
        ['Canva', 'Study tool', 'Canva', 'https://www.canva.com/'],
        ['Typing.com', 'Study tool', 'Typing.com', 'https://www.typing.com/'],
        ['Pearson', 'Study tool', 'Pearson', 'https://www.pearson.com/'],
        ['Blackboard', 'Learning platform', 'Blackboard Learn', 'https://www.blackboard.com/'],
        ['Google Scholar', 'Reference', 'Google Scholar', 'https://scholar.google.com/'],
        ['Wikipedia', 'Reference', 'Wikipedia, the free encyclopedia', 'https://www.wikipedia.org/'],
        ['Britannica', 'Reference', 'Encyclopedia Britannica | Britannica', 'https://www.britannica.com/'],
        ['Merriam-Webster', 'Reference', "Merriam-Webster: America's Most-Trusted Online Dictionary", 'https://www.merriam-webster.com/']
    ];
    const BUILTIN = [
        { id: 'default', label: 'Math Master (default)', sub: 'Original look', title: DEFAULT_TITLE, icons: [DEFAULT_ICON] },
        { id: 'hac', label: 'Home Access Center', sub: 'School portal', title: 'Home Access Center', icons: ['Versions/Assets/Pictures/Non-edited/hac.ico'] }
    ].concat(SITES.map((s, i) => ({ id: 'b' + i, label: s[0], sub: s[1], title: s[2], icons: [TAB_ICON_DIR + iconSlug(s[0]) + '.png'] })));

    const $ = id => document.getElementById(id);
    const store = {
        load() {
            try {
                const v = JSON.parse(localStorage.getItem(CUSTOM_KEY) || '[]');
                return Array.isArray(v) ? v.filter(p => p && p.id && p.label && p.title && typeof p.icon === 'string') : [];
            } catch (e) { return []; }
        },
        save(list) { try { localStorage.setItem(CUSTOM_KEY, JSON.stringify(list)); return true; } catch (e) { return false; } }
    };
    let rendered = false;

    // Shrink any picture to a 64px PNG so saved presets stay tiny in localStorage.
    function downscale(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
                try {
                    const size = 64, canvas = document.createElement('canvas'); canvas.width = canvas.height = size;
                    const w = img.naturalWidth || size, h = img.naturalHeight || size, scale = Math.min(size / w, size / h);
                    const dw = w * scale, dh = h * scale;
                    canvas.getContext('2d').drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
                    resolve(canvas.toDataURL('image/png'));
                } catch (e) { reject(e); }
            };
            img.onerror = () => reject(new Error('image'));
            img.src = src;
        });
    }
    function probe(url) {
        return new Promise(resolve => {
            const img = new Image(), timer = setTimeout(() => resolve(''), 4000);
            img.onload = () => { clearTimeout(timer); resolve(url); };
            img.onerror = () => { clearTimeout(timer); resolve(''); };
            img.referrerPolicy = 'no-referrer'; img.src = url;
        });
    }
    // Try to turn a remote icon into a small data: URL so the tab icon keeps working if that site is blocked later.
    // Needs the server to allow CORS; if it does not, the plain URL is kept.
    function toDataUrl(url) {
        return new Promise(resolve => {
            if (/^data:/.test(url)) { resolve(url); return; }
            const img = new Image(), timer = setTimeout(() => resolve(url), 4000);
            img.crossOrigin = 'anonymous'; img.referrerPolicy = 'no-referrer';
            img.onload = () => {
                clearTimeout(timer);
                try {
                    const c = document.createElement('canvas'); c.width = c.height = 64;
                    const w = img.naturalWidth || 64, h = img.naturalHeight || 64, s = Math.min(64 / w, 64 / h);
                    c.getContext('2d').drawImage(img, (64 - w * s) / 2, (64 - h * s) / 2, w * s, h * s);
                    resolve(c.toDataURL('image/png'));
                } catch (e) { resolve(url); }
            };
            img.onerror = () => { clearTimeout(timer); resolve(url); };
            img.src = url;
        });
    }
    async function apply(title, icons, label, id) {
        icons = [].concat(icons);
        let icon = '';
        for (const url of icons) { const ok = await probe(url); if (ok) { icon = ok; break; } }
        if (icon) icon = await toDataUrl(icon);
        // Nothing loaded (blocked network): use a generated letter icon rather than a broken tab icon.
        if (!icon) icon = letterIconDataUrl(label || title) || icons[0];
        // Canvas mode overrides the tab, so turn it off or the preset would look like it did nothing.
        if (typeof isCanvasMode !== 'undefined' && isCanvasMode) {
            isCanvasMode = false;
            try { localStorage.setItem('mathmaster_canvas_mode', 'false'); } catch (e) {}
            const toggle = $('settingsCanvasToggle'); if (toggle) toggle.checked = false;
        }
        customTitle = title; customFavicon = icon;
        try {
            localStorage.setItem('mathmaster_title', title); localStorage.setItem('mathmaster_favicon', icon);
            localStorage.setItem(ACTIVE_KEY, JSON.stringify({ id: id || '', title: title, icon: icon }));
        } catch (e) {}
        applyTabIdentity();
        const titleBox = $('settingsTabTitle'); if (titleBox) titleBox.value = title !== DEFAULT_TITLE ? title : '';
        updateActive();
    }

    // The card icon is created empty and its pictures are only requested by hydrateIcons() once the Disguise tab is
    // open. (Native lazy loading inside a hidden, zoomed settings page often never fires, which left blank boxes.)
    // Each source gets 5 seconds; a source that errors or hangs moves on to the next, and a coloured letter tile is
    // the last resort, so a card is never left blank.
    function iconEl(p) {
        const wrap = document.createElement('span'); wrap.className = 'preset-icon-slot';
        wrap.dataset.label = p.label; wrap.dataset.sources = JSON.stringify(p.icons); wrap.dataset.state = 'idle';
        wrap.append(letterTile(p.label));
        return wrap;
    }
    function letterTile(label) {
        const d = document.createElement('div'); d.className = 'preset-icon preset-icon-letter';
        d.textContent = (String(label).trim()[0] || '?').toUpperCase(); d.style.background = tileColor(label); d.style.color = '#fff';
        return d;
    }
    function hydrateSlot(slot) {
        if (slot.dataset.state !== 'idle') return;
        slot.dataset.state = 'loading';
        let sources = []; try { sources = JSON.parse(slot.dataset.sources) || []; } catch (e) {}
        let i = 0;
        const next = () => {
            if (i >= sources.length) { slot.dataset.state = 'failed'; return; } // the letter tile stays
            const url = sources[i++], img = new Image();
            const timer = setTimeout(() => { img.onload = img.onerror = null; next(); }, 5000);
            img.className = 'preset-icon'; img.alt = ''; img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
            img.onload = () => {
                clearTimeout(timer);
                if (!img.naturalWidth) { next(); return; }
                slot.replaceChildren(img); slot.dataset.state = 'done';
            };
            img.onerror = () => { clearTimeout(timer); next(); };
            img.src = url;
        };
        next();
    }
    function hydrateIcons() {
        const slots = Array.from(document.querySelectorAll('#disguisePresetGrid .preset-icon-slot[data-state="idle"]'));
        // A few at a time, so ~50 favicon requests do not all start at once.
        let index = 0;
        const pump = () => { for (let n = 0; n < 6 && index < slots.length; n++) hydrateSlot(slots[index++]); if (index < slots.length) setTimeout(pump, 150); };
        pump();
    }
    function actionButton(symbol, label, onClick) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'preset-act';
        b.textContent = symbol; b.title = label; b.setAttribute('aria-label', label);
        b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
        return b;
    }
    function card(p, custom) {
        const c = document.createElement('div');
        c.className = 'preset-card'; c.tabIndex = 0; c.setAttribute('role', 'button');
        c.dataset.id = p.id; c.dataset.title = p.title; c.dataset.icons = p.icons.join('\n'); c.dataset.search = (p.label + ' ' + p.sub + ' ' + p.title).toLowerCase();
        const text = document.createElement('div'); text.className = 'preset-text';
        const label = document.createElement('div'); label.className = 'preset-label'; label.textContent = p.label;
        const sub = document.createElement('div'); sub.className = 'preset-sublabel'; sub.textContent = p.sub;
        text.append(label, sub); c.append(iconEl(p), text);
        if (custom) {
            c.append(actionButton('×', 'Delete preset', () => removeCustom(p)));
        }
        const check = document.createElement('div'); check.className = 'preset-check';
        check.innerHTML = '<svg fill="none" height="10" stroke="white" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" viewBox="0 0 12 12" width="10"><polyline points="2 6 5 9 10 3"></polyline></svg>';
        c.append(check);
        c.addEventListener('click', () => apply(p.title, p.icons, p.label, p.id));
        c.addEventListener('keydown', e => { if (e.target === c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); apply(p.title, p.icons, p.label, p.id); } });
        return c;
    }
    function sectionTitle(text) { const h = document.createElement('div'); h.className = 'preset-section-title'; h.textContent = text; return h; }

    function render() {
        const grid = $('disguisePresetGrid'); if (!grid) return;
        const custom = store.load();
        grid.replaceChildren();
        if (custom.length) {
            grid.append(sectionTitle('Your presets'));
            custom.forEach(p => grid.append(card({ id: p.id, label: p.label, title: p.title, icons: [p.icon], sub: p.title }, true)));
        }
        grid.append(sectionTitle('Built-in presets'));
        BUILTIN.forEach(p => grid.append(card(p, false)));
        rendered = true;
        filterPresets($('presetSearchInput') ? $('presetSearchInput').value : '');
        updateActive();
        if ($('tab-disguise')?.classList.contains('active')) hydrateIcons(); // re-draw after save/delete while the tab is open
    }
    function updateActive() {
        let active = null;
        try { active = JSON.parse(localStorage.getItem(ACTIVE_KEY) || 'null'); } catch (e) {}
        // Active only while the tab still shows exactly what that preset set; changing the title or icon by hand clears it.
        const on = !!active && active.title === customTitle && active.icon === customFavicon;
        document.querySelectorAll('#disguisePresetGrid .preset-card').forEach(c => {
            c.classList.toggle('active-preset', on && c.dataset.id === active.id);
        });
    }
    function filterPresets(query) {
        const grid = $('disguisePresetGrid'); if (!grid) return;
        const q = String(query || '').trim().toLowerCase();
        let header = null, shown = 0, total = 0;
        const closeSection = () => { if (header) header.classList.toggle('preset-hidden', shown === 0); };
        Array.from(grid.children).forEach(el => {
            if (el.classList.contains('preset-section-title')) { closeSection(); header = el; shown = 0; return; }
            if (el.classList.contains('preset-empty')) return;
            const match = !q || (el.dataset.search || '').includes(q);
            el.classList.toggle('preset-hidden', !match);
            if (match) { shown++; total++; }
        });
        closeSection();
        let empty = grid.querySelector('.preset-empty');
        if (!total && q) {
            if (!empty) { empty = document.createElement('div'); empty.className = 'preset-empty'; empty.textContent = 'No presets match that search.'; grid.append(empty); }
        } else if (empty) empty.remove();
    }

    // ── Save your own / delete ──
    function removeCustom(p) {
        if (!confirm('Delete the preset "' + p.label + '"?')) return;
        store.save(store.load().filter(x => x.id !== p.id));
        render();
    }
    // Saves whatever tab title and icon are active right now (set with Tab Title / Tab Icon above, or a preset).
    async function saveCurrent() {
        const btn = $('presetSaveBtn');
        const suggested = customTitle !== DEFAULT_TITLE ? customTitle : '';
        const answer = prompt('Name this preset:', suggested);
        if (answer === null) return;
        const name = answer.trim().slice(0, 40);
        if (!name) { alert('Give the preset a name first.'); return; }
        let icon = customFavicon || DEFAULT_ICON;
        if (/^data:/.test(icon) && icon.length > 30000) { try { icon = await downscale(icon); } catch (e) {} }
        const list = store.load();
        const existing = list.find(p => p.label.toLowerCase() === name.toLowerCase());
        let savedId;
        if (existing) { existing.label = name; existing.title = customTitle; existing.icon = icon; savedId = existing.id; }
        else { savedId = 'c' + Date.now().toString(36); list.push({ id: savedId, label: name, title: customTitle, icon: icon }); }
        if (!store.save(list)) { alert("Couldn't save the preset: this browser's storage is full. Try a smaller icon or delete a preset."); return; }
        try { localStorage.setItem(ACTIVE_KEY, JSON.stringify({ id: savedId, title: customTitle, icon: customFavicon })); } catch (e) {}
        render();
        if (btn) { const t = btn.textContent; btn.textContent = 'Saved ✓'; setTimeout(() => { btn.textContent = t; }, 1500); }
    }
    function wire() {
        const save = $('presetSaveBtn'); if (save) save.addEventListener('click', saveCurrent);
        const titleBox = $('settingsTabTitle'); if (titleBox) titleBox.addEventListener('input', updateActive);
        render(); // draw the list at load so it is never empty; icon pictures are only requested when the tab is opened (hydrateIcons)
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();

    window.applyDisguisePreset = apply;
    window.filterPresets = filterPresets;
    window.renderTabPresets = () => { if (rendered) updateActive(); else render(); hydrateIcons(); };
})();


// === MINI MUSIC QUEUE + SEARCH (inside the mixer) ===
// Two small, collapsed-by-default tabs under the music transport in the System Mixer and the in-game
// mixer: "Up next" (the queue) and "Search" (find a track, play it or add it next). The Music app in the
// iframe owns the real queue; this only mirrors it and sends commands back over postMessage.
(function () {
    const state = { upcoming: [], busy: false, searchId: 0, lastQuery: '', results: [], error: '', searching: false };
    const panels = []; // one per mixer that hosts the music strip

    function musicWindow() { return document.getElementById('musicFrame')?.contentWindow || null; }
    function sendToMusic(message) {
        if (window.LudusCore?.apps.deliver('app-music', { target: 'music', ...message })) return; // wakes Music if it was unloaded
        const win = musicWindow(); if (win) win.postMessage({ target: 'music', ...message }, '*');
    }
    function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text != null) node.textContent = text; return node; }
    function safeThumb(url) { return /^https:\/\//i.test(String(url || '')) ? String(url) : ''; }

    function thumb(url) {
        const box = el('span', 'mm-thumb');
        const src = safeThumb(url);
        if (src) { const img = el('img'); img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.src = src; img.onerror = () => img.remove(); box.appendChild(img); }
        else box.textContent = '♫';
        return box;
    }
    function rowButton(label, title, onClick, extra) {
        const button = el('button', 'mm-mini' + (extra ? ' ' + extra : ''), label);
        button.type = 'button'; button.title = title; button.setAttribute('aria-label', title);
        button.addEventListener('click', event => { event.stopPropagation(); onClick(button); });
        return button;
    }

    function build(host) {
        const root = el('div', 'mm-root');
        const tabs = el('div', 'mm-tabs');
        const queueTab = el('button', 'mm-tab'); queueTab.type = 'button'; queueTab.setAttribute('aria-expanded', 'false');
        queueTab.append('Up next ', el('span', 'mm-count', '0'));
        const searchTab = el('button', 'mm-tab', 'Search'); searchTab.type = 'button'; searchTab.setAttribute('aria-expanded', 'false');
        tabs.append(queueTab, searchTab);

        const queuePanel = el('div', 'mm-panel'); queuePanel.hidden = true;
        const queueList = el('div', 'mm-list');
        queuePanel.appendChild(queueList);

        const searchPanel = el('div', 'mm-panel'); searchPanel.hidden = true;
        const form = el('form', 'mm-search');
        const input = el('input'); input.type = 'search'; input.placeholder = 'Search songs to play or add'; input.autocomplete = 'off'; input.maxLength = 120; input.setAttribute('aria-label', 'Search music');
        form.appendChild(input);
        const resultList = el('div', 'mm-list');
        searchPanel.append(form, resultList);

        root.append(tabs, queuePanel, searchPanel);
        host.appendChild(root);

        const panel = { root, queueTab, searchTab, queuePanel, searchPanel, queueList, resultList, input, open: null };
        function setOpen(which) {
            panel.open = panel.open === which ? null : which;
            queuePanel.hidden = panel.open !== 'queue'; searchPanel.hidden = panel.open !== 'search';
            queueTab.classList.toggle('active', panel.open === 'queue'); searchTab.classList.toggle('active', panel.open === 'search');
            queueTab.setAttribute('aria-expanded', String(panel.open === 'queue')); searchTab.setAttribute('aria-expanded', String(panel.open === 'search'));
            if (panel.open === 'queue') sendToMusic({ action: 'requestQueue' });
            if (panel.open === 'search') setTimeout(() => input.focus(), 0);
        }
        queueTab.addEventListener('click', () => setOpen('queue'));
        searchTab.addEventListener('click', () => setOpen('search'));

        // The music iframe and the game iframe both listen for keys; keep typing in the box from triggering hotkeys.
        ['keydown', 'keyup', 'keypress'].forEach(type => input.addEventListener(type, event => { event.stopPropagation(); }));
        let timer = 0;
        const run = () => { clearTimeout(timer); runSearch(input.value.trim()); };
        input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 450); });
        form.addEventListener('submit', event => { event.preventDefault(); run(); });

        panels.push(panel); renderQueue(panel); renderResults(panel);
        return panel;
    }

    function renderQueue(panel) {
        const list = panel.queueList; list.replaceChildren();
        panel.queueTab.querySelector('.mm-count').textContent = String(state.upcoming.length);
        if (!state.upcoming.length) { list.appendChild(el('div', 'mm-empty', state.busy ? 'Finding songs…' : 'Nothing queued. Search to add a song.')); return; }
        state.upcoming.slice(0, 25).forEach(item => {
            const row = el('div', 'mm-row'); row.tabIndex = 0; row.title = 'Play now';
            const text = el('span', 'mm-text'); text.append(el('b', '', item.title), el('small', '', item.artist));
            row.append(thumb(item.thumbnail), text, rowButton('×', 'Remove from queue', () => sendToMusic({ action: 'queueRemove', index: item.index })));
            const jump = () => sendToMusic({ action: 'queueJump', index: item.index });
            row.addEventListener('click', jump); row.addEventListener('keydown', event => { if (event.key === 'Enter') jump(); });
            list.appendChild(row);
        });
        if (state.busy) list.appendChild(el('div', 'mm-empty', 'Finding more songs…'));
    }

    function renderResults(panel) {
        const list = panel.resultList; list.replaceChildren();
        if (state.searching) { list.appendChild(el('div', 'mm-empty', 'Searching…')); return; }
        if (state.error) { list.appendChild(el('div', 'mm-empty', state.error)); return; }
        if (!state.lastQuery) { list.appendChild(el('div', 'mm-empty', 'Type a song or artist.')); return; }
        if (!state.results.length) { list.appendChild(el('div', 'mm-empty', 'No songs found.')); return; }
        state.results.forEach(song => {
            const row = el('div', 'mm-row'); row.tabIndex = 0; row.title = 'Play now';
            const text = el('span', 'mm-text'); text.append(el('b', '', song.title), el('small', '', song.artist));
            const add = rowButton('＋', 'Play next', button => { sendToMusic({ action: 'queueTrack', song }); button.textContent = '✓'; button.classList.add('done'); setTimeout(() => { button.textContent = '＋'; button.classList.remove('done'); }, 1400); });
            row.append(thumb(song.thumbnail), text, add);
            const play = () => sendToMusic({ action: 'playTrack', song });
            row.addEventListener('click', play); row.addEventListener('keydown', event => { if (event.key === 'Enter') play(); });
            list.appendChild(row);
        });
    }

    function runSearch(query) {
        if (query === state.lastQuery && !state.error) return;
        state.lastQuery = query; state.error = ''; state.results = [];
        if (!query) { state.searching = false; panels.forEach(renderResults); return; }
        state.searching = true; state.searchId += 1; panels.forEach(renderResults);
        sendToMusic({ action: 'search', query, id: state.searchId });
    }

    function onMusicMessage(event) {
        const data = event.data;
        if (!data || data.source !== 'music' || (data.kind !== 'queue' && data.kind !== 'searchResults')) return false;
        // Only trust the music iframe itself.
        if (event.source !== musicWindow()) return true;
        if (data.kind === 'queue') {
            state.upcoming = (Array.isArray(data.upcoming) ? data.upcoming : []).map(item => ({ index: Number(item.index), videoId: String(item.videoId || ''), title: String(item.title || 'Unknown title'), artist: String(item.artist || ''), thumbnail: String(item.thumbnail || '') })).filter(item => Number.isInteger(item.index));
            state.busy = Boolean(data.busy); panels.forEach(renderQueue);
        } else if (data.id === state.searchId) {
            state.searching = false; state.error = data.error ? String(data.error) : '';
            state.results = (Array.isArray(data.results) ? data.results : []).filter(song => /^[\w-]{11}$/.test(String(song.videoId || ''))).map(song => ({ videoId: String(song.videoId), title: String(song.title || 'Unknown title'), artist: String(song.artist || ''), album: String(song.album || ''), thumbnail: safeThumb(song.thumbnail), duration: Number(song.duration) || 0 }));
            panels.forEach(renderResults);
        }
        return true;
    }
    window.addEventListener('message', onMusicMessage);

    function mount() {
        ['mixer-music-section', 'game-mixer-music-section'].forEach(id => {
            const section = document.getElementById(id); if (!section || section.querySelector('.mm-root')) return;
            const host = el('div', 'mm-host' + (id.startsWith('game-') ? ' mm-compact' : ''));
            const rule = section.querySelector(':scope > hr');
            rule ? section.insertBefore(host, rule) : section.appendChild(host);
            build(host);
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();