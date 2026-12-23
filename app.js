// ==========================================
// PWA / SERVICE WORKER
// ==========================================
let deferredPrompt = null;

if ('serviceWorker' in navigator) {
    window.addEventListener('load', async () => {
        try {
            const regs = await navigator.serviceWorker.getRegistrations();
            for (const reg of regs) {
                await reg.update();
            }
            navigator.serviceWorker.register('./sw.js?v=13').catch(() => {});
        } catch (e) {}
    });
}

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    document.getElementById('installBanner').style.display = 'flex';
});

async function installPWA() {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
        document.getElementById('installBanner').style.display = 'none';
    }
    deferredPrompt = null;
}

// ==========================================
// CONFIGURACIÓN Y ESTADO
// ==========================================
const DEFAULT_CONFIG = {
    startUnits: 25,
    unitValue: 90,
    metersPerUnit: 100,
    waitSecondsPerUnit: 60,
    minBilledUnits: 50,
    uberKmRate: 2000,
    minRating: 4.20,
    maxRating: 4.90,
    minTrips: 100,
    maxPickupKm: 1.6
};

let config = loadConfig();

const MAX_ACCURACY_METERS = 35;
const MIN_STEP_METERS = 4;
const SPEED_STOP_THRESHOLD = 1.2;
const STILL_CONFIRM_SECONDS = 3;

const SURCHARGE_UNITS = {
    nocturno: 24,
    aeropuerto: 50,
    puerta: 9
};

let running = false;
let paused = false;
let activeMode = 'meter';
let gpsConnected = false;
let watchId = null;
let timerInterval = null;
let wakeLock = null;

let units = config.startUnits;
let totalDistanceMeters = 0;
let distanceAccumulator = 0;
let waitSeconds = 0;

let lastPosition = null;
let lastMoveTime = Date.now();
let currentSpeedKmh = 0;

let activeSurcharges = {
    nocturno: false,
    aeropuerto: false,
    puerta: false
};

function loadConfig() {
    try {
        const saved = localStorage.getItem('taximetro_gps_config_v7');
        if (saved) return { ...DEFAULT_CONFIG, ...JSON.parse(saved) };
    } catch (e) {}
    return { ...DEFAULT_CONFIG };
}

function persistConfig() {
    try {
        localStorage.setItem('taximetro_gps_config_v7', JSON.stringify(config));
    } catch (e) {}
}

function selectStartUnits(val) {
    document.getElementById('cfgStartUnits').value = val;
    updatePillHighlight(val);
}

function updatePillHighlight(val) {
    [25, 26, 28].forEach(num => {
        const el = document.getElementById('pill' + num);
        if (el) el.classList.toggle('selected', Number(val) === num);
    });
}

function populateConfigForm() {
    document.getElementById('cfgStartUnits').value = config.startUnits;
    document.getElementById('cfgUnitValue').value = config.unitValue;
    document.getElementById('cfgMetersPerUnit').value = config.metersPerUnit;
    document.getElementById('cfgWaitSeconds').value = config.waitSecondsPerUnit;
    document.getElementById('cfgMinUnits').value = config.minBilledUnits;
    document.getElementById('cfgUberKmRate').value = config.uberKmRate;
    document.getElementById('cfgMinRating').value = config.minRating;
    document.getElementById('cfgMaxRating').value = config.maxRating;
    document.getElementById('cfgMinTrips').value = config.minTrips;
    document.getElementById('cfgMaxPickupKm').value = config.maxPickupKm;
    updatePillHighlight(config.startUnits);
}

function saveUberRate() {
    if (running) return;
    const rate = Math.max(100, parseFloat(document.getElementById('uberKmRateInput').value) || 2000);
    config.uberKmRate = rate;
    persistConfig();
    updateUI();
    runQuickValidator();
}

