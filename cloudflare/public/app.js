// -----------------------------------------------------------------------
// Map Setup
// -----------------------------------------------------------------------
const map = L.map('map', {
    center: [-25.405088, -49.232002],  // Bacacheri
    zoom: 10,
    zoomControl: false,
    attributionControl: false,
});

const attribution = L.control.attribution({
    prefix: '<a href="https://leafletjs.com/" target="_blank" rel="noopener">Leaflet</a>'
}).addTo(map);
attribution.addAttribution('<a target="_blank" rel="noopener" href="https://www.adsbdb.com/">adsbdb</a>');

L.control.zoom({ position: 'bottomright' }).addTo(map);

// Dark tile layer (CartoDB Dark Matter)
L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=cb1_28w3_1_91e338b49cc6497d9db8b8f6', {
    attribution: '&copy; <a target="_blank" rel="noopener" href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a target="_blank" rel="noopener" href="https://carto.com/">CARTO</a>',
    subdomains: 'abcd',
    maxZoom: 19,
}).addTo(map);

const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
function prefersReducedMotion() {
    return reducedMotionQuery.matches;
}

// -----------------------------------------------------------------------
// Aircraft SVG icons (airplane vs helicopter)
// -----------------------------------------------------------------------
const HELICOPTER_TYPES = new Set([
    'R22', 'R44', 'R66',
    'B06', 'B06T', 'B206', 'B212', 'B222', 'B230', 'B407', 'B412', 'B429', 'B430', 'B47G', 'B47J', 'B505', 'B525',
    'AS32', 'AS3B', 'AS50', 'AS55', 'AS65',
    'EC20', 'EC25', 'EC30', 'EC35', 'EC45', 'EC55', 'EC75',
    'H125', 'H130', 'H135', 'H145', 'H160', 'H175', 'H215', 'H225',
    'A109', 'A119', 'A139', 'A149', 'A169', 'A189',
    'S55', 'S58', 'S61', 'S64', 'S70', 'S76', 'S92',
    'H47', 'H53', 'H60', 'UH1', 'UH12', 'H269', 'H300', 'H369', 'H500',
    'MD52', 'MD60', 'EXPL', 'EN28', 'EN48', 'G2CA', 'BK17', 'B105',
    'ALO2', 'ALO3', 'LAMA', 'PUMA', 'GAZL', 'LYNX', 'CHIN',
    'MI2', 'MI8', 'MI17', 'MI24', 'MI26', 'KA26', 'KA27', 'KA32', 'KA52',
    'KMAX', 'UHEL', 'GYRO',
]);
const HELICOPTER_DESC_RE = /\b(helicopter|rotorcraft|helibras)\b/i;

function isHelicopter(ac) {
    const typeCode = (ac?.type || '').trim().toUpperCase();
    if (typeCode && HELICOPTER_TYPES.has(typeCode)) return true;
    const desc = ac?.description || '';
    return Boolean(desc && HELICOPTER_DESC_RE.test(desc));
}

function createAircraftIcon(ac) {
    const rotation = ac?.heading || 0;
    const heli = isHelicopter(ac);

    const svg = heli
        ? `<svg class="aircraft-svg" aria-hidden="true" style="transform: rotate(${rotation}deg);" xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 0 24 24" width="24px"><g stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round"><line x1="5" y1="3" x2="19" y2="17"/><line x1="19" y1="3" x2="5" y2="17"/></g><g fill="#38bdf8"><ellipse cx="12" cy="10" rx="2.4" ry="4.4"/><rect x="11.3" y="13.8" width="1.4" height="7.4" rx="0.7"/><rect x="9.4" y="19.6" width="5.2" height="1.4" rx="0.7"/></g></svg>`
        : `<svg class="aircraft-svg" aria-hidden="true" style="transform: rotate(${rotation}deg);" xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="#f8d65b"><path d="M280-80v-100l120-84v-144L80-280v-120l320-224v-176q0-33 23.5-56.5T480-880q33 0 56.5 23.5T560-800v176l320 224v120L560-408v144l120 84v100l-200-60-200 60Z"/></svg>`;

    return L.divIcon({
        html: `<span class="aircraft-ring" aria-hidden="true"></span>${svg}`,
        className: 'aircraft-icon',
        iconSize: [28, 28],
        iconAnchor: [14, 14],
        popupAnchor: [0, -16],
    });
}

function updateMarkerAppearance(marker, ac) {
    const heli = isHelicopter(ac);
    const rotation = ac?.heading || 0;

    if (marker._heli !== heli) {
        marker.setIcon(createAircraftIcon(ac));
        marker._heli = heli;
        marker._heading = rotation;
        if (selectedIcao === ac.icao) {
            setSelectedMarkerVisual(ac.icao, true);
        }
        return;
    }

    if (marker._heading !== rotation) {
        const svg = marker.getElement()?.querySelector('.aircraft-svg');
        if (svg) {
            svg.style.transform = `rotate(${rotation}deg)`;
        }
        marker._heading = rotation;
    }
}

// -----------------------------------------------------------------------
// Route lookup (ANAC SIROS -> adsbdb fallback) & Popup content builder
// -----------------------------------------------------------------------
const routeCache = new Map();     // CALLSIGN -> normalized route | null
const routeInFlight = new Map();  // CALLSIGN -> Promise
const airportsByIcao = new Map(); // ICAO -> airport object from /airports.json
const routeTimeFormatter = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
});

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[ch]));
}

