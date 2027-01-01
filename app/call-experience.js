(() => {
  const processing = document.createElement('section'); processing.className = 'social-tools call-audio-settings';
  processing.innerHTML = '<h3>SES İŞLEME</h3><p class="hint-text">Destekleyen cihazlarda konuşmayı netleştirir. Müzik veya enstrüman için bu seçenekleri kapatabilirsin.</p>';
  const supported = navigator.mediaDevices?.getSupportedConstraints?.() || {};
  for (const [key, title] of [['echoCancellation', 'Yankı azaltma'], ['noiseSuppression', 'Arka plan gürültüsünü azalt'], ['autoGainControl', 'Otomatik mikrofon seviyesi']]) {
    const label = document.createElement('label');
    const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.checked = getSettings()[key]; toggle.disabled = !supported[key];
    const text = document.createElement('span'); text.textContent = title + (!supported[key] ? ' · Bu cihazda desteklenmiyor' : '');
    label.append(toggle, text); processing.append(label);
    toggle.onchange = async () => {
      toggle.disabled = true; const value = toggle.checked;
      try {
        for (const track of localStream?.getAudioTracks() || []) await track.applyConstraints({ ...callAudioConstraints(''), [key]: value });
        saveSetting(key, value);
        if (levelMeterStarting || levelMeterRafId) void startMicTest('meter');
      } catch { toggle.checked = !value; showToast('Bu ses ayarı cihazda uygulanamadı.', 'error'); }
      finally { toggle.disabled = false; }
    };
  }
  document.querySelector('.voice-studio').after(processing);
  const diagnostics = document.createElement('section');
  diagnostics.className = 'social-tools turn-check';
  diagnostics.innerHTML = `<h3>BAĞLANTI TANILAMA</h3>
    <p class="hint-text">Doğrudan bağlantı kurulamazsa TURN sunucusu sesi ve ekranı aktarır. Test, mikrofonunu açmadan sunucudan bir aktarım adresi ister.</p>
    <div class="voice-line"><button type="button" class="btn btn-ghost">TURN bağlantısını test et</button>
    <span role="status">Henüz test edilmedi</span></div>`;
  processing.after(diagnostics);
  const probe = diagnostics.querySelector('button');
  const probeStatus = diagnostics.querySelector('[role=status]');
  let pending;
  const results = {
    allocated: 'TURN erişilebilir · Aktarım adresi alındı.',
    failed: 'Aktarım adresi alınamadı. Ağı ve TURN ayarlarını kontrol et.',
    timeout: 'Sunucu yanıt vermedi. Başka bir ağda tekrar dene.',
    missing: 'TURN yapılandırması bulunamadı.',
    cancelled: 'Test durduruldu.',
  };
  probe.onclick = async () => {
    if (pending) { pending.abort(); return; }
    const task = pending = new AbortController();
    probe.textContent = 'Testi durdur';
    probeStatus.textContent = 'Bağlantı kontrol ediliyor…';
    try {
      if (!iceServersRefreshedAt) await fetchIceServers();
      const result = await window.aloCallHealth.probeTurn(iceServers, task.signal);
      probeStatus.textContent = results[result];
    } catch { probeStatus.textContent = results.failed; }
    finally { pending = null; probe.textContent = 'TURN bağlantısını test et'; }
  };
  window.addEventListener('pagehide', () => pending?.abort());
  const entry = document.createElement('button'); entry.type = 'button'; entry.className = 'btn btn-ghost call-health-button';
  entry.hidden = true; entry.textContent = 'Görüşme'; entry.setAttribute('aria-haspopup', 'dialog');
  document.querySelector('.header-account-actions')?.prepend(entry);
  const dialog = document.createElement('dialog'); dialog.className = 'call-health-dialog'; dialog.setAttribute('aria-labelledby', 'call-health-title');
  dialog.innerHTML = `<header><h2 id="call-health-title">Görüşme</h2><button class="btn btn-ghost" type="button" aria-label="Görüşme panelini kapat">×</button></header>
    <p class="call-connection-state" role="status" aria-live="polite"></p><p class="call-microphone-state"></p>
    <div class="voice-line"><span>Gönderilen ses</span><span data-outgoing>—</span></div>
    <div class="voice-meter"><div data-outgoing-bar></div></div>
    <div class="call-health-actions"><button class="btn" type="button" data-recover>Yeniden bağlan</button><button class="btn btn-ghost" type="button" data-play>Ses ve mikrofonu devam ettir</button></div>
    <p class="call-health-feedback" role="status"></p><h3>KİŞİ BAZINDA SES</h3><div class="call-health-people"></div>
    <p class="hint-text">Gösterge, iletim öncesi mikrofon çıkışını ölçer. TURN testi Ayarlar’da. Ses düzeyleri bu cihazda hatırlanır. Bazı mobil tarayıcılar ses düzeyini cihaz düğmeleriyle sınırlar; kişi bazında susturmayı da kullanabilirsin. Bağlantı ölçümleri yalnızca cihazında gösterilir. Mikrofon testine Ayarlar’dan ulaşabilirsin.</p>`;
  document.body.append(dialog);
  const state = dialog.querySelector('.call-connection-state'), feedback = dialog.querySelector('.call-health-feedback');
  const people = dialog.querySelector('.call-health-people');
  const samples = new Map(), qualities = new Map();
  const labels = { good: 'İyi', fair: 'Dalgalı', poor: 'Zayıf', unknown: 'Ölçülüyor' };
  let polling = false, lastRoom = null, playbackBlocked = false;
  dialog.querySelector('header button').onclick = () => dialog.close();
  const outgoing = dialog.querySelector('[data-outgoing]');
  const bar = dialog.querySelector('[data-outgoing-bar]');
  let meterTimer;
  function showOutput() {
    const connected = Object.values(peerConnections).some(pc =>
      pc.connectionState === 'connected' && pc.getSenders().some(s => s.track === micGraph?.track));
    const active = connected && !muted && micGraph?.track.enabled && micGraph.ctx.state === 'running';
    const db = active ? micGraph.output().rms : -120;
    bar.style.width = Math.max(0, 100 + db * 100 / 60) + '%';
    outgoing.textContent = !connected ? 'Bağlantı bekleniyor' : !active ? 'Kapalı' :
      db < -60 ? 'Sessiz' : Math.round(db) + ' dBFS';
  }
  dialog.addEventListener('close', () => clearInterval(meterTimer));
  entry.onclick = () => {
    if (!dialog.open) dialog.showModal();
    render(); showOutput();
    clearInterval(meterTimer);
    meterTimer = setInterval(showOutput, 100);
  };
  document.addEventListener('alo-playback-blocked', () => { playbackBlocked = true; render(); });
  document.addEventListener('alo-recovery-needed', () => { feedback.textContent = 'Otomatik toparlama tamamlanamadı. Yeniden bağlan düğmesini kullanabilirsin.'; render(); });
  async function action(button, fn) {
    button.disabled = true; feedback.textContent = 'Bağlantı ve ses kontrol ediliyor…';
    try { await fn(); feedback.textContent = socket?.connected ? 'Toparlama isteği gönderildi. Durumu yukarıdan izleyebilirsin.' : 'Sunucu bağlantısı bekleniyor. İnternetin gelince tekrar denenecek.'; }
    catch { feedback.textContent = 'Ses devam ettirilemedi. Mikrofon iznini kontrol edip yeniden dene.'; }
    finally { button.disabled = false; render(); }
  }
  dialog.querySelector('[data-recover]').onclick = event => action(event.currentTarget, () => recoverActiveCall(true));
  dialog.querySelector('[data-play]').onclick = event => action(event.currentTarget, async () => {
    // Start media playback synchronously inside the tap before awaiting permission.
    const plays = Object.values(audioElements).map(audio => audio.play());
    const restored = restoreCallMicrophone(true);
    const results = await Promise.allSettled(plays);
    playbackBlocked = results.some(result => result.status === 'rejected');
    if (!await restored || playbackBlocked) throw Error('media interrupted');
  });
  function render() {
    const active = !!currentRoomCode;
    entry.hidden = !active;
    if (!active) { if (dialog.open) dialog.close(); people.replaceChildren(); samples.clear(); qualities.clear(); playbackBlocked = false; feedback.textContent = ''; return; }
    const ids = Object.keys(peerConnections);
    const states = ids.map(id => peerConnections[id].connectionState);
    const worst = ids.map(id => qualities.get(id)?.grade || 'unknown').sort((a,b) => ['poor','fair','unknown','good'].indexOf(a) - ['poor','fair','unknown','good'].indexOf(b))[0] || 'unknown';
    const connected = socket?.connected && states.every(value => value === 'connected');
    const description = !navigator.onLine ? 'İnternet bağlantısı yok' : !socket?.connected ? 'Sunucuya yeniden bağlanılıyor' : roomRecovery || roomRejoinTimer ? 'Ses odasına yeniden katılınıyor' : roomJoinFailed ? 'Odaya katılım başarısız. Yeniden bağlanmayı dene.' : callGraceTimer ? 'Karşı taraf bekleniyor' : !ids.length ? 'Ses odasındasın · Henüz başka katılımcı yok' : connected ? `Ses bağlantısı: ${labels[worst]}` : 'Ses bağlantısı kuruluyor / toparlanıyor';
    entry.textContent = !socket?.connected || !connected || roomRecovery || roomRejoinTimer ? 'Görüşme · Bağlanıyor' : ids.length ? `Görüşme · ${labels[worst]}` : 'Görüşme';
    entry.dataset.quality = connected ? worst : 'fair';
    state.textContent = description;
    const tracks = localStream?.getAudioTracks() || [];
    const micText = muted ? 'Mikrofonun kapalı' : !tracks.some(track => track.readyState === 'live') ? 'Mikrofon durmuş · Devam ettir düğmesini kullan' : tracks.some(track => track.muted) ? 'Mikrofon cihaz tarafından duraklatıldı' : micGraph?.ctx.state !== 'running' ? 'Ses işleme duraklatıldı · Devam ettir düğmesini kullan' : !micGraph.track.enabled ? 'Konuşma bekleniyor' : 'Mikrofon hazır';
    dialog.querySelector('.call-microphone-state').textContent = micText + (muteAllBtn.dataset.state === 'muted' ? ' · Tüm katılımcılar sessizde' : '') + (playbackBlocked ? ' · Sesi duymak için devam ettir düğmesine dokun.' : '');
    if (!dialog.open) return;
    const names = [...new Set(Object.values(participantNames))];
    for (const row of [...people.children]) if (!names.includes(row.dataset.username)) row.remove();
    for (const name of names) {
      let row = [...people.children].find(row => row.dataset.username === name);
      if (!row) {
        row = document.createElement('section'); row.className = 'call-person'; row.dataset.username = name;
        const title = document.createElement('strong'); title.textContent = name;
        const metric = document.createElement('p'); metric.className = 'call-person-quality';
        const controls = document.createElement('div'); controls.className = 'call-person-controls';
        const slider = document.createElement('input'); slider.type = 'range'; slider.min = '0'; slider.max = '200'; slider.value = String(participantVolumes[name] ?? savedParticipantVolume(name)); slider.setAttribute('aria-label', `${name} ses seviyesi`);
        const output = document.createElement('output'); output.textContent = `${slider.value}%`;
        const mute = document.createElement('button'); mute.type = 'button'; mute.className = 'btn btn-ghost';
        slider.oninput = () => {
          setParticipantVolume(name, slider.value);
          output.textContent = `${slider.value}%`;
        };
        mute.onclick = () => {
          const key = `alo-muted:${getSession().username}:${name}`;
          localStorage.setItem(key, String(localStorage.getItem(key) !== 'true'));
          for (const [id, participant] of Object.entries(participantNames)) if (participant === name) applyParticipantVolume(id, name);
          render();
        };
        const retry = document.createElement('button');
        retry.type = 'button'; retry.className = 'btn btn-ghost person-retry';
        retry.textContent = 'Tekrar bağlan';
        retry.setAttribute('aria-label', name + ' ile tekrar bağlan');
        retry.onclick = () => action(retry, async () => {
          const id = getPeerIdForUsername(name);
          if (!id || !socket?.connected) return;
          if (peerConnections[id]) await peerConnections[id].aloRecovery?.recover(true);
          else await callPeer(id);
        });
        controls.append(slider, output, mute, retry); row.append(title, metric, controls); people.append(row);
      }
      const id = getPeerIdForUsername(name), quality = qualities.get(id);
      const values = [];
      const peerState = peerConnections[id]?.connectionState;
      row.querySelector('.person-retry').hidden = peerState === 'connected';
      if (peerState === 'failed' || peerState === 'disconnected') values.push('Bağlantı kesildi');
      else if (quality?.route) values.push(quality.route === 'relay' ? 'TURN üzerinden' : 'Doğrudan');
      if (quality?.rtt != null) values.push(`Gidiş-dönüş: ${Math.round(quality.rtt)} ms`);
      if (quality?.jitter != null) values.push(`Ses dalgalanması: ${Math.round(quality.jitter)} ms`);
      if (quality?.loss != null) values.push(`Kayıp: %${quality.loss.toFixed(1)}`);
      row.querySelector('.call-person-quality').textContent = `${labels[quality?.grade || 'unknown']}${values.length ? ' · ' + values.join(' · ') : ''}`;
      const mute = row.querySelector('button'), silenced = localStorage.getItem(`alo-muted:${getSession().username}:${name}`) === 'true';
      mute.textContent = silenced ? 'Sesini aç' : 'Sustur'; mute.setAttribute('aria-pressed', String(silenced));
      const slider = row.querySelector('input');
      if (document.activeElement !== slider) { slider.value = String(participantVolumes[name] ?? savedParticipantVolume(name)); row.querySelector('output').textContent = `${slider.value}%`; }
    }
    if (!names.length) people.textContent = 'Katılımcılar geldiğinde ses ayarları burada görünecek.';
    else for (const child of [...people.childNodes]) if (child.nodeType === Node.TEXT_NODE) child.remove();
  }
  async function poll() {
    render();
    if (!currentRoomCode || document.hidden || polling) return;
    if (lastRoom !== currentRoomCode) { lastRoom = currentRoomCode; samples.clear(); qualities.clear(); }
    polling = true;
    try {
      const room = currentRoomCode;
      await Promise.all(Object.entries(peerConnections).map(async ([id, pc]) => {
        try {
          const report = await pc.getStats();
          if (currentRoomCode !== room || peerConnections[id] !== pc) return;
          const result = window.aloCallHealth.summarizeStats(report, samples.get(id));
          samples.set(id, result.next); qualities.set(id, result);
        } catch { qualities.delete(id); }
      }));
      for (const id of samples.keys()) if (!peerConnections[id]) { samples.delete(id); qualities.delete(id); }
      render();
    } finally { polling = false; }
  }
  setInterval(() => { void poll(); }, 2000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll(); });
})();