function saveConfig() {
    const sUnits = Math.max(1, parseInt(document.getElementById('cfgStartUnits').value) || 25);
    const uVal = Math.max(1, parseFloat(document.getElementById('cfgUnitValue').value) || 90);
    const mUnit = Math.max(10, parseInt(document.getElementById('cfgMetersPerUnit').value) || 100);
    const wSec = Math.max(5, parseInt(document.getElementById('cfgWaitSeconds').value) || 60);
    const minU = Math.max(1, parseInt(document.getElementById('cfgMinUnits').value) || 50);
    const uberRate = Math.max(100, parseFloat(document.getElementById('cfgUberKmRate').value) || 2000);

    const minRat = parseFloat(document.getElementById('cfgMinRating').value);
    const maxRat = parseFloat(document.getElementById('cfgMaxRating').value);
    const minTr = parseInt(document.getElementById('cfgMinTrips').value, 10);
    const maxPick = parseFloat(document.getElementById('cfgMaxPickupKm').value);

    config = {
        startUnits: sUnits,
        unitValue: uVal,
        metersPerUnit: mUnit,
        waitSecondsPerUnit: wSec,
        minBilledUnits: minU,
        uberKmRate: uberRate,
        minRating: isNaN(minRat) ? 4.20 : Math.max(1, Math.min(5, minRat)),
        maxRating: isNaN(maxRat) ? 4.90 : Math.max(1, Math.min(5, maxRat)),
        minTrips: isNaN(minTr) ? 100 : Math.max(0, minTr),
        maxPickupKm: isNaN(maxPick) ? 1.6 : Math.max(0, maxPick)
    };

    persistConfig();

    if (!running) {
        units = config.startUnits;
    }

    document.getElementById('uberKmRateInput').value = config.uberKmRate;
    buildTable();
    updateUI();
    updateValidatorLabels();
    runQuickValidator();
    switchTab('validator');
    alert('✅ Configuración guardada y aplicada.');
}

function updateValidatorLabels() {
    const rMin = Number(config.minRating).toFixed(2);
    const rMax = Number(config.maxRating).toFixed(2);
    document.getElementById('lblRating').textContent = `★ Estrellas (${rMin} a ${rMax})`;
    document.getElementById('ruleRatingLabel').textContent = `1. Estrellas (${rMin} – ${rMax})`;

    document.getElementById('lblTrips').textContent = `Viajes / Recorridos (> ${config.minTrips})`;
    document.getElementById('ruleTripsLabel').textContent = `2. Recorridos (> ${config.minTrips})`;

    document.getElementById('lblCopKm').textContent = `COP/km est. (> ${formatCOP(config.uberKmRate)})`;
    document.getElementById('ruleCopKmLabel').textContent = `3. COP/km est. (> ${formatCOP(config.uberKmRate)})`;

    if (config.maxPickupKm > 0) {
        document.getElementById('lblPickup').textContent = `Recogida (km ≤ ${config.maxPickupKm})`;
        document.getElementById('rule1Label').textContent = `4. Recogida ≤ ${config.maxPickupKm} km`;
    } else {
        document.getElementById('lblPickup').textContent = `Recogida (km) — No bloquea`;
        document.getElementById('rule1Label').textContent = `4. Recogida (sin límite)`;
    }
}

function setTabsLocked(locked, mode) {
    const tabMeter = document.getElementById('tabMeter');
    const tabUber = document.getElementById('tabUber');
    const tabConfig = document.getElementById('tabConfig');

    tabConfig.disabled = locked;
    tabConfig.textContent = locked ? '🔒 AJUSTES' : '⚙️ AJUSTES';

    tabMeter.disabled = locked && mode !== 'meter';
    tabUber.disabled = locked && mode !== 'uber';

    document.getElementById('uberKmRateInput').disabled = locked;
}

function switchTab(tab) {
    if (running) {
        if (tab === 'config') {
            alert('🔒 No puedes acceder a los ajustes mientras el viaje está en curso.');
            return;
        }
        if (tab !== 'validator' && tab !== activeMode) {
            alert('🔒 Reinicia el viaje actual antes de cambiar de modo.');
            return;
        }
    }

    document.getElementById('tabMeter').classList.toggle('active', tab === 'meter');
    document.getElementById('tabValidator').classList.toggle('active', tab === 'validator');
    document.getElementById('tabUber').classList.toggle('active', tab === 'uber');
    document.getElementById('tabConfig').classList.toggle('active', tab === 'config');

    document.getElementById('viewMeter').classList.toggle('active', tab === 'meter');
    document.getElementById('viewValidator').classList.toggle('active', tab === 'validator');
    document.getElementById('viewUber').classList.toggle('active', tab === 'uber');
    document.getElementById('viewConfig').classList.toggle('active', tab === 'config');

    if (tab === 'config') populateConfigForm();
    if (tab === 'validator') initOcrWorker(); // Precalentar OCR apenas entras a Validar
}

