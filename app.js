// app.js - lógica de Pet&Found (feed, mapa, subida de imágenes optimizada con IA, likes, comentarios)

const BUCKET = 'publicaciones';
const MAX_BYTES = 5 * 1024 * 1024;
const TIPOS_OK = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

let currentUser = null;
let currentProfile = null;
let allPosts = [];
let activeFilter = 'all';
let selectedFile = null;
let pickedCoords = null;     // {lat, lng} elegido para la nueva publicación
let pickingOnMap = false;
let pickMarker = null;
let userCoords = null;       // ubicación GPS del usuario
let userCircle = null;
const markers = {};          // id de publicación -> marcador Leaflet

// ---------------------------------------------------------------- utilidades
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// Interpreta timestamps sin sufijo de zona como UTC para evitar desfases de horas
function parseUtc(iso) {
  const s = String(iso ?? '').trim();
  if (!s) return NaN;
  return new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + 'Z').getTime();
}

function timeAgo(iso) {
  const ts = parseUtc(iso);
  if (Number.isNaN(ts)) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'Hace un momento';
  const m = Math.floor(s / 60);
  if (m < 60) return `Hace ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `Hace ${h} h`;
  return `Hace ${Math.floor(h / 24)} d`;
}

function distanceKm(lat1, lng1, lat2, lng2) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function fmtDist(km) {
  return km < 1 ? `A ${Math.round(km * 1000)} m de ti` : `A ${km.toFixed(1)} km de ti`;
}

let toastTimer;
function toast(msg, type = 'ok') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), 3500);
}

function setStatusAnalyzing() {
  const card = document.getElementById('status-card');
  const spinner = document.getElementById('status-spinner');
  const titleEl = document.getElementById('status-title');
  const descEl = document.getElementById('status-desc');
  const closeBtn = document.getElementById('btn-close-status');
  if (!card || !spinner || !titleEl || !descEl || !closeBtn) return;

  card.style.borderLeftColor = '#2563eb';
  spinner.style.display = 'block';
  closeBtn.style.display = 'none';
  titleEl.textContent = 'Tu imagen se está analizando';
  descEl.textContent = 'Esto puede tardar un rato.';
  card.style.display = 'flex';
}

function setStatusFinished(isApproved, reason = '') {
  const card = document.getElementById('status-card');
  const spinner = document.getElementById('status-spinner');
  const titleEl = document.getElementById('status-title');
  const descEl = document.getElementById('status-desc');
  const closeBtn = document.getElementById('btn-close-status');
  if (!card || !spinner || !titleEl || !descEl || !closeBtn) return;

  spinner.style.display = 'none';
  closeBtn.style.display = 'inline-block';

  if (isApproved) {
    card.style.borderLeftColor = '#16a34a';
    titleEl.textContent = 'Tu imagen se ha subido con éxito';
    descEl.textContent = 'Se aprobó y ya está visible en el radar.';
  } else {
    const motivoLimpio = (reason && String(reason).trim()) || 'no cumplir con las normas';
    card.style.borderLeftColor = '#dc2626';
    titleEl.textContent = `Tu imagen ha sido rechazada , razon: ${motivoLimpio}`;
    descEl.textContent = 'Publicación cancelada. Puedes intentar con otra foto.';
  }

  card.style.display = 'flex';
}

function closeStatusCard() {
  const card = document.getElementById('status-card');
  if (card) card.style.display = 'none';
}

// ---------------------------------------------------------------------- mapa
const initialCoords = [5.33573, -72.3939]; // Ubicacion de Yopal
const map = L.map('pet-map', { zoomControl: false }).setView(initialCoords, 13);

function refreshMapSize() {
  if (typeof map !== 'undefined' && map) {
    map.invalidateSize();
  }
}

setTimeout(refreshMapSize, 150);
setTimeout(refreshMapSize, 450);

window.addEventListener('load', () => {
  refreshMapSize();
  setTimeout(refreshMapSize, 300);
});

const mapEl = document.getElementById('pet-map');
if (mapEl && typeof ResizeObserver !== 'undefined') {
  const mapObserver = new ResizeObserver(() => refreshMapSize());
  mapObserver.observe(mapEl);
}

window.addEventListener('resize', refreshMapSize);

L.control.zoom({ position: 'bottomright' }).addTo(map);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '© OpenStreetMap contributors',
}).addTo(map);

const createCustomIcon = (type, emoji) => L.divIcon({
  className: `custom-map-pin ${type}`,
  html: `<div class="pin-inner">${emoji}</div>`,
  iconSize: [42, 42],
  iconAnchor: [21, 42],
});

const emojiDe = (p) => (p.especie === 'dog' ? '🐶' : p.especie === 'cat' ? '🐱' : '🐾');

map.on('click', (e) => {
  if (!pickingOnMap) return;
  setPickedCoords(e.latlng.lat, e.latlng.lng);
  cancelPickOnMap(true);
});

function focusOnMap(lat, lng) {
  if (lat == null || lng == null) return;
  map.flyTo([lat, lng], 16, { duration: 1.2 });
}

function focusPost(id) {
  const p = allPosts.find((x) => x.id === id);
  if (!p || p.lat == null) return;
  focusOnMap(p.lat, p.lng);
  if (markers[id]) markers[id].openPopup();
}

async function obtenerUbicacionPorIP() {
  // Respaldo gratuito vía HTTPS cuando el PC no tiene GPS o el SO bloquea la ubicación
  const res = await fetch('https://ipapi.co/json/');
  if (!res.ok) throw new Error('No se pudo obtener ubicación de respaldo.');
  const data = await res.json();
  if (!data.latitude || !data.longitude) {
    throw new Error('Ubicación por IP no disponible.');
  }
  return {
    lat: parseFloat(data.latitude),
    lng: parseFloat(data.longitude),
    accuracy: 2500, // Radio aproximado de ciudad/sector
    esAproximada: true,
  };
}

function locateUser() {
  return new Promise((resolve, reject) => {
    const aplicarCoords = (coords) => {
      userCoords = { lat: coords.lat, lng: coords.lng };
      if (userCircle) map.removeLayer(userCircle);
      userCircle = L.circle([userCoords.lat, userCoords.lng], {
        color: '#3B82F6',
        fillColor: '#60A5FA',
        fillOpacity: 0.25,
        radius: Math.max(coords.accuracy || 150, 120),
      }).addTo(map);
      resolve(coords);
    };

    const usarRespaldoIP = async () => {
      try {
        const ipCoords = await obtenerUbicacionPorIP();
        aplicarCoords(ipCoords);
      } catch {
        reject(new Error('No se pudo detectar tu ubicación. Márcala manualmente en el mapa.'));
      }
    };

    if (!navigator.geolocation) {
      return usarRespaldoIP();
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        aplicarCoords({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          esAproximada: false,
        });
      },
      (err) => {
        // Si el usuario denegó el permiso explícitamente, se le avisa
        if (err.code === err.PERMISSION_DENIED) {
          return reject(new Error('Permiso de ubicación denegado en el navegador.'));
        }
        // Si falló por TIMEOUT o falta de GPS en el PC, usamos el respaldo por IP
        usarRespaldoIP();
      },
      { enableHighAccuracy: false, timeout: 5000, maximumAge: 60000 }
    );
  });
}

document.getElementById('btn-locate').addEventListener('click', async () => {
  try {
    const c = await locateUser();
    map.flyTo([c.lat, c.lng], 15);
    renderFeed();
  } catch (err) { toast(err.message, 'error'); }
});

document.getElementById('location-search').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  const q = e.target.value.trim();
  if (!q) return;
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
    const res = await r.json();
    if (!res.length) return toast('No se encontró ese lugar.', 'error');
    map.flyTo([parseFloat(res[0].lat), parseFloat(res[0].lon)], 15);
  } catch { toast('No se pudo buscar el lugar.', 'error'); }
});

let pendingAnonToken = null;
window.onCaptchaTokenReady = function(token) {
  pendingAnonToken = token;
};

async function cerrarSesion() {
  // Cierra la sesión en el servidor y limpia el almacenamiento local del navegador
  await supabaseClient.auth.signOut({ scope: 'local' });
  localStorage.clear();
  // Redirige de forma permanente a la página principal de bienvenida
  window.location.href = 'principal.html';
}

// --------------------------------------------------------------- sesión / UI
async function init() {
  let { data: { session } } = await supabaseClient.auth.getSession();

  // Si no hay ninguna sesión activa, no se crea invitado a la fuerza aquí.
  // Se manda a la página principal para que elija entrar o registrarse.
  if (!session) {
    window.location.href = 'principal.html';
    return;
  }

  // Configurar perfil en pantalla
  if (!session) {
    currentUser = null;
    currentProfile = { username: 'invitado' };
  } else {
    currentUser = session.user;
    const isAnon = currentUser.is_anonymous;

    const { data } = await supabaseClient
      .from('perfiles').select('username, avatar_url').eq('id', currentUser.id).maybeSingle();

    const shortId = currentUser.id.slice(0, 4);
    currentProfile = data || {
      username: isAnon ? `invitado_${shortId}` : (currentUser.email || 'usuario').split('@')[0],
    };
  }

  document.getElementById('user-name').textContent = '@' + currentProfile.username;
  document.getElementById('user-initial').textContent = currentProfile.username.charAt(0).toUpperCase();

  // Configurar el botón superior derecho según el tipo de usuario
  const logoutBtn = document.querySelector('.btn-logout');
  if (logoutBtn) {
    if (currentUser.is_anonymous) {
      // Como invitado, este botón te lleva a la página principal de bienvenida
      logoutBtn.textContent = 'Volver';
      logoutBtn.onclick = () => { window.location.href = 'principal.html'; };
      logoutBtn.title = 'Volver al menú principal';
    } else {
      // Si es cuenta real, cierra sesión por completo
      logoutBtn.textContent = 'Salir';
      logoutBtn.onclick = cerrarSesion;
      logoutBtn.title = 'Cerrar sesión y volver al menú principal';
    }
  }

  await loadPosts();
}

// -------------------------------------------------------------- publicaciones
async function loadPosts() {
  const { data, error } = await supabaseClient
    .from('publicaciones')
    .select('*, perfiles!publicaciones_user_id_fkey(username, avatar_url), likes(user_id), comentarios(count)')
    .order('created_at', { ascending: false })
    .limit(100);

  if (error) {
    console.error(error);
    document.getElementById('posts-feed').innerHTML =
      `<div class="empty-state">No se pudieron cargar las publicaciones.<br><small>${esc(error.message)}</small></div>`;
    return;
  }
  allPosts = data || [];
  updateStats();
  renderFeed();
}

function updateStats() {
  const lost = allPosts.filter((p) => p.tipo === 'lost').length;
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const sighted = allPosts.filter((p) => p.tipo === 'sighted' && parseUtc(p.created_at) >= dayAgo).length;
  document.getElementById('stat-lost').textContent = lost;
  document.getElementById('stat-sighted').textContent = sighted;
}

function matchesFilter(p) {
  switch (activeFilter) {
    case 'lost': return p.tipo === 'lost';
    case 'sighted': return p.tipo === 'sighted';
    case 'dog': return p.especie === 'dog';
    case 'cat': return p.especie === 'cat';
    default: return true;
  }
}

function postHTML(p) {
  const lost = p.tipo === 'lost';
  const author = p.perfiles?.username || 'Usuario';
  const likes = p.likes || [];
  const liked = currentUser ? likes.some((l) => l.user_id === currentUser.id) : false;
  const nComments = p.comentarios?.[0]?.count ?? 0;
  const hasCoords = p.lat != null && p.lng != null;
  const dist = (userCoords && hasCoords)
    ? ' • 📍 ' + fmtDist(distanceKm(userCoords.lat, userCoords.lng, p.lat, p.lng)) : '';

  return `
  <article class="post-card ${lost ? 'lost-type' : 'sighted-type'}" id="post-${p.id}">
    <div class="post-header">
      <div class="author-info">
        <div class="author-avatar author-initial">${esc(author.charAt(0).toUpperCase())}</div>
        <div>
          <h4 class="author-name">@${esc(author)}</h4>
          <span class="post-time">${timeAgo(p.created_at)}${dist}</span>
        </div>
      </div>
      <span class="badge-status ${lost ? 'badge-lost' : 'badge-sighted'}">${lost ? 'PERDIDO' : 'AVISTADO'}</span>
    </div>

    ${p.imagen_url ? `
    <div class="post-media" ${hasCoords ? `onclick="focusPost(${p.id})"` : ''}>
      <img src="${esc(p.imagen_url)}" alt="${esc(p.titulo)}" loading="lazy">
      ${hasCoords ? '<div class="media-overlay"><span>📍 Toca para ubicar en mapa</span></div>' : ''}
    </div>` : ''}

    <div class="post-body">
      <h3 class="pet-name">${emojiDe(p)} ${esc(p.titulo)}</h3>
      <p class="post-text">${esc(p.descripcion)}</p>
      ${p.ubicacion_texto ? `<div class="location-tag"><span>📍 ${lost ? 'Última vez visto' : 'Visto en'}: <strong>${esc(p.ubicacion_texto)}</strong></span></div>` : ''}
    </div>

    <div class="post-actions">
      <button type="button" class="action-btn ${liked ? 'liked' : ''}" onclick="toggleLike(${p.id}, this)">
        <span class="icon">❤️</span> <span class="count">${likes.length}</span>
      </button>
      <button type="button" class="action-btn" onclick="toggleComments(${p.id})">
        <span class="icon">💬</span> <span class="count" id="ccount-${p.id}">${nComments} pistas</span>
      </button>
      <button type="button" class="action-btn" onclick="sharePost(${p.id})">
        <span class="icon">📲</span> Difundir
      </button>
      ${currentUser && p.user_id === currentUser.id ? `<button type="button" class="action-btn danger" onclick="deletePost(${p.id})">🗑️ Borrar</button>` : ''}
    </div>

    <div class="comments-section" id="comments-${p.id}">
      <div id="comments-list-${p.id}"></div>
      <div class="add-comment-box">
        <input type="text" id="comment-input-${p.id}" maxlength="500" placeholder="Escribe una pista o comentario..."
               onkeydown="if(event.key==='Enter') sendComment(${p.id})">
        <button type="button" onclick="sendComment(${p.id})">Enviar</button>
      </div>
    </div>
  </article>`;
}

function renderFeed() {
  const feed = document.getElementById('posts-feed');
  const list = allPosts.filter(matchesFilter);
  feed.innerHTML = list.length
    ? list.map(postHTML).join('')
    : '<div class="empty-state">Aún no hay publicaciones aquí. ¡Sé el primero en publicar!</div>';
  renderMarkers(list);
  refreshMapSize();
}

function renderMarkers(list) {
  Object.values(markers).forEach((m) => map.removeLayer(m));
  for (const k of Object.keys(markers)) delete markers[k];

  list.forEach((p) => {
    if (p.lat == null || p.lng == null) return;
    const m = L.marker([p.lat, p.lng], { icon: createCustomIcon(p.tipo, emojiDe(p)) }).addTo(map);
    const popup = document.createElement('div');
    popup.className = 'map-popup';
    popup.innerHTML = `
      ${p.imagen_url ? `<img src="${esc(p.imagen_url)}" alt="${esc(p.titulo)}">` : ''}
      <h4>${esc(p.titulo)} (${p.tipo === 'lost' ? 'Perdido' : 'Avistado'})</h4>
      <p>${timeAgo(p.created_at)} • @${esc(p.perfiles?.username || 'Usuario')}</p>`;
    m.bindPopup(popup);
    markers[p.id] = m;
  });
}

function filterFeed(type, btn) {
  activeFilter = type;
  document.querySelectorAll('.filter-chip').forEach((b) => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  renderFeed();
}

// --------------------------------------------------------------------- likes
async function toggleLike(id, btn) {
  if (!currentUser) return toast('Inicia sesión para dar like.', 'error');
  const p = allPosts.find((x) => x.id === id);
  if (!p) return;
  const liked = (p.likes || []).some((l) => l.user_id === currentUser.id);

  btn.disabled = true;
  const { error } = liked
    ? await supabaseClient.from('likes').delete().eq('post_id', id).eq('user_id', currentUser.id)
    : await supabaseClient.from('likes').insert({ post_id: id, user_id: currentUser.id });
  btn.disabled = false;

  if (error) return toast('No se pudo registrar tu like.', 'error');

  p.likes = liked
    ? p.likes.filter((l) => l.user_id !== currentUser.id)
    : [...(p.likes || []), { user_id: currentUser.id }];
  btn.classList.toggle('liked', !liked);
  btn.querySelector('.count').textContent = p.likes.length;
}

// --------------------------------------------------------------- comentarios
const loadedComments = new Set();

async function toggleComments(id) {
  const sec = document.getElementById(`comments-${id}`);
  sec.classList.toggle('active');
  if (sec.classList.contains('active') && !loadedComments.has(id)) {
    await loadComments(id);
    loadedComments.add(id);
  }
}

async function loadComments(id) {
  const list = document.getElementById(`comments-list-${id}`);
  const { data, error } = await supabaseClient
    .from('comentarios')
    .select('id, texto, created_at, perfiles!comentarios_user_id_fkey(username)')
    .eq('post_id', id)
    .order('created_at', { ascending: true });

  if (error) { list.innerHTML = '<div class="comment-item">No se pudieron cargar las pistas.</div>'; return; }
  list.innerHTML = (data || []).length
    ? data.map((c) => `<div class="comment-item"><strong>@${esc(c.perfiles?.username || 'Usuario')}:</strong> ${esc(c.texto)}</div>`).join('')
    : '<div class="comment-item muted">Todavía no hay pistas. ¡Aporta la primera!</div>';
  const label = document.getElementById(`ccount-${id}`);
  if (label) label.textContent = `${(data || []).length} pistas`;
}

async function sendComment(id) {
  if (!currentUser) return toast('Inicia sesión para comentar.', 'error');
  const input = document.getElementById(`comment-input-${id}`);
  const texto = input.value.trim();
  if (!texto) return;
  input.disabled = true;
  const { error } = await supabaseClient
    .from('comentarios').insert({ post_id: id, user_id: currentUser.id, texto });
  input.disabled = false;
  if (error) return toast('No se pudo enviar el comentario.', 'error');
  input.value = '';
  await loadComments(id);
}

// ------------------------------------------------------- compartir / borrar
async function sharePost(id) {
  const url = `${location.origin}${location.pathname}#post-${id}`;
  try {
    if (navigator.share) await navigator.share({ title: 'Pet&Found', url });
    else { await navigator.clipboard.writeText(url); toast('Enlace copiado al portapapeles.'); }
  } catch { /* el usuario canceló */ }
}