function formatSirosAirport(icao) {
    const code = (icao || '').trim().toUpperCase();
    const ap = code ? airportsByIcao.get(code) : null;
    return {
        code: ap?.iata_code || ap?.iata || code || '—',
        label: ap?.city || ap?.name || '',
    };
}

function formatLocalHm(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? '' : routeTimeFormatter.format(new Date(ms));
}

function buildRouteHtml(callsignRaw) {
    const key = (callsignRaw || '').trim().toUpperCase();
    if (!key) return '';

    if (routeInFlight.has(key) && !routeCache.has(key)) {
        return '<div class="popup-route-loading">Loading route…</div>';
    }

    const route = routeCache.get(key);
    if (!route) return '';

    if (route.source === 'anac-siros') {
        const orig = formatSirosAirport(route.origin_icao);
        const dest = formatSirosAirport(route.dest_icao);
        const labelsRow = (orig.label || dest.label)
            ? `<div class="popup-route-cities"><span>${escapeHtml(orig.label)}</span><span>${escapeHtml(dest.label)}</span></div>`
            : '';
        const depHm = formatLocalHm(route.dep_utc);
        const arrHm = formatLocalHm(route.arr_utc);
        const timeRow = (depHm && arrHm)
            ? `<div class="popup-route-time">Scheduled ${escapeHtml(depHm)} → ${escapeHtml(arrHm)}</div>`
            : '';

        return `
        <div class="popup-route">
            <div class="popup-route-header">
                <span class="popup-route-tag popup-route-tag--anac">Scheduled · ANAC</span>
                <span class="popup-route-airline">${escapeHtml(route.airline_icao || '')}</span>
            </div>
            <div class="popup-route-codes">
                <span>${escapeHtml(orig.code)}</span>
                <span class="popup-route-arrow" aria-hidden="true">→</span>
                <span>${escapeHtml(dest.code)}</span>
            </div>
            ${labelsRow}
            ${timeRow}
        </div>`;
    }

    if (!route.origin && !route.destination) return '';

    const orig = route.origin || {};
    const dest = route.destination || {};
    const origCode = orig.iata_code || orig.icao_code || '—';
    const destCode = dest.iata_code || dest.icao_code || '—';
    const origCity = orig.municipality || orig.name || '';
    const destCity = dest.municipality || dest.name || '';
    const airlineName = route.airline?.name
        ? `<span class="popup-route-airline">${escapeHtml(route.airline.name)}</span>`
        : '';
    const citiesRow = (origCity || destCity)
        ? `<div class="popup-route-cities"><span>${escapeHtml(origCity)}</span><span>${escapeHtml(destCity)}</span></div>`
        : '';

    return `
        <div class="popup-route">
            <div class="popup-route-header">
                <span class="popup-route-tag">Probable route</span>
                ${airlineName}
            </div>
            <div class="popup-route-codes">
                <span>${escapeHtml(origCode)}</span>
                <span class="popup-route-arrow" aria-hidden="true">→</span>
                <span>${escapeHtml(destCode)}</span>
            </div>
            ${citiesRow}
        </div>`;
}

async function fetchRoute(ac) {
    const key = (ac?.callsign || '').trim().toUpperCase();
    if (!key || routeCache.has(key)) return;

    let promise = routeInFlight.get(key);
    if (!promise) {
        promise = (async () => {
            try {
                // 1. Try ANAC SIROS schedule via Worker
                try {
                    const sirosResp = await fetch(
                        `/api/adsb/route?callsign=${encodeURIComponent(key)}`,
                        { signal: AbortSignal.timeout(8000) }
                    );
                    if (sirosResp.ok) {
                        const sirosData = await sirosResp.json();
                        if (sirosData?.found && sirosData.route) {
                            routeCache.set(key, sirosData.route);
                            return;
                        }
                    }
                } catch (sirosErr) {
                    console.warn('SIROS route lookup failed, falling back to adsbdb:', sirosErr);
                }

                // 2. Fallback to adsbdb
                const resp = await fetch(
                    `https://api.adsbdb.com/v0/callsign/${encodeURIComponent(key)}`,
                    { signal: AbortSignal.timeout(5000) }
                );
                if (resp.status === 404) {
                    routeCache.set(key, null);
                    return;
                }
                if (!resp.ok) return;
                const data = await resp.json();
                const flightroute = data?.response?.flightroute;
                routeCache.set(key, flightroute ? { source: 'adsbdb', ...flightroute } : null);
            } catch (err) {
                console.error('Route fetch error:', err);
            } finally {
                routeInFlight.delete(key);
            }
        })();
        routeInFlight.set(key, promise);
    }

    // Refresh immediately if the popup is open to show "Loading route…"
    const marker = markers[ac.icao];
    if (marker?.isPopupOpen()) {
        marker.setPopupContent(buildPopup(marker._ac || ac));
    }

    await promise;

    const updatedMarker = markers[ac.icao];
    if (updatedMarker?.isPopupOpen()) {
        updatedMarker.setPopupContent(buildPopup(updatedMarker._ac || ac));
    }
}