// ==========================================
// ESCÁNER OCR RÁPIDO (WORKER REUTILIZABLE)
// ==========================================
let ocrWorker = null;
let ocrWorkerPromise = null;

async function initOcrWorker() {
    if (ocrWorker) return ocrWorker;
    if (ocrWorkerPromise) return ocrWorkerPromise;
    if (typeof Tesseract === 'undefined') return null;

    ocrWorkerPromise = (async () => {
        const worker = await Tesseract.createWorker('eng');
        await worker.setParameters({
            tessedit_char_whitelist: '0123456789.,()$COPcopkmminest/: '
        });
        ocrWorker = worker;
        return worker;
    })().catch(() => {
        ocrWorkerPromise = null;
        return null;
    });

    return ocrWorkerPromise;
}

function preprocessImageForOCR(file) {
    return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const maxW = 800;
            const scale = Math.min(1, maxW / Math.max(img.width, 1));
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const d = imgData.data;
            for (let i = 0; i < d.length; i += 4) {
                const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                const contrasted = gray > 155 ? 255 : gray < 95 ? 0 : gray;
                d[i] = d[i + 1] = d[i + 2] = contrasted;
            }
            ctx.putImageData(imgData, 0, 0);
            resolve(canvas);
        };
        img.onerror = () => resolve(file);
        img.src = URL.createObjectURL(file);
    });
}

async function scanOfferPhoto(input) {
    const file = input.files && input.files[0];
    if (!file) return;

    const t0 = performance.now();
    const statusEl = document.getElementById('ocrStatus');
    const previewEl = document.getElementById('ocrPreview');

    document.getElementById('calcRating').value = '';
    document.getElementById('calcTrips').value = '';
    document.getElementById('calcCopKm').value = '';
    document.getElementById('calcPickupKm').value = '';
    document.getElementById('calcTripKm').value = '';
    document.getElementById('calcOffer').value = '';
    runQuickValidator();

    previewEl.src = URL.createObjectURL(file);
    previewEl.style.display = 'block';
    statusEl.style.display = 'block';
    statusEl.textContent = '⚡ Leyendo rápido...';

    try {
        if (typeof Tesseract === 'undefined') {
            statusEl.textContent = '⚠️ Sin conexión para cargar el lector OCR. Ingresa los datos manualmente.';
            return;
        }

        const [worker, processed] = await Promise.all([
            initOcrWorker(),
            preprocessImageForOCR(file)
        ]);

        if (!worker) {
            statusEl.textContent = '⚠️ No se pudo iniciar el lector rápido. Ingresa los datos manualmente.';
            return;
        }

        const result = await worker.recognize(processed);
        const secs = ((performance.now() - t0) / 1000).toFixed(1);

        const found = parseOfferText(result.data.text || '');
        const faltantes = [];
        if (!found.rating) faltantes.push('Estrellas');
        if (!found.trips) faltantes.push('Recorridos');
        if (!found.copKm && (!found.pickup || !found.trip || !found.offer)) faltantes.push('COP/km est.');
        if (config.maxPickupKm > 0 && !found.pickup) faltantes.push('Recogida');

        if (faltantes.length === 0) {
            statusEl.textContent = `✅ Leído en ${secs}s.`;
        } else {
            statusEl.textContent = `⚠️ Parcial (${secs}s). Completa: ${faltantes.join(', ')}.`;
        }
    } catch (err) {
        statusEl.textContent = '⚠️ Error leyendo la foto. Ingresa los datos manualmente.';
    } finally {
        input.value = '';
    }
}

function normalizeKmOCR(val) {
    // Si el OCR omitió el punto decimal en recogida/trayecto (ej: 23 -> 2.3, 155 -> 15.5)
    if (val >= 20 && Number.isInteger(val)) {
        return +(val / 10).toFixed(1);
    }
    return val;
}

