/* global YT */
(function () {
	'use strict';

	const startBtn = document.getElementById('startBtn');
	const prevBtn = document.getElementById('prevBtn');
	const nextBtn = document.getElementById('nextBtn');
	const statusEl = document.getElementById('status');
	const songTitleEl = document.getElementById('songTitle');
	const semiBoostBtn = document.getElementById('semiBoostBtn');
	const finalBoostBtn = document.getElementById('finalBoostBtn');

	let player = null;
	let stopTimeoutId = null;
	let lastPlannedStopMs = null;
	let isReady = false;
	let pendingRandomDurationSeconds = null;
	let consecutiveSkips = 0;
	const resumeByVideoId = Object.create(null);
	let nextRoundOverride = null; // {min: number, max: number} applied once on next Start

	const urlParams = new URLSearchParams(location.search);
	const storedKey = localStorage.getItem('ytKey') || '';
	const ytKey = urlParams.get('ytKey') || storedKey || '';
	if (urlParams.get('ytKey')) {
		localStorage.setItem('ytKey', urlParams.get('ytKey'));
	}

	// Playlist now uses your provided YouTube URLs (extracted video IDs)
	const playlist = [
		{ title: 'Kala Chashma', id: 'k4yXQkG2s1E', query: 'Kala Chashma official video' },
		{ title: 'Zingaat', id: 'luhVm60Wiro', query: 'Zingaat Marathi official video' },
		{ title: 'Chava', id: 'x2J1qbndOmU', query: 'Chava Marathi song official' },
		{ title: 'Tashyacha Aawaz', id: '6M3Qb1Giu0s', query: 'Tashyacha Aawaz Marathi song official' },
		{ title: 'Bangle Bangari', id: 'CgH2nhSVXLw', query: 'Bangle Bangari Marathi song official' },
		{ title: 'Breakup', id: 'hAB2MptEqWQ', query: 'Breakup official song' },
		{ title: 'Bring It On', id: 'Z6U3tVjHcUI', query: 'Bring It On song official' },
		{ title: 'Lallati Bandar', id: 'tF6m9cNH894', query: 'Lallati Bandar Marathi song official' },
		{ title: 'Rajgiryach Ladu', id: 'JuP4VBMbkvM', query: 'Rajgiryach Ladu Marathi song' },
	];
	let currentIndex = 0;

	function setStatus(message) {
		statusEl.textContent = message;
	}

	function cryptoRandomIntInclusive(min, max) {
		const range = max - min + 1;
		if (range <= 0) throw new Error('Invalid range');
		const maxUnbiased = Math.floor(0xffffffff / range) * range - 1;
		let x = 0;
		const array = new Uint32Array(1);
		do {
			crypto.getRandomValues(array);
			x = array[0];
		} while (x > maxUnbiased);
		return min + (x % range);
	}

	function planAndDisplayStop(seconds) {
		lastPlannedStopMs = seconds * 1000;
		// Do not reveal the seconds in UI
		setStatus('Music playing…');
	}

	function clearPlannedStop() {
		lastPlannedStopMs = null;
		if (stopTimeoutId !== null) {
			clearTimeout(stopTimeoutId);
			stopTimeoutId = null;
		}
	}

	function updateNowPlaying() {
		const item = playlist[currentIndex];
		songTitleEl.textContent = item?.title || '—';
	}

	function getCurrentVideoId() {
		try {
			const data = player?.getVideoData?.();
			return data?.video_id || '';
		} catch (e) {
			return '';
		}
	}

	function ensurePlayer() {
		if (player) return player;
		player = new YT.Player('player', {
			height: '390',
			width: '640',
			videoId: '',
			playerVars: {
				playsinline: 1,
				controls: 1,
				modestbranding: 1,
				rel: 0
			},
			events: {
				onReady: () => {
					isReady = true;
					setStatus('Player ready.');
				},
				onError: (e) => {
					if (e && (e.data === 150 || e.data === 101 || e.data === 100 || e.data === 5 || e.data === 2)) {
						handlePlaybackError(e.data);
					} else {
						setStatus(`Player error: ${e?.data ?? 'unknown'}`);
					}
				},
				onStateChange: (ev) => {
					if (ev.data === YT.PlayerState.PLAYING) {
						if (pendingRandomDurationSeconds !== null && stopTimeoutId === null) {
							planAndDisplayStop(pendingRandomDurationSeconds);
							stopTimeoutId = setTimeout(autoStop, pendingRandomDurationSeconds * 1000);
							pendingRandomDurationSeconds = null;
						}
					}
					if (ev.data === YT.PlayerState.ENDED) {
						// When a song ends naturally during a round, continue with next track immediately
						const vid = getCurrentVideoId();
						if (vid) resumeByVideoId[vid] = 0;
						currentIndex = (currentIndex + 1) % playlist.length;
						updateNowPlaying();
						// Keep current round timer intact; just advance playback
						loadCurrentSongInternal(true, true);
					}
				}
			}
		});
		return player;
	}

	async function handlePlaybackError(code) {
		const item = playlist[currentIndex];
		// Try to resolve an alternate embeddable version for this track without resetting the timer
		if (ytKey && (item?.query || item?.title)) {
			try {
				const q = item.query || item.title;
				const altId = await resolveEmbeddableIdByQuery(q);
				if (altId && altId !== item.id) {
					const oldId = item.id;
					item.id = altId;
					if (oldId && resumeByVideoId[oldId] && !resumeByVideoId[altId]) {
						resumeByVideoId[altId] = resumeByVideoId[oldId];
					}
					setStatus('Found alternate upload. Playing…');
					// Preserve the current round timer
					loadCurrentSongInternal(true, true);
					return;
				}
			} catch {}
		}
		// Fallback: stop the round and move to next (paused), waiting for user input
		consecutiveSkips += 1;
		clearPlannedStop();
		pendingRandomDurationSeconds = null;
		if (consecutiveSkips >= playlist.length) {
			setStatus('No embeddable tracks available. Use Prev/Next to choose.');
			return;
		}
		setStatus('Track unavailable. Moved to next. Press Start Music.');
		nextSong(false);
	}

	window.onYouTubeIframeAPIReady = function () {
		ensurePlayer();
		updateNowPlaying();
		loadCurrentSong(false);
	};

	async function resolveEmbeddableIdByQuery(query) {
		if (!ytKey || !query) return '';
		try {
			const base = 'https://www.googleapis.com/youtube/v3/search';
			const params = new URLSearchParams({
				part: 'snippet',
				q: query,
				type: 'video',
				maxResults: '5',
				videoEmbeddable: 'true',
				key: ytKey
			}).toString();
			const res = await fetch(`${base}?${params}`);
			const data = await res.json();
			const id = data?.items?.[0]?.id?.videoId || '';
			return id;
		} catch (e) {
			return '';
		}
	}

	async function loadCurrentSong(autoplay) {
		return loadCurrentSongInternal(autoplay, false);
	}

	async function loadCurrentSongInternal(autoplay, preserveTimer) {
		const item = playlist[currentIndex];
		updateNowPlaying();
		if (!preserveTimer) {
			clearPlannedStop();
		}
		if (!item) return;
		ensurePlayer();
		let idToPlay = item.id;
		if (!idToPlay && item.query) {
			idToPlay = await resolveEmbeddableIdByQuery(item.query);
		}
		if (idToPlay) {
			const resumeSeconds = Math.floor(resumeByVideoId[idToPlay] || 0);
			const startSeconds = Math.max(10, resumeSeconds);
			player.loadVideoById({ videoId: idToPlay, startSeconds });
			if (!autoplay) {
				try { player.pauseVideo(); } catch {}
				setStatus('Loaded. Press Start Music to begin.');
			} else {
				setStatus('Playing…');
			}
		} else {
			// Could not resolve a playable ID. Move to next, paused.
			setStatus('Track not available. Ready on next. Press Start Music.');
			nextSong(false);
		}
	}

	function nextSong(autoPlayAfterSkip = false) {
		currentIndex = (currentIndex + 1) % playlist.length;
		updateNowPlaying();
		if (autoPlayAfterSkip) {
			loadCurrentSong(true);
		} else {
			loadCurrentSong(false);
		}
	}

	function prevSong() {
		currentIndex = (currentIndex - 1 + playlist.length) % playlist.length;
		consecutiveSkips = 0;
		loadCurrentSong(false);
	}

	function autoStop() {
		if (!player) return;
		try {
			const vid = getCurrentVideoId();
			if (vid) {
				const t = Math.floor(player.getCurrentTime?.() || 0);
				resumeByVideoId[vid] = t;
			}
		} catch {}
		try { player.pauseVideo(); } catch {}
		setStatus('Music stopped!');
		clearPlannedStop();
	}

	function startMusic() {
		try {
			const item = playlist[currentIndex];
			if (!item) return;
			consecutiveSkips = 0;
			clearPlannedStop();
			const range = nextRoundOverride || { min: 60, max: 90 };
			pendingRandomDurationSeconds = cryptoRandomIntInclusive(range.min, range.max);
			nextRoundOverride = null; // one-time use
			loadCurrentSong(true);
		} catch (e) {
			setStatus(`Could not start music: ${e?.message ?? e}`);
		}
	}

	prevBtn.addEventListener('click', prevSong);
	nextBtn.addEventListener('click', () => { consecutiveSkips = 0; nextSong(false); });
	startBtn.addEventListener('click', startMusic);
	semiBoostBtn?.addEventListener('click', () => { nextRoundOverride = { min: 90, max: 120 }; setStatus('Semifinal boost armed. Press Start Music.'); });
	finalBoostBtn?.addEventListener('click', () => { nextRoundOverride = { min: 120, max: 150 }; setStatus('Final boost armed. Press Start Music.'); });

	document.addEventListener('keydown', (ev) => {
		if (ev.code === 'ArrowRight') { consecutiveSkips = 0; nextSong(false); }
		if (ev.code === 'ArrowLeft') { prevSong(); }
		if (ev.code === 'Space') {
			ev.preventDefault();
			startMusic();
		}
	});
})(); 