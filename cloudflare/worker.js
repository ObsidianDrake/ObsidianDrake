const COVER_SIZE = 336;
const BAR_WIDTH = 296;

let accessToken = "";
let accessExpires = 0;
let refreshToken = "";
let cached = null;
let pending = null;
let artwork = { url: "", data: "" };

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;

    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405 });
    }

    if (path === "/" || path === "/player") {
      return reply(playerPage, "text/html");
    }

    if (path !== "/now-playing.svg" && path !== "/state") {
      return new Response("Not found", { status: 404 });
    }

    try {
      const state = await getState(env);

      if (path === "/state") {
        // The public player only needs display information.
        const { key, playing, position, duration, sampledAt } = state;
        return reply(
          JSON.stringify({ key, playing, position, duration, sampledAt }),
          "application/json"
        );
      }

      return reply(makeCard(state), "image/svg+xml");
    } catch (error) {
      // Only errors created by this Worker are exposed. Tokens stay private.
      const message = error instanceof SetupError
        ? error.message
        : "Spotify is temporarily unavailable.";
      return reply(message, "text/plain", 503);
    }
  }
};

class SetupError extends Error {}

function reply(body, type, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": `${type}; charset=utf-8`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function getToken(env) {
  if (accessToken && Date.now() < accessExpires) return accessToken;

  const id = env.SPOTIFY_CLIENT_ID || env.CLIENT_ID;
  const secret = env.SPOTIFY_CLIENT_SECRET || env.CLIENT_SECRET;
  const savedRefresh = refreshToken ||
    env.SPOTIFY_REFRESH_TOKEN || env.REFRESH_TOKEN;

  if (!id || !savedRefresh) {
    throw new SetupError("Check the Client ID and refresh token bindings.");
  }

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: savedRefresh
  });
  const headers = new Headers();
  if (secret) {
    headers.set("Authorization", "Basic " + btoa(`${id}:${secret}`));
  } else {
    form.set("client_id", id);
  }

  let response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST", headers, body: form
  });

  // The original local player used PKCE. Try its client-ID-only refresh
  // if Spotify rejects confidential-client authentication.
  if (!response.ok && secret &&
      (response.status === 400 || response.status === 401)) {
    form.set("client_id", id);
    response = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST", body: form
    });
  }

  if (!response.ok) {
    throw new SetupError(`Spotify authorization failed (${response.status}).`);
  }

  const token = await response.json();
  accessToken = token.access_token;
  accessExpires = Date.now() + Math.max(0, token.expires_in - 60) * 1000;
  if (token.refresh_token) refreshToken = token.refresh_token;
  return accessToken;
}

async function getArtwork(images = []) {
  // A 300px cover looks good at this card size and keeps the SVG small.
  const image = [...images].sort(
    (a, b) => Math.abs(a.width - 300) - Math.abs(b.width - 300)
  )[0];

  if (!image?.url) return "";
  if (image.url === artwork.url) return artwork.data;

  try {
    const url = new URL(image.url);
    if (url.protocol !== "https:" || url.hostname !== "i.scdn.co") return "";

    const response = await fetch(url);
    const type = response.headers.get("Content-Type")?.split(";")[0];
    if (!response.ok || !["image/jpeg", "image/png", "image/webp"].includes(type)) {
      return "";
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > 2_000_000) return "";

    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }

    artwork = { url: image.url, data: `data:${type};base64,${btoa(binary)}` };
    return artwork.data;
  } catch {
    return "";
  }
}

