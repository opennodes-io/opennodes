// Where models run: a live map of known serving sites from the registry, shared by the home, Europe
// and Canada pages. Markup: <div class="sitemap" hidden data-countries="FR,DE,..." data-label="Europe">
// and a <p data-where-sum> holding a snapshot line. The summary refreshes from the registry;
// Leaflet and the map tiles load only when the map scrolls into view, and the snapshot line
// stays if anything fails. data-group="region" summarises by province or state instead of by
// country (for one-country pages). The page's <html lang> picks English or French text.
(() => {
  const REG = 'https://registry.opennodes.io';
  const LEAFLET = {
    css: ['https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css', 'sha512-h9FcoyWjHcOcmEVkxOfTLnmZFWIH0iZhZT1H2TbOq55xssQGEJHEaIm+PgoUaZbRvQTNTluNOEfb1ZRy6D3BOw=='],
    js: ['https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js', 'sha512-puJW3E/qXDqYp9IfhAI54BJEaWIfloJ7JWs7OeD5i6ruC9JZL1gERT1wjtwXFlh7CjE7ZJ+/vcRZRkIYIb6p4g=='],
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const FR = (document.documentElement.lang || 'en').toLowerCase().startsWith('fr');
  const LOCALE = FR ? 'fr-CA' : 'en-US';
  // Every visible word, in the page's language. Registry values (site names, notes, model names)
  // stay as published.
  const T = FR ? {
    site: ['site', 'sites'], provider: ['fournisseur', 'fournisseurs'], model: ['modèle', 'modèles'],
    country: ['pays', 'pays'], moreCountry: ['autre pays', 'autres pays'], moreRegion: ['autre région', 'autres régions'],
    resIn: ' en ', region: ['région', 'régions'], live: 'en service', planned: 'prévus', in: ' au ', from: ' de ',
    head: 'Données en direct du registre : ', none: (l) => `Données en direct du registre : aucun site${l ? ' au ' + l : ''} n'est encore cartographié.`,
    notNamed: 'site non nommé', noModels: 'aucun modèle publié', approx: (p) => `Approximatif : seul le niveau « ${p} » est connu`,
    residency: 'Résidence : ', card: 'fiche du nœud', and: '; et ',
    status: { live: 'en service', planned: 'prévu' }, basis: { claimed: 'déclaré', documented: 'documenté', measured: 'mesuré', attested: 'attesté' },
    RES: { processing: 'traitement', storage: 'stockage seulement', none: 'aucune zone fixe', unstated: 'non précisé' },
    optIn: ' (sur demande)', enterprise: ' (entreprise)',
  } : {
    site: ['site', 'sites'], provider: ['provider', 'providers'], model: ['model', 'models'],
    country: ['country', 'countries'], moreCountry: ['more country', 'more countries'], moreRegion: ['more region', 'more regions'],
    resIn: ' in ', region: ['region', 'regions'], live: 'live', planned: 'planned', in: ' in ', from: ' from ',
    head: 'Live from the registry: ', none: (l) => `Live from the registry: no sites${l ? ' in ' + l : ''} are mapped yet.`,
    notNamed: 'site not named', noModels: 'no models listed', approx: (p) => `Approximate: only the ${p} is known`,
    residency: 'Residency: ', card: 'node card', and: '; and ',
    status: {}, basis: {},
    RES: { processing: 'processing', storage: 'storage only', none: 'no fixed area', unstated: 'not stated' },
    optIn: ' (opt in)', enterprise: ' (enterprise)',
  };
  const plural = (n, [one, many]) => `${n.toLocaleString(LOCALE)} ${n === 1 ? one : many}`;
  // Canadian provinces and territories (ISO 3166-2:CA): Intl.DisplayNames has no subdivisions.
  const PROVINCES = FR
    ? { AB: 'Alberta', BC: 'Colombie-Britannique', MB: 'Manitoba', NB: 'Nouveau-Brunswick', NL: 'Terre-Neuve-et-Labrador', NS: 'Nouvelle-Écosse', NT: 'Territoires du Nord-Ouest', NU: 'Nunavut', ON: 'Ontario', PE: 'Île-du-Prince-Édouard', QC: 'Québec', SK: 'Saskatchewan', YT: 'Yukon' }
    : { AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador', NS: 'Nova Scotia', NT: 'Northwest Territories', NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon' };
  const regionName = (r) => {
    const [c, sub] = String(r ?? '').split('-');
    return (c === 'CA' && PROVINCES[sub]) || (sub ? r : (FR ? 'province non précisée' : 'province not stated'));
  };
  // A residency commitment (ONP-2 §3b) in a few words: "processing in EU (opt in)".
  const residency = (r) => `${T.RES[r.commitment] ?? T.RES.unstated}${r.scope?.length ? T.resIn + r.scope.join(r.per_region ? (FR ? ' ou ' : ' or ') : '+') : ''}`
    + (r.availability === 'opt_in' ? T.optIn : r.availability === 'enterprise' ? T.enterprise : '');
  const loadLeaflet = () => new Promise((resolve, reject) => {
    const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: LEAFLET.css[0], integrity: LEAFLET.css[1], crossOrigin: 'anonymous', referrerPolicy: 'no-referrer' });
    const js = Object.assign(document.createElement('script'), { src: LEAFLET.js[0], integrity: LEAFLET.js[1], crossOrigin: 'anonymous', referrerPolicy: 'no-referrer' });
    js.onload = () => resolve(window.L);
    js.onerror = () => reject(new Error('map library did not load'));
    document.head.append(css, js);
  });

  /** "Live from the registry: 23 sites in 2 countries — Canada, 20 sites from 14 providers; ..."
   *  With byRegion: "Live from the registry: 28 sites from 22 providers in Canada — Quebec, 11 sites from 9 providers; ..." */
  function summary(sites, label, byRegion) {
    const names = new Intl.DisplayNames([FR ? 'fr' : 'en'], { type: 'region' });
    const groups = new Map();
    for (const s of sites) {
      const k = byRegion ? regionName(s.region) : s.country;
      const c = groups.get(k) ?? { sites: 0, providers: new Set() };
      c.sites++; c.providers.add(s.node_id);
      groups.set(k, c);
    }
    if (!sites.length) return T.none(label);
    // The six largest groups by name; the rest as a count, so the line stays one or two lines.
    const rows = [...groups].sort((a, b) => b[1].sites - a[1].sites).slice(0, 6)
      .map(([k, v]) => `${byRegion ? k : names.of(k) ?? k}, ${plural(v.sites, T.site)}${T.from}${plural(v.providers.size, T.provider)}`);
    const more = groups.size - rows.length;
    const planned = sites.filter((s) => s.status === 'planned').length;
    const total = byRegion
      ? `${plural(sites.length, T.site)}${T.from}${plural(new Set(sites.map((s) => s.node_id)).size, T.provider)}`
      : `${plural(sites.length, T.site)}${T.in}${plural(groups.size, T.country)}`;
    return `${T.head}${total}${label ? T.in + label : ''}`
      + `${planned ? ` (${(sites.length - planned).toLocaleString(LOCALE)} ${T.live}, ${planned.toLocaleString(LOCALE)} ${T.planned})` : ''} — ${rows.join(FR ? ' ; ' : '; ')}${more ? `${T.and}${plural(more, byRegion ? T.moreRegion : T.moreCountry)}` : ''}.`;
  }

  async function draw(box, sites) {
    const tiles = (await (await fetch(REG + '/v0/health')).json()).map;
    if (!tiles) throw new Error('the registry has no map tiles configured');
    const L = await loadLeaflet();
    const [lat0, lon0, zoom0] = (box.dataset.view ?? '50,-95,3').split(',').map(Number);
    const map = L.map(box, { worldCopyJump: true, scrollWheelZoom: false }).setView([lat0, lon0], zoom0);
    L.tileLayer(tiles.tiles, { attribution: tiles.attribution, maxZoom: tiles.max_zoom ?? 19 }).addTo(map);
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    // One marker per point: sites in the same city share it.
    const groups = new Map();
    for (const s of sites.filter((x) => x.geo)) {
      const key = s.geo.lat.toFixed(3) + ',' + s.geo.lon.toFixed(3);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    const bounds = [];
    for (const group of groups.values()) {
      const { lat, lon } = group[0].geo;
      const models = group.reduce((n, s) => n + s.models.length, 0);
      const planned = group.every((s) => s.status === 'planned');
      L.circleMarker([lat, lon], {
        radius: Math.min(22, 6 + Math.sqrt(models) * 2.2), color: accent, weight: 2, fillColor: accent,
        fillOpacity: group.every((s) => s.geo.derived) ? 0 : 0.55, dashArray: planned ? '4 3' : null,
      }).bindPopup(group.map((s) => `<div class="site"><b>${esc(s.provider)}</b>${s.operator_country ? ` (${esc(s.operator_country)})` : ''}<br>
        ${esc(s.site ?? T.notNamed)} · ${esc(s.region)} · ${esc(T.status[s.status] ?? s.status)} · ${esc(T.basis[s.basis] ?? s.basis)}
        ${s.geo.derived ? `<br><i>${esc(T.approx(s.geo.precision))}</i>` : ''}
        <br>${s.models.length ? esc(s.models.slice(0, 6).map((m) => m.name).join(', ')) + (s.models.length > 6 ? ` +${s.models.length - 6}${FR ? ' autres' : ' more'}` : '') : esc(s.models_note ?? T.noModels)}
        ${s.residency?.length ? `<br>${T.residency}${esc(s.residency.map(residency).join('; '))}` : ''}
        ${s.source === 'seed' && s.node_id.startsWith('import.seed.') ? '' : `<br><a href="${REG}/#/node/${encodeURIComponent(s.node_id)}">${T.card}</a>`}</div>`).join(''), { maxWidth: 300, maxHeight: 300 })
        .bindTooltip(`${plural(group.length, T.site)} · ${plural(models, T.model)}`)
        .addTo(map);
      bounds.push([lat, lon]);
    }
    if (bounds.length) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 5 });
  }

  const box = document.querySelector('.sitemap');
  const sum = document.querySelector('[data-where-sum]');
  if (!box || !('IntersectionObserver' in window)) return;
  const only = box.dataset.countries ? new Set(box.dataset.countries.split(',')) : null;
  const seen = new IntersectionObserver(async ([e]) => {
    if (!e.isIntersecting) return;
    seen.disconnect();
    // Show the empty frame at once so the page does not jump when the map arrives.
    box.hidden = false;
    try {
      const j = await (await fetch(REG + '/v0/locations')).json();
      const sites = only ? j.sites.filter((s) => only.has(s.country)) : j.sites;
      if (sum) sum.textContent = summary(sites, box.dataset.label, box.dataset.group === 'region');
      await draw(box, sites);
    } catch { box.hidden = true; /* keep the snapshot line and the links */ }
  }, { rootMargin: '200px' });
  // The section, not the hidden map, is what scrolls into view.
  seen.observe(box.closest('section') ?? box);
})();