function buildPopup(ac) {
    const callsign = escapeHtml(ac.callsign || '—');
    const altitude = ac.altitude != null ? ac.altitude.toLocaleString() + ' ft (' + Math.round(ac.altitude * 0.3048).toLocaleString() + ' m)' : '—';
    const speed = ac.speed != null ? Math.round(ac.speed) + ' kts (' + Math.round(ac.speed * 1.852) + ' km/h)' : '—';
    const heading = ac.heading != null ? Math.round(ac.heading) + '°' : '—';
    const vrate = ac.vrate != null ? (ac.vrate > 0 ? '+' : '') + ac.vrate + ' ft/min' : '—';
    const squawk = escapeHtml(ac.squawk || '—');

    const regLine = ac.registration ? `<div class="popup-registration">${escapeHtml(ac.registration)}</div>` : '';
    const typeLine = (ac.type || ac.description)
        ? `<div class="popup-aircraft-type">${escapeHtml([ac.type, ac.description].filter(Boolean).join(' · '))}</div>`
        : '';
    const routeBlock = buildRouteHtml(ac.callsign);

    const kindBadge = isHelicopter(ac)
        ? '<span class="popup-kind-badge">Helicopter</span>'
        : '';

    return `
        <div class="popup-content">
            <div class="popup-title-row">
                <div class="popup-callsign">${callsign}</div>
                ${kindBadge}
            </div>
            ${regLine}
            ${typeLine}
            ${routeBlock}
            <div class="popup-row">
                <span class="popup-label">Altitude</span>
                <span class="popup-value">${altitude}</span>
            </div>
            <div class="popup-row">
                <span class="popup-label">Speed</span>
                <span class="popup-value">${speed}</span>
            </div>
            <div class="popup-row">
                <span class="popup-label">Heading</span>
                <span class="popup-value">${heading}</span>
            </div>
            <div class="popup-row">
                <span class="popup-label">Vert. Rate</span>
                <span class="popup-value">${vrate}</span>
            </div>
            <div class="popup-row">
                <span class="popup-label">Squawk</span>
                <span class="popup-value">${squawk}</span>
            </div>
            <div class="popup-icao">ICAO ${escapeHtml(ac.icao)}</div>
        </div>`;
}

// -----------------------------------------------------------------------
// Switch polyfill fallback (progressive enhancement for non-Safari)
// -----------------------------------------------------------------------
if (!('switch' in HTMLInputElement.prototype)) {
    import('https://cdn.jsdelivr.net/npm/input-switch-polyfill@1.12.0/input-switch-polyfill.js').catch(() => { });
}

// -----------------------------------------------------------------------
// Display Settings & Persistence
// -----------------------------------------------------------------------
const SETTINGS_STORAGE_KEY = 'igapo-display-settings';
const DEFAULT_SETTINGS = {
    alwaysShowCallsigns: false,
    showAirports: true,
    showHistory: true,
    showRadar: false,
    autoRefresh: true,
};

function loadSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
        if (!raw) return { ...DEFAULT_SETTINGS };
        const parsed = JSON.parse(raw);
        return {
            alwaysShowCallsigns: typeof parsed.alwaysShowCallsigns === 'boolean' ? parsed.alwaysShowCallsigns : DEFAULT_SETTINGS.alwaysShowCallsigns,
            showAirports: typeof parsed.showAirports === 'boolean' ? parsed.showAirports : DEFAULT_SETTINGS.showAirports,
            showHistory: typeof parsed.showHistory === 'boolean' ? parsed.showHistory : DEFAULT_SETTINGS.showHistory,
            showRadar: typeof parsed.showRadar === 'boolean' ? parsed.showRadar : DEFAULT_SETTINGS.showRadar,
            autoRefresh: typeof parsed.autoRefresh === 'boolean' ? parsed.autoRefresh : DEFAULT_SETTINGS.autoRefresh,
        };
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
}

function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch {
        // Ignore storage errors (e.g. private mode quota)
    }
}

const settings = loadSettings();

// -----------------------------------------------------------------------
// Settings Sidebar Drawer
// -----------------------------------------------------------------------
const drawer = document.getElementById('settingsDrawer');
const openBtn = document.getElementById('drawer-open');
const closeBtn = document.getElementById('drawer-close');
const scroller = drawer.querySelector('.Drawer-scroller');
const sheet = drawer.querySelector('.Drawer-sheet');

async function openDrawer() {
    if (drawer.open) return;
    drawer.showModal();

    if (!CSS.supports('scroll-initial-target', 'nearest')) {
        scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'instant' });
        await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r))
        );
    }

    scroller.scrollTo({ left: 0, behavior: 'auto' });
}

function closeDrawer() {
    if (!drawer.open) return;
    scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'auto' });
}

function onDrawerOpened() {
    openBtn.setAttribute('aria-expanded', 'true');
}

function onDrawerClosed() {
    if (drawer.open) drawer.close();
    openBtn.setAttribute('aria-expanded', 'false');
}

const visibleThreshold = 1 / Math.max(window.innerWidth, 1);
const drawerObserver = new IntersectionObserver(
    (entries) => {
        const entry = entries.at(-1);
        if (entry.intersectionRatio < visibleThreshold) onDrawerClosed();
        if (entry.intersectionRatio === 1) onDrawerOpened();
    },
    { root: drawer, threshold: [visibleThreshold, 1] }
);
drawerObserver.observe(sheet);

