/* ==========================================================================
   Light Smart TV - Samsung Tizen 3.0 Hardware AVPlay Engine + HTML5 Fallback
   v1.2.0 Stability Overhaul:
   - Balanced 4s/6s live buffer (auto-escalates to 6s/10s on choppy streams)
   - Removed STARTBITRATE=LOWEST (prevented Tizen 3.0 ABR stall loops)
   - Added session token guard + prepare/buffer/frozen-frame watchdogs
   - Removed synchronous avplay.getDuration() IPC spam inside oncurrentplaytime
   ========================================================================== */
(function (global) {
    'use strict';

    var NL = global.NuvioLive = global.NuvioLive || {};

    var useAvPlay = false;
    var videoEl = null;
    var currentChannel = null;
    var currentStreams = [];
    var currentStreamIdx = 0;
    var playState = 'idle'; // idle | loading | buffering | playing | paused | error
    var retryCount = 0;
    var zapTimer = null;
    var retryTimer = null;
    var prepareWatchdog = null;
    var bufferWatchdog = null;
    var stallWatchdog = null;
    var activeResolveReq = null;
    var playToken = 0;
    var safeBufferMode = false;
    var rebufferTimestamps = [];
    var lastPlayTimeMs = -1;
    var aspectMode = 'letterbox';
    var bufferMode = 'balanced';
    var listeners = [];
    var audioTracks = [];
    var activeAudioIdx = 0;
    var subtitleTracks = [];
    var activeSubIdx = -1;
    var currentTimeMs = 0;
    var durationMs = 0;
    var seekDebounceTimer = null;
    var pendingSeekDeltaMs = 0;

    function emit(type, payload) {
        for (var i = 0; i < listeners.length; i++) {
            try { listeners[i](type, payload); } catch (e) {}
        }
    }

    function setState(next, detail) {
        playState = next;
        emit('state', {
            state: next,
            detail: detail || '',
            channel: currentChannel,
            stream: currentStreams[currentStreamIdx] || null,
            streamIndex: currentStreamIdx,
            streamCount: currentStreams.length
        });
    }

    function clearWatchdogs() {
        if (prepareWatchdog) { clearTimeout(prepareWatchdog); prepareWatchdog = null; }
        if (bufferWatchdog) { clearTimeout(bufferWatchdog); bufferWatchdog = null; }
        if (stallWatchdog) { clearTimeout(stallWatchdog); stallWatchdog = null; }
    }

    function armPrepareWatchdog(token) {
        if (prepareWatchdog) clearTimeout(prepareWatchdog);
        prepareWatchdog = setTimeout(function () {
            prepareWatchdog = null;
            if (token !== playToken || !currentChannel) return;
            handleStreamFailure('Yayın bağlantısı zaman aşımına uğradı, yeniden deneniyor...', token);
        }, NL.CONFIG.AVPLAY_PREPARE_WATCHDOG_MS || 13000);
    }

    function getBufferProfile() {
        var modes = NL.CONFIG.BUFFER_MODES || {};
        return modes[bufferMode] || modes.balanced || {
            id: 'balanced',
            label: 'DENGELİ (4/6sn)',
            desc: '4sn açılış / 6sn devam; donma olursa otomatik 6/10sn kararlı tampona geçer',
            playSec: NL.CONFIG.AVPLAY_BUFFER_PLAY_SEC || 4,
            resumeSec: NL.CONFIG.AVPLAY_BUFFER_RESUME_SEC || 6,
            safePlaySec: NL.CONFIG.AVPLAY_BUFFER_SAFE_PLAY_SEC || 6,
            safeResumeSec: NL.CONFIG.AVPLAY_BUFFER_SAFE_RESUME_SEC || 10,
            timeoutSec: NL.CONFIG.AVPLAY_BUFFER_TIMEOUT_SEC || 15,
            autoEscalate: true,
            useSystemDefault: false
        };
    }

    function applyBufferMode(mode) {
        var modes = NL.CONFIG.BUFFER_MODES || {};
        var validMode = (mode && modes[mode]) ? mode : 'balanced';
        bufferMode = validMode;
        safeBufferMode = false;
        rebufferTimestamps = [];
        NL.storage.setPrefs({ bufferMode: bufferMode });
        emit('bufferMode', { mode: bufferMode, profile: getBufferProfile() });
        return bufferMode;
    }

    function cycleBufferMode() {
        var order = NL.CONFIG.BUFFER_MODE_ORDER || ['balanced', 'fast', 'stable', 'system'];
        var idx = order.indexOf(bufferMode);
        var next = order[(idx + 1) % order.length];
        return applyBufferMode(next);
    }

    function armBufferWatchdog(token) {
        if (bufferWatchdog) clearTimeout(bufferWatchdog);
        bufferWatchdog = setTimeout(function () {
            bufferWatchdog = null;
            if (token !== playToken || !currentChannel) return;
            if (playState === 'buffering' || playState === 'loading') {
                if (getBufferProfile().autoEscalate) safeBufferMode = true;
                handleStreamFailure('Arabellek takıldı, akış yenileniyor...', token);
            }
        }, NL.CONFIG.AVPLAY_BUFFER_WATCHDOG_MS || 16000);
    }

    function armStallWatchdog(token) {
        if (stallWatchdog) clearTimeout(stallWatchdog);
        stallWatchdog = setTimeout(function () {
            stallWatchdog = null;
            if (token !== playToken || !currentChannel || playState !== 'playing') return;
            // Stream stayed in 'playing' state with zero frame progression
            if (getBufferProfile().autoEscalate) safeBufferMode = true;
            handleStreamFailure('Yayın dondu, yeniden bağlanılıyor...', token);
        }, NL.CONFIG.AVPLAY_STALL_WATCHDOG_MS || 14000);
    }

    function recordRebuffer(token) {
        var profile = getBufferProfile();
        var now = NL.util.now();
        rebufferTimestamps.push(now);
        // Keep rebuffer events from the last 45 seconds
        var recent = [];
        for (var i = 0; i < rebufferTimestamps.length; i++) {
            if ((now - rebufferTimestamps[i]) <= 45000) recent.push(rebufferTimestamps[i]);
        }
        rebufferTimestamps = recent;

        // If the stream rebuffers 3+ times within 45s on auto-escalating mode, escalate to safe buffer
        if (profile.autoEscalate && !safeBufferMode && rebufferTimestamps.length >= 3) {
            safeBufferMode = true;
            rebufferTimestamps = [];
            retryCount = 0;
            setState('buffering', 'Akış kararlı tampona alınıyor...');
            clearWatchdogs();
            retryTimer = setTimeout(function () {
                if (token !== playToken) return;
                openCurrentStream(false);
            }, 250);
            return true;
        }
        return false;
    }

    function init() {
        var prefs = NL.storage.getPrefs();
        aspectMode = prefs.aspectMode || 'letterbox';
        bufferMode = (prefs.bufferMode && NL.CONFIG.BUFFER_MODES && NL.CONFIG.BUFFER_MODES[prefs.bufferMode])
            ? prefs.bufferMode
            : 'balanced';
        useAvPlay = NL.util.isTizen();
        videoEl = document.getElementById('html5-video');
        var avObj = document.getElementById('av-player');

        if (useAvPlay) {
            if (videoEl) videoEl.style.display = 'none';
            if (avObj) avObj.style.display = 'block';
            try {
                // Keep TV screen awake during live TV playback
                if (global.webapis && global.webapis.appcommon && global.webapis.appcommon.setScreenSaver) {
                    global.webapis.appcommon.setScreenSaver(global.webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_OFF);
                }
            } catch (e) {}
        } else {
            if (avObj) avObj.style.display = 'none';
            if (videoEl) {
                videoEl.style.display = 'block';
                bindHtml5Events();
            }
        }
    }

    function bindHtml5Events() {
        if (!videoEl) return;
        videoEl.addEventListener('waiting', function () {
            if (playState !== 'idle') setState('buffering', 'Arabelleğe alınıyor...');
        });
        videoEl.addEventListener('playing', function () {
            retryCount = 0;
            setState('playing', '');
        });
        videoEl.addEventListener('pause', function () {
            if (playState === 'playing') setState('paused', 'Duraklatıldı');
        });
        videoEl.addEventListener('timeupdate', function () {
            currentTimeMs = Math.floor((videoEl.currentTime || 0) * 1000);
            durationMs = (videoEl.duration && isFinite(videoEl.duration))
                ? Math.floor(videoEl.duration * 1000) : 0;
            emit('time', { currentMs: currentTimeMs, durationMs: durationMs });
        });
        videoEl.addEventListener('error', function () {
            handleStreamFailure('Yayın açılamadı (Tarayıcı önizlemesi HLS/MPEG-TS desteklemeyebilir; TV\'de AVPlay ile çalışır)', playToken);
        });
    }

    function clearTimers() {
        clearWatchdogs();
        if (zapTimer) { clearTimeout(zapTimer); zapTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
        if (activeResolveReq) {
            try { activeResolveReq.abort(); } catch (e) {}
            activeResolveReq = null;
        }
        pendingSeekDeltaMs = 0;
    }

    function stopHardware() {
        if (useAvPlay) {
            try {
                var st = global.webapis.avplay.getState();
                if (st !== 'NONE' && st !== 'IDLE') {
                    global.webapis.avplay.stop();
                }
            } catch (e) {}
            try {
                global.webapis.avplay.close();
            } catch (e2) {}
        } else if (videoEl) {
            try {
                videoEl.pause();
                videoEl.removeAttribute('src');
                videoEl.load();
            } catch (e3) {}
        }
    }

    // Pure display-mode apply without writing to localStorage on every channel open
    function applyDisplayMethodOnly(mode) {
        var m = mode || aspectMode || 'letterbox';
        if (useAvPlay) {
            try {
                var method = 'PLAYER_DISPLAY_MODE_LETTER_BOX';
                if (m === 'fill') method = 'PLAYER_DISPLAY_MODE_FULL_SCREEN';
                else if (m === 'original') method = 'PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO';
                global.webapis.avplay.setDisplayMethod(method);
            } catch (e) {}
        } else if (videoEl) {
            videoEl.style.objectFit = m === 'fill' ? 'cover' : 'contain';
        }
    }

    function applyAspectRatio(mode) {
        aspectMode = mode || 'letterbox';
        NL.storage.setPrefs({ aspectMode: aspectMode });
        applyDisplayMethodOnly(aspectMode);
        emit('aspect', { mode: aspectMode });
    }

    function cycleAspectRatio() {
        var order = ['letterbox', 'fill', 'original'];
        var idx = order.indexOf(aspectMode);
        var next = order[(idx + 1) % order.length];
        applyAspectRatio(next);
        return next;
    }

    function playChannel(channel, streamIndex, options) {
        if (!channel) return;
        playToken++;
        clearTimers();
        var opts = options || {};
        currentChannel = channel;
        currentStreams = (channel.streams || []).slice();
        currentStreamIdx = streamIndex || 0;
        retryCount = 0;
        safeBufferMode = false;
        rebufferTimestamps = [];
        lastPlayTimeMs = -1;
        currentTimeMs = 0;
        durationMs = 0;

        NL.store.recordRecent(channel.id);
        setState('loading', 'Kanala bağlanılıyor...');

        var launchToken = playToken;

        function beginLaunch() {
            if (launchToken !== playToken) return;
            // Free hardware decoder immediately so it tears down in parallel with any addon fetch
            stopHardware();

            // If channel comes from a Nuvio addon and streams aren't resolved yet,
            // start playback on the VERY FIRST stream returned without waiting for slow addons!
            if (channel.sourceType === 'addon' && currentStreams.length === 0) {
                setState('loading', 'Yayın bulunuyor...');
                var startedPlayback = false;
                activeResolveReq = NL.addonClient.resolveChannelStreams(
                    channel,
                    NL.store.getAllAddons(),
                    function onAllDone(err, allResolved) {
                        activeResolveReq = null;
                        if (launchToken !== playToken || currentChannel !== channel) return;
                        if (allResolved && allResolved.length > 0) {
                            channel.streams = allResolved.slice();
                            currentStreams = allResolved.slice();
                            if (!startedPlayback) {
                                startedPlayback = true;
                                currentStreamIdx = Math.min(currentStreamIdx, currentStreams.length - 1);
                                openCurrentStream(true);
                            } else {
                                setState(playState, '');
                            }
                        } else if (!startedPlayback) {
                            setState('error', 'Bu kanal için aktif yayın bulunamadı');
                        }
                    },
                    function onFirstStream(firstBatch) {
                        if (launchToken !== playToken || currentChannel !== channel || startedPlayback) return;
                        startedPlayback = true;
                        channel.streams = firstBatch.slice();
                        currentStreams = firstBatch.slice();
                        currentStreamIdx = Math.min(currentStreamIdx, currentStreams.length - 1);
                        openCurrentStream(true);
                    }
                );
            } else {
                openCurrentStream(true);
            }
        }

        // Only debounce rapid CH+/CH- zapping; direct clicks start with 0ms delay
        if (opts.debounce) {
            zapTimer = setTimeout(function () {
                zapTimer = null;
                beginLaunch();
            }, NL.CONFIG.ZAP_DEBOUNCE_MS);
        } else {
            beginLaunch();
        }
    }

    function switchStream(index) {
        if (!currentStreams || index < 0 || index >= currentStreams.length) return;
        playToken++;
        clearTimers();
        currentStreamIdx = index;
        retryCount = 0;
        safeBufferMode = false;
        rebufferTimestamps = [];
        openCurrentStream(false);
    }

    function openCurrentStream(alreadyStopped) {
        var st = currentStreams[currentStreamIdx];
        if (!st || !st.url) {
            setState('error', 'Geçerli yayın bağlantısı yok');
            return;
        }
        clearWatchdogs();
        var token = ++playToken;
        lastPlayTimeMs = -1;
        currentTimeMs = 0;
        durationMs = 0;

        setState('loading', (st.source || 'Yayın') + ' bağlanılıyor...');
        if (!alreadyStopped) {
            stopHardware();
        }

        if (useAvPlay) {
            openWithAvPlay(st, token);
        } else {
            openWithHtml5(st);
        }
    }

    function openWithAvPlay(stream, token) {
        var avplay = global.webapis.avplay;
        try {
            avplay.open(stream.url);
            avplay.setDisplayRect(0, 0, 1920, 1080);
            applyDisplayMethodOnly(aspectMode);

            // Apply selected Tizen 3.0 AVPlay buffering profile
            var profile = getBufferProfile();
            if (!profile.useSystemDefault) {
                var useSafe = !!(safeBufferMode && profile.autoEscalate);
                var playBuf = useSafe ? profile.safePlaySec : profile.playSec;
                var resumeBuf = useSafe ? profile.safeResumeSec : profile.resumeSec;
                try {
                    avplay.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', playBuf);
                    avplay.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', resumeBuf);
                } catch (bErr) {}
            }

            try {
                if (typeof avplay.setTimeoutForBuffering === 'function') {
                    avplay.setTimeoutForBuffering(profile.timeoutSec || NL.CONFIG.AVPLAY_BUFFER_TIMEOUT_SEC || 15);
                }
            } catch (tErr) {}

            // Apply custom headers (User-Agent / Referer) if provided by M3U or Nuvio Addon
            if (stream.headers) {
                try {
                    if (stream.headers['User-Agent'] || stream.headers['user-agent']) {
                        avplay.setStreamingProperty('USER_AGENT', stream.headers['User-Agent'] || stream.headers['user-agent']);
                    }
                    var customPairs = [];
                    for (var hk in stream.headers) {
                        if (Object.prototype.hasOwnProperty.call(stream.headers, hk) && hk.toLowerCase() !== 'user-agent') {
                            customPairs.push(hk + ':' + stream.headers[hk]);
                        }
                    }
                    if (customPairs.length > 0) {
                        avplay.setStreamingProperty('CUSTOM_HEADER', customPairs.join('\r\n'));
                    }
                } catch (hErr) {}
            }

            avplay.setListener({
                onbufferingstart: function () {
                    if (token !== playToken) return;
                    if (stallWatchdog) { clearTimeout(stallWatchdog); stallWatchdog = null; }
                    if (playState === 'playing') {
                        if (recordRebuffer(token)) return;
                    }
                    setState('buffering', 'Arabelleğe alınıyor...');
                    armBufferWatchdog(token);
                },
                onbufferingprogress: function (percent) {
                    if (token !== playToken) return;
                    setState('buffering', 'Yükleniyor %' + percent);
                    armBufferWatchdog(token);
                },
                onbufferingcomplete: function () {
                    if (token !== playToken) return;
                    if (bufferWatchdog) { clearTimeout(bufferWatchdog); bufferWatchdog = null; }
                    retryCount = 0;
                    setState('playing', '');
                    armStallWatchdog(token);
                },
                onstreamcompleted: function () {
                    if (token !== playToken) return;
                    handleStreamFailure('Canlı yayın akışı kesildi, yeniden bağlanılıyor...', token);
                },
                oncurrentplaytime: function (ms) {
                    if (token !== playToken) return;
                    var t = Number(ms) || 0;
                    currentTimeMs = t;
                    if (t !== lastPlayTimeMs) {
                        lastPlayTimeMs = t;
                        if (playState !== 'playing') {
                            if (bufferWatchdog) { clearTimeout(bufferWatchdog); bufferWatchdog = null; }
                            retryCount = 0;
                            setState('playing', '');
                        }
                        armStallWatchdog(token);
                    }
                    emit('time', { currentMs: currentTimeMs, durationMs: durationMs });
                },
                onerror: function (errType) {
                    if (token !== playToken) return;
                    handleStreamFailure('AVPlay hatası: ' + errType, token);
                },
                onevent: function () {}
            });

            armPrepareWatchdog(token);

            avplay.prepareAsync(function () {
                if (token !== playToken) return;
                if (prepareWatchdog) { clearTimeout(prepareWatchdog); prepareWatchdog = null; }
                try {
                    avplay.play();
                    retryCount = 0;
                    setState('playing', '');
                    armStallWatchdog(token);
                    setTimeout(function () {
                        if (token !== playToken) return;
                        refreshAvPlayMeta();
                    }, 150);
                } catch (playErr) {
                    handleStreamFailure('Oynatma başlatılamadı', token);
                }
            }, function (prepErr) {
                if (token !== playToken) return;
                if (prepareWatchdog) { clearTimeout(prepareWatchdog); prepareWatchdog = null; }
                handleStreamFailure('Yayın hazırlanamadı (' + (prepErr && prepErr.name ? prepErr.name : 'Hata') + ')', token);
            });
        } catch (err) {
            handleStreamFailure('AVPlay açılamadı: ' + (err.message || err), token);
        }
    }

    function openWithHtml5(stream) {
        if (!videoEl) return;
        try {
            videoEl.src = stream.url;
            videoEl.load();
            var p = videoEl.play();
            if (p && typeof p.catch === 'function') {
                p.catch(function () {
                    setState('error', 'Masaüstü önizlemede bu HLS/TS yayını tarayıcı tarafından oynatılamadı (Tizen TV\'de AVPlay donanımda açar)');
                });
            }
        } catch (e) {
            setState('error', 'Video başlatılamadı');
        }
    }

    function handleStreamFailure(reason, token) {
        if (!currentChannel) return;
        if (token !== undefined && token !== playToken) return;
        clearWatchdogs();
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }

        // Ensure native decoder is cleanly released before failover/retry
        stopHardware();

        // If there is another stream source on this channel, failover fast on first failure
        if (currentStreams.length > 1 && retryCount === 0 && (currentStreamIdx + 1) < currentStreams.length) {
            currentStreamIdx++;
            setState('loading', 'Yedek yayına geçiliyor (' + (currentStreamIdx + 1) + '/' + currentStreams.length + ')...');
            var failTok = playToken;
            retryTimer = setTimeout(function () {
                if (failTok !== playToken) return;
                openCurrentStream(true);
            }, 400);
            return;
        }

        // Retry with escalated safe buffer on Tizen
        if (useAvPlay && retryCount < NL.CONFIG.STREAM_MAX_RETRIES) {
            retryCount++;
            if (retryCount >= 2 && getBufferProfile().autoEscalate) safeBufferMode = true;
            setState('buffering', 'Yeniden bağlanılıyor (' + retryCount + '/' + NL.CONFIG.STREAM_MAX_RETRIES + ')...');
            var retryTok = playToken;
            retryTimer = setTimeout(function () {
                if (retryTok !== playToken) return;
                openCurrentStream(true);
            }, NL.CONFIG.STREAM_RECONNECT_DELAY_MS || 2000);
            return;
        }
        setState('error', reason || 'Yayın açılamadı');
    }

    function refreshAvPlayMeta() {
        audioTracks = [];
        subtitleTracks = [];
        activeAudioIdx = 0;
        activeSubIdx = -1;
        if (!useAvPlay) return;
        try {
            durationMs = Number(global.webapis.avplay.getDuration()) || 0;
        } catch (dErr) {}
        try {
            var tracks = global.webapis.avplay.getTotalTrackInfo() || [];
            for (var i = 0; i < tracks.length; i++) {
                var t = tracks[i];
                var extra = {};
                try { extra = JSON.parse(t.extra_info || '{}'); } catch (e) {}
                var lang = extra.language || extra.track_lang || ('Parça ' + t.index);
                if (t.type === 'AUDIO') {
                    audioTracks.push({ index: t.index, label: lang.toUpperCase() });
                } else if (t.type === 'TEXT') {
                    subtitleTracks.push({ index: t.index, label: lang.toUpperCase() });
                }
            }
        } catch (e2) {}
    }

    function cycleAudioTrack() {
        if (!useAvPlay || audioTracks.length <= 1) return null;
        activeAudioIdx = (activeAudioIdx + 1) % audioTracks.length;
        var track = audioTracks[activeAudioIdx];
        try {
            global.webapis.avplay.setSelectTrack('AUDIO', track.index);
            return track.label;
        } catch (e) {
            return null;
        }
    }

    function togglePause() {
        if (useAvPlay) {
            try {
                var st = global.webapis.avplay.getState();
                if (st === 'PLAYING') {
                    if (stallWatchdog) { clearTimeout(stallWatchdog); stallWatchdog = null; }
                    global.webapis.avplay.pause();
                    setState('paused', 'Duraklatıldı');
                } else if (st === 'PAUSED') {
                    global.webapis.avplay.play();
                    setState('playing', '');
                    armStallWatchdog(playToken);
                }
            } catch (e) {}
        } else if (videoEl) {
            if (videoEl.paused) { videoEl.play(); setState('playing', ''); }
            else { videoEl.pause(); setState('paused', 'Duraklatıldı'); }
        }
    }

    function executeHardwareSeek(deltaMs, callback) {
        if (!deltaMs) return;
        if (useAvPlay) {
            var avplay = global.webapis.avplay;
            try {
                var st = avplay.getState();
                if (st !== 'PLAYING' && st !== 'PAUSED' && st !== 'READY') {
                    if (callback) callback(new Error('Oynatıcı sarma için hazır değil'));
                    return;
                }
                try { durationMs = Number(avplay.getDuration()) || durationMs; } catch (dE) {}
                var absMs = Math.abs(deltaMs);
                var onOk = function () {
                    if (callback) callback(null);
                };
                var onFail = function () {
                    if (durationMs > 0) {
                        var target = NL.util.clamp(currentTimeMs + deltaMs, 0, Math.max(0, durationMs - 1000));
                        try {
                            avplay.seekTo(target, onOk, function (err2) {
                                if (callback) callback(err2 || new Error('Bu canlı yayın ileri/geri sarmayı desteklemiyor'));
                            });
                            return;
                        } catch (e2) {}
                    }
                    if (callback) callback(new Error('Bu canlı yayın ileri/geri sarmayı desteklemiyor'));
                };

                if (deltaMs > 0) {
                    avplay.jumpForward(absMs, onOk, onFail);
                } else {
                    avplay.jumpBackward(absMs, onOk, onFail);
                }
            } catch (err) {
                if (callback) callback(err);
            }
        } else if (videoEl) {
            try {
                var targetSec = (videoEl.currentTime || 0) + (deltaMs / 1000);
                if (videoEl.seekable && videoEl.seekable.length > 0) {
                    var minS = videoEl.seekable.start(0);
                    var maxS = videoEl.seekable.end(videoEl.seekable.length - 1);
                    targetSec = NL.util.clamp(targetSec, minS, maxS);
                } else if (videoEl.duration && isFinite(videoEl.duration)) {
                    targetSec = NL.util.clamp(targetSec, 0, videoEl.duration);
                } else {
                    targetSec = Math.max(0, targetSec);
                }
                videoEl.currentTime = targetSec;
                if (callback) callback(null);
            } catch (e3) {
                if (callback) callback(new Error('Bu yayında sarma desteklenmiyor'));
            }
        }
    }

    // Accumulating debounced seek so rapid FF/RW clicks feel instant and safe on Tizen 3.0
    function seekBy(deltaSec, onPreview, onComplete) {
        if (!currentChannel) return;
        pendingSeekDeltaMs += (deltaSec * 1000);
        if (onPreview) onPreview(Math.round(pendingSeekDeltaMs / 1000), currentTimeMs, durationMs);
        if (seekDebounceTimer) clearTimeout(seekDebounceTimer);
        seekDebounceTimer = setTimeout(function () {
            var totalDelta = pendingSeekDeltaMs;
            pendingSeekDeltaMs = 0;
            seekDebounceTimer = null;
            executeHardwareSeek(totalDelta, function (err) {
                if (onComplete) onComplete(err, Math.round(totalDelta / 1000));
            });
        }, 420);
    }

    function seekToLive() {
        if (!currentChannel) return;
        if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
        pendingSeekDeltaMs = 0;
        if (useAvPlay && durationMs > 0) {
            try {
                global.webapis.avplay.seekTo(Math.max(0, durationMs - 2000), function () {}, function () {
                    reconnect();
                });
                return;
            } catch (e) {}
        }
        reconnect();
    }

    function reconnect() {
        if (!currentChannel) return;
        retryCount = 0;
        rebufferTimestamps = [];
        currentTimeMs = 0;
        durationMs = 0;
        openCurrentStream(false);
    }

    function stop() {
        playToken++;
        clearTimers();
        stopHardware();
        currentTimeMs = 0;
        durationMs = 0;
        lastPlayTimeMs = -1;
        setState('idle', '');
    }

    NL.player = {
        init: init,
        playChannel: playChannel,
        switchStream: switchStream,
        seekBy: seekBy,
        seekToLive: seekToLive,
        reconnect: reconnect,
        stop: stop,
        togglePause: togglePause,
        cycleAspectRatio: cycleAspectRatio,
        applyAspectRatio: applyAspectRatio,
        cycleBufferMode: cycleBufferMode,
        applyBufferMode: applyBufferMode,
        cycleAudioTrack: cycleAudioTrack,
        getTimeInfo: function () { return { currentMs: currentTimeMs, durationMs: durationMs }; },
        getAspectMode: function () { return aspectMode; },
        getBufferMode: function () { return bufferMode; },
        getBufferProfile: getBufferProfile,
        getAudioTracks: function () { return audioTracks; },
        getState: function () { return playState; },
        getCurrentChannel: function () { return currentChannel; },
        getCurrentStreams: function () { return currentStreams; },
        getCurrentStreamIndex: function () { return currentStreamIdx; },
        onEvent: function (fn) {
            if (typeof fn === 'function') listeners.push(fn);
        }
    };
})(window);
