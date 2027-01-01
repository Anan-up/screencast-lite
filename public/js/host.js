/* ============================================================
   极简投屏 · 发送端传输逻辑（主机侧）
   ============================================================ */

(function (global) {
  'use strict';
  const { createSignal, buildIceServers, detectPathAsync, tuneSender, emitter } = global.Cast;

  /**
   * 主机传输器
   * - 每个观看端各自一条 RTCPeerConnection（点对点独立协商）
   * - 某条连接 6 秒内未连通，自动切到 WebSocket 中继
   *
   * @param {object} signal 信令通道
   * @param {function} getParams 返回当前编码参数 { bitrate, fps } 的 getter。
   *   必须由调用方（cast.html）注入，因为画质/帧率是**用户选择**，只有
   *   cast.html 知道。早期版本把 4_000_000/30 硬编码在 makePc 里，导致
   *   用户选了「流畅 1.5 Mbps」后**新加入**的大屏仍按 4 Mbps 起流 ——
   *   retune() 只作用于已存在的 peer，晚到的大屏永远错过。
   */
  function createHostTransport(signal, getParams) {
    const bus = emitter({});
    const DEBUG = new URLSearchParams(location.search).has('debug');
    let stream = null;
    const peers = new Map();   // viewerId -> { pc, state, mode, relayActive, timer }
    let turnCfg = null;
    // offer 世代号：每次 addViewer 递增，随 offer 带给大屏、大屏在 answer 里回显。
    // 用于丢弃"过期 answer"——优雅重连路径下同一 viewerId 会触发两次 addViewer，
    // 旧代 offer 的 answer 若晚到，会被错塞进新一代 pc（状态机被推进到稳定态，
    // 后续真 answer 的 setRemoteDescription 抛 InvalidStateError，链路永久卡协商）。
    // 快照 `const target = entry.pc` 防不住这个：target 拿到的就是**新** pc，
    // 旧 answer 仍会作用在它身上。必须靠世代号在入口处按序拒绝。
    let offerSeq = 0;

    // 兜底：调用方未注入时退回默认档（与 QUALITY.standard 一致）。
    // 用函数包一层而不是存常量，是为了每次建连都读**当下**的用户选择。
    const readParams = (typeof getParams === 'function')
      ? getParams
      : () => ({ bitrate: 4_000_000, fps: 30 });

    const RELAY_FALLBACK_MS = 6500;
    const DISCONNECT_GRACE_MS = 3000;   // disconnected 是可恢复瞬时态，给宽限期

    // ---- 共享中继编码器 ----
    const RELAY_ID_LEN = 8;
    const RELAY_FRAME_MAX = 1024 * 1024; // 含目标 ID，与 server.js 保持一致
    const relayViewers = new Set();
    let relayGroup = false;
    let sharedRecorder = null;
    let sentChunks = false;

    // Blob 直接进入 WebSocket 发送队列，避免逐屏复制整个分片和异步读取乱序。
    // 后台节流可能让 MediaRecorder 一次吐出多秒数据，分拆后仍按原顺序拼接。
    function sendChunk(header, data) {
      const limit = RELAY_FRAME_MAX - header.length; // header 只含 ASCII
      for (let i = 0; i < data.size; i += limit) {
        signal.sendBinary(new Blob([header, data.slice(i, i + limit)]));
      }
    }

    function sendRelayData(data) {
      const ids = [...relayViewers].map(id => id.slice(0, RELAY_ID_LEN).padEnd(RELAY_ID_LEN, ' '));
      if (relayGroup && ids.length > 1) {
        sendChunk(`@relay:${ids.length}` + ids.join(''), data);
      } else {
        // 旧服务端或单台接收端沿用原有 8 字节前缀。
        for (const id of ids) sendChunk(id, data);
      }
    }

    function failRelay(viewerId, reason) {
      const entry = peers.get(viewerId);
      if (!entry) return;
      entry.mode = 'failed';
      entry.relayActive = false;
      relayViewers.delete(viewerId);
      stopSharedRecorderIfIdle();
      bus.emit('peer-mode', { viewerId, mode: 'failed', reason });
      signal.send({ type: 'relay-failed', viewerId, reason });
      bus.emit('relay-unsupported', { viewerId, reason });
    }

    function startSharedRecorder() {
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
        .find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t));
      if (!mime) throw new Error('unsupported-mime');
      const recorder = new MediaRecorder(stream, {
        mimeType: mime,
        videoBitsPerSecond: 2_500_000,
      });
      recorder.ondataavailable = (e) => {
        if (sharedRecorder !== recorder || !e.data?.size || !relayViewers.size) return;
        sentChunks = true;
        sendRelayData(e.data);
      };
      recorder.onerror = () => {
        if (sharedRecorder !== recorder) return;
        retireSharedRecorder();
        for (const id of [...relayViewers]) failRelay(id, 'recorder-error');
        bus.emit('relay-error', { viewerId: null });
      };
      // 先确认新编码器能启动，启动失败时原有接收端继续使用旧编码器。
      recorder.start(120);
      retireSharedRecorder();
      sharedRecorder = recorder;
      return mime;
    }

    function stopSharedRecorderIfIdle() {
      if (!relayViewers.size) retireSharedRecorder();
    }

    function retireSharedRecorder() {
      const recorder = sharedRecorder;
      sharedRecorder = null;
      sentChunks = false;
      // stop() 异步派发的尾包由上面的实例比较过滤。
      try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch {}
    }

    function setStream(s) { stream = s; }

    const REPORT_GAP_MS = 6000; // 大屏每 2 秒回报一次
    const STALL_MS = 15000;
    let pausedByUser = false;

    function setPaused(paused) {
      if (pausedByUser === !!paused) return;
      pausedByUser = !!paused;
      for (const entry of peers.values()) {
        if (entry.liveness) entry.liveness.stalledSince = entry.liveness.lastReport = 0;
      }
    }

    // 只用实际报告覆盖的时长判定停滞。后台节流导致报告消失时，
    // 壁钟继续走，但没有新的解码证据，不能把健康的 P2P 切成中继。
    function checkLiveness(viewerId, entry, decoded) {
      const state = entry.liveness;
      if (pausedByUser || entry.pc?.connectionState !== 'connected' ||
          !Number.isSafeInteger(decoded) || decoded < 0) {
        state.stalledSince = state.lastReport = 0;
        return;
      }
      const now = Date.now();
      const gap = now - state.lastReport;
      state.decodedGrew = state.lastDecoded >= 0 && decoded > state.lastDecoded;
      if (!state.lastReport || gap < 0 || gap > REPORT_GAP_MS || decoded !== state.lastDecoded) {
        state.stalledSince = 0;
      } else if (!state.stalledSince) {
        state.stalledSince = state.lastReport;
      }
      state.lastDecoded = decoded;
      state.lastReport = now;
      if (state.stalledSince && now - state.stalledSince >= STALL_MS) {
        enableRelay(viewerId, '接收端长时间未解码到画面');
      }
    }

    /**
     * 移除一个观看端并释放其全部资源。
     * 定义为闭包函数（而非 bus 上的方法），这样 destroy() 等内部调用
     * 不依赖 this，解构调用也不会失效。
     */
    function removeViewer(viewerId) {
      // 先把 relayViewers 的清理提到早退之前，且**无条件**执行。
      //
      // relayViewers 是独立于 peers 的 Set，两者理论上同步（enableRelay 以
      // peers.has 为前置，peers.delete 在此处是唯一删除点）。但一旦某条路径
      // 让它们不同步——例如 id 已在 relayViewers 而 peers 条目先被别处删掉——
      // 早退就会让那个 id 永远留在 relayViewers 里，于是
      // stopSharedRecorderIfIdle() 永远认为"还有中继端"，共享 MediaRecorder
      // 持续编码、持续泄漏（8 块屏场景下 CPU 白烧）。
      // 删除是幂等的，提前无条件执行零成本，把"不同步"这个隐患彻底消掉。
      relayViewers.delete(viewerId);
      stopSharedRecorderIfIdle();

      const entry = peers.get(viewerId);
      if (!entry) return;
      clearTimeout(entry.fallbackTimer);
      clearTimeout(entry.disconnectTimer);
      try { entry.pc && entry.pc.close(); } catch {}
      peers.delete(viewerId);
      bus.emit('peer-removed', { viewerId });
    }

    function makePc(viewerId) {
      const iceServers = buildIceServers(turnCfg);
      const pc = new RTCPeerConnection({
        iceServers,
        iceCandidatePoolSize: 2,
        bundlePolicy: 'max-bundle',
      });

      const entry = peers.get(viewerId);
      entry.pc = pc;

      // 代际守卫：`peers.get(viewerId) !== entry` 表示这条 pc 所属的 entry 已被
      // 并发的 addViewer 顶掉（见 addViewer 顶部注释的 T0-T3 时序）。
      // 与 addViewer 里的 stale() 是同一个判据，这里单独定义是因为 makePc
      // 里拿不到 addViewer 的闭包。
      //
      // 为什么这些回调也要防：下面每个回调都会**副作用地**改写 entry.mode 或
      // 调用 enableRelay。若 entry 已被替换，这些副作用会落到**新**一代的健康
      // 连接上——最典型的是"旧 pc 的 failed 把新 pc 切成中继"。
      //
      // 漏网概率确实比 addViewer 那条低（removeViewer 里的 pc.close() 会把
      // connectionState 推到 'closed' 而非 'failed'，而下面的分支只认 'failed'），
      // 但既然已经建立了"代际校验"的心智模型，就全处统一，不留例外。
      const stalePc = () => peers.get(viewerId) !== entry || entry.pc !== pc;

      // 添加轨道
      // 编码参数取**当前**用户选择（每次建连都重新读，晚到的大屏也能吃到正确档位）。
      if (stream) {
        const params = readParams() || {};
        for (const track of stream.getTracks()) {
          const sender = pc.addTrack(track, stream);
          if (track.kind === 'video') {
            tuneSender(sender, {
              bitrate: params.bitrate,
              fps: params.fps,
            });
          }
        }
      }

      pc.onicecandidate = (e) => {
        if (!stalePc() && e.candidate) {
          signal.send({ type: 'ice', viewerId, candidate: e.candidate.toJSON() });
        }
      };

      pc.onconnectionstatechange = () => {
        if (stalePc()) return;   // 旧代 pc 的状态变化不得落到新 entry 上
        const st = pc.connectionState;
        if (st !== 'connected') {
          entry.liveness.stalledSince = entry.liveness.lastReport = 0;
        }
        bus.emit('peer-state', { viewerId, state: st, mode: entry.mode });
        if (st === 'connected') {
          clearTimeout(entry.fallbackTimer);
          // 从 disconnected 恢复：撤销待降级计时器
          clearTimeout(entry.disconnectTimer);
          entry.disconnectTimer = null;
          // 不要用 SDP 粗判：只要配置了 TURN，本地 SDP 必然含 `typ relay`，
          // 粗判会稳定返回一个错误答案（紧接着被异步精判覆盖，UI 先闪错再纠正）。
          // 这里先给中性态，等 getStats() 的真实候选对出来再定。
          if (entry.mode === 'connecting') {
            entry.mode = 'p2p-pending';
            bus.emit('peer-connected', { viewerId, mode: 'p2p-pending' });
          }
          detectPathAsync(pc).then((accurate) => {
            // 代际校验：getStats() 是异步的，回调返回时这条 entry 可能已被并发的
            // addViewer 顶掉（entry_A 被 removeViewer、peers 换成 entry_B）。
            // 若不加守卫，旧代 pc 的候选对判定结果会被贴到新代连接上
            // （bus.emit('peer-connected') 让 cast.html 把 viewerMap 的 mode 写成
            // 旧代值），UI 显示一条与实际不符的链路标签。与同函数
            // onconnectionstatechange / oniceconnectionstatechange 保持一致。
            if (stalePc()) return;
            if (accurate && entry.mode !== 'relay' && entry.mode !== 'failed') {
              entry.mode = accurate;
              bus.emit('peer-connected', { viewerId, mode: accurate });
            }
          });
        }
        // failed：确定不可恢复，立即降级
        if (st === 'failed') {
          clearTimeout(entry.fallbackTimer);
          clearTimeout(entry.disconnectTimer);
          entry.disconnectTimer = null;
          if (entry.mode !== 'relay' && entry.mode !== 'failed') {
            enableRelay(viewerId, 'P2P 失败');
          }
        }
        // disconnected：按规范是可恢复的瞬时态，Chrome 里通常几秒就回到 connected。
        // 立即降级等于把一次网络抖动升级成不可逆的中继切换，必须给宽限期。
        if (st === 'disconnected') {
          if (entry.mode !== 'relay' && entry.mode !== 'failed' && !entry.disconnectTimer) {
            entry.disconnectTimer = setTimeout(() => {
              entry.disconnectTimer = null;
              if (entry.mode !== 'relay' && entry.mode !== 'failed' &&
                  pc.connectionState === 'disconnected') {
                enableRelay(viewerId, 'P2P 连接中断');
              }
            }, DISCONNECT_GRACE_MS);
          }
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (stalePc()) return;   // 同上：旧代不得触发降级
        // ICE 层 failed 可信度高，立即降级
        if (pc.iceConnectionState === 'failed' && entry.mode !== 'relay' && entry.mode !== 'failed') {
          enableRelay(viewerId, 'ICE 协商失败');
        }
      };

      entry.liveness = { lastDecoded: -1, lastReport: 0, stalledSince: 0, decodedGrew: false };
      return pc;
    }

    /**
     * 开启这条观看端的中继：把画面经 WebSocket 二进制帧推给服务端。
     * 共享编码器只给已降级的观看端推送。
     */
    async function enableRelay(viewerId, reason) {
      const entry = peers.get(viewerId);
      if (!entry || entry.mode === 'relay' || entry.mode === 'failed') return;

      // 先把 pc 拆掉：中继不再需要它
      clearTimeout(entry.fallbackTimer);
      clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = null;
      entry.relayReason = reason;
      try { entry.pc && entry.pc.close(); } catch {}
      entry.pc = null;

      if (!stream || stream.getVideoTracks().every(t => t.readyState === 'ended')) {
        failRelay(viewerId, 'stream-gone');
        return;
      }

      // 已发出 WebM 首片后才加入的屏幕缺少初始化段，不能直接从中间解码。
      // 只在这种情况下重开共享流并通知已有中继端换源。首片发出前的加入可合并。
      const resync = sentChunks;
      let mime;
      try {
        mime = !sharedRecorder || resync ? startSharedRecorder() : sharedRecorder.mimeType;
      } catch {
        failRelay(viewerId, 'unsupported-mime');
        return;
      }
      entry.mode = 'relay';
      entry.relayActive = true;
      relayViewers.add(viewerId);
      bus.emit('peer-mode', { viewerId, mode: 'relay', reason });
      for (const id of resync ? relayViewers : [viewerId]) {
        signal.send({ type: 'relay-begin', viewerId: id, mime, reason: peers.get(id).relayReason });
      }
      bus.emit('peer-relay-start', { viewerId, mime });
    }

    // 中继模式下接收观看端回传的控制指令（预留，当前协议尚未启用）

    // 用 Object.assign 逐项挂载，保留 emitter 的 on/emit 引用。
    // 注意不要写 `return bus.__proto__ = {...bus, ...}`：那会改写 bus 的原型
    // 并返回一个与 bus 不同的对象，两者状态虽因闭包共享 map 而碰巧一致，
    // 但任何挂在 bus 上的普通属性都会失同步，是极危险的写法。
    Object.assign(bus, {
      setStream,

      setPaused,

      setRelayGroup(enabled) { relayGroup = enabled; },

      setTurn(t) { turnCfg = t; },

      /** 新观看端加入 → 建立一条连接并发起 offer */
      async addViewer(viewerId) {
        // 已存在同 id：说明是"大屏主动重建连接"（服务端复用了原 viewerId）。
        // 此时旧 PeerConnection 已经废了，必须先把它的资源收干净再重建，
        // 否则直接 return 会让大屏永远等不到新的 offer（画面冻结）。
        if (peers.has(viewerId)) removeViewer(viewerId);
        const entry = { pc: null, mode: 'connecting', relayActive: false };
        entry.seq = ++offerSeq;   // 本代 offer 的世代号，onAnswer 据此丢弃过期 answer
        peers.set(viewerId, entry);

        const pc = makePc(viewerId);

        // ---- 代际校验（与 viewer.js#onOffer 完全对称的防护） ----
        //
        // 本函数是 **async**，但调用点是**不 await** 的（cast.html 里
        // `host.addViewer(m.viewerId)`）。同一个 viewerId 在极短时间内
        // 被调用两次就会并发，第二条会把第一条刚放进去的 entry 顶掉：
        //
        //   T0  addViewer#1: peers.set(V1, entry_A); await pc_A.createOffer() 挂起
        //   T1  addViewer#2: peers.has(V1) → removeViewer(V1)（close 掉 pc_A）
        //                    peers.set(V1, entry_B); await pc_B.createOffer() 挂起
        //   T2  addViewer#1 恢复: pc_A.setLocalDescription() ← pc_A 已 close，抛错
        //       → catch → enableRelay(V1) 里 peers.get(V1) 拿到的是 **entry_B**
        //       → 把本该 P2P 直连的健康新连接误切到服务器中继
        //   T3  addViewer#2 恢复: pc_B 也已被 T2 的 enableRelay 关闭 → 同样落 catch
        //
        // 触发源是 README「已知冗余」记录的优雅重连路径，**每次都会**产生两条
        // viewer-joined：服务端 createRoom 复用时补发一条（rejoined: true），
        // 大屏收到 host-return 后主动 doJoin 又触发一条。两条是否真正并发取决于
        // 本地 createOffer() 与那一圈信令往返谁快 —— 通常 createOffer 更快，
        // 但主机页面主线程忙碌时就会反转。所以必须防护，不能靠时序侥幸。
        //
        // 校验语义：`peers.get(viewerId) !== entry` 为真即表示"本代已被弃用"。
        // 弃子链路要**静默退出**，绝不 enableRelay —— 它抛的错不是真错误。
        const stale = () => peers.get(viewerId) !== entry || entry.pc !== pc;

        try {
          const offer = await pc.createOffer({
            offerToReceiveVideo: false,
            offerToReceiveAudio: false,
          });
          if (stale()) return;

          await pc.setLocalDescription(offer);
          if (stale()) return;

          signal.send({ type: 'offer', viewerId, sdp: pc.localDescription, seq: entry.seq });
        } catch (e) {
          // 弃子连接抛错不是真错误，不该触发降级（见上方 T2 步）。
          if (stale()) return;
          enableRelay(viewerId, '创建 offer 失败');
          return;
        }

        // 超时兜底：还没连上就走中继
        entry.fallbackTimer = setTimeout(() => {
          // 同样的代际校验：定时器可能挂着时 entry 已被替换。
          if (stale()) return;
          if (entry.mode !== 'relay' && entry.mode !== 'failed' && pc.connectionState !== 'connected') {
            enableRelay(viewerId, 'P2P 超时未连通');
          }
        }, RELAY_FALLBACK_MS);

        bus.emit('peer-created', { viewerId });
      },

      /** 处理观看端 answer */
      async onAnswer(viewerId, sdp, seq) {
        const entry = peers.get(viewerId);
        if (!entry || !entry.pc) return;
        // 世代号校验：answer 必须回显**当前代** offer 的 seq。优雅重连路径下
        // 同一 viewerId 会连发两次 addViewer，旧代 answer 可能晚到 —— 若不拒绝，
        // 它会把新一代 pc 从 'have-local-offer' 推进到 'stable'，后续真 answer 的
        // setRemoteDescription 抛 InvalidStateError（被 catch 吞掉），链路永久卡在
        // 协商中（大屏看似一直 connecting）。seq 缺省（老协议/服务端旧版本）时
        // 不回退拒绝，保持向后兼容。
        if (seq != null && entry.seq !== seq) return;
        try {
          await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        } catch (e) {
          console.warn('setRemoteDescription 失败', e);
        }
      },

      /** 处理观看端 ICE */
      async onIce(viewerId, candidate) {
        const entry = peers.get(viewerId);
        if (!entry || !entry.pc || !candidate) return;
        // ⚠️ 与 viewer.js#onIce **同源**的时序问题，此处同样**未解决**。
        //
        // 从 `peers.get(viewerId)` 到 `entry.pc.addIceCandidate(...)` 之间
        // **没有 await**（下述 await 在它之后），所以 entry.pc 就是"消息到达
        // 那一刻的 pc" —— 加不加中间变量快照，行为完全一致。快照在这里
        // 同样是**防御性的零行为变更**，不要误以为竞态已被处理。
        //
        // 真正未解决的时序：大屏离开后**极短时间内**（同一 viewerId）又回来
        // （用户网络抖动中手速快，或服务端 viewer-left 与 viewer-joined
        // 挤在同一个 TCP 段到达）：
        //   t2  addViewer 重建 → 旧 PC_A 被 close()、peers 换成 entry_B
        //   t3  PC_A 的**尾批**候选到达（close() 只取消后续生成，
        //       已在服务端排队/转发的候选不会被召回）
        //       → entry.pc 是 PC_B → 候选加到新 PC 上
        //
        // 影响：sdpMid/sdpMLineIndex 不匹配，Chrome 直接忽略或抛
        // OperationError（被下面的 catch 吞掉）。新 offer 会带来完整的新候选集，
        // 丢几条旧候选最坏只是"打洞稍慢"，不会崩、不会画面冻结 —— **可接受**。
        // 要彻底消除需协议层加世代号（host 发 ice 时带 gen，接收端只在
        // gen 匹配时加），成本是协议加字段 + 服务端透传，收益不成比例，故不做。
        try {
          await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch { /* 候选乱序 / 加到已废弃 PC 时忽略 */ }
      },

      /** 观看端状态回报：用于更新链路存活的权威依据 */
      onViewerStatus(payload) {
        const entry = peers.get(payload && payload.viewerId);
        if (entry?.pc && entry.liveness) {
          checkLiveness(payload.viewerId, entry, payload.framesDecoded);
        }
        bus.emit('viewer-status', payload);
      },

      removeViewer,

      /**
       * 清空所有观看端连接，但保留已采集的 stream 与 turn 配置。
       *
       * 用于信令断线重连场景：服务端已 destroyRoom，房间里的大屏全部失联，
       * 传输层却仍持有这些 peer —— 不清理的话旧 viewerId 会永远挂在 peers 里，
       * 等旧大屏自动回归（复用同一房间码）时与新 id 叠加，统计长期虚高。
       *
       * 与 destroy() 的区别**不在于是否停流**（两者都不停本地媒体流，真正停流
       * 的是 cast.html#endSession 里对 stream.getTracks() 的那段独立清理），
       * 而在于对共享中继编码器的处置：
       *   - reset() 只逐条 removeViewer（幂等）+ stopSharedRecorderIfIdle()，
       *     空闲才停、sharedRecorder 引用保留，便于重连后复用；
       *   - destroy() 额外 peers.clear() + retireSharedRecorder()（强制停止并
       *     置空 sharedRecorder），是彻底的传输层销毁。
       */
      reset() {
        for (const id of [...peers.keys()]) removeViewer(id);
        relayViewers.clear();
        stopSharedRecorderIfIdle();
      },

      /** 更新所有连接的编码参数（画质切换用） */
      async retune(bitrate, fps) {
        for (const [, entry] of peers) {
          if (!entry.pc) continue;
          for (const sender of entry.pc.getSenders()) {
            if (sender.track && sender.track.kind === 'video') {
              await tuneSender(sender, { bitrate, fps });
            }
          }
        }
      },

      getPeers() { return peers; },

      destroy() {
        // 用闭包里的 removeViewer，而不是 this.removeViewer：
        // host 本身就是 bus，正常调用没问题，但一旦有人解构
        // `const { destroy } = host; destroy()`，this 就不是 bus 了，
        // 会静默失效。闭包引用没有这个隐患。
        for (const id of [...peers.keys()]) removeViewer(id);
        peers.clear();
        relayViewers.clear();
        retireSharedRecorder();
      },
    });

    // getter 不能用 Object.assign 挂载：那会把 getter 求值一次后按定值复制，
    // stats 将永远返回挂载瞬间的快照。必须用 defineProperties。
    Object.defineProperties(bus, {
      stats: {
        configurable: true,
        get() {
          const out = { total: peers.size, p2p: 0, relay: 0, connecting: 0, failed: 0 };
          for (const [, e] of peers) {
            // p2p-relay 是"经 TURN 中转的 P2P"：gradePath() 把它标为
            // 「TURN 中转」/ tone: warn，cast.html 的 updateModeTag() 也把它
            // 归入 hasRelay（那边修过同一个历史 bug，注释里写明"早期它落进
            // else 分支被聚合成 P2P 直连，与单条链路的标签自相矛盾"）。
            // 这里若也落进 else 被算成 p2p，与那两处自相矛盾。
            if (e.mode === 'relay' || e.mode === 'p2p-relay') out.relay++;
            else if (e.mode === 'failed') out.failed++;
            else if (e.mode === 'connecting' || e.mode === 'p2p-pending') out.connecting++;
            else out.p2p++;
          }
          return out;
        },
      },
      // 调试把手：当前在线大屏的 viewerId 列表。
      // 主要用于自动化测试断言"幽灵条目是否残留"——聚合计数无法区分
      // "1 台老设备"和"1 台幽灵"，必须看 id 集合。仅 ?debug=1 时有值。
      peerIds: {
        configurable: true,
        get() { return DEBUG ? [...peers.keys()] : null; },
      },
      // 调试把手：viewerId → mode 的只读映射。
      // 用途：并发 addViewer 的回归用例必须能读到**最终** mode，判断
      // 健康连接是否被误降级成 'relay'；stats 只有聚合计数，分不出是谁。
      // 返回的是**新对象**（每次 get 重建），调用方改它不影响内部 peers。
      peerModes: {
        configurable: true,
        get() {
          if (!DEBUG) return null;
          const out = {};
          for (const [id, e] of peers) out[id] = e.mode;
          return out;
        },
      },
    });

    // 方法型调试把手必须走 Object.assign —— 不能放进上面的 defineProperties：
    // defineProperties 只认描述符对象（get/set/value/...），直接写
    // `forceStall: (x) => ...` 会被当成一个"缺少 value/get 的描述符"而
    // **静默忽略**（不报错、属性不存在），是很容易踩的坑。
    if (DEBUG) {
      Object.assign(bus, {
        // 模拟连续收到相同解码数的报告，复用正常路径的暂停、连接和时长判定。
        forceStall(viewerId, secondsAgo) {
          const entry = peers.get(viewerId);
          if (!entry?.pc || !entry.liveness || entry.liveness.lastDecoded < 0) return false;
          const now = Date.now();
          entry.liveness.lastReport = now;
          entry.liveness.stalledSince = now - Math.max(1, secondsAgo || 20) * 1000;
          checkLiveness(viewerId, entry, entry.liveness.lastDecoded);
          return true;
        },
        /** 读某条 peer 的 liveness（断言用） */
        peerLiveness(viewerId) {
          const e = peers.get(viewerId);
          if (!e || !e.liveness) return null;
          const L = e.liveness;
          return {
            lastDecoded: L.lastDecoded,
            lastReport: L.lastReport,
            stalledSince: L.stalledSince,
            decodedGrew: L.decodedGrew,
          };
        },
        /** 读某条 peer 的 pc.connectionState（断言用；等 connected 需要它） */
        peerState(viewerId) {
          const e = peers.get(viewerId);
          return e && e.pc ? e.pc.connectionState : null;
        },
      });
    }

    return bus;
  }

  global.Cast.createHostTransport = createHostTransport;
})(window);