if (!CSS.supports('animation-timeline: scroll()')) {
    scroller.addEventListener('scroll', () => {
        if (!sheet.offsetWidth) return;
        const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / sheet.offsetWidth));
        drawer.style.setProperty('--drawer-backdrop', ratio);
    });
}

openBtn.addEventListener('click', openDrawer);
closeBtn.addEventListener('click', closeDrawer);
drawer.addEventListener('click', (event) => {
    if (!sheet.contains(event.target)) closeDrawer();
});
drawer.addEventListener('cancel', (event) => {
    if (event.cancelable) {
        event.preventDefault();
        closeDrawer();
    }
});

// -----------------------------------------------------------------------
// Discrete display transition helper (for toggleable aircraft panel)
// -----------------------------------------------------------------------
let supportsDisplayTransition;
function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
        return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDisplayTransition = getComputedStyle(probe).display === 'block';
    probe.remove();
    return supportsDisplayTransition;
}

async function hidePanelElement(el) {
    if (canTransitionDisplay()) {
        el.hidden = true;
    } else {
        el.setAttribute('data-closing', '');
    }

    const animations = el.getAnimations ? el.getAnimations() : [];
    if (animations.length > 0) {
        await Promise.race([
            Promise.allSettled(animations.map((a) => a.finished)),
            new Promise((r) => setTimeout(r, 1000)),
        ]);
    }

    if (el.hasAttribute('data-closing')) {
        el.removeAttribute('data-closing');
        el.hidden = true;
    }
}

function showPanelElement(el) {
    el.removeAttribute('data-closing');
    el.hidden = false;
}

// -----------------------------------------------------------------------
// Live Aircraft Search / List Panel
// -----------------------------------------------------------------------
const aircraftPanel = document.getElementById('aircraftPanel');
const aircraftPanelBtn = document.getElementById('aircraftPanelBtn');
const aircraftPanelClose = document.getElementById('aircraftPanelClose');
const aircraftSearch = document.getElementById('aircraftSearch');
const aircraftListEl = document.getElementById('aircraftList');
const aircraftPanelMeta = document.getElementById('aircraftPanelMeta');

let latestAircraft = [];

function isAircraftPanelOpen() {
    return !aircraftPanel.hidden && !aircraftPanel.hasAttribute('data-closing');
}

function openAircraftPanel() {
    if (isAircraftPanelOpen()) return;
    showPanelElement(aircraftPanel);
    aircraftPanelBtn.setAttribute('aria-expanded', 'true');
    renderAircraftList();
    if (!window.matchMedia('(pointer: coarse)').matches) {
        aircraftSearch.focus();
    }
}

function closeAircraftPanel({ restoreFocus = false } = {}) {
    if (!isAircraftPanelOpen()) return;
    aircraftPanelBtn.setAttribute('aria-expanded', 'false');
    hidePanelElement(aircraftPanel);
    if (restoreFocus) {
        aircraftPanelBtn.focus();
    }
}

aircraftPanelBtn.addEventListener('click', () => {
    if (isAircraftPanelOpen()) {
        closeAircraftPanel();
    } else {
        openAircraftPanel();
    }
});

aircraftPanelClose.addEventListener('click', () => {
    closeAircraftPanel({ restoreFocus: true });
});

aircraftSearch.addEventListener('input', () => {
    renderAircraftList();
});

aircraftListEl.addEventListener('click', (event) => {
    const btn = event.target.closest('.aircraft-list-item');
    if (!btn) return;
    const icao = btn.dataset.icao;
    if (!icao) return;

    selectAircraft(icao, { pan: true });

    if (window.matchMedia('(max-width: 600px)').matches) {
        closeAircraftPanel();
    }
});

function matchesAircraftQuery(ac, query) {
    if (!query) return true;
    const fields = [ac.callsign, ac.registration, ac.type, ac.description, ac.icao];
    return fields.some((f) => f && String(f).toLowerCase().includes(query));
}

function renderAircraftList() {
    if (!isAircraftPanelOpen()) return;

    const query = aircraftSearch.value.trim().toLowerCase();
    const filtered = latestAircraft.filter((ac) => matchesAircraftQuery(ac, query));

    aircraftPanelMeta.textContent = query
        ? `${filtered.length} of ${latestAircraft.length}`
        : `${latestAircraft.length} active`;

    if (filtered.length === 0) {
        const message = latestAircraft.length === 0
            ? 'No active aircraft right now.'
            : 'No matching aircraft.';
        aircraftListEl.innerHTML = `<li class="aircraft-list-empty">${escapeHtml(message)}</li>`;
        return;
    }

    const html = filtered.map((ac) => {
        const isSelected = selectedIcao === ac.icao;
        const heli = isHelicopter(ac);
        const primary = escapeHtml((ac.callsign || ac.icao || '—').trim());
        const altText = ac.altitude != null ? `${ac.altitude.toLocaleString()} ft` : '—';
        const spdText = ac.speed != null ? `${Math.round(ac.speed)} kts` : '—';
        const subParts = [ac.registration, ac.type].filter(Boolean);
        if (ac.callsign && subParts.length === 0 && ac.icao) {
            subParts.push(ac.icao);
        }
        const subText = escapeHtml(subParts.join(' · ') || '—');

        return `
            <li>
                <button type="button"
                        class="aircraft-list-item${isSelected ? ' is-selected' : ''}"
                        data-icao="${escapeHtml(ac.icao)}"
                        ${isSelected ? 'aria-current="true"' : ''}>
                    <span class="aircraft-list-top">
                        <span class="aircraft-list-callsign">
                            <span class="aircraft-list-dot${heli ? ' aircraft-list-dot--heli' : ''}" aria-hidden="true"></span>
                            ${primary}
                        </span>
                        <span class="aircraft-list-alt">${escapeHtml(altText)}</span>
                    </span>
                    <span class="aircraft-list-bottom">
                        <span class="aircraft-list-sub">${subText}</span>
                        <span class="aircraft-list-spd">${escapeHtml(spdText)}</span>
                    </span>
                </button>
            </li>`;
    }).join('');

    aircraftListEl.innerHTML = html;
}