async function deletePost(id) {
  if (!confirm('¿Borrar esta publicación? No se puede deshacer.')) return;
  const p = allPosts.find((x) => x.id === id);

  const { error } = await supabaseClient.from('publicaciones').delete().eq('id', id);
  if (error) return toast('No se pudo borrar la publicación.', 'error');

  if (p?.imagen_url) {
    const marca = `/object/public/${BUCKET}/`;
    const i = p.imagen_url.indexOf(marca);
    if (i !== -1) {
      await supabaseClient.storage.from(BUCKET).remove([decodeURIComponent(p.imagen_url.slice(i + marca.length))]);
    }
  }
  allPosts = allPosts.filter((x) => x.id !== id);
  updateStats();
  renderFeed();
  toast('Publicación borrada.');
}

// --------------------------------------------------------------------- modal
function togglePostModal() {
  document.getElementById('post-modal').classList.toggle('active');
}

document.getElementById('post-modal').addEventListener('click', (e) => {
  if (e.target.id === 'post-modal') {
    e.target.classList.remove('active');
  }
});

function resetPostForm() {
  document.getElementById('post-form').reset();
  selectedFile = null;
  pickedCoords = null;
  if (pickMarker) { map.removeLayer(pickMarker); pickMarker = null; }
  document.getElementById('photo-preview').style.display = 'none';
  document.getElementById('dropzone-text').textContent = 'Haz clic o arrastra una foto de la mascota';
  document.getElementById('coords-label').textContent = 'Aún no has marcado el punto en el mapa.';
}