async function readSpotify(env) {
  const token = await getToken(env);
  const response = await fetch(
    "https://api.spotify.com/v1/me/player/currently-playing",
    { headers: { Authorization: `Bearer ${token}` } }
  );

  if (!response.ok) {
    if (response.status === 401) accessExpires = 0;
    throw new SetupError(`Spotify playback request failed (${response.status}).`);
  }

  const playback = response.status === 204 ? {} : await response.json();
  const sampledAt = Date.now();
  const track = playback.item?.type === "track" ? playback.item : null;
  const duration = track?.duration_ms || 0;

  return {
    key: track?.uri || track?.id || track?.name || "",
    title: track?.name || "Not playing",
    artist: track?.artists?.map(a => a.name).join(", ") || "",
    playing: Boolean(track && playback.is_playing),
    position: Math.max(0, Math.min(playback.progress_ms || 0, duration)),
    duration,
    sampledAt,
    cover: track && playback.is_playing ? await getArtwork(track.album?.images) : "",
    recent: playback.is_playing && track ? [] : await readRecentTracks(token)
  };
}

async function getState(env) {
  if (cached && Date.now() - cached.sampledAt < 4000) return cached;
  if (!pending) {
    pending = readSpotify(env)
      .then(state => (cached = state))
      .finally(() => { pending = null; });
  }
  return pending;
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
  })[char]);
}