// -----------------------------------------------------------------------
// State: track markers by ICAO
// -----------------------------------------------------------------------
const markers = {};  // icao -> L.marker

function getTooltipText(ac) {
    if (settings.alwaysShowCallsigns) {
        return ac.callsign || ac.icao || '—';
    }
    return ac.callsign || '—';
}

function syncAircraftTooltip(marker, ac) {
    const label = getTooltipText(ac);
    const permanent = settings.alwaysShowCallsigns;

    if (marker._tooltipPermanent !== permanent) {
        if (marker.getTooltip()) {
            marker.unbindTooltip();
        }
        marker.bindTooltip(label, {
            permanent,
            direction: 'top',
            offset: [0, -20],
            className: 'aircraft-tooltip',
        });
        marker._tooltipPermanent = permanent;
        marker._tooltipLabel = label;
        if (permanent && !marker.isTooltipOpen()) {
            marker.openTooltip();
        }
    } else if (marker._tooltipLabel !== label) {
        marker.setTooltipContent(label);
        marker._tooltipLabel = label;
    }
}

// -----------------------------------------------------------------------
// Selection & Flight Path History (merged polylines by color band)
// -----------------------------------------------------------------------
let currentPathLayers = [];
let lastPathLayer = null;
let lastPathColor = null;
let selectedIcao = null;

function setSelectedMarkerVisual(icao, isSelected) {
    const marker = markers[icao];
    if (!marker) return;
    const el = marker.getElement();
    if (el) {
        el.classList.toggle('is-selected', isSelected);
    }
    marker.setZIndexOffset(isSelected ? 1000 : 0);
}

function clearFlightPath() {
    currentPathLayers.forEach((l) => map.removeLayer(l));
    currentPathLayers = [];
    lastPathLayer = null;
    lastPathColor = null;
}

function clearSelection({ closePopup = true } = {}) {
    const prevIcao = selectedIcao;
    selectedIcao = null;
    clearFlightPath();

    if (prevIcao) {
        setSelectedMarkerVisual(prevIcao, false);
        const marker = markers[prevIcao];
        if (closePopup && marker?.isPopupOpen()) {
            marker.closePopup();
        }
        const el = marker?.getElement();
        if (el) {
            if (document.activeElement === el) el.blur();
            queueMicrotask(() => {
                if (document.activeElement === el) el.blur();
            });
        }
    }

    renderAircraftList();
}

function selectAircraft(icao, { pan = false } = {}) {
    const marker = markers[icao];
    if (!marker) return;
    const currentAc = marker._ac;
    if (!currentAc) return;

    if (selectedIcao && selectedIcao !== icao) {
        setSelectedMarkerVisual(selectedIcao, false);
        clearFlightPath();
    }

    selectedIcao = icao;
    setSelectedMarkerVisual(icao, true);

    if (pan) {
        map.setView([currentAc.lat, currentAc.lon], Math.max(map.getZoom(), 11), {
            animate: !prefersReducedMotion(),
        });
        marker.setPopupContent(buildPopup(currentAc));
        marker.openPopup();
    }

    fetchHistory(icao);
    fetchRoute(currentAc);
    renderAircraftList();
}

map.on('click', () => clearSelection());

// Keyboard shortcut: Esc to deselect aircraft & clear trail
document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (drawer.open) return;
    if (document.activeElement === aircraftSearch && aircraftSearch.value !== '') return;
    if (selectedIcao) {
        clearSelection();
    }
});

function getAltitudeColor(altitude) {
    const alt = altitude || 0;
    if (alt < 2000) return '#f1f5f9';       // White (Ground/Very Low)
    if (alt < 10000) return '#22c55e';      // Green (Low)
    if (alt < 25000) return '#3b82f6';      // Blue (Mid)
    if (alt < 40000) return '#8b5cf6';      // Violet (High)
    return '#ef4444';                       // Red (Very High > 40k)
}

function addPathPolyline(coords, color) {
    const polyline = L.polyline(coords, {
        color,
        weight: 3,
        opacity: 0.8,
        interactive: false,
    }).addTo(map);
    currentPathLayers.push(polyline);
    lastPathLayer = polyline;
    lastPathColor = color;
}

function drawHistoryMerged(points) {
    if (points.length < 2) return;

    let runColor = getAltitudeColor(points[0].altitude);
    let runCoords = [
        [points[0].lat, points[0].lon],
        [points[1].lat, points[1].lon],
    ];

    for (let i = 1; i < points.length - 1; i++) {
        const segColor = getAltitudeColor(points[i].altitude);
        const nextLatLng = [points[i + 1].lat, points[i + 1].lon];

        if (segColor === runColor) {
            runCoords.push(nextLatLng);
        } else {
            addPathPolyline(runCoords, runColor);
            runColor = segColor;
            runCoords = [[points[i].lat, points[i].lon], nextLatLng];
        }
    }

    addPathPolyline(runCoords, runColor);
}

