'use strict';

/* ================================================================
   STATE
================================================================ */
const state = {
  tracking:      false,
  testMode:      false,
  watchId:       null,      // navigator.geolocation.watchPosition ID
  testInterval:  null,      // Test mode setInterval
  testIndex:     0,

  startTime:     null,      // Date khi bắt đầu
  endTime:       null,      // Date khi kết thúc
  timerInterval: null,      // Interval cập nhật đồng hồ

  totalDistance: 0,         // Tổng mét đi được trong buổi
  lastPos:       null,      // { lat, lng, time } — điểm GPS cuối

  speedBuffer:   [],        // Moving average (5 giá trị) để làm mượt tốc độ
  MAX_SPEED_BUF: 5,

  lifetimeKm: parseFloat(localStorage.getItem('velotrack_lifetime') || '0'),
};

/* ================================================================
   TEST ROUTE — Hà Nội, Hoan Kiem loop (22 điểm)
================================================================ */
const TEST_ROUTE = [
  [21.0278, 105.8342], [21.0285, 105.8350], [21.0292, 105.8362],
  [21.0300, 105.8375], [21.0310, 105.8388], [21.0318, 105.8400],
  [21.0325, 105.8412], [21.0330, 105.8425], [21.0325, 105.8438],
  [21.0315, 105.8448], [21.0305, 105.8455], [21.0292, 105.8460],
  [21.0278, 105.8458], [21.0265, 105.8450], [21.0255, 105.8438],
  [21.0248, 105.8425], [21.0245, 105.8410], [21.0248, 105.8395],
  [21.0255, 105.8382], [21.0263, 105.8370], [21.0270, 105.8358],
  [21.0278, 105.8342],
];

/* ================================================================
   LEAFLET MAP
================================================================ */
let leafletMap    = null;   // Leaflet Map instance
let leafletLine   = null;   // L.Polyline — đường đi
let leafletMarker = null;   // L.Marker  — vị trí hiện tại
let routeCoords   = [];     // Mảng [[lat,lng]] cho polyline

// Custom icon: div với class CSS velo-marker (pulsing dot)
const veloIcon = L.divIcon({
  className:  '',           // Xoá class mặc định Leaflet để tránh background trắng
  html:       '<div class="velo-marker"></div>',
  iconSize:   [16, 16],
  iconAnchor: [8, 8],
});

function initLeafletMap() {
  leafletMap = L.map('map', {
    center: [21.0278, 105.8342],
    zoom: 14,
    zoomControl: true,
    attributionControl: true,
  });

  // OpenStreetMap tiles — miễn phí, không cần API key
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
  }).addTo(leafletMap);

  // Polyline rỗng, màu cyan
  leafletLine = L.polyline([], {
    color:   '#00e5ff',
    weight:  4,
    opacity: 0.9,
    lineJoin:  'round',
    lineCap:   'round',
  }).addTo(leafletMap);

  // Ẩn placeholder sau khi map init xong
  document.getElementById('mapPlaceholder').classList.add('hidden');
}

/* Thêm điểm vào polyline, cập nhật marker, pan bản đồ */
function addPolylinePoint(lat, lng) {
  if (!leafletMap) return;
  routeCoords.push([lat, lng]);
  leafletLine.setLatLngs(routeCoords);

  if (!leafletMarker) {
    // Lần đầu: tạo marker và zoom vào
    leafletMarker = L.marker([lat, lng], { icon: veloIcon }).addTo(leafletMap);
    leafletMap.setView([lat, lng], 16);
  } else {
    // Cập nhật vị trí marker và pan nhẹ
    leafletMarker.setLatLng([lat, lng]);
    leafletMap.panTo([lat, lng]);
  }
}

/* Reset bản đồ khi bắt đầu session mới */
function resetMap() {
  routeCoords = [];
  if (leafletLine)   leafletLine.setLatLngs([]);
  if (leafletMarker) { leafletMarker.remove(); leafletMarker = null; }
}

/* ================================================================
   HAVERSINE — khoảng cách hai tọa độ, đơn vị mét
   Công thức: a = sin²(Δlat/2) + cos(lat1)·cos(lat2)·sin²(Δlng/2)
              d = 2R·atan2(√a, √(1−a))
================================================================ */
function haversine(lat1, lng1, lat2, lng2) {
  const R    = 6371000; // bán kính Trái Đất (mét)
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
           + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2))
           * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function toRad(deg) { return deg * Math.PI / 180; }

/* ================================================================
   SPEED SMOOTHING — moving average 5 giá trị, tránh spike
================================================================ */
function smoothSpeed(rawKmh) {
  state.speedBuffer.push(rawKmh);
  if (state.speedBuffer.length > state.MAX_SPEED_BUF)
    state.speedBuffer.shift();
  return state.speedBuffer.reduce((a, b) => a + b, 0) / state.speedBuffer.length;
}