function parseOfferText(text) {
    const clean = text.replace(/\n/g, ' ').replace(/\s+/g, ' ').toLowerCase();
    const found = { rating: false, trips: false, copKm: false, offer: false, pickup: false, trip: false };

    // 1. Estrellas y recorridos: ej. "4,88 (575)" o "4.88 (575)"
    const ratingTripsMatch = clean.match(/\b([345][.,]\d{1,2})\s*\(\s*(\d{1,5})\s*\)/);
    if (ratingTripsMatch) {
        const ratingVal = parseFloat(ratingTripsMatch[1].replace(',', '.'));
        const tripsVal = parseInt(ratingTripsMatch[2], 10);
        if (!isNaN(ratingVal) && ratingVal >= 1 && ratingVal <= 5) {
            document.getElementById('calcRating').value = ratingVal.toFixed(2);
            found.rating = true;
        }
        if (!isNaN(tripsVal)) {
            document.getElementById('calcTrips').value = tripsVal;
            found.trips = true;
        }
    }

    // 2. Valor COP/km est.: acepta "2.057 COP/km est." o "2,057 cop/km o "$1.390/km est."
const copKmMatch = clean.match(/(?:\$\s*)?(\d{1,3}(?:[.,]\d{3})+|\d{3,5})\s*(?:cop)?\s*\/\s*km/);
if (copKmMatch) {
    const copKmVal = parseInt(copKmMatch[1].replace(/[.,]/g, ''), 10);
    if (!isNaN(copKmVal) && copKmVal >= 100) {
        document.getElementById('calcCopKm').value = copKmVal;
        found.copKm = true;
    }
}

// 3. Buscar oferta total en COP (ignorando los que llevan "/km")
const copMatch = clean.match(/(\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s*cop(?!\s*\/)/);
const dollarMatch = clean.match(/\$\s*(\d{1,3}(?:[.,]\d{3})+|\d{4,6})(?!\s*(?:cop)?\s*\/)/);
const rawOfferStr = copMatch ? copMatch[1] : (dollarMatch ? dollarMatch[1] : null);

    

    if (rawOfferStr) {
        const parsedPrice = parseInt(rawOfferStr.replace(/[.,]/g, ''), 10);
        if (!isNaN(parsedPrice) && parsedPrice >= 1000) {
            document.getElementById('calcOffer').value = parsedPrice;
            found.offer = true;
        }
    }

    // 4. Buscar kilómetros (prioridad entre paréntesis como "(2.3 km)", si no cualquier "2.3 km")
    const parenKmMatches = [...clean.matchAll(/\(\s*(\d+(?:[.,]\d+)?)\s*k?m\s*\)/g)].map(m =>
        normalizeKmOCR(parseFloat(m[1].replace(',', '.')))
    );
    const anyKmMatches = parenKmMatches.length > 0
        ? parenKmMatches
        : [...clean.matchAll(/(\d+(?:[.,]\d+)?)\s*km\b/g)].map(m =>
            normalizeKmOCR(parseFloat(m[1].replace(',', '.')))
        );

    if (anyKmMatches.length >= 2) {
        document.getElementById('calcPickupKm').value = anyKmMatches[0];
        document.getElementById('calcTripKm').value = anyKmMatches[1];
        found.pickup = true;
        found.trip = true;
    } else if (anyKmMatches.length === 1) {
        // Si solo se detectó 1 distancia, SIEMPRE es la Recogida (primera línea de la tarjeta)
        document.getElementById('calcPickupKm').value = anyKmMatches[0];
        found.pickup = true;
    }

    // 5. Detectar si tiene varias paradas
    const multiRouteRegex = /(paradas|múltiples|multiples|varias rutas|2 paradas|3 paradas|parada adicional)/i;
    const isMulti = multiRouteRegex.test(clean) || parenKmMatches.length > 2;
    document.getElementById('calcRoutes').value = isMulti ? '2' : '1';

    runQuickValidator();
    return found;
}

// ==========================================
// VALIDADOR DE REGLAS (ESTRICTAS Y CONFIGURABLES)
// ==========================================
function setRuleUI(boxId, statusId, passed, text) {
    const box = document.getElementById(boxId);
    const st = document.getElementById(statusId);
    box.className = 'rule-item ' + (passed === null ? '' : passed ? 'ok' : 'fail');
    st.textContent = text;
}

function runQuickValidator() {
    const rating = parseFloat(document.getElementById('calcRating').value);
    const trips = parseInt(document.getElementById('calcTrips').value, 10);
    const copKmInput = parseFloat(document.getElementById('calcCopKm').value);
    const pickup = parseFloat(document.getElementById('calcPickupKm').value);
    const trip = parseFloat(document.getElementById('calcTripKm').value);
    const offer = parseFloat(document.getElementById('calcOffer').value);
    const routes = parseInt(document.getElementById('calcRoutes').value, 10);
    const resultBox = document.getElementById('quickResult');

    // Regla 1: Estrellas entre minRating y maxRating
    const hasRating = !isNaN(rating) && rating > 0;
    const ruleRating = hasRating ? (rating >= config.minRating && rating <= config.maxRating) : null;
    setRuleUI(
        'ruleRatingBox',
        'ruleRatingStatus',
        ruleRating,
        hasRating ? (ruleRating ? `✅ ★ ${rating.toFixed(2)}` : `❌ ★ ${rating.toFixed(2)}`) : '--'
    );

    // Regla 2: Recorridos > minTrips
    const hasTrips = !isNaN(trips) && trips >= 0;
    const ruleTrips = hasTrips ? (trips > config.minTrips) : null;
    setRuleUI(
        'ruleTripsBox',
        'ruleTripsStatus',
        ruleTrips,
        hasTrips ? (ruleTrips ? `✅ ${trips}` : `❌ ${trips}`) : '--'
    );

    // Regla 3: COP/km est. > uberKmRate
    let effectiveCopKm = !isNaN(copKmInput) && copKmInput > 0 ? copKmInput : NaN;
    if (isNaN(effectiveCopKm) && !isNaN(offer) && offer > 0 && !isNaN(pickup) && pickup >= 0 && !isNaN(trip) && trip > 0) {
        effectiveCopKm = offer / (pickup + trip);
    }
    const hasCopKm = !isNaN(effectiveCopKm) && effectiveCopKm > 0;
    const ruleCopKm = hasCopKm ? (effectiveCopKm > config.uberKmRate) : null;
    setRuleUI(
        'ruleCopKmBox',
        'ruleCopKmStatus',
        ruleCopKm,
        hasCopKm ? `${ruleCopKm ? '✅' : '❌'} ${formatCOP(effectiveCopKm)}/km` : '--'
    );

    // Regla 4: Recogida <= maxPickupKm (OBLIGATORIA si maxPickupKm > 0)
    const hasPickup = !isNaN(pickup) && pickup >= 0;
    const rule1 = (config.maxPickupKm > 0 && hasPickup) ? (pickup <= config.maxPickupKm) : null;
    setRuleUI(
        'rule1Box',
        'rule1Status',
        rule1,
        hasPickup
            ? (config.maxPickupKm > 0 ? (rule1 ? `✅ ${pickup} km` : `❌ ${pickup} km`) : `${pickup} km`)
            : '--'
    );

    // Regla 5: Solo 1 ruta
    const rule3 = routes === 1;
    setRuleUI('rule3Box', 'rule3Status', rule3, rule3 ? '✅ 1 ruta' : '❌ Varias rutas');

    if (!hasRating && !hasTrips && !hasCopKm && !hasPickup) {
        resultBox.className = 'uber-result';
        resultBox.innerHTML = 'Toma una foto de la oferta de Uber o ingresa <strong>Estrellas</strong>, <strong>Recorridos</strong>, <strong>COP/km est.</strong> y <strong>Recogida</strong>.';
        return;
    }

    const motivos = [];
    if (ruleRating === false) {
        motivos.push(
            rating > config.maxRating
                ? `Estrellas muy altas (★ ${rating.toFixed(2)} > ${Number(config.maxRating).toFixed(2)})`
                : `Estrellas bajas (★ ${rating.toFixed(2)} < ${Number(config.minRating).toFixed(2)})`
        );
    }
    if (ruleTrips === false) {
        motivos.push(`Pocos recorridos (${trips} ≤ ${config.minTrips})`);
    }
    if (ruleCopKm === false) {
        motivos.push(`Tarifa baja (${formatCOP(effectiveCopKm)}/km ≤ ${formatCOP(config.uberKmRate)}/km)`);
    }
    if (rule1 === false) {
        motivos.push(`Recogida muy lejos (${pickup} km > ${config.maxPickupKm} km)`);
    }
    if (!rule3) {
        motivos.push('Tiene varias rutas/paradas');
    }

    const faltanObligatorios = [];
    if (!hasRating) faltanObligatorios.push('Estrellas');
    if (!hasTrips) faltanObligatorios.push('Recorridos');
    if (!hasCopKm) faltanObligatorios.push('COP/km est.');
    if (config.maxPickupKm > 0 && !hasPickup) faltanObligatorios.push('Recogida');

    if (motivos.length > 0) {
        resultBox.className = 'uber-result bad';
        resultBox.innerHTML = `🔴 <strong>¡NO ACEPTAR!</strong><br>${motivos.join('<br>')}`;
    } else if (faltanObligatorios.length > 0) {
        resultBox.className = 'uber-result';
        resultBox.innerHTML = `⏳ <strong>SIN VALIDAR:</strong> falta <strong>${faltanObligatorios.join(', ')}</strong>.`;
    } else {
        resultBox.className = 'uber-result good';
        resultBox.innerHTML = `🟢 <strong>¡LUZ VERDE — ACEPTAR!</strong><br>★ ${rating.toFixed(2)} (${trips}) • ${formatCOP(effectiveCopKm)}/km est. • Recogida ${pickup} km`;
    }
}

// ==========================================
// CÁLCULOS Y ACTUALIZACIÓN DE INTERFAZ
// ==========================================
function calculateFareFromUnits(u) {
    const raw = u * config.unitValue;
    return Math.floor((raw + 40) / 100) * 100;
}

function getUberBilledKm(meters) {
    const wholeMeters = Math.floor(meters);
    if (wholeMeters <= 0) return 0;
    return Math.ceil(wholeMeters / 1000);
}

function formatCOP(value) {
    return '$' + Math.round(value).toLocaleString('es-CO');
}

function getExtraUnits() {
    let extra = 0;
    if (activeSurcharges.nocturno) extra += SURCHARGE_UNITS.nocturno;
    if (activeSurcharges.aeropuerto) extra += SURCHARGE_UNITS.aeropuerto;
    if (activeSurcharges.puerta) extra += SURCHARGE_UNITS.puerta;
    return extra;
}

function updateUI() {
    const extra = getExtraUnits();
    const baseBilled = Math.max(config.minBilledUnits, units);
    const totalBilledUnits = baseBilled + extra;
    const price = calculateFareFromUnits(totalBilledUnits);

    document.getElementById('displayUnits').textContent = units;
    document.getElementById('displayBilledUnits').textContent = totalBilledUnits;
    document.getElementById('displayPrice').textContent = formatCOP(price);

    const minTag = document.getElementById('minTag');
    if (units < config.minBilledUnits) {
        minTag.textContent = extra > 0 ? `MÍNIMA ${config.minBilledUnits} + ${extra} REC.` : `MÍNIMA (${config.minBilledUnits} U)`;
    } else {
        minTag.textContent = extra > 0 ? `CON RECARGO (+${extra} U)` : 'TARIFA NORMAL';
    }

    document.getElementById('waitTitle').textContent = `Espera (${config.waitSecondsPerUnit}s)`;
    document.getElementById('statDist').textContent = Math.floor(totalDistanceMeters) + ' m';
    const distPct = Math.min(100, (distanceAccumulator / config.metersPerUnit) * 100);
    document.getElementById('distBar').style.width = distPct + '%';

    document.getElementById('statWait').textContent = String(waitSeconds).padStart(2, '0') + ' s';
    const waitPct = Math.min(100, (waitSeconds / config.waitSecondsPerUnit) * 100);
    document.getElementById('waitBar').style.width = waitPct + '%';

    document.getElementById('statSpeed').textContent = Math.round(currentSpeedKmh) + ' km/h';

    document.getElementById('summaryFootnote').textContent =
        `Inicio: ${config.startUnits} U • Mínima: ${config.minBilledUnits} U (${formatCOP(calculateFareFromUnits(config.minBilledUnits))}) • $${config.unitValue}/U cada ${config.metersPerUnit} m • +1 U cada ${config.waitSecondsPerUnit} s detenido.`;

    highlightTableRow(totalBilledUnits);

    const billedKm = getUberBilledKm(totalDistanceMeters);
    const uberPrice = billedKm * config.uberKmRate;
    document.getElementById('uberDisplayKm').textContent = billedKm + ' km';
    document.getElementById('uberDisplayPrice').textContent = formatCOP(uberPrice);
    document.getElementById('uberRateTag').textContent = `${formatCOP(config.uberKmRate)} / KM`;
    document.getElementById('uberStatMeters').textContent = Math.floor(totalDistanceMeters) + ' m';
    document.getElementById('uberStatSpeed').textContent = Math.round(currentSpeedKmh) + ' km/h';
}

// ==========================================
// CONTROL GPS
// ==========================================
function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = deg => deg * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function setStatus(text, mode = '') {
    const bar = document.getElementById('statusBar');
    const uberBar = document.getElementById('uberStatusBar');
    bar.innerHTML = text;
    bar.className = 'status-bar ' + mode;
    uberBar.innerHTML = text;
    uberBar.className = 'status-bar ' + mode;
}

function setGpsBadge(state, text) {
    const badge = document.getElementById('gpsBadge');
    document.getElementById('gpsText').textContent = text;
    badge.className = 'gps-badge' + (state ? ' ' + state : '');
}

function startTrip(mode) {
    if (!('geolocation' in navigator)) {
        setGpsBadge('', 'SIN SOPORTE');
        setStatus('⚠️ Tu navegador no soporta GPS (Geolocalización).', 'error');
        return;
    }
    if (running && !paused) return;

    activeMode = mode;
    running = true;
    paused = false;
    gpsConnected = false;
    lastMoveTime = Date.now();

    setTabsLocked(true, mode);
    switchTab(mode);

    document.getElementById('btnStart').disabled = true;
    document.getElementById('btnPause').disabled = false;
    document.getElementById('btnPause').textContent = '⏸ PAUSAR';

    document.getElementById('btnUberStart').disabled = true;
    document.getElementById('btnUberPause').disabled = false;
    document.getElementById('btnUberPause').textContent = '⏸ PAUSAR';

    setGpsBadge('searching', 'BUSCANDO GPS');
    setStatus('Solicitando permiso y señal GPS...', '');

    requestWakeLock();

    watchId = navigator.geolocation.watchPosition(
        onGpsSuccess,
        onGpsError,
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
    );

    if (!timerInterval) {
        timerInterval = setInterval(onTickSecond, 1000);
    }
}

function onGpsSuccess(pos) {
    if (!running || paused) return;

    gpsConnected = true;
    const { latitude, longitude, accuracy, speed } = pos.coords;
    document.getElementById('statAcc').textContent = `Precisión: ±${Math.round(accuracy)}m`;
    setGpsBadge('active', 'GPS ACTIVO');

    if (accuracy > MAX_ACCURACY_METERS) {
        setStatus(`Señal GPS débil (±${Math.round(accuracy)} m). Sal a cielo abierto...`, '');
        return;
    }

    if (speed !== null && speed >= 0) {
        currentSpeedKmh = speed * 3.6;
    }

    if (lastPosition) {
        const dist = haversineMeters(lastPosition.latitude, lastPosition.longitude, latitude, longitude);

        if (dist >= MIN_STEP_METERS) {
            totalDistanceMeters += dist;
            distanceAccumulator += dist;

            const dtSec = Math.max(0.5, (pos.timestamp - lastPosition.timestamp) / 1000);
            const estSpeedMs = dist / dtSec;
            if (speed === null || speed < 0) {
                currentSpeedKmh = estSpeedMs * 3.6;
            }

            if (estSpeedMs >= SPEED_STOP_THRESHOLD || (speed !== null && speed >= SPEED_STOP_THRESHOLD)) {
                lastMoveTime = Date.now();
                setStatus(
                    activeMode === 'uber'
                        ? '🟢 Vehículo en movimiento — sumando kilómetros enteros'
                        : '🟢 Vehículo en movimiento — contando por distancia',
                    'moving'
                );
            }

            while (distanceAccumulator >= config.metersPerUnit) {
                distanceAccumulator -= config.metersPerUnit;
                units += 1;
            }

            lastPosition = { latitude, longitude, timestamp: pos.timestamp };
        }
    } else {
        lastPosition = { latitude, longitude, timestamp: pos.timestamp };
        lastMoveTime = Date.now();
        setStatus('🟢 GPS conectado. Verificando estado del vehículo...', 'moving');
    }

    updateUI();
}

function onGpsError(err) {
    gpsConnected = false;
    setGpsBadge('', 'ERROR GPS');
    let msg = 'Error obteniendo GPS.';
    if (err.code === 1) msg = 'Permiso de GPS bloqueado. Revisa los permisos de ubicación en Chrome y apaga superposiciones (Panel Edge).';
    if (err.code === 2) msg = 'Señal GPS no disponible. Activa el GPS del teléfono y sal a cielo abierto.';
    if (err.code === 3) msg = 'Tiempo de espera GPS agotado. Verifica tu señal.';
    setStatus('⚠️ ' + msg, 'error');
}

function onTickSecond() {
    if (!running || paused || !gpsConnected) return;
    if (activeMode === 'uber') return;

    const secondsStill = (Date.now() - lastMoveTime) / 1000;
    const isStopped = currentSpeedKmh < (SPEED_STOP_THRESHOLD * 3.6);

    if (isStopped && secondsStill >= STILL_CONFIRM_SECONDS) {
        waitSeconds += 1;
        setStatus('🟡 Vehículo detenido — contando tiempo de espera', 'waiting');

        if (waitSeconds >= config.waitSecondsPerUnit) {
            waitSeconds = 0;
            units += 1;
        }
        updateUI();
    } else if (isStopped) {
        const faltan = Math.ceil(STILL_CONFIRM_SECONDS - secondsStill);
        setStatus(`⏳ Confirmando detención (${Math.max(1, faltan)} s)...`, '');
    }
}

function togglePause() {
    if (!running) return;
    paused = !paused;
    const text = paused ? '▶ REANUDAR' : '⏸ PAUSAR';
    document.getElementById('btnPause').textContent = text;
    document.getElementById('btnUberPause').textContent = text;

    if (paused) {
        setStatus('⏸ Viaje en pausa.', '');
        currentSpeedKmh = 0;
        updateUI();
    } else {
        lastPosition = null;
        lastMoveTime = Date.now();
        setStatus('▶ Viaje reanudado.', 'moving');
    }
}

function resetTrip() {
    if (running && !confirm('¿Seguro que deseas finalizar y reiniciar el viaje actual?')) {
        return;
    }

    if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }
    if (timerInterval !== null) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
    if (wakeLock !== null) {
        try { wakeLock.release(); } catch (e) {}
        wakeLock = null;
    }

    running = false;
    paused = false;
    gpsConnected = false;
    units = config.startUnits;
    totalDistanceMeters = 0;
    distanceAccumulator = 0;
    waitSeconds = 0;
    lastPosition = null;
    currentSpeedKmh = 0;

    setTabsLocked(false, activeMode);

    document.getElementById('btnStart').disabled = false;
    document.getElementById('btnPause').disabled = true;
    document.getElementById('btnPause').textContent = '⏸ PAUSAR';

    document.getElementById('btnUberStart').disabled = false;
    document.getElementById('btnUberPause').disabled = true;
    document.getElementById('btnUberPause').textContent = '⏸ PAUSAR';

    document.getElementById('statAcc').textContent = 'Precisión: --';
    setGpsBadge('', 'GPS INACTIVO');
    document.getElementById('statusBar').innerHTML = 'Presiona <strong>INICIAR VIAJE</strong> para activar el GPS.';
    document.getElementById('statusBar').className = 'status-bar';
    document.getElementById('uberStatusBar').innerHTML = 'Presiona <strong>INICIAR UBER GPS</strong> para medir por kilómetro entero.';
    document.getElementById('uberStatusBar').className = 'status-bar';

    updateUI();
}