async function fetchHistory(icao) {
    clearFlightPath();
    if (!settings.showHistory) return;

    try {
        const resp = await fetch(`/api/adsb/history?icao=${encodeURIComponent(icao)}&minutes=1440&gap_minutes=15`);
        if (!resp.ok) return;
        const data = await resp.json();

        if (selectedIcao !== icao || !settings.showHistory) return;
        if (!data.history || data.history.length < 2) return;

        clearFlightPath();
        drawHistoryMerged(data.history);
    } catch (err) {
        console.error('History fetch error:', err);
    }
}

function appendPath(ac) {
    if (!settings.showHistory) return;
    if (selectedIcao !== ac.icao) return;
    if (!markers[ac.icao]) return;

    const lastPos = markers[ac.icao]._lastPos;
    if (!lastPos) return;
    if (lastPos.lat === ac.lat && lastPos.lon === ac.lon) return;

    const color = getAltitudeColor(lastPos.altitude);
    if (lastPathLayer && lastPathColor === color) {
        lastPathLayer.addLatLng([ac.lat, ac.lon]);
    } else {
        addPathPolyline([[lastPos.lat, lastPos.lon], [ac.lat, ac.lon]], color);
    }
}

// -----------------------------------------------------------------------
// Fetch and render aircraft
// -----------------------------------------------------------------------
const REFRESH_INTERVAL = 5000; // ms
let refreshTimerId = null;

async function fetchAircraft() {
    try {
        const resp = await fetch('/api/adsb/latest?seconds=60');
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        updateMap(data.aircraft || []);
        updateStatus(true, data.count || 0);
    } catch (err) {
        console.error('Fetch error:', err);
        updateStatus(false, 0);
    }
}

function updateMap(aircraft) {
    const seen = new Set();
    const validAircraft = [];

    for (const ac of aircraft) {
        if (ac.lat == null || ac.lon == null) continue;

        seen.add(ac.icao);
        validAircraft.push(ac);

        if (markers[ac.icao]) {
            const marker = markers[ac.icao];
            marker._ac = ac;
            marker.setLatLng([ac.lat, ac.lon]);
            updateMarkerAppearance(marker, ac);

            if (marker.isPopupOpen()) {
                marker.setPopupContent(buildPopup(ac));
            }
            syncAircraftTooltip(marker, ac);

            // Append point to history trail if selected (before updating _lastPos)
            appendPath(ac);
            marker._lastPos = { lat: ac.lat, lon: ac.lon, altitude: ac.altitude };
        } else {
            const icon = createAircraftIcon(ac);
            const marker = L.marker([ac.lat, ac.lon], { icon })
                .bindPopup(buildPopup(ac), { maxWidth: 280 })
                .on('click', () => {
                    selectAircraft(ac.icao);
                })
                .on('popupopen', () => {
                    marker.setPopupContent(buildPopup(marker._ac || ac));
                })
                .on('popupclose', () => {
                    if (selectedIcao === ac.icao) {
                        clearSelection({ closePopup: false });
                    }
                })
                .addTo(map);

            marker._ac = ac;
            marker._heli = isHelicopter(ac);
            marker._heading = ac?.heading || 0;
            syncAircraftTooltip(marker, ac);

            marker._lastPos = { lat: ac.lat, lon: ac.lon, altitude: ac.altitude };
            markers[ac.icao] = marker;
        }
    }

    // Remove aircraft that are no longer in the data
    for (const icao of Object.keys(markers)) {
        if (!seen.has(icao)) {
            map.removeLayer(markers[icao]);
            delete markers[icao];

            if (selectedIcao === icao) {
                selectedIcao = null;
                clearFlightPath();
            }
        }
    }

    latestAircraft = validAircraft;
    renderAircraftList();
}

function updateStatus(online, count) {
    const dot = document.getElementById('statusDot');
    const text = document.getElementById('statusText');
    const countEl = document.getElementById('aircraftCount');

    if (online) {
        dot.classList.remove('offline');
        text.textContent = settings.autoRefresh ? 'Live' : 'Paused';
        countEl.textContent = count;
    } else {
        dot.classList.add('offline');
        text.textContent = 'Offline';
    }
}

// -----------------------------------------------------------------------
// Airports
// -----------------------------------------------------------------------
const airportsLayer = L.layerGroup();