/* ================================================================
   GPS HANDLER
================================================================ */
function onGpsPosition(pos) {
  const { latitude: lat, longitude: lng, accuracy, speed: gpsSpeed } = pos.coords;
  const now = Date.now();

  // Bỏ qua nếu accuracy > 25m (tín hiệu GPS quá yếu)
  if (accuracy > 25) {
    showNotify(`Tín hiệu GPS yếu (${Math.round(accuracy)}m), đang chờ...`, false);
    updateAccuracyChip(accuracy);
    return;
  }

  hideNotify();
  updateAccuracyChip(accuracy);
  updateCoordChip(lat, lng);

  if (state.lastPos) {
    const dist = haversine(state.lastPos.lat, state.lastPos.lng, lat, lng);

    // Bỏ điểm nhiễu GPS dưới 3 mét
    if (dist >= 3) {
      const dt = (now - state.lastPos.time) / 1000; // giây
      state.totalDistance += dist;

      // Tốc độ: dùng native GPS speed nếu có (chính xác hơn), fallback tính thủ công
      let rawSpeedKmh;
      if (gpsSpeed !== null && gpsSpeed >= 0) {
        rawSpeedKmh = gpsSpeed * 3.6; // m/s → km/h
      } else {
        rawSpeedKmh = dt > 0 ? (dist / dt) * 3.6 : 0;
      }

      const smoothed = smoothSpeed(rawSpeedKmh);
      updateUI(smoothed);
      addPolylinePoint(lat, lng);
      state.lastPos = { lat, lng, time: now };
    }
  } else {
    // Điểm GPS đầu tiên trong session
    state.lastPos = { lat, lng, time: now };
    addPolylinePoint(lat, lng);
  }
}

function onGpsError(err) {
  const msgs = {
    1: 'Không có quyền GPS. Vui lòng cho phép truy cập vị trí.',
    2: 'Không thể lấy vị trí GPS.',
    3: 'GPS timeout. Đang thử lại...',
  };
  showNotify(msgs[err.code] || 'Lỗi GPS', true);
}

/* ================================================================
   TEST MODE — giả lập GPS bằng mảng tọa độ cứng
================================================================ */
function startTestMode() {
  state.testIndex = 0;
  state.testInterval = setInterval(() => {
    if (state.testIndex >= TEST_ROUTE.length) {
      state.testIndex = 0;
      state.lastPos   = null; // reset để vòng mới tính lại
    }
    const [lat, lng] = TEST_ROUTE[state.testIndex];
    onGpsPosition({
      coords: { latitude: lat, longitude: lng, accuracy: 5, speed: null }
    });
    state.testIndex++;
  }, 1200); // mỗi 1.2 giây — tốc độ thực tế ~15–20 km/h
}

function stopTestMode() {
  if (state.testInterval) {
    clearInterval(state.testInterval);
    state.testInterval = null;
  }
}

/* ================================================================
   TIMER
================================================================ */
function startTimer() {
  state.timerInterval = setInterval(() => {
    if (!state.startTime) return;
    document.getElementById('elapsedTime').textContent =
      formatDuration(Date.now() - state.startTime);
  }, 1000);
}

function stopTimer() {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
}

function formatDuration(ms) {
  const s   = Math.floor(ms / 1000);
  const h   = Math.floor(s / 3600);
  const m   = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map(v => String(v).padStart(2, '0')).join(':');
}