function toggleSurcharge(key) {
    activeSurcharges[key] = !activeSurcharges[key];
    const btnMap = {
        nocturno: 'btnNocturno',
        aeropuerto: 'btnAeropuerto',
        puerta: 'btnPuerta'
    };
    document.getElementById(btnMap[key]).classList.toggle('active', activeSurcharges[key]);
    updateUI();
}

async function requestWakeLock() {
    try {
        if ('wakeLock' in navigator) {
            wakeLock = await navigator.wakeLock.request('screen');
        }
    } catch (e) {}
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && running && !paused) {
        requestWakeLock();
    }
});

// ==========================================
// TABLA DE TARIFAS E INICIALIZACIÓN
// ==========================================
function buildTable() {
    const tbody = document.getElementById('tableBody');
    let html = '';
    for (let u = config.minBilledUnits; u <= 300; u++) {
        html += `<tr id="row-${u}"><td>${u}</td><td>${formatCOP(calculateFareFromUnits(u))}</td></tr>`;
    }
    tbody.innerHTML = html;
}

function toggleTable() {
    const box = document.getElementById('tableBox');
    box.style.display = box.style.display === 'block' ? 'none' : 'block';
}

function highlightTableRow(u) {
    const prev = document.querySelector('.table-box tr.current-row');
    if (prev) prev.classList.remove('current-row');
    const row = document.getElementById(`row-${u}`);
    if (row) row.classList.add('current-row');
}

document.getElementById('cfgStartUnits').addEventListener('input', (e) => {
    updatePillHighlight(e.target.value);
});
document.getElementById('uberKmRateInput').value = config.uberKmRate;
buildTable();
updateUI();
updateValidatorLabels();
runQuickValidator();