// Función auxiliar para convertir coordenadas (lat, lng) en dirección legible
async function autocompletarDireccion(lat, lng) {
  const placeInput = document.getElementById('pet-place');
  if (!placeInput) return;

  const valorAnterior = placeInput.value;
  placeInput.placeholder = 'Obteniendo dirección...';

  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`
    );
    if (!res.ok) return;
    const data = await res.json();

    if (data?.address) {
      const a = data.address;
      // Construye una dirección limpia: calle/carrera + barrio + ciudad
      const partes = [
        a.road || a.pedestrian || a.suburb || a.neighbourhood,
        a.neighbourhood && a.road ? a.neighbourhood : (a.suburb && a.road ? a.suburb : ''),
        a.city || a.town || a.village
      ].filter(Boolean);

      placeInput.value = partes.length
        ? partes.join(', ')
        : data.display_name.split(',').slice(0, 3).join(',').trim();
    } else if (data?.display_name) {
      placeInput.value = data.display_name.split(',').slice(0, 3).join(',').trim();
    }
  } catch (err) {
    console.warn('No se pudo autocompletar la dirección:', err);
    if (!placeInput.value) placeInput.value = valorAnterior;
  } finally {
    placeInput.placeholder = 'Calle, esquina o punto de referencia';
  }
}

function setPickedCoords(lat, lng) {
  pickedCoords = { lat, lng };
  if (pickMarker) map.removeLayer(pickMarker);

  // Creamos el marcador arrastrable
  pickMarker = L.marker([lat, lng], { draggable: true }).addTo(map);

  // Al arrastrar y soltar el pin, actualiza coordenadas y dirección automáticamente
  pickMarker.on('dragend', async (e) => {
    const pos = e.target.getLatLng();
    pickedCoords = { lat: pos.lat, lng: pos.lng };
    document.getElementById('coords-label').textContent =
      `✅ Punto ajustado (${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)})`;
    await autocompletarDireccion(pos.lat, pos.lng);
  });

  document.getElementById('coords-label').textContent =
    `✅ Punto marcado (${lat.toFixed(5)}, ${lng.toFixed(5)}) — Puedes arrastrar el pin`;

  // Autocompleta la dirección al elegir en el mapa o usar GPS
  autocompletarDireccion(lat, lng);
}

function startPickOnMap() {
  pickingOnMap = true;
  document.getElementById('post-modal').classList.remove('active');
  document.getElementById('map-hint').classList.add('show');
  document.getElementById('pet-map').style.cursor = 'crosshair';
}

function cancelPickOnMap(reopen = false) {
  pickingOnMap = false;
  document.getElementById('map-hint').classList.remove('show');
  document.getElementById('pet-map').style.cursor = '';
  if (reopen) document.getElementById('post-modal').classList.add('active');
}

document.getElementById('btn-pick-map').addEventListener('click', startPickOnMap);

document.getElementById('btn-use-gps').addEventListener('click', async () => {
  const btn = document.getElementById('btn-use-gps');
  btn.disabled = true;
  btn.textContent = '⏳ Buscando...';

  try {
    const c = await locateUser();
    setPickedCoords(c.lat, c.lng);
    map.flyTo([c.lat, c.lng], c.esAproximada ? 14 : 16);

    toast(
      c.esAproximada
        ? 'Ubicación aproximada detectada. Puedes ajustarla en el mapa.'
        : 'Ubicación detectada correctamente.'
    );
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '🎯 Usar mi ubicación';
  }
});

// Selección y vista previa de la foto
function handleFile(file) {
  if (!file) return;
  if (!TIPOS_OK.includes(file.type)) return toast('Formato no permitido. Usa JPG, PNG, WEBP o GIF.', 'error');
  if (file.size > MAX_BYTES) return toast('La imagen supera los 5 MB.', 'error');
  selectedFile = file;
  const prev = document.getElementById('photo-preview');
  prev.src = URL.createObjectURL(file);
  prev.style.display = 'block';
  document.getElementById('dropzone-text').textContent = file.name;
}

const fileInput = document.getElementById('pet-photo');
fileInput.addEventListener('change', () => {
  handleFile(fileInput.files[0]);
  if (!selectedFile) fileInput.value = '';
});

// Función auxiliar para comprimir la imagen en memoria exclusivamente para la IA (sin afectar la HD)
function comprimirParaIA(archivo, maxAncho = 512) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.readAsDataURL(archivo);
    reader.onload = (e) => {
      const img = new Image();
      img.src = e.target.result;
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let ancho = img.width;
        let alto = img.height;

        if (ancho > maxAncho) {
          alto = Math.round((alto * maxAncho) / ancho);
          ancho = maxAncho;
        }

        canvas.width = ancho;
        canvas.height = alto;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, ancho, alto);

        resolve(canvas.toDataURL('image/jpeg', 0.6));
      };
    };
  });
}

// ----------------------------------------------------------- publicar (subir) EN SEGUNDO PLANO
async function submitPost(e) {
  e.preventDefault();

  if (!currentUser) return toast('Inicia sesión para publicar en el radar.', 'error');
  if (!selectedFile) return toast('Agrega una fotografía de la mascota.', 'error');
  if (!pickedCoords) return toast('Marca la ubicación en el mapa o usa tu ubicación.', 'error');

  // Guardamos los datos actuales del formulario antes de cerrarlo
  const fileToUpload = selectedFile;
  const coordsToUse = { ...pickedCoords };
  const postType = document.querySelector('input[name="postType"]:checked').value;
  const petSpecies = document.getElementById('pet-species').value;
  const petTitle = document.getElementById('pet-title').value.trim();
  const petDesc = document.getElementById('pet-desc').value.trim();
  const petPlace = document.getElementById('pet-place').value.trim();

  // Cerramos el modal de inmediato y limpiamos el formulario para liberar al usuario
  resetPostForm();
  document.getElementById('post-modal').classList.remove('active');

  // Inicia en modo análisis (sin botón de cerrar)
  setStatusAnalyzing();

  // Ejecutamos todo el proceso en segundo plano de forma asíncrona
  (async () => {
    try {
      // Paso A: Comprimir imagen para la IA
      const base64Liviano = await comprimirParaIA(fileToUpload, 512);

      // Paso B: Validar con la Edge Function
      const respuestaValidacion = await fetch(`${SUPABASE_URL}/functions/v1/validar-imagen`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({
          imagenBase64: base64Liviano,
          mimeType: 'image/jpeg',
        }),
      });

      if (!respuestaValidacion.ok) {
        setStatusFinished(false, `error de conexión (${respuestaValidacion.status})`);
        return;
      }

      const resultadoIA = await respuestaValidacion.json();

      if (!resultadoIA.success) {
        setStatusFinished(false, resultadoIA.error || 'no pasar la validación de contenido');
        return;
      }

      // Paso C: Subir la imagen original en HD a Supabase Storage
      const ext = (fileToUpload.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
      const path = `${currentUser.id}/${Date.now()}.${ext}`;

      const { error: upErr } = await supabaseClient.storage
        .from(BUCKET).upload(path, fileToUpload, { contentType: fileToUpload.type, upsert: false });
      if (upErr) throw upErr;

      const { data: { publicUrl } } = supabaseClient.storage.from(BUCKET).getPublicUrl(path);

      // Paso D: Guardar la publicación en la base de datos
      const { error: insErr } = await supabaseClient.from('publicaciones').insert({
        user_id: currentUser.id,
        tipo: postType,
        especie: petSpecies,
        titulo: petTitle,
        descripcion: petDesc,
        ubicacion_texto: petPlace,
        lat: coordsToUse.lat,
        lng: coordsToUse.lng,
        imagen_url: publicUrl,
      });

      if (insErr) {
        await supabaseClient.storage.from(BUCKET).remove([path]);
        throw insErr;
      }

      // Actualizar feed, enfocar mapa y mostrar estado aprobado persistente
      await loadPosts();
      focusOnMap(coordsToUse.lat, coordsToUse.lng);
      setStatusFinished(true);
    } catch (err) {
      console.error(err);
      setStatusFinished(false, err?.message || 'un error inesperado al subir');
    }
  })();
}

init().catch((err) => {
  console.error(err);
  document.getElementById('posts-feed').innerHTML =
    `<div class="empty-state">Error al iniciar: ${esc(err.message)}. Revisa conexion.js y la consola (F12).</div>`;
});