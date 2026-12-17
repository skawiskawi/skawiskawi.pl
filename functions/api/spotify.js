const TOKEN_ENDPOINT = 'https://accounts.spotify.com/api/token';
const NOW_PLAYING_ENDPOINT = 'https://api.spotify.com/v1/me/player/currently-playing';
const RECENTLY_PLAYED_ENDPOINT = 'https://api.spotify.com/v1/me/player/recently-played?limit=1';
const SPOTIFY_AUDIO_FEATURES_ENDPOINT = 'https://api.spotify.com/v1/audio-features/';
const RECCOBEATS_FEATURES_ENDPOINT = 'https://api.reccobeats.com/v1/audio-features';
const DEEZER_ISRC_ENDPOINT = 'https://api.deezer.com/track/isrc:';
const DEEZER_SEARCH_ENDPOINT = 'https://api.deezer.com/search';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-cache, no-store, must-revalidate'
};

const trackRhythmCache = new Map();
let spotifyAudioFeaturesBlocked = false;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeBpm(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 40 || n > 240) return null;
  return Math.round(n * 10) / 10;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveTrackRhythm(track, authHeaders, context) {
  const fallback = { tempo: 120, energy: 0.65, danceability: 0.65, bpmSource: 'default' };
  try {
    const trackId = track?.id;
    if (!trackId) return fallback;

    if (trackRhythmCache.has(trackId)) {
      return trackRhythmCache.get(trackId);
    }

    const hasEdgeCache = typeof caches !== 'undefined' && caches.default;
    const cacheKey = `https://skawiskawi.pl/__bpm_cache/${encodeURIComponent(trackId)}`;
    if (hasEdgeCache) {
      try {
        const cachedResp = await caches.default.match(cacheKey);
        if (cachedResp) {
          const cachedData = await cachedResp.json();
          if (cachedData && normalizeBpm(cachedData.tempo)) {
            if (trackRhythmCache.size >= 120) {
              const oldestKey = trackRhythmCache.keys().next().value;
              if (oldestKey !== undefined) trackRhythmCache.delete(oldestKey);
            }
            trackRhythmCache.set(trackId, cachedData);
            return cachedData;
          }
        }
      } catch {
        // Ignore edge cache read failures
      }
    }

    const startMs = Date.now();
    const isrc = track?.external_ids?.isrc || '';
    const title = track?.name || '';
    const primaryArtist = track?.artists?.[0]?.name || '';
    let result = null;

    // Tier 1: Spotify Audio Features (works for grandfathered extended-quota apps)
    if (!spotifyAudioFeaturesBlocked) {
      const spRes = await fetchJsonWithTimeout(
        `${SPOTIFY_AUDIO_FEATURES_ENDPOINT}${encodeURIComponent(trackId)}`,
        { headers: authHeaders }
      );
      if (spRes.status === 403) {
        spotifyAudioFeaturesBlocked = true;
      } else if (spRes.ok && spRes.data) {
        const tempo = normalizeBpm(spRes.data.tempo);
        if (tempo) {
          result = {
            tempo,
            energy: clamp(Number.isFinite(spRes.data.energy) ? spRes.data.energy : 0.65, 0.2, 1),
            danceability: clamp(Number.isFinite(spRes.data.danceability) ? spRes.data.danceability : 0.65, 0.2, 1),
            bpmSource: 'spotify'
          };
        }
      }
    }

    // Tier 2 + Tier 3a in parallel: ReccoBeats Public API & Deezer ISRC lookup
    if (!result) {
      const idsParam = isrc ? `${trackId},${isrc}` : trackId;
      const reccoPromise = fetchJsonWithTimeout(
        `${RECCOBEATS_FEATURES_ENDPOINT}?ids=${encodeURIComponent(idsParam)}`,
        { headers: { Accept: 'application/json' } }
      );
      const deezerIsrcPromise = isrc
        ? fetchJsonWithTimeout(`${DEEZER_ISRC_ENDPOINT}${encodeURIComponent(isrc)}`)
        : Promise.resolve(null);

      const [rbRes, dzIsrcRes] = await Promise.all([reccoPromise, deezerIsrcPromise]);

      const content = Array.isArray(rbRes?.data?.content) ? rbRes.data.content : [];
      for (const item of content) {
        const tempo = normalizeBpm(item?.tempo);
        if (tempo) {
          result = {
            tempo,
            energy: clamp(Number.isFinite(item.energy) ? item.energy : 0.65, 0.2, 1),
            danceability: clamp(Number.isFinite(item.danceability) ? item.danceability : 0.65, 0.2, 1),
            bpmSource: 'reccobeats'
          };
          break;
        }
      }

      if (!result && dzIsrcRes && dzIsrcRes.ok && dzIsrcRes.data && !dzIsrcRes.data.error) {
        const tempo = normalizeBpm(dzIsrcRes.data.bpm);
        if (tempo) {
          const energy = typeof dzIsrcRes.data.gain === 'number' && Number.isFinite(dzIsrcRes.data.gain)
            ? clamp(0.35 + (-dzIsrcRes.data.gain) / 16, 0.35, 0.95)
            : 0.65;
          result = {
            tempo,
            energy,
            danceability: 0.65,
            bpmSource: 'deezer'
          };
        }
      }
    }

    // Tier 3b: Deezer artist/title search fallback if fast budget remains
    if (!result && title && primaryArtist && (Date.now() - startMs) < 900) {
      const q = `artist:"${primaryArtist}" track:"${title}"`;
      const dzSearchRes = await fetchJsonWithTimeout(
        `${DEEZER_SEARCH_ENDPOINT}?q=${encodeURIComponent(q)}&limit=1`
      );
      const matchedId = dzSearchRes.ok ? dzSearchRes.data?.data?.[0]?.id : null;
      if (matchedId) {
        const dzTrackRes = await fetchJsonWithTimeout(
          `https://api.deezer.com/track/${encodeURIComponent(matchedId)}`
        );
        if (dzTrackRes.ok && dzTrackRes.data && !dzTrackRes.data.error) {
          const tempo = normalizeBpm(dzTrackRes.data.bpm);
          if (tempo) {
            const energy = typeof dzTrackRes.data.gain === 'number' && Number.isFinite(dzTrackRes.data.gain)
              ? clamp(0.35 + (-dzTrackRes.data.gain) / 16, 0.35, 0.95)
              : 0.65;
            result = {
              tempo,
              energy,
              danceability: 0.65,
              bpmSource: 'deezer'
            };
          }
        }
      }
    }

    if (!result) {
      result = fallback;
    }

    if (trackRhythmCache.size >= 120) {
      const oldestKey = trackRhythmCache.keys().next().value;
      if (oldestKey !== undefined) trackRhythmCache.delete(oldestKey);
    }
    trackRhythmCache.set(trackId, result);

    if (hasEdgeCache) {
      try {
        const maxAge = result.bpmSource === 'default' ? 300 : 86400;
        const putPromise = caches.default.put(
          cacheKey,
          new Response(JSON.stringify(result), {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${maxAge}`
            }
          })
        ).catch(() => {});
        if (typeof context?.waitUntil === 'function') {
          context.waitUntil(putPromise);
        }
      } catch {
        // Ignore edge cache write failures
      }
    }

    return result;
  } catch {
    return fallback;
  }
}

async function getAccessToken(env) {
  const clientId = env.SPOTIFY_CLIENT_ID;
  const clientSecret = env.SPOTIFY_CLIENT_SECRET;
  const refreshToken = env.SPOTIFY_REFRESH_TOKEN;

  const missing = [];
  if (!clientId) missing.push('SPOTIFY_CLIENT_ID');
  if (!clientSecret) missing.push('SPOTIFY_CLIENT_SECRET');
  if (!refreshToken) missing.push('SPOTIFY_REFRESH_TOKEN');

  if (missing.length > 0) {
    throw new Error(`Brak zmiennych w Cloudflare: ${missing.join(', ')}`);
  }

  const credentials = `${clientId.trim()}:${clientSecret.trim()}`;
  const basic = typeof Buffer !== 'undefined'
    ? Buffer.from(credentials).toString('base64')
    : btoa(credentials);

  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken.trim()
    }).toString()
  });

  if (!response.ok) {
    const errorDetails = await response.text();
    throw new Error(`Spotify token error (${response.status}): ${errorDetails}`);
  }

  const data = await response.json();
  return data.access_token;
}

export async function onRequest(context) {
  if (context.request.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS });
  }

  try {
    const accessToken = await getAccessToken(context.env);
    const authHeaders = { Authorization: `Bearer ${accessToken}` };

    const nowPlayingRes = await fetch(NOW_PLAYING_ENDPOINT, {
      headers: authHeaders
    });

    if (nowPlayingRes.status === 200) {
      const data = await nowPlayingRes.json();
      if (data && data.item && data.currently_playing_type === 'track') {
        const rhythm = await resolveTrackRhythm(data.item, authHeaders, context);
        return new Response(JSON.stringify({
          id: data.item.id,
          isPlaying: data.is_playing,
          isRecentlyPlayed: false,
          title: data.item.name,
          artist: data.item.artists.map((a) => a.name).join(', '),
          albumImageUrl: data.item.album.images[0]?.url || '',
          songUrl: data.item.external_urls?.spotify || 'https://open.spotify.com',
          progressMs: data.progress_ms || 0,
          durationMs: data.item.duration_ms || 0,
          tempo: rhythm.tempo,
          energy: rhythm.energy,
          danceability: rhythm.danceability,
          bpmSource: rhythm.bpmSource
        }), { headers: CORS_HEADERS });
      }
    }

    const recentlyPlayedRes = await fetch(RECENTLY_PLAYED_ENDPOINT, {
      headers: authHeaders
    });

    if (recentlyPlayedRes.status === 200) {
      const recentData = await recentlyPlayedRes.json();
      const lastTrack = recentData.items?.[0]?.track;
      if (lastTrack) {
        const rhythm = await resolveTrackRhythm(lastTrack, authHeaders, context);
        return new Response(JSON.stringify({
          id: lastTrack.id,
          isPlaying: false,
          isRecentlyPlayed: true,
          title: lastTrack.name,
          artist: lastTrack.artists.map((a) => a.name).join(', '),
          albumImageUrl: lastTrack.album.images[0]?.url || '',
          songUrl: lastTrack.external_urls?.spotify || 'https://open.spotify.com',
          progressMs: 0,
          durationMs: lastTrack.duration_ms || 0,
          tempo: rhythm.tempo,
          energy: rhythm.energy,
          danceability: rhythm.danceability,
          bpmSource: rhythm.bpmSource
        }), { headers: CORS_HEADERS });
      }
    }

    return new Response(JSON.stringify({
      isPlaying: false,
      isRecentlyPlayed: false
    }), { headers: CORS_HEADERS });
  } catch (error) {
    return new Response(JSON.stringify({
      isPlaying: false,
      isRecentlyPlayed: false,
      error: error.message
    }), { status: 500, headers: CORS_HEADERS });
  }
}