async function fetchAirports() {
    try {
        const [brResp, intlResp] = await Promise.all([
            fetch('/airports.json'),
            fetch('/intl-airports.json').catch(() => null),
        ]);

        if (intlResp && intlResp.ok) {
            const intl = await intlResp.json();
            for (const [icao, info] of Object.entries(intl)) {
                if (!airportsByIcao.has(icao)) {
                    airportsByIcao.set(icao.toUpperCase(), info);
                }
            }
        }

        if (!brResp.ok) throw new Error('Failed to load airports');
        const airports = await brResp.json();

        for (const ap of airports) {
            if (ap.gps_code) {
                airportsByIcao.set(ap.gps_code.toUpperCase(), ap);
            }
            if (!ap.lat || !ap.lon) continue;

            L.circleMarker([ap.lat, ap.lon], {
                radius: 5,
                color: '#475569',
                fillColor: '#94a3b8',
                fillOpacity: 0.6,
                weight: 1,
            })
                .bindTooltip(`
                    <div style="text-align: center;">
                        <div style="font-weight: 700; color: #e2e8f0; font-size: 13px;">${escapeHtml(ap.iata_code || '')}</div>
                        <div style="font-size: 11px; color: #cbd5e1;">${escapeHtml(ap.name || '')}</div>
                        <div style="font-size: 10px; color: #64748b; margin-top: 2px;">${escapeHtml(ap.gps_code || '')}</div>
                    </div>
                `, {
                    direction: 'top',
                    className: 'airport-tooltip',
                    opacity: 1,
                })
                .addTo(airportsLayer);
        }

        if (settings.showAirports) {
            airportsLayer.addTo(map);
        }
    } catch (err) {
        console.error('Airport fetch error:', err);
    }
}

// -----------------------------------------------------------------------
// Weather Radar Overlay (SIMEPAR SGRDBIN1)
// -----------------------------------------------------------------------
const RADAR_BIN_URL = '/SIMEPAR_CZH_20261202_1530.bin';
const radarPane = map.createPane('radarPane');
radarPane.style.zIndex = '350';
radarPane.style.pointerEvents = 'none';

let radarOverlay = null;
let radarPromise = null;

async function loadRadarOverlay() {
    if (radarOverlay) return radarOverlay;
    if (radarPromise) return radarPromise;

    radarPromise = (async () => {
        if (typeof DecompressionStream === 'undefined') {
            throw new Error('DecompressionStream is not supported in this browser');
        }

        const resp = await fetch(RADAR_BIN_URL);
        if (!resp.ok) throw new Error(`Radar fetch failed: HTTP ${resp.status}`);
        const buffer = await resp.arrayBuffer();

        const magic = new TextDecoder().decode(new Uint8Array(buffer, 0, 8));
        if (magic !== 'SGRDBIN1') throw new Error(`Unexpected radar format: ${magic}`);

        const view = new DataView(buffer);
        const width = view.getUint16(8, true);
        const height = view.getUint16(10, true);
        const lonMin = view.getFloat64(12, true);
        const latMin = view.getFloat64(20, true);
        const lonMax = view.getFloat64(28, true);
        const latMax = view.getFloat64(36, true);

        const decompressedStream = new Blob([buffer.slice(100)])
            .stream()
            .pipeThrough(new DecompressionStream('deflate'));
        const raw = new Uint8Array(await new Response(decompressedStream).arrayBuffer());

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        const imgData = ctx.createImageData(width, height);
        const out = imgData.data;

        // Remap linear latitude (EPSG:4326) rows to Leaflet's Web Mercator (EPSG:3857)
        const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
        const mMin = mercY(latMin);
        const mMax = mercY(latMax);

        for (let dstY = 0; dstY < height; dstY++) {
            const m = mMax - (dstY / (height - 1)) * (mMax - mMin);
            const lat = (2 * Math.atan(Math.exp(m)) - Math.PI / 2) * (180 / Math.PI);
            const srcY = Math.min(
                height - 1,
                Math.max(0, Math.round(((latMax - lat) / (latMax - latMin)) * (height - 1)))
            );

            for (let x = 0; x < width; x++) {
                const srcIdx = (srcY * width + x) * 5;
                const dstIdx = (dstY * width + x) * 4;
                // 5-byte pixel layout: [metric/hue(0..179), R, G, B, mask]
                const r = raw[srcIdx + 1];
                const g = raw[srcIdx + 2];
                const b = raw[srcIdx + 3];

                out[dstIdx] = r;
                out[dstIdx + 1] = g;
                out[dstIdx + 2] = b;
                out[dstIdx + 3] = (r || g || b) ? 255 : 0;
            }
        }

        ctx.putImageData(imgData, 0, 0);

        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const objectUrl = URL.createObjectURL(blob);

        radarOverlay = L.imageOverlay(objectUrl, [[latMin, lonMin], [latMax, lonMax]], {
            opacity: 0.75,
            interactive: false,
            pane: 'radarPane',
            attribution: '<a target="_blank" rel="noopener" href="https://www.simepar.br/">SIMEPAR</a>',
        });
        return radarOverlay;
    })();

    try {
        return await radarPromise;
    } finally {
        radarPromise = null;
    }
}

async function syncRadarLayer() {
    if (!settings.showRadar) {
        if (radarOverlay && map.hasLayer(radarOverlay)) {
            map.removeLayer(radarOverlay);
        }
        return;
    }

    try {
        const overlay = await loadRadarOverlay();
        if (settings.showRadar && !map.hasLayer(overlay)) {
            overlay.addTo(map);
        }
    } catch (err) {
        console.error('Radar layer error:', err);
    }
}

// -----------------------------------------------------------------------
// Settings Controls Wiring
// -----------------------------------------------------------------------
const toggleCallsigns = document.getElementById('toggleCallsigns');
const toggleAirports = document.getElementById('toggleAirports');
const toggleHistory = document.getElementById('toggleHistory');
const toggleRadar = document.getElementById('toggleRadar');
const toggleAutoRefresh = document.getElementById('toggleAutoRefresh');
const infoPanel = document.getElementById('infoPanel');

function syncAutoRefresh() {
    if (refreshTimerId !== null) {
        clearInterval(refreshTimerId);
        refreshTimerId = null;
    }
    if (settings.autoRefresh && document.visibilityState === 'visible') {
        refreshTimerId = setInterval(fetchAircraft, REFRESH_INTERVAL);
    }
    if (settings.autoRefresh) {
        infoPanel.innerHTML = 'Auto-refreshes every <kbd>5s</kbd> · Click an aircraft · <kbd>Esc</kbd> to clear';
    } else {
        infoPanel.innerHTML = 'Auto-refresh paused · Click an aircraft · <kbd>Esc</kbd> to clear';
    }
}

toggleCallsigns.checked = settings.alwaysShowCallsigns;
toggleAirports.checked = settings.showAirports;
toggleHistory.checked = settings.showHistory;
toggleRadar.checked = settings.showRadar;
toggleAutoRefresh.checked = settings.autoRefresh;

toggleCallsigns.addEventListener('change', () => {
    settings.alwaysShowCallsigns = toggleCallsigns.checked;
    saveSettings();
    for (const marker of Object.values(markers)) {
        if (marker._ac) {
            syncAircraftTooltip(marker, marker._ac);
        }
    }
});

toggleAirports.addEventListener('change', () => {
    settings.showAirports = toggleAirports.checked;
    saveSettings();
    if (settings.showAirports) {
        airportsLayer.addTo(map);
    } else {
        map.removeLayer(airportsLayer);
    }
});

toggleHistory.addEventListener('change', () => {
    settings.showHistory = toggleHistory.checked;
    saveSettings();
    if (!settings.showHistory) {
        clearFlightPath();
    } else if (selectedIcao) {
        fetchHistory(selectedIcao);
    }
});

toggleRadar.addEventListener('change', () => {
    settings.showRadar = toggleRadar.checked;
    saveSettings();
    syncRadarLayer();
});

toggleAutoRefresh.addEventListener('change', () => {
    settings.autoRefresh = toggleAutoRefresh.checked;
    saveSettings();
    syncAutoRefresh();
    const statusText = document.getElementById('statusText');
    if (statusText.textContent !== 'Offline' && statusText.textContent !== 'Connecting…') {
        statusText.textContent = settings.autoRefresh ? 'Live' : 'Paused';
    }
    if (settings.autoRefresh) {
        fetchAircraft();
    }
});

// -----------------------------------------------------------------------
// Fullscreen Toggle
// -----------------------------------------------------------------------
const fullscreenBtn = document.getElementById('fullscreenBtn');
const fullscreenEnterIcon = document.getElementById('fullscreenEnterIcon');
const fullscreenExitIcon = document.getElementById('fullscreenExitIcon');
const fullscreenSupported = Boolean(
    document.fullscreenEnabled || document.webkitFullscreenEnabled
);

function isFullscreenActive() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

function syncFullscreenUi() {
    const active = isFullscreenActive();
    fullscreenBtn.setAttribute('aria-pressed', String(active));
    fullscreenBtn.setAttribute('aria-label', active ? 'Exit full screen' : 'Enter full screen');
    fullscreenEnterIcon.hidden = active;
    fullscreenExitIcon.hidden = !active;
}

if (!fullscreenSupported) {
    fullscreenBtn.hidden = true;
} else {
    fullscreenBtn.addEventListener('click', async () => {
        try {
            if (isFullscreenActive()) {
                if (document.exitFullscreen) {
                    await document.exitFullscreen();
                } else if (document.webkitExitFullscreen) {
                    document.webkitExitFullscreen();
                }
            } else {
                const root = document.documentElement;
                if (root.requestFullscreen) {
                    await root.requestFullscreen();
                } else if (root.webkitRequestFullscreen) {
                    root.webkitRequestFullscreen();
                }
            }
        } catch (err) {
            console.error('Fullscreen toggle error:', err);
        }
    });

    const onFullscreenChange = () => {
        syncFullscreenUi();
        setTimeout(() => map.invalidateSize(), 100);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    syncFullscreenUi();
}

// -----------------------------------------------------------------------
// Live Clock (pauses when tab is hidden)
// -----------------------------------------------------------------------
const clockDisplay = document.getElementById('clockDisplay');
const clockFormatter = new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
});

let clockTimerId = null;

function stopClock() {
    if (clockTimerId !== null) {
        clearTimeout(clockTimerId);
        clockTimerId = null;
    }
}

function updateClock() {
    if (document.visibilityState !== 'visible') {
        stopClock();
        return;
    }
    const now = new Date();
    clockDisplay.textContent = clockFormatter.format(now);
    clockDisplay.dateTime = now.toISOString();
    clockTimerId = setTimeout(updateClock, 1000 - now.getMilliseconds() + 10);
}

function syncClock() {
    stopClock();
    if (document.visibilityState === 'visible') {
        updateClock();
    }
}

document.addEventListener('visibilitychange', () => {
    syncClock();
    syncAutoRefresh();
    if (document.visibilityState === 'visible' && settings.autoRefresh) {
        fetchAircraft();
    }
});

// -----------------------------------------------------------------------
// Start
// -----------------------------------------------------------------------
syncClock();
syncAutoRefresh();
syncRadarLayer();
fetchAirports();
fetchAircraft();
