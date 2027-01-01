(function (root) {
  function createRecovery({ getState, negotiate, allowed = () => true, timers = globalThis, onExhausted = () => {} }) {
    let timer = null, attempts = 0, busy = false, disposed = false, generation = 0;
    function clear() { if (timer !== null) timers.clearTimeout(timer); timer = null; }
    function schedule(delay) { clear(); timer = timers.setTimeout(() => { timer = null; void retry(); }, delay); }
    async function retry(force = false) {
      if (disposed || busy || !allowed()) return;
      if (getState() === 'closed') return;
      if (!force && getState() === 'connected') { attempts = 0; clear(); return; }
      if (attempts >= 3) { onExhausted(); return; }
      const epoch = generation;
      busy = true;
      try { await negotiate(); }
      catch { /* A failed offer is retried independently for this peer. */ }
      finally {
        busy = false;
        if (epoch === generation) attempts++;
        if (!disposed && epoch === generation && getState() !== 'connected' && getState() !== 'closed') schedule(4000 * Math.max(1, attempts));
      }
    }
    return {
      changed() {
        const state = getState();
        if (state === 'connected') { generation++; attempts = 0; clear(); }
        else if ((state === 'new' || state === 'connecting') && !timer && !busy) schedule(12000);
        else if (state === 'failed') schedule(0);
        else if (state === 'disconnected') schedule(4000);
        else if (state === 'closed') { disposed = true; clear(); }
      },
      recover(manual = true) {
        if (!manual && (getState() === 'connected' || timer !== null || attempts >= 3)) return;
        if (manual) attempts = 0;
        clear();
        return retry(manual);
      },
      dispose() { disposed = true; generation++; clear(); },
    };
  }

  // Packet loss uses the interval between samples, not lifetime totals.
  function summarizeStats(report, previous = new Map()) {
    let rtt = null, jitter = null, lost = 0, received = 0, sampled = false;
    const next = new Map();
    const entries = [...report.values()];
    const selected = entries.find(row => row.type === 'transport' && row.selectedCandidatePairId)?.selectedCandidatePairId;
    let route = null;
    for (const row of entries) {
      if (row.type === 'candidate-pair' && row.state === 'succeeded' &&
          (selected ? row.id === selected : row.nominated)) {
        const local = report.get(row.localCandidateId), remote = report.get(row.remoteCandidateId);
        if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') route = 'relay';
        else if (local?.candidateType && remote?.candidateType) route = 'direct';
      }
      if (row.type === 'candidate-pair' && row.state === 'succeeded' && (row.id === selected || (!selected && row.nominated)) && Number.isFinite(row.currentRoundTripTime)) rtt = row.currentRoundTripTime * 1000;
      if (row.type !== 'inbound-rtp' || (row.kind || row.mediaType) !== 'audio' || row.isRemote) continue;
      if (Number.isFinite(row.jitter)) jitter = Math.max(jitter || 0, row.jitter * 1000);
      const count = { lost: Number(row.packetsLost) || 0, received: Number(row.packetsReceived) || 0 };
      next.set(row.id, count);
      const old = previous.get(row.id);
      if (old && count.received >= old.received) {
        lost += Math.max(0, count.lost - old.lost); received += count.received - old.received; sampled = true;
      }
    }
    const loss = sampled && lost + received > 0 ? lost * 100 / (lost + received) : null;
    const known = rtt !== null || jitter !== null || loss !== null;
    const grade = !known ? 'unknown' : rtt > 400 || jitter > 80 || loss > 5 ? 'poor' : rtt > 200 || jitter > 35 || loss > 2 ? 'fair' : 'good';
    return { rtt, jitter, loss, grade, next, route };
  }
  // Allocation only: no media tracks, remote peer, or SDP leaves the client.
  function probeTurn(servers, signal, Peer = RTCPeerConnection) {
    const relays = servers.filter(server => [server.urls].flat().some(url => /^turns?:/i.test(url)));
    if (!relays.length) return Promise.resolve('missing');
    if (signal.aborted) return Promise.resolve('cancelled');
    return new Promise(resolve => {
      let pc, done = false;
      const cancel = () => finish('cancelled');
      function finish(result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        pc?.close();
        resolve(result);
      }
      const timer = setTimeout(() => finish('timeout'), 10000);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        pc = new Peer({ iceServers: relays, iceTransportPolicy: 'relay' });
        pc.onicecandidate = ({ candidate }) => {
          if (!candidate) finish('failed');
          else if (candidate.type === 'relay' || / typ relay\b/.test(candidate.candidate)) finish('allocated');
        };
        pc.createDataChannel('check');
        pc.createOffer().then(offer => !done && pc.setLocalDescription(offer)).catch(() => finish('failed'));
      } catch { finish('failed'); }
    });
  }
  const api = { createRecovery, summarizeStats, probeTurn };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.aloCallHealth = api;
})(typeof window === 'undefined' ? globalThis : window);