function clock(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Keep long CJK titles and artist lists inside the card.
function fit(text, units) {
  let width = 0;
  let result = "";
  for (const char of text) {
    width += char.codePointAt(0) > 255 ? 2 : 1;
    if (width > units) return result.trimEnd() + "…";
    result += char;
  }
  return result;
}

let recentTracks = [];
let recentCheckedAt = 0;
let recentError = "";

async function readRecentTracks(token) {
  if (Date.now() - recentCheckedAt < 60000) {
    if (recentError) throw new SetupError(recentError);
    return recentTracks;
  }
  recentError = "";
  recentCheckedAt = Date.now();
  try {
    const res = await fetch("https://api.spotify.com/v1/me/player/recently-played?limit=20", {
      headers: { Authorization: "Bearer " + token }
    });
    if (!res.ok) {
      if (res.status === 401) accessExpires = 0;
      if (res.status === 429) {
        const seconds = Number(res.headers.get("Retry-After"));
        if (Number.isFinite(seconds) && seconds > 60) recentCheckedAt += (seconds - 60) * 1000;
      }
      throw new SetupError(res.status === 403
        ? "Spotify denied recently played access (403). Check user-read-recently-played."
        : res.status === 429 ? "Spotify rate limit reached (429). Retrying later."
        : "Spotify recent tracks request failed (" + res.status + ").");
    }
    const payload = await res.json();
    const tracks = [];
    const seen = new Set();
    for (const { track } of payload.items) {
      const id = track?.linked_from?.id || track?.id || track?.uri;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      tracks.push(track);
      if (tracks.length === 3) break;
    }
    recentTracks = await Promise.all(tracks.map(async track => ({
      title: track.name,
      artist: track.artists.map(artist => artist.name).join(", "),
      cover: await getArtwork(track.album?.images)
    })));
  } catch (err) {
    recentError = err instanceof SetupError ? err.message : "Spotify recent tracks temporarily unavailable.";
    console.warn(recentError);
    throw new SetupError(recentError);
  }
  return recentTracks;
}

function makeRecentCard(tracks) {
  const rows = tracks.map((track, index) => {
    const cover = track.cover
      ? `<image y="9" width="37" height="37" href="${track.cover}" clip-path="url(#recent-cover)"/>`
      : '<rect y="9" width="37" height="37" rx="7" fill="#b6d2e3"/>';
    return `<g transform="translate(22 ${96 + index * 75})">
      <path d="M0 0h292" stroke="#c9dce9"/>
      ${cover}
      <text x="49" y="25" fill="#153247" font-size="15" font-weight="680">${escapeXml(fit(track.title, 27))}</text>
      <text x="49" y="42" fill="#496679" font-size="12">${escapeXml(fit(track.artist, 35))}</text>
    </g>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="336" height="336" viewBox="0 0 336 336" role="img" aria-labelledby="recent-title">
    <title id="recent-title">Spotify · Recently Played</title>
    <defs>
      <linearGradient id="recent-paper" x2="100%" y2="100%"><stop stop-color="#f7fbfd"/><stop offset="1" stop-color="#e8f3fa"/></linearGradient>
      <clipPath id="recent-cover"><rect y="9" width="37" height="37" rx="7"/></clipPath>
    </defs>
    <rect x=".5" y=".5" width="335" height="335" rx="20" fill="url(#recent-paper)" stroke="#c6dbe8"/>
    <g font-family="system-ui, sans-serif">
      <text x="23" y="32" fill="#365d73" font-size="10" font-weight="700" letter-spacing="2">SPOTIFY</text>
      <text x="22" y="65" fill="#142f42" font-size="25" font-weight="720">Recently Played</text>
      <svg xmlns="http://www.w3.org/2000/svg" x="280" y="21" width="34" height="34" aria-hidden="true" viewBox="0 0 24 24"><desc>Solar Headphones Round Sound Bold Duotone by 480 Design via Iconify, https://icon-sets.iconify.design/solar/headphones-round-sound-bold-duotone/ (CC BY 4.0 https://creativecommons.org/licenses/by/4.0/). Recolored and resized.</desc><path fill="#427b8e" d="M2 12.124C2 6.53269 6.47713 2 11.9999 2C17.5228 2 21.9999 6.53269 21.9999 12.124L21.9999 17.3675C22.0002 18.1844 22.0004 18.7446 21.8568 19.2364C21.576 20.1982 20.9046 20.9937 20.01 21.4245C19.5525 21.6449 19.0059 21.732 18.2088 21.8591L18.0789 21.8799C17.7954 21.9252 17.5532 21.9639 17.3522 21.9839C17.1431 22.0047 16.9299 22.0111 16.7118 21.9676C15.9942 21.8245 15.4024 21.3126 15.1508 20.6172C15.0744 20.4059 15.0474 20.1916 15.035 19.9793C15.0232 19.7753 15.0232 19.527 15.0232 19.2365L15.0231 15.0641C15.0226 14.6386 15.0222 14.2725 15.1195 13.959C15.3422 13.2416 15.9238 12.6975 16.6477 12.5292C16.9641 12.4556 17.3246 12.4849 17.7435 12.5189L17.8367 12.5264L17.9465 12.5352C18.7302 12.5975 19.2664 12.6402 19.7216 12.8106C20.0415 12.9304 20.3381 13.0953 20.6046 13.2976V12.124C20.6046 7.31288 16.7521 3.41266 11.9999 3.41266C7.24776 3.41266 3.39534 7.31288 3.39534 12.124V13.2976C3.66176 13.0953 3.95843 12.9304 4.27829 12.8106C4.73345 12.6402 5.26965 12.5975 6.05335 12.5352L6.16318 12.5264L6.25641 12.5189C6.67534 12.4849 7.03581 12.4556 7.35224 12.5292C8.07612 12.6975 8.65766 13.2416 8.88039 13.959C8.97774 14.2725 8.9773 14.6386 8.97678 15.0641L8.97671 19.2365C8.97671 19.527 8.97672 19.7753 8.96487 19.9793C8.95254 20.1916 8.9255 20.4059 8.84906 20.6172C8.59754 21.3126 8.00574 21.8245 7.28812 21.9676C7.07001 22.0111 6.85675 22.0047 6.64768 21.9839C6.44671 21.9639 6.20449 21.9252 5.92102 21.8799L5.79106 21.8591C4.99399 21.732 4.44737 21.6449 3.98991 21.4245C3.09534 20.9937 2.42388 20.1982 2.14308 19.2364C2.02467 18.8309 2.00404 18.3788 2.0006 17.7747L2 17.5803V12.124Z"/><g fill="#427b8e" fill-rule="evenodd" clip-rule="evenodd" opacity=".5"><path d="M12 5.75C12.4142 5.75 12.75 6.08579 12.75 6.5L12.75 11.5C12.75 11.9142 12.4142 12.25 12 12.25C11.5858 12.25 11.25 11.9142 11.25 11.5L11.25 6.5C11.25 6.08579 11.5858 5.75 12 5.75Z"/><path d="M15 7.25C15.4142 7.25 15.75 7.58579 15.75 8V10C15.75 10.4142 15.4142 10.75 15 10.75C14.5858 10.75 14.25 10.4142 14.25 10V8C14.25 7.58579 14.5858 7.25 15 7.25Z"/><path d="M9 7.25C9.41421 7.25 9.75 7.58579 9.75 8L9.75 10C9.75 10.4142 9.41421 10.75 9 10.75C8.58579 10.75 8.25 10.4142 8.25 10L8.25 8C8.25 7.58579 8.58579 7.25 9 7.25Z"/></g></svg>
      ${rows || '<path d="M22 96h292" stroke="#c9dce9"/><text x="168" y="175" text-anchor="middle" fill="#496679" font-size="14">Nothing playing right now</text>'}
    </g>
  </svg>`;
}


function titleLayout(title) {
  // Standalone SVG has no DOM measurement. Reserve space for the meter.
  let width = 0, text = "";
  for (const ch of title) {
    const w = ch.codePointAt(0)>255 ? 25 : " ilI.,!'|".includes(ch) ? 7 : "MWmw@".includes(ch) ? 22 : /[A-Z]/.test(ch) ? 17 : 14;
    if (width+w>246) return {text:text+"…",width:width+25};
    text+=ch;
    width+=w;
  }
  return {text,width:Math.max(1,width)};
}

function makeCard(s) {
  const song = titleLayout(s.title);
  if (!s.playing) return makeRecentCard(s.recent);
  const position = Math.min(s.duration, s.position +
    (s.playing ? Math.max(0, Date.now() - s.sampledAt) : 0));
  const width = s.duration ? BAR_WIDTH * position / s.duration : 0;
  const label = s.playing ? "NOW PLAYING ON SPOTIFY" :
    s.key ? "PAUSED ON SPOTIFY" : "SPOTIFY";
  const cover = s.cover
    ? `<image width="336" height="336" href="${s.cover}"/>`
    : `<rect width="336" height="336" fill="url(#idle)"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg"
    width="${COVER_SIZE}" height="${COVER_SIZE}" viewBox="0 0 336 336"
    data-key="${escapeXml(s.key)}" role="img" aria-labelledby="title desc">
    <title id="title">${escapeXml(s.title)}</title>
    <desc id="desc">${escapeXml(s.artist)}</desc>
    <defs>
      <linearGradient id="idle" x2="1" y2="1">
        <stop stop-color="#436b78"/><stop offset="1" stop-color="#15202c"/>
      </linearGradient>
      <linearGradient id="shade" x2="0" y2="1">
        <stop stop-color="#101722" stop-opacity="0"/>
        <stop offset=".45" stop-color="#101722" stop-opacity=".8"/>
        <stop offset="1" stop-color="#101722" stop-opacity=".97"/>
      </linearGradient>
    </defs>
    ${cover}
    <rect y="128" width="336" height="208" fill="url(#shade)"/>
    <g font-family="system-ui,sans-serif" fill="white">
      <text x="20" y="215" font-size="10" letter-spacing="1.4">${label}</text>
      <text id="song-name" textLength="${song.width}" lengthAdjust="spacingAndGlyphs" x="19" y="251" font-size="25" font-weight="700">${escapeXml(song.text)}</text>
      <text x="20" y="276" font-size="16" fill="#dce5eb">${escapeXml(fit(s.artist, 35))}</text>
    </g>
    ${s.playing ? `<style>
      .meter rect{transform-box:fill-box;transform-origin:bottom;animation:pulse .65s ease-in-out infinite alternate}
      .meter rect:nth-child(2){animation-delay:-.42s}
      .meter rect:nth-child(3){animation-delay:-.18s}
      @keyframes pulse{from{transform:scaleY(.3)}to{transform:scaleY(1)}}
      @media(prefers-reduced-motion:reduce){.meter rect{animation:none}}
    </style>
    <g class="meter" transform="translate(301 0)" fill="#92e8c0">
      <rect x="0" y="240" width="3" height="10"/>
      <rect x="6" y="235" width="3" height="15"/>
      <rect x="12" y="238" width="3" height="12"/>
    </g>` : ""}
    ${s.duration ? `<g fill="white" font-family="system-ui,sans-serif" font-size="11">
      <rect x="20" y="292" width="296" height="4" rx="2" opacity=".3"/>
      <rect id="bar" x="20" y="292" width="${width.toFixed(2)}" height="4" rx="2"/>
      <text id="elapsed" x="20" y="316">${clock(position)}</text>
      <text x="316" y="316" text-anchor="end">${clock(s.duration)}</text>
    </g>` : ""}
  </svg>`;
}

const playerPage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Now Playing · Spotify</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100svh;display:grid;place-items:center;background:#14202a;color:#e7eff3;font:15px system-ui,sans-serif}
  main{width:min(90vw,336px)}
  svg{display:block;width:100%;height:auto}
  #status{display:block;margin-top:10px}
  #status:empty{display:none}
</style>
<main><div id="card"></div><small id="status">Connecting to Spotify…</small></main>
<script>
const card = document.getElementById("card");
const statusLine = document.getElementById("status");
let state = null;
let signature = null;
let start = 0;
let position = 0;
let timer;
let syncing = false;

function draw() {
  if (!state || !state.duration || document.hidden) return;
  const ms = Math.min(state.duration, position +
    (state.playing ? performance.now() - start : 0));
  const bar = document.getElementById("bar");
  const elapsed = document.getElementById("elapsed");
  if (bar) bar.setAttribute("width", String(296 * ms / state.duration));
  const sec = Math.floor(ms / 1000);
  if (elapsed) elapsed.textContent = Math.floor(sec / 60) + ":" +
    String(sec % 60).padStart(2, "0");
}

function alignMeter() {
  const name = card.querySelector("#song-name");
  const meter = card.querySelector(".meter");
  if (!name || !meter) return;
  const title = card.querySelector("#title").textContent;
  name.removeAttribute("textLength");
  name.textContent = title;
  const chars = Array.from(title);
  while (name.getComputedTextLength() > 271 && chars.length) {
    chars.pop();
    name.textContent = chars.join("").trimEnd() + "…";
  }
}

async function sync() {
  clearTimeout(timer);
  if (document.hidden || syncing) return;
  syncing = true;
  let delay = 5000;
  try {
    const response = await fetch("/state", {cache:"no-store"});
    if (!response.ok) throw Error(await response.text());
    const next = await response.json();
    const nextSignature = JSON.stringify([next.key, next.playing]);
    if (signature !== nextSignature) {
      const image = await fetch("/now-playing.svg", {cache:"no-store"});
      if (!image.ok) throw Error("Could not load cover card.");
      const svg = new DOMParser().parseFromString(await image.text(), "image/svg+xml").documentElement;
      if (svg.localName !== "svg") throw Error("Invalid cover card.");
      card.replaceChildren(document.importNode(svg, true));
      alignMeter();
      signature = nextSignature;
    }
    state = next;
    position = next.position + (next.playing ?
      Math.min(5000, Math.max(0, Date.now() - next.sampledAt)) : 0);
    start = performance.now();
    statusLine.textContent = "";
    draw();
  } catch (error) {
    state = null;
    signature = null;
    statusLine.textContent = error.message;
    delay = 15000;
  } finally {
    syncing = false;
    if (!document.hidden) timer = setTimeout(sync, delay);
  }
}
document.addEventListener("visibilitychange", sync);
setInterval(draw, 100);
sync();
</script>
</html>`;
