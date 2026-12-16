(() => {
  'use strict';

  // DOM 요소
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const cameraSelect = document.getElementById('cameraSelect');
  const switchCameraBtn = document.getElementById('switchCameraBtn');
  const toggleCameraBtn = document.getElementById('toggleCameraBtn');
  const exportCsvBtn = document.getElementById('exportCsvBtn');
  const resetStatsBtn = document.getElementById('resetStatsBtn');

  const videoStage = document.getElementById('videoStage');
  const webcamVideo = document.getElementById('webcamVideo');
  const overlayCanvas = document.getElementById('overlayCanvas');
  const overlayCtx = overlayCanvas.getContext('2d');
  const stagePlaceholder = document.getElementById('stagePlaceholder');

  const fpsBadge = document.getElementById('fpsBadge');
  const activePeopleBadge = document.getElementById('activePeopleBadge');
  const mirrorToggle = document.getElementById('mirrorToggle');
  const showTrailToggle = document.getElementById('showTrailToggle');

  const lineOrientationEl = document.getElementById('lineOrientation');
  const inDirectionEl = document.getElementById('inDirection');
  const linePositionSlider = document.getElementById('linePositionSlider');
  const linePositionVal = document.getElementById('linePositionVal');
  const confidenceSlider = document.getElementById('confidenceSlider');
  const confidenceVal = document.getElementById('confidenceVal');

  const inCountEl = document.getElementById('inCount');
  const outCountEl = document.getElementById('outCount');
  const stayCountEl = document.getElementById('stayCount');
  const todayDateLabel = document.getElementById('todayDateLabel');

  const hourlyChartCanvas = document.getElementById('hourlyChart');
  const hourlyChartCtx = hourlyChartCanvas.getContext('2d');
  const eventLogEl = document.getElementById('eventLog');
  const logCountBadge = document.getElementById('logCountBadge');

  // 오프스크린 캔버스 (거울 모드 반영 프레임 추출용)
  const frameCanvas = document.createElement('canvas');
  const frameCtx = frameCanvas.getContext('2d');

  // 상태 변수
  let model = null;
  let stream = null;
  let isRunning = false;
  let isDetecting = false;
  let rafId = null;
  let cameraBusy = false;
  let cameraSession = 0;
  let preferredFacingMode = 'user'; // 'user'(전면) | 'environment'(후면)
  let useExplicitDeviceId = false;

  // 추적기 상태
  let nextTrackId = 1;
  const tracks = new Map(); // id -> { id, cx, cy, bbox, score, disappeared, trail, confirmedSide, lastCountedAt }
  const MAX_DISAPPEARED = 18;
  const MAX_MATCH_DIST = 110;
  const HYSTERESIS_PX = 16;
  const COUNT_COOLDOWN_MS = 1800;

  // FPS 측정
  let frameCounter = 0;
  let lastFpsTime = performance.now();

  // 일일 통계 저장소
  const STORAGE_KEY_PREFIX = 'park_visitor_counter_v1_';
  let stats = loadTodayStats();

  function getTodayKey() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function createEmptyStats(dateKey) {
    return {
      date: dateKey,
      inCount: 0,
      outCount: 0,
      hourlyIn: new Array(24).fill(0),
      logs: []
    };
  }

  function loadTodayStats() {
    const dateKey = getTodayKey();
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PREFIX + dateKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.date === dateKey) {
          return parsed;
        }
      }
    } catch (err) {
      console.warn('저장된 통계를 불러오지 못했습니다:', err);
    }
    return createEmptyStats(dateKey);
  }

  function saveStats() {
    const currentDate = getTodayKey();
    if (stats.date !== currentDate) {
      stats = createEmptyStats(currentDate);
    }
    try {
      localStorage.setItem(STORAGE_KEY_PREFIX + stats.date, JSON.stringify(stats));
    } catch (err) {
      console.warn('통계 저장 실패:', err);
    }
  }

  function setStatus(state, message) {
    statusDot.className = 'status-dot';
    if (state === 'ready') statusDot.classList.add('ready');
    else if (state === 'live') statusDot.classList.add('live');
    else if (state === 'error') statusDot.classList.add('error');
    statusText.textContent = message;
  }

  // 방향 선택 옵션 동기화
  function syncDirectionOptions() {
    const orientation = lineOrientationEl.value;
    const prevValue = inDirectionEl.value;
    inDirectionEl.innerHTML = '';

    if (orientation === 'vertical') {
      inDirectionEl.innerHTML = `
        <option value="ltr">왼쪽 → 오른쪽 (유입)</option>
        <option value="rtl">오른쪽 → 왼쪽 (유입)</option>
      `;
      if (prevValue === 'ltr' || prevValue === 'rtl') {
        inDirectionEl.value = prevValue;
      }
    } else {
      inDirectionEl.innerHTML = `
        <option value="ttb">위쪽 → 아래쪽 (유입)</option>
        <option value="btt">아래쪽 → 위쪽 (유입)</option>
      `;
      if (prevValue === 'ttb' || prevValue === 'btt') {
        inDirectionEl.value = prevValue;
      }
    }
  }

  // 카메라 장치 목록 불러오기
  async function populateCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter((d) => d.kind === 'videoinput');
      const currentVal = cameraSelect.value;
      cameraSelect.innerHTML = '';

      if (videoDevices.length === 0) {
        cameraSelect.innerHTML = '<option value="">카메라를 찾을 수 없음</option>';
        return;
      }

      videoDevices.forEach((device, idx) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || `카메라 ${idx + 1}`;
        cameraSelect.appendChild(option);
      });

      if (currentVal && [...cameraSelect.options].some((o) => o.value === currentVal)) {
        cameraSelect.value = currentVal;
      }
    } catch (err) {
      console.warn('카메라 목록 조회 실패:', err);
    }
  }

  // AI 모델 초기화
  async function initModel() {
    if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      setStatus('error', '보안 연결(HTTPS)이 필요합니다 — HTTPS 링크로 접속해야 스마트폰 카메라가 동작합니다');
      return;
    }
    try {
      setStatus('loading', 'AI 사람 인식 모델(COCO-SSD) 로딩 중...');
      model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
      setStatus('ready', 'AI 모델 준비 완료 — 카메라 시작 버튼을 눌러주세요');
      toggleCameraBtn.disabled = false;
      await populateCameras();
    } catch (err) {
      console.error(err);
      setStatus('error', 'AI 모델 로드 실패: 인터넷 연결을 확인한 뒤 새로고침하세요');
    }
  }

  // 카메라 시작
  async function startCamera() {
    if (isRunning || cameraBusy) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('error', 'HTTPS 연결이 아니거나 브라우저가 카메라를 지원하지 않습니다');
      alert('스마트폰에서는 반드시 HTTPS 링크로 접속해야 카메라를 사용할 수 있습니다.');
      return;
    }
    cameraBusy = true;
    toggleCameraBtn.disabled = true;
    switchCameraBtn.disabled = true;
    cameraSelect.disabled = true;
    try {
      setStatus('loading', preferredFacingMode === 'environment' ? '후면 카메라 연결 중...' : '전면 카메라 연결 중...');
      const selectedDeviceId = cameraSelect.value;
      const videoConstraints = useExplicitDeviceId && selectedDeviceId
        ? { deviceId: { exact: selectedDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { facingMode: { ideal: preferredFacingMode }, width: { ideal: 1280 }, height: { ideal: 720 } };

      stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false
      });

      const metadataReady = new Promise((resolve, reject) => {
        webcamVideo.onloadedmetadata = resolve;
        webcamVideo.onerror = () => reject(new Error('영상 초기화 실패'));
      });
      webcamVideo.srcObject = stream;
      await metadataReady;
      webcamVideo.onloadedmetadata = null;
      webcamVideo.onerror = null;
      await webcamVideo.play();

      const vw = webcamVideo.videoWidth || 1280;
      const vh = webcamVideo.videoHeight || 720;
      overlayCanvas.width = vw;
      overlayCanvas.height = vh;
      frameCanvas.width = vw;
      frameCanvas.height = vh;
      videoStage.style.aspectRatio = `${vw} / ${vh}`;

      isRunning = true;
      tracks.clear();
      nextTrackId = 1;
      stagePlaceholder.classList.add('hidden');
      toggleCameraBtn.textContent = '카메라 중지';
      toggleCameraBtn.classList.add('stop');
      setStatus('live', '실시간 공원 방문객 감시 중');

      await populateCameras();
      const session = ++cameraSession;
      loop(session);
    } catch (err) {
      console.error(err);
      stopCamera();
      const messages = {
        NotAllowedError: '카메라 권한이 차단되었습니다. 주소창의 사이트 설정에서 허용해주세요.',
        NotFoundError: '사용 가능한 카메라가 없습니다. 카메라 연결을 확인해주세요.',
        NotReadableError: '카메라를 사용할 수 없습니다. 다른 앱의 카메라 사용을 종료해주세요.',
        OverconstrainedError: '선택한 카메라를 사용할 수 없습니다. 다른 카메라를 선택해주세요.'
      };
      setStatus('error', messages[err.name] || '카메라 연결 실패: 카메라와 브라우저 설정을 확인해주세요.');
    } finally {
      cameraBusy = false;
      toggleCameraBtn.disabled = false;
      switchCameraBtn.disabled = false;
      cameraSelect.disabled = false;
    }
  }

  // 카메라 중지
  function stopCamera() {
    cameraSession += 1;
    isRunning = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    webcamVideo.srcObject = null;
    tracks.clear();
    overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    stagePlaceholder.classList.remove('hidden');
    toggleCameraBtn.textContent = '카메라 시작';
    toggleCameraBtn.classList.remove('stop');
    fpsBadge.textContent = '0 FPS';
    activePeopleBadge.textContent = '화면 내 인원: 0명';
    setStatus('ready', '카메라가 중지되었습니다');
  }

  // 기준선 정보 계산
  function getLineGeometry(width, height) {
    const orientation = lineOrientationEl.value;
    const pct = Number(linePositionSlider.value) / 100;
    if (orientation === 'vertical') {
      return { orientation, coord: width * pct };
    }
    return { orientation, coord: height * pct };
  }

  // 어느 쪽 영역에 있는지 판정 (Hysteresis 적용)
  function getSideWithHysteresis(pos, lineCoord) {
    if (pos < lineCoord - HYSTERESIS_PX) return 'A'; // 왼쪽 또는 위쪽
    if (pos > lineCoord + HYSTERESIS_PX) return 'B'; // 오른쪽 또는 아래쪽
    return null; // 경계 완충 구역
  }

  // 다중 객체 추적 업데이트 + 라인 교차 카운팅
  function updateTracker(detections, width, height) {
    const now = Date.now();
    const { orientation, coord } = getLineGeometry(width, height);
    const inDir = inDirectionEl.value;

    const centroids = detections.map((det) => {
      const [x, y, w, h] = det.bbox;
      return {
        cx: x + w / 2,
        cy: y + h / 2,
        bbox: det.bbox,
        score: det.score
      };
    });

    const activeTrackIds = Array.from(tracks.keys());
    const matchedTrackIds = new Set();
    const matchedDetectionIdxs = new Set();

    // 거리 기반 매칭 (가장 가까운 쌍부터 Greedy 매칭)
    const pairs = [];
    for (const trackId of activeTrackIds) {
      const tr = tracks.get(trackId);
      centroids.forEach((c, idx) => {
        const dist = Math.hypot(tr.cx - c.cx, tr.cy - c.cy);
        if (dist <= MAX_MATCH_DIST) {
          pairs.push({ trackId, idx, dist });
        }
      });
    }
    pairs.sort((a, b) => a.dist - b.dist);

    for (const pair of pairs) {
      if (matchedTrackIds.has(pair.trackId) || matchedDetectionIdxs.has(pair.idx)) continue;
      matchedTrackIds.add(pair.trackId);
      matchedDetectionIdxs.add(pair.idx);

      const tr = tracks.get(pair.trackId);
      const det = centroids[pair.idx];
      tr.cx = det.cx;
      tr.cy = det.cy;
      tr.bbox = det.bbox;
      tr.score = det.score;
      tr.disappeared = 0;
      tr.trail.push({ x: det.cx, y: det.cy });
      if (tr.trail.length > 24) tr.trail.shift();

      // 기준선 교차 검사
      const pos = orientation === 'vertical' ? tr.cx : tr.cy;
      const side = getSideWithHysteresis(pos, coord);
      if (side !== null) {
        if (tr.confirmedSide === null) {
          tr.confirmedSide = side;
        } else if (tr.confirmedSide !== side) {
          const canCount = now - tr.lastCountedAt > COUNT_COOLDOWN_MS;
          if (canCount) {
            const movedAtoB = tr.confirmedSide === 'A' && side === 'B';
            const isEntering =
              (orientation === 'vertical' &&
                ((inDir === 'ltr' && movedAtoB) || (inDir === 'rtl' && !movedAtoB))) ||
              (orientation === 'horizontal' &&
                ((inDir === 'ttb' && movedAtoB) || (inDir === 'btt' && !movedAtoB)));

            recordCrossing(tr.id, isEntering ? 'IN' : 'OUT');
            tr.lastCountedAt = now;
          }
          tr.confirmedSide = side;
        }
      }
    }

    // 매칭되지 않은 기존 트랙 처리
    for (const trackId of activeTrackIds) {
      if (!matchedTrackIds.has(trackId)) {
        const tr = tracks.get(trackId);
        tr.disappeared += 1;
        if (tr.disappeared > MAX_DISAPPEARED) {
          tracks.delete(trackId);
        }
      }
    }

    // 신규 탐지 객체 등록
    centroids.forEach((det, idx) => {
      if (matchedDetectionIdxs.has(idx)) return;
      const pos = orientation === 'vertical' ? det.cx : det.cy;
      const side = getSideWithHysteresis(pos, coord);
      tracks.set(nextTrackId, {
        id: nextTrackId,
        cx: det.cx,
        cy: det.cy,
        bbox: det.bbox,
        score: det.score,
        disappeared: 0,
        trail: [{ x: det.cx, y: det.cy }],
        confirmedSide: side,
        lastCountedAt: 0
      });
      nextTrackId += 1;
    });
  }

  // 유입 / 퇴장 기록
  function recordCrossing(trackId, type) {
    const now = new Date();
    const hour = now.getHours();
    const timeStr = now.toLocaleTimeString('ko-KR', { hour12: false });

    if (stats.date !== getTodayKey()) {
      stats = createEmptyStats(getTodayKey());
    }

    if (type === 'IN') {
      stats.inCount += 1;
      stats.hourlyIn[hour] = (stats.hourlyIn[hour] || 0) + 1;
    } else {
      stats.outCount += 1;
    }

    stats.logs.unshift({
      id: trackId,
      type,
      time: timeStr,
      timestamp: now.toISOString(),
      inTotal: stats.inCount,
      outTotal: stats.outCount
    });

    if (stats.logs.length > 100) {
      stats.logs.length = 100;
    }

    saveStats();
    renderStatsUI();
  }

  // 오버레이 렌더링
  function renderOverlay(width, height) {
    overlayCtx.drawImage(frameCanvas, 0, 0, width, height);

    const { orientation, coord } = getLineGeometry(width, height);
    const inDir = inDirectionEl.value;

    // 기준선 그리기
    overlayCtx.save();
    overlayCtx.strokeStyle = '#10b981';
    overlayCtx.lineWidth = 3;
    overlayCtx.setLineDash([10, 6]);
    overlayCtx.beginPath();
    if (orientation === 'vertical') {
      overlayCtx.moveTo(coord, 0);
      overlayCtx.lineTo(coord, height);
    } else {
      overlayCtx.moveTo(0, coord);
      overlayCtx.lineTo(width, coord);
    }
    overlayCtx.stroke();
    overlayCtx.setLineDash([]);

    // 유입/퇴장 방향 라벨 표시
    overlayCtx.font = 'bold 15px -apple-system, BlinkMacSystemFont, sans-serif';
    overlayCtx.textBaseline = 'middle';
    const labelA =
      (orientation === 'vertical' && inDir === 'rtl') ||
      (orientation === 'horizontal' && inDir === 'btt')
        ? '공원 유입 (IN)'
        : '퇴장 (OUT)';
    const labelB = labelA === '공원 유입 (IN)' ? '퇴장 (OUT)' : '공원 유입 (IN)';

    if (orientation === 'vertical') {
      drawPillLabel(overlayCtx, labelA, Math.max(80, coord - 85), 34, labelA.includes('IN'));
      drawPillLabel(overlayCtx, labelB, Math.min(width - 80, coord + 85), 34, labelB.includes('IN'));
    } else {
      drawPillLabel(overlayCtx, labelA, 96, Math.max(28, coord - 26), labelA.includes('IN'));
      drawPillLabel(overlayCtx, labelB, 96, Math.min(height - 28, coord + 26), labelB.includes('IN'));
    }
    overlayCtx.restore();

    // 활성 트랙 바운딩 박스 & 궤적 그리기
    let visibleCount = 0;
    tracks.forEach((tr) => {
      if (tr.disappeared > 3) return;
      visibleCount += 1;
      const [x, y, w, h] = tr.bbox;

      // 이동 궤적
      if (showTrailToggle.checked && tr.trail.length > 1) {
        overlayCtx.save();
        overlayCtx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
        overlayCtx.lineWidth = 2.5;
        overlayCtx.beginPath();
        tr.trail.forEach((pt, i) => {
          if (i === 0) overlayCtx.moveTo(pt.x, pt.y);
          else overlayCtx.lineTo(pt.x, pt.y);
        });
        overlayCtx.stroke();
        overlayCtx.restore();
      }

      // 바운딩 박스
      overlayCtx.save();
      overlayCtx.strokeStyle = '#38bdf8';
      overlayCtx.lineWidth = 2.5;
      overlayCtx.strokeRect(x, y, w, h);

      // ID 배지
      const text = `방문자 #${tr.id} (${Math.round(tr.score * 100)}%)`;
      overlayCtx.font = 'bold 13px -apple-system, BlinkMacSystemFont, sans-serif';
      const textW = overlayCtx.measureText(text).width + 12;
      const labelY = Math.max(0, y - 22);
      overlayCtx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      overlayCtx.fillRect(x, labelY, textW, 22);
      overlayCtx.fillStyle = '#38bdf8';
      overlayCtx.fillText(text, x + 6, labelY + 15);

      // 중심점
      overlayCtx.fillStyle = '#f59e0b';
      overlayCtx.beginPath();
      overlayCtx.arc(tr.cx, tr.cy, 4.5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.restore();
    });

    activePeopleBadge.textContent = `화면 내 인원: ${visibleCount}명`;
  }

  function drawPillLabel(ctx, text, cx, cy, isIn) {
    const padX = 12;
    const textW = ctx.measureText(text).width;
    const boxW = textW + padX * 2;
    const boxH = 26;
    ctx.fillStyle = isIn ? 'rgba(16, 185, 129, 0.88)' : 'rgba(245, 158, 11, 0.88)';
    ctx.beginPath();
    ctx.roundRect(cx - boxW / 2, cy - boxH / 2, boxW, boxH, 6);
    ctx.fill();
    ctx.fillStyle = '#04121b';
    ctx.textAlign = 'center';
    ctx.fillText(text, cx, cy + 1);
    ctx.textAlign = 'left';
  }

  // 메인 추론 루프
  async function loop(session) {
    if (!isRunning || session !== cameraSession) return;

    const width = frameCanvas.width;
    const height = frameCanvas.height;

    if (webcamVideo.readyState >= 2) {
      frameCtx.save();
      if (mirrorToggle.checked) {
        frameCtx.translate(width, 0);
        frameCtx.scale(-1, 1);
      }
      frameCtx.drawImage(webcamVideo, 0, 0, width, height);
      frameCtx.restore();

      if (!isDetecting && model) {
        isDetecting = true;
        try {
          const minScore = Number(confidenceSlider.value) / 100;
          const predictions = await model.detect(frameCanvas, 20, minScore);
          if (!isRunning || session !== cameraSession) return;
          const people = predictions.filter((p) => p.class === 'person');
          updateTracker(people, width, height);
        } catch (err) {
          console.warn('프레임 분석 오류:', err);
        } finally {
          isDetecting = false;
        }
      }

      renderOverlay(width, height);

      frameCounter += 1;
      const now = performance.now();
      if (now - lastFpsTime >= 1000) {
        fpsBadge.textContent = `${frameCounter} FPS`;
        frameCounter = 0;
        lastFpsTime = now;
      }
    }

    if (isRunning && session === cameraSession) {
      rafId = requestAnimationFrame(() => loop(session));
    }
  }

  // 통계 및 차트 UI 렌더링
  function renderStatsUI() {
    inCountEl.textContent = stats.inCount.toLocaleString('ko-KR');
    outCountEl.textContent = stats.outCount.toLocaleString('ko-KR');
    const stay = Math.max(0, stats.inCount - stats.outCount);
    stayCountEl.textContent = stay.toLocaleString('ko-KR');
    todayDateLabel.textContent = `${stats.date} 기준`;

    renderHourlyChart();
    renderEventLog();
  }

  function renderHourlyChart() {
    const ctx = hourlyChartCtx;
    const w = hourlyChartCanvas.width;
    const h = hourlyChartCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const data = stats.hourlyIn || new Array(24).fill(0);
    const maxVal = Math.max(5, ...data);
    const padLeft = 28;
    const padRight = 10;
    const padTop = 16;
    const padBottom = 26;
    const plotW = w - padLeft - padRight;
    const plotH = h - padTop - padBottom;
    const barSlot = plotW / 24;
    const barW = Math.max(6, barSlot - 4);

    // 기준선
    ctx.strokeStyle = '#263248';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, padTop + plotH);
    ctx.lineTo(w - padRight, padTop + plotH);
    ctx.stroke();

    const currentHour = new Date().getHours();

    data.forEach((val, hour) => {
      const barH = (val / maxVal) * plotH;
      const x = padLeft + hour * barSlot + (barSlot - barW) / 2;
      const y = padTop + plotH - barH;

      ctx.fillStyle = hour === currentHour ? '#38bdf8' : '#10b981';
      if (val === 0) {
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(x, padTop + plotH - 2, barW, 2);
      } else {
        ctx.fillRect(x, y, barW, barH);
      }

      if (hour % 3 === 0) {
        ctx.fillStyle = '#94a3b8';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(`${hour}시`, x + barW / 2, h - 8);
      }
    });

    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(String(maxVal), padLeft - 5, padTop + 8);
    ctx.fillText('0', padLeft - 5, padTop + plotH);
  }

  function renderEventLog() {
    logCountBadge.textContent = `${stats.logs.length}건`;
    if (stats.logs.length === 0) {
      eventLogEl.innerHTML = '<li class="log-empty">아직 기록된 방문객 이동이 없습니다.</li>';
      return;
    }

    eventLogEl.innerHTML = stats.logs
      .slice(0, 40)
      .map((item) => {
        const isIn = item.type === 'IN';
        return `
          <li>
            <div>
              <span class="log-tag ${isIn ? 'in' : 'out'}">${isIn ? '유입' : '퇴장'}</span>
              <span>방문자 #${item.id}</span>
            </div>
            <span class="log-time">${item.time}</span>
          </li>
        `;
      })
      .join('');
  }

  // CSV 내보내기
  function exportCsv() {
    const header = ['날짜', '시각', '구분', '방문자ID', '누적유입', '누적퇴장'];
    const rows = stats.logs.map((l) => [
      stats.date,
      l.time,
      l.type === 'IN' ? '유입' : '퇴장',
      `#${l.id}`,
      l.inTotal,
      l.outTotal
    ]);
    const csvContent =
      '\uFEFF' +
      [header, ...rows]
        .map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
        .join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `park_visitors_${stats.date}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // 이벤트 바인딩
  toggleCameraBtn.addEventListener('click', () => {
    if (isRunning) stopCamera();
    else startCamera();
  });

  switchCameraBtn.addEventListener('click', async () => {
    useExplicitDeviceId = false;
    preferredFacingMode = preferredFacingMode === 'user' ? 'environment' : 'user';
    mirrorToggle.checked = preferredFacingMode === 'user';
    switchCameraBtn.textContent = preferredFacingMode === 'user' ? '후면 전환' : '전면 전환';
    if (isRunning) {
      stopCamera();
      await startCamera();
    }
  });

  cameraSelect.addEventListener('change', async () => {
    useExplicitDeviceId = Boolean(cameraSelect.value);
    if (isRunning) {
      stopCamera();
      await startCamera();
    }
  });

  lineOrientationEl.addEventListener('change', () => {
    syncDirectionOptions();
    tracks.forEach((tr) => {
      tr.confirmedSide = null;
    });
  });

  [inDirectionEl, mirrorToggle].forEach((control) => {
    control.addEventListener('change', () => tracks.clear());
  });

  linePositionSlider.addEventListener('input', () => {
    tracks.clear();
    linePositionVal.textContent = `${linePositionSlider.value}%`;
  });

  confidenceSlider.addEventListener('input', () => {
    confidenceVal.textContent = `${confidenceSlider.value}%`;
  });

  exportCsvBtn.addEventListener('click', exportCsv);

  resetStatsBtn.addEventListener('click', () => {
    if (!confirm('오늘 누적된 유입/퇴장 카운트와 로그를 초기화할까요?')) return;
    tracks.clear();
    stats = createEmptyStats(getTodayKey());
    saveStats();
    renderStatsUI();
  });

  window.addEventListener('pagehide', stopCamera);
  setInterval(() => {
    if (stats.date !== getTodayKey()) {
      stats = loadTodayStats();
      tracks.clear();
      renderStatsUI();
    }
  }, 1000);

  // 초기 실행
  syncDirectionOptions();
  renderStatsUI();
  initModel();
})();