function formatTime(date) {
  if (!date) return '--:--';
  return date.toLocaleTimeString('vi-VN', {
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
}

/* ================================================================
   TOGGLE TRACKING — nút ON / OFF chính
================================================================ */
function toggleTracking() {
  state.tracking ? stopTracking() : startTracking();
}

function startTracking() {
  state.tracking      = true;
  state.startTime     = new Date();
  state.endTime       = null;
  state.totalDistance = 0;
  state.lastPos       = null;
  state.speedBuffer   = [];

  document.getElementById('mainBtn').textContent   = '⏹ DỪNG';
  document.getElementById('mainBtn').className     = 'btn-start stop';
  document.getElementById('startTime').textContent = formatTime(state.startTime);
  document.getElementById('endTime').textContent   = '--:--';
  document.getElementById('totalTime').textContent = '--';
  setStatus('Đang đi', true);

  startTimer();
  resetMap();

  if (state.testMode) {
    startTestMode();
    showNotify('🧪 Test Mode đang chạy', false);
  } else {
    if (!navigator.geolocation) {
      showNotify('Trình duyệt không hỗ trợ GPS', true);
      stopTracking();
      return;
    }
    showNotify('Đang kết nối GPS...', false);
    state.watchId = navigator.geolocation.watchPosition(
      onGpsPosition,
      onGpsError,
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 2000 }
    );
  }
}

function stopTracking() {
  state.tracking = false;
  state.endTime  = new Date();

  // Dừng GPS ngay — tránh chạy nền, tiết kiệm pin
  if (state.watchId !== null) {
    navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
  }
  stopTestMode();
  stopTimer();

  // Cộng dồn km buổi này vào lifetime, lưu localStorage
  const sessionKm = state.totalDistance / 1000;
  state.lifetimeKm += sessionKm;
  localStorage.setItem('velotrack_lifetime', state.lifetimeKm.toFixed(4));

  document.getElementById('endTime').textContent  = formatTime(state.endTime);
  document.getElementById('totalTime').textContent =
    formatDuration(state.endTime - state.startTime);

  document.getElementById('mainBtn').textContent = '▶ BẮT ĐẦU';
  document.getElementById('mainBtn').className   = 'btn-start start';
  setStatus('Chờ', false);
  hideNotify();

  document.getElementById('lifetimeKm').textContent = state.lifetimeKm.toFixed(2);
  animateValue('lifetimeKm');
}

/* ================================================================
   TEST MODE TOGGLE
================================================================ */
function toggleTestMode() {
  state.testMode = !state.testMode;
  const btn = document.getElementById('testBtn');
  if (state.testMode) {
    btn.classList.add('active');
    btn.innerHTML = '🧪<span>Test ON</span>';
  } else {
    btn.classList.remove('active');
    btn.innerHTML = '🧪<span>Test</span>';
  }
  // Nếu đang chạy thì restart với mode mới
  if (state.tracking) {
    stopTracking();
    setTimeout(startTracking, 300);
  }
}

/* ================================================================
   UI UPDATE — cập nhật tất cả card số liệu
================================================================ */
function updateUI(speedKmh) {
  const distM  = state.totalDistance;
  const distKm = distM / 1000;

  // Tốc độ + thanh bar
  setVal('speedDisplay', Math.max(0, speedKmh).toFixed(1));
  document.getElementById('speedBar').style.width =
    Math.min(speedKmh / 60 * 100, 100) + '%';

  // Khoảng cách
  setVal('distM',  distM < 1000 ? Math.round(distM) + ' m' : distKm.toFixed(2) + ' km');
  setVal('distKm', distKm.toFixed(2) + ' km');

  // Tốc độ trung bình = tổng km / giờ đã đi
  const elapsedH = (Date.now() - state.startTime.getTime()) / 3600000;
  const avg      = elapsedH > 0 ? Math.min(distKm / elapsedH, 99.9) : 0;
  setVal('avgSpeed', avg.toFixed(1));

  // Lifetime (live update trong lúc đi)
  document.getElementById('lifetimeKm').textContent =
    (state.lifetimeKm + distKm).toFixed(2);
}

function setVal(id, val) {
  const el = document.getElementById(id);
  if (el && el.textContent !== String(val)) {
    el.textContent = val;
    animateValue(id);
  }
}

function animateValue(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('num-update');
  void el.offsetWidth; // force reflow để restart animation
  el.classList.add('num-update');
}

function setStatus(text, active) {
  document.getElementById('statusText').textContent = text;
  document.getElementById('statusBadge').className =
    'status-badge' + (active ? ' active' : '');
}

function showNotify(msg, isError) {
  const el = document.getElementById('gpsNotify');
  el.className = 'gps-notify show' + (isError ? ' error' : '');
  document.getElementById('gpsNotifyText').textContent = msg;
}

function hideNotify() {
  document.getElementById('gpsNotify').className = 'gps-notify';
}

function updateAccuracyChip(acc) {
  document.getElementById('accuracyChip').style.display = 'flex';
  const cls = acc <= 10 ? 'acc-good' : acc <= 20 ? 'acc-medium' : 'acc-bad';
  document.getElementById('accuracyText').innerHTML =
    `<span class="accuracy-dot ${cls}"></span>${Math.round(acc)}m`;
}

function updateCoordChip(lat, lng) {
  document.getElementById('coordChip').style.display = 'flex';
  document.getElementById('coordText').textContent =
    `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

/* ================================================================
   RESET LIFETIME KM
================================================================ */
function resetLifetime() {
  if (!confirm('Reset tổng km lifetime về 0?')) return;
  state.lifetimeKm = 0;
  localStorage.removeItem('velotrack_lifetime');
  document.getElementById('lifetimeKm').textContent = '0.00';
}

/* ================================================================
   INIT
================================================================ */
function init() {
  document.getElementById('lifetimeKm').textContent = state.lifetimeKm.toFixed(2);

  // Khởi tạo Leaflet ngay khi DOM sẵn sàng
  initLeafletMap();

  // Ripple effect cho tất cả buttons
  document.querySelectorAll('button').forEach(btn => {
    btn.addEventListener('click', function(e) {
      const ripple = document.createElement('span');
      ripple.className = 'ripple';
      const rect = this.getBoundingClientRect();
      const size = Math.max(rect.width, rect.height);
      ripple.style.cssText = `
        width:${size}px; height:${size}px;
        left:${e.clientX - rect.left - size/2}px;
        top:${e.clientY - rect.top - size/2}px;
      `;
      this.appendChild(ripple);
      setTimeout(() => ripple.remove(), 600);
    });
  });
}

// Chờ DOM + Leaflet load xong
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}