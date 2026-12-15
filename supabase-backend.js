/**
 * SUPABASE BACKEND (zamena za github-backend.js)
 * ----------------------------------------------
 * Presreće iste fetch() pozive ka starom SCRIPT_URL-u (Google Apps Script)
 * i preusmerava ih na Supabase (Auth + Postgres + RLS).
 *
 * index.html i admin.html i dalje pozivaju fetch(SCRIPT_URL, {action}) —
 * ovaj sloj vraća isti oblik odgovora kao ranije: { ok, json() }.
 *
 * Redosled učitavanja u HTML-u (VAŽNO):
 *   1. @supabase/supabase-js (CDN)   -> definiše window.supabase
 *   2. supabase-config.js            -> definiše SUPABASE_CONFIG
 *   3. supabase-backend.js (ovaj)    -> pravi klijent + presretač
 *   4. glavni <script> u stranici
 *
 * Bezbednost: pravu zaštitu obezbeđuju RLS pravila u bazi (schema.sql).
 * Anon ključ je javan; bez validne prijave (JWT) RLS ne dozvoljava pristup.
 */
(function () {
  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    console.error('supabase-js nije učitan pre supabase-backend.js');
    return;
  }
  if (typeof SUPABASE_CONFIG === 'undefined') {
    console.error('SUPABASE_CONFIG nije definisan (supabase-config.js mora ići pre ovog fajla).');
    return;
  }

  // Izričito zabranjuje keširanje GET zahteva ka bazi (i na nivou browsera
  // i traži od mrežnih proksija da ne vraćaju uskladištenu/zastarelu verziju
  // odgovora) — sprečava situaciju gde korisnik, posebno na sporijoj ili
  // mrežno "agresivnoj" vezi, vidi stariju verziju podataka dok se stranica
  // ne zatvori i ponovo otvori.
  //
  // VAŽNO: dodatna Cache-Control/Pragma ZAGLAVLJA se dodaju SAMO za GET
  // (čitanje podataka) — Edge funkcije (POST pozivi, npr. slanje mejlova)
  // imaju sopstvenu, užu CORS listu dozvoljenih zaglavlja koja NE uključuje
  // Cache-Control, pa bi dodavanje tog zaglavlja tamo blokiralo ceo poziv
  // (CORS preflight odbijen pre nego što zahtev uopšte krene). POST pozivi
  // se ionako ne keširaju od strane browsera, pa im ni ne trebaju ova
  // zaglavlja — "cache:no-store" (fetch opcija, ne pravo HTTP zaglavlje,
  // pa ne izaziva CORS proveru) se i dalje primenjuje na sve pozive.
  function noCacheFetch_(url, options = {}) {
    const jeGet = !options.method || options.method.toUpperCase() === 'GET';
    let headers = options.headers;
    if (jeGet) {
      headers = new Headers(options.headers || {});
      headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      headers.set('Pragma', 'no-cache');
    }
    return fetch(url, { ...options, cache: 'no-store', headers });
  }

  const sbClient = window.supabase.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey, {
    global: { fetch: noCacheFetch_ },
  });
  window.sbClient = sbClient;

  const GAS_MATCH = 'script.google.com/macros/';

  /* ---- Username <-> email mapiranje ---- */
  function usernameToEmail_(u) {
    return String(u).trim().toLowerCase() + '@' + SUPABASE_CONFIG.emailDomain;
  }
  function emailToUsername_(e) {
    return String(e || '').split('@')[0];
  }

  /* ---- gradiliste_raw <-> JS (ista semantika kao stari data.json) ---- */
  function parseGradiliste_(raw) {
    const v = String(raw || '').trim();
    if (v === 'SVA') return null;
    if (v === '') return [];
    return v.split(',').map(s => s.trim()).filter(Boolean);
  }
  function serializeGradiliste_(g) {
    if (g === null || g === 'SVA') return 'SVA';
    if (!Array.isArray(g) || g.length === 0) return '';
    return g.join(',');
  }

  /* ---- Mapiranje reda baze -> oblik koji frontend očekuje ---- */
  function mapRequest_(r) {
    return {
      id: r.id,
      redniBroj: r.redni_broj,
      gradiliste: r.gradiliste,
      godina: r.godina,
      nalog: r.nalog,
      stavke: r.stavke,
      createdBy: r.created_by,
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
      status: r.status || 'u_izradi',
      approvalStep: r.approval_step || 0,
      lastReturnComment: r.last_return_comment || null,
      napomena: r.napomena || '',
      prilozi: r.prilozi || []
    };
  }

  function mapPonuda_(p) {
    return {
      id: p.id,
      brojIzvestaja: p.broj_izvestaja,
      requestId: p.request_id,
      vrstaRadova: p.vrsta_radova,
      adresaIsporuke: p.adresa_isporuke,
      kursEur: p.kurs_eur,
      avans: p.avans,
      nacinPlacanja: p.nacin_placanja,
      garancijaZaPlacanje: p.garancija_za_placanje,
      napomena: p.napomena || '',
      stavke: p.stavke,
      status: p.status,
      approvalStep: p.approval_step || 0,
      lastReturnComment: p.last_return_comment || null,
      porucen: !!p.porucen,
      createdBy: p.created_by,
      createdAt: p.created_at ? new Date(p.created_at).getTime() : Date.now(),
      updatedAt: p.updated_at ? new Date(p.updated_at).getTime() : Date.now()
    };
  }

  /* ============================================================
     AUTH
     ============================================================ */
  // Razlikuje pogrešnu lozinku od nedostupnog servera (npr. pauziran
  // Supabase projekat vraća 5xx/HTML) — ranije je sve izgledalo kao
  // "pogrešna lozinka".
  function porukaGreskePrijave_(error) {
    const code = error && error.code;
    const status = error && error.status;
    if (code === 'invalid_credentials' || code === 'invalid_grant') return 'Pogrešno korisničko ime ili lozinka.';
    if (status === 429 || code === 'over_request_rate_limit') return 'Previše pokušaja prijave. Sačekaj nekoliko minuta pa pokušaj ponovo.';
    if (status === 400 && /invalid login/i.test(String(error.message || ''))) return 'Pogrešno korisničko ime ili lozinka.';
    console.error('Greška pri prijavi:', error);
    return 'Server za prijavu trenutno nije dostupan. Pokušaj ponovo za nekoliko minuta; ako se ponavlja, javi administratoru.';
  }

  async function checkLogin_(body) {
    const username = (body.username || '').trim();
    const password = body.password || '';
    if (!username || !password) return { error: 'Korisničko ime i lozinka su obavezni.' };
    let data, error;
    try {
      ({ data, error } = await sbClient.auth.signInWithPassword({
        email: usernameToEmail_(username),
        password
      }));
    } catch (e) {
      error = e;
    }
    if (error) return { error: porukaGreskePrijave_(error) };
    if (!data || !data.session) return { error: 'Pogrešno korisničko ime ili lozinka.' };
    return { ok: true, username };
  }

  /* ============================================================
     GET akcije (čitanje)
     ============================================================ */
  async function doGet_(params) {
    const action = params.action;

    if (action === 'list') {
      const { data, error } = await sbClient.from('requests').select('*').order('created_at', { ascending: true });
      if (error) throw error;
      const creatorIds = [...new Set(data.map(r => r.created_by).filter(Boolean))];
      let creatorsById = {};
      if (creatorIds.length) {
        const { data: profs } = await sbClient.from('profiles_public').select('id, username, email').in('id', creatorIds);
        if (profs) profs.forEach(p => { creatorsById[p.id] = p; });
      }
      return {
        requests: data.map(r => {
          const p = r.created_by ? creatorsById[r.created_by] : null;
          return {
            ...mapRequest_(r),
            createdByUsername: p ? p.username : null,
            createdByEmail: p ? (p.email || null) : null
          };
        })
      };
    }
    if (action === 'peek') {
      const g = params.gradiliste;
      if (!g) return { error: 'Nedostaje oznaka gradilišta.' };
      const { data, error } = await sbClient.rpc('peek_next', { p_gradiliste: String(g) });
      if (error) throw error;
      return { next: data };
    }
    if (action === 'listGradilista') {
      const { data, error } = await sbClient.from('gradilista').select('*').order('kod');
      if (error) throw error;
      return { gradilista: data.map(r => ({ kod: r.kod, naziv: r.naziv, upravnikId: r.upravnik_id || null })) };
    }
    if (action === 'listNalozi') {
      const { data, error } = await sbClient.from('nalozi').select('*').order('kod');
      if (error) throw error;
      return { nalozi: data.map(r => ({ kod: r.kod, opis: r.opis, gradiliste: parseGradiliste_(r.gradiliste_raw) })) };
    }
    if (action === 'listPonude') {
      const { data, error } = await sbClient.from('ponude_izvestaji').select('*').order('created_at', { ascending: false });
      if (error) throw error;
      const creatorIds = [...new Set(data.map(r => r.created_by).filter(Boolean))];
      let creatorsById = {};
      if (creatorIds.length) {
        const { data: profs } = await sbClient.from('profiles_public').select('id, username, email').in('id', creatorIds);
        if (profs) profs.forEach(p => { creatorsById[p.id] = p; });
      }
      return {
        ponude: data.map(r => {
          const p = r.created_by ? creatorsById[r.created_by] : null;
          return { ...mapPonuda_(r), createdByUsername: p ? p.username : null, createdByEmail: p ? (p.email || null) : null };
        })
      };
    }
    if (action === 'listPonudaLog') {
      const ponudaId = params.ponudaId;
      if (!ponudaId) return { error: 'Nedostaje ID izveštaja.' };
      const { data, error } = await sbClient.from('ponuda_approval_log')
        .select('*').eq('ponuda_id', ponudaId).order('created_at', { ascending: true });
      if (error) throw error;
      const actorIds = [...new Set(data.map(r => r.actor_id).filter(Boolean))];
      let usernames = {};
      if (actorIds.length) {
        const { data: profs } = await sbClient.from('profiles_public').select('id, username').in('id', actorIds);
        if (profs) profs.forEach(p => { usernames[p.id] = p.username; });
      }
      return {
        log: data.map(r => ({
          step: r.step,
          action: r.action,
          actorUsername: r.actor_id ? (usernames[r.actor_id] || null) : null,
          komentar: r.komentar,
          createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now()
        }))
      };
    }
    if (action === 'listAdrese') {
      const { data, error } = await sbClient.from('adrese_isporuke').select('*').order('naziv');
      if (error) throw error;
      return { adrese: data.map(r => ({ naziv: r.naziv, adresa: r.adresa })) };
    }
    if (action === 'listPorucenePonude') {
      const { data, error } = await sbClient.rpc('get_porucene_ponude');
      if (error) throw error;
      return { porucene: (data || []).filter(x => x.porucen).map(x => x.request_id) };
    }
    if (action === 'listApprovalRoles') {
      const { data, error } = await sbClient.from('approval_roles').select('*').order('step');
      if (error) throw error;
      const userIds = data.map(r => r.user_id).filter(Boolean);
      let profilesById = {};
      if (userIds.length) {
        const { data: profs } = await sbClient.from('profiles_public').select('id, username, email').in('id', userIds);
        if (profs) profs.forEach(p => { profilesById[p.id] = p; });
      }
      return {
        roles: data.map(r => {
          const p = r.user_id ? profilesById[r.user_id] : null;
          return {
            step: r.step,
            nazivUloge: r.naziv_uloge,
            userId: r.user_id,
            username: p ? p.username : null,
            email: p ? (p.email || null) : null
          };
        })
      };
    }
    if (action === 'listDatumiOdobrenja') {
      // Datum konačnog odobrenja po zahtevu (poslednji 'konacno_odobreno' u logu).
      const { data, error } = await sbClient.from('request_approval_log')
        .select('request_id, created_at').eq('action', 'konacno_odobreno');
      if (error) throw error;
      const datumi = {};
      (data || []).forEach(r => {
        const ms = new Date(r.created_at).getTime();
        if (!datumi[r.request_id] || ms > datumi[r.request_id]) datumi[r.request_id] = ms;
      });
      return { datumi };
    }
    if (action === 'listApprovalLog') {
      const requestId = params.requestId;
      if (!requestId) return { error: 'Nedostaje ID zahteva.' };
      const { data, error } = await sbClient.from('request_approval_log')
        .select('*').eq('request_id', requestId).order('created_at', { ascending: true });
      if (error) throw error;
      const actorIds = [...new Set(data.map(r => r.actor_id).filter(Boolean))];
      let usernames = {};
      if (actorIds.length) {
        const { data: profs } = await sbClient.from('profiles_public').select('id, username').in('id', actorIds);
        if (profs) profs.forEach(p => { usernames[p.id] = p.username; });
      }
      return {
        log: data.map(r => ({
          step: r.step,
          action: r.action,
          actorUsername: r.actor_id ? (usernames[r.actor_id] || null) : null,
          komentar: r.komentar,
          createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now()
        }))
      };
    }
    return { error: 'Nepoznata akcija.' };
  }

  /* ============================================================
     POST akcije (upis)
     ============================================================ */
  async function doPost_(body) {
    switch (body.action) {
      case 'checkLogin': return checkLogin_(body);
      case 'add': return addRequest_(body);
      case 'update': return updateRequest_(body);
      case 'updatePrilozi': return updatePrilozi_(body);
      case 'delete': return deleteRequest_(body);
      case 'addGradiliste': return addGradiliste_(body);
      case 'updateGradiliste': return updateGradiliste_(body);
      case 'deleteGradiliste': return deleteGradiliste_(body);
      case 'addNalog': return addNalog_(body);
      case 'updateNalog': return updateNalog_(body);
      case 'deleteNalog': return deleteNalog_(body);
      case 'addPonuda': return addPonuda_(body);
      case 'addDopunskiIzvestaj': return addDopunskiIzvestaj_(body);
      case 'updatePonuda': return updatePonuda_(body);
      case 'deletePonuda': return deletePonuda_(body);
      case 'posaljiPonuduNaOveru': return posaljiPonuduNaOveru_(body);
      case 'overiPonudu': return overiPonudu_(body);
      case 'vratiPonuduNaDoradu': return vratiPonuduNaDoradu_(body);
      case 'postaviPorucenoPonuda': return postaviPorucenoPonuda_(body);
      case 'addAdresa': return addAdresa_(body);
      case 'updateAdresa': return updateAdresa_(body);
      case 'deleteAdresa': return deleteAdresa_(body);
      case 'posaljiNaOveru': return posaljiNaOveru_(body);
      case 'overiZahtev': return overiZahtev_(body);
      case 'vratiNaDoradu': return vratiNaDoradu_(body);
      case 'updateApprovalRole': return updateApprovalRole_(body);
      case 'posaljiUpravniku': return posaljiUpravniku_(body);
      case 'vratiReferentu': return vratiReferentu_(body);
      case 'setUserRole': return setUserRole_(body);
      default: return { error: 'Nepoznata akcija.' };
    }
  }

  /* ---- Zahtevi ---- */
  async function addRequest_(body) {
    const g = parseInt(body.gradiliste, 10);
    if (!g || g < 901 || g > 999) return { error: 'Neispravna oznaka gradilišta.' };
    const nalogValid = /^\d+(\/\d+)*$/.test(body.nalog || '') || body.nalog === 'SOPSTVENE' || body.nalog === 'TEST'; // TEST = privremeni izuzetak za testiranje, ukloniti kasnije
    if (!nalogValid) return { error: 'Neispravan format naloga za realizaciju.' };
    if (!Array.isArray(body.stavke) || body.stavke.length === 0) return { error: 'Specifikacija je prazna.' };
    const broj = body.broj ? parseInt(body.broj, 10) : null;
    if (broj !== null && (!Number.isInteger(broj) || broj < 1)) return { error: 'Redni broj mora biti pozitivan ceo broj.' };

    const { data, error } = await sbClient.rpc('add_request', {
      p_gradiliste: String(g),
      p_godina: String(body.godina),
      p_nalog: body.nalog,
      p_stavke: body.stavke,
      p_broj: broj,
      p_napomena: body.napomena || ''
    });
    if (error) return { error: error.message };
    const row = Array.isArray(data) ? data[0] : data;
    return { request: mapRequest_(row) };
  }

  async function updateRequest_(body) {
    const nalogValid = /^\d+(\/\d+)*$/.test(body.nalog || '') || body.nalog === 'SOPSTVENE' || body.nalog === 'TEST'; // TEST = privremeni izuzetak za testiranje, ukloniti kasnije
    if (!nalogValid) return { error: 'Neispravan format naloga za realizaciju.' };
    if (!Array.isArray(body.stavke) || body.stavke.length === 0) return { error: 'Specifikacija je prazna.' };
    const { data, error } = await sbClient.from('requests')
      .update({ nalog: body.nalog, stavke: body.stavke, napomena: body.napomena ?? '' })
      .eq('id', body.id).select().maybeSingle();
    if (error) return { error: error.message };
    if (!data) return { error: 'Zahtev nije pronađen.' };
    return { request: mapRequest_(data) };
  }

  async function updatePrilozi_(body) {
    const { data, error } = await sbClient.from('requests')
      .update({ prilozi: body.prilozi || [] })
      .eq('id', body.id).select().maybeSingle();
    if (error) return { error: error.message };
    if (!data) return { error: 'Zahtev nije pronađen.' };
    return { request: mapRequest_(data) };
  }

  async function deleteRequest_(body) {
    const { error } = await sbClient.from('requests').delete().eq('id', body.id);
    if (error) return { error: error.message };
    return { ok: true };
  }

  /* ---- Gradilišta ---- */
  async function addGradiliste_(body) {
    const kod = parseInt(body.kod, 10);
    if (!kod || kod < 901 || kod > 999) return { error: 'Oznaka gradilišta mora biti broj od 901 do 999.' };
    const naziv = (body.naziv || '').trim();
    if (!naziv) return { error: 'Naziv gradilišta je obavezan.' };
    const { error } = await sbClient.from('gradilista').insert({ kod: String(kod), naziv, upravnik_id: body.upravnikId || null });
    if (error) return { error: error.code === '23505' ? 'Gradilište sa tom oznakom već postoji.' : error.message };
    return { gradiliste: { kod: String(kod), naziv } };
  }

  async function updateGradiliste_(body) {
    const naziv = (body.naziv || '').trim();
    if (!naziv) return { error: 'Naziv gradilišta je obavezan.' };
    const izmena = { naziv };
    if ('upravnikId' in body) izmena.upravnik_id = body.upravnikId || null;
    const { data, error } = await sbClient.from('gradilista')
      .update(izmena).eq('kod', String(body.kod)).select().maybeSingle();
    if (error) return { error: error.message };
    if (!data) return { error: 'Gradilište nije pronađeno.' };
    return { gradiliste: { kod: String(body.kod), naziv } };
  }

  async function deleteGradiliste_(body) {
    const { error } = await sbClient.from('gradilista').delete().eq('kod', String(body.kod));
    if (error) return { error: error.message };
    return { ok: true };
  }

  /* ---- Nalozi ---- */
  async function addNalog_(body) {
    const kod = (body.kod || '').trim();
    if (!kod) return { error: 'Kod naloga je obavezan.' };
    const kodValid = /^\d+(\/\d+)*$/.test(kod) || kod === 'SOPSTVENE' || kod === 'TEST'; // TEST = privremeni izuzetak za testiranje, ukloniti kasnije
    if (!kodValid) return { error: 'Kod naloga mora biti niz brojeva odvojenih kosom crtom (npr. 720/26/011) ili "SOPSTVENE".' };
    const opis = (body.opis || '').trim();
    const raw = serializeGradiliste_(body.gradiliste);
    const { error } = await sbClient.from('nalozi').insert({ kod, opis, gradiliste_raw: raw });
    if (error) return { error: error.code === '23505' ? 'Nalog sa tim kodom već postoji.' : error.message };
    return { nalog: { kod, opis, gradiliste: parseGradiliste_(raw) } };
  }

  async function updateNalog_(body) {
    const opis = (body.opis || '').trim();
    const raw = serializeGradiliste_(body.gradiliste);
    const { data, error } = await sbClient.from('nalozi')
      .update({ opis, gradiliste_raw: raw }).eq('kod', String(body.kod)).select().maybeSingle();
    if (error) return { error: error.message };
    if (!data) return { error: 'Nalog nije pronađen.' };
    return { nalog: { kod: body.kod, opis, gradiliste: parseGradiliste_(raw) } };
  }

  async function deleteNalog_(body) {
    const { error } = await sbClient.from('nalozi').delete().eq('kod', String(body.kod));
    if (error) return { error: error.message };
    return { ok: true };
  }

  /* ---- Ponude (izveštaji o prispelim ponudama) ---- */
  async function addPonuda_(body) {
    if (!body.requestId) return { error: 'Nedostaje zahtev za nabavku.' };
    const { data, error } = await sbClient.rpc('add_ponuda_izvestaj', {
      p_request_id: body.requestId,
      p_vrsta_radova: body.vrstaRadova || '',
      p_adresa_isporuke: body.adresaIsporuke || '',
      p_kurs_eur: body.kursEur ?? null,
      p_avans: body.avans || '',
      p_nacin_placanja: body.nacinPlacanja || '',
      p_garancija_za_placanje: body.garancijaZaPlacanje || '',
      p_stavke: body.stavke || [],
      p_napomena: body.napomena || ''
    });
    if (error) return { error: error.message };
    const row = Array.isArray(data) ? data[0] : data;
    return { ponuda: mapPonuda_(row) };
  }

  // Dopunski izveštaj (IP-...-D1, -D2...) za pozicije koje nisu pokrivene.
  async function addDopunskiIzvestaj_(body) {
    if (!body.parentId) return { error: 'Nedostaje izveštaj od kog se pravi dopuna.' };
    const { data, error } = await sbClient.rpc('add_dopunski_izvestaj', {
      p_parent_id: body.parentId,
      p_stavke: body.stavke || []
    });
    if (error) return { error: error.message };
    const row = Array.isArray(data) ? data[0] : data;
    return { ponuda: mapPonuda_(row) };
  }

  async function updatePonuda_(body) {
    const patch = {
      vrsta_radova: body.vrstaRadova ?? '',
      adresa_isporuke: body.adresaIsporuke ?? '',
      kurs_eur: body.kursEur ?? null,
      avans: body.avans ?? '',
      nacin_placanja: body.nacinPlacanja ?? '',
      garancija_za_placanje: body.garancijaZaPlacanje ?? '',
      napomena: body.napomena ?? '',
      stavke: body.stavke ?? [],
      updated_at: new Date().toISOString()
    };
    const { data, error } = await sbClient.from('ponude_izvestaji')
      .update(patch).eq('id', body.id).select().maybeSingle();
    if (error) return { error: error.message };
    if (!data) return { error: 'Izveštaj nije pronađen.' };
    return { ponuda: mapPonuda_(data) };
  }

  async function deletePonuda_(body) {
    const { error } = await sbClient.from('ponude_izvestaji').delete().eq('id', body.id);
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function posaljiPonuduNaOveru_(body) {
    const { error } = await sbClient.rpc('posalji_ponudu_na_overu', { p_ponuda_id: body.id });
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function overiPonudu_(body) {
    const { error } = await sbClient.rpc('overi_ponudu', {
      p_ponuda_id: body.id,
      p_stavke: body.stavke || null,
      p_komentar: body.komentar || null
    });
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function postaviPorucenoPonuda_(body) {
    const { error } = await sbClient.rpc('postavi_porucen_ponuda', {
      p_ponuda_id: body.id, p_porucen: !!body.porucen
    });
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function vratiPonuduNaDoradu_(body) {
    const { error } = await sbClient.rpc('vrati_ponudu_na_doradu', {
      p_ponuda_id: body.id,
      p_komentar: body.komentar || '',
      p_stavke: body.stavke || null
    });
    if (error) return { error: error.message };
    return { ok: true };
  }

  /* ---- Adrese isporuke ---- */
  async function addAdresa_(body) {
    const naziv = (body.naziv || '').trim();
    if (!naziv) return { error: 'Naziv je obavezan.' };
    const adresa = (body.adresa || '').trim();
    const { error } = await sbClient.from('adrese_isporuke').insert({ naziv, adresa });
    if (error) return { error: error.code === '23505' ? 'Adresa sa tim nazivom već postoji.' : error.message };
    return { adresaObj: { naziv, adresa } };
  }

  async function updateAdresa_(body) {
    const adresa = (body.adresa || '').trim();
    const { data, error } = await sbClient.from('adrese_isporuke')
      .update({ adresa }).eq('naziv', String(body.naziv)).select().maybeSingle();
    if (error) return { error: error.message };
    if (!data) return { error: 'Adresa nije pronađena.' };
    return { adresaObj: { naziv: body.naziv, adresa } };
  }

  async function deleteAdresa_(body) {
    const { error } = await sbClient.from('adrese_isporuke').delete().eq('naziv', String(body.naziv));
    if (error) return { error: error.message };
    return { ok: true };
  }

  /* ---- Lanac odobravanja zahteva ---- */
  async function posaljiNaOveru_(body) {
    const { error } = await sbClient.rpc('posalji_na_overu', { p_request_id: body.id });
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function overiZahtev_(body) {
    const { error } = await sbClient.rpc('overi_zahtev', {
      p_request_id: body.id,
      p_stavke: body.stavke || null,
      p_komentar: body.komentar || null
    });
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function vratiNaDoradu_(body) {
    const { error } = await sbClient.rpc('vrati_na_doradu', {
      p_request_id: body.id,
      p_komentar: body.komentar || '',
      p_stavke: body.stavke || null
    });
    if (error) return { error: error.message };
    return { ok: true };
  }

  /* ---- Referent gradilišta -> upravnik gradilišta ---- */
  async function posaljiUpravniku_(body) {
    const { error } = await sbClient.rpc('posalji_upravniku', { p_request_id: body.id });
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function vratiReferentu_(body) {
    const { error } = await sbClient.rpc('vrati_referentu', { p_request_id: body.id, p_komentar: body.komentar || '' });
    if (error) return { error: error.message };
    return { ok: true };
  }

  // Admin: uloga Korisnik <-> Referent (admin i magacioner se ovde ne menjaju)
  async function setUserRole_(body) {
    const { error } = await sbClient.rpc('set_user_role', { p_user_id: body.id, p_role: body.role });
    if (error) return { error: error.message };
    return { ok: true };
  }

  async function updateApprovalRole_(body) {
    const step = Number(body.step);
    if (!step || step < 1 || step > 4) return { error: 'Nepoznat korak.' };
    const { error } = await sbClient.from('approval_roles')
      .update({ user_id: body.userId || null }).eq('step', step);
    if (error) return { error: error.message };
    return { ok: true };
  }

  /* ============================================================
     PRESRETANJE fetch() POZIVA KA STAROM SCRIPT_URL-U
     ============================================================ */
  const _origFetch = window.fetch.bind(window);
  window.fetch = async function (url, opts) {
    if (typeof url === 'string' && url.indexOf(GAS_MATCH) !== -1) {
      try {
        let result;
        if (opts && opts.method === 'POST') {
          result = await doPost_(JSON.parse(opts.body));
        } else {
          const qi = url.indexOf('?');
          const params = {};
          if (qi !== -1) new URLSearchParams(url.slice(qi + 1)).forEach((v, k) => { params[k] = v; });
          result = await doGet_(params);
        }
        return { ok: true, json: async () => result };
      } catch (err) {
        console.error('Supabase backend greška:', err);
        // ok:false — bitno da pozivaoci koji proveravaju "if(!res.ok)"
        // stvarno primete grešku, umesto da je tiho protumače kao prazan
        // uspešan odgovor (npr. "nema podataka" umesto prave greške).
        return { ok: false, json: async () => ({ error: String(err.message || err) }) };
      }
    }
    return _origFetch(url, opts);
  };

  /* ============================================================
     POMOĆNI HELPERI ZA STRANICE (auth)
     ============================================================ */
  window.ZN = {
    usernameToEmail: usernameToEmail_,
    emailToUsername: emailToUsername_,
    async currentUsername() {
      const { data } = await sbClient.auth.getSession();
      return data.session ? emailToUsername_(data.session.user.email) : null;
    },
    async currentUserId() {
      const { data } = await sbClient.auth.getSession();
      return data.session ? data.session.user.id : null;
    },
    // Prava adresa za slanje mejlova (koristi profiles.email ako je admin
    // podesio; u suprotnom pretpostavlja "korisnicko_ime@te-enel.rs").
    async myMailAddress() {
      const { data: sessionData } = await sbClient.auth.getSession();
      if (!sessionData.session) return null;
      const username = emailToUsername_(sessionData.session.user.email);
      const { data } = await sbClient
        .from('profiles')
        .select('email')
        .eq('id', sessionData.session.user.id)
        .maybeSingle();
      return (data && data.email) ? data.email : `${username}@te-enel.rs`;
    },
    // Evidencija upita ka dobavljačima (tabela upiti). requestId je opcion —
    // bez njega vraća sve upite koje korisnik sme da vidi.
    async listUpiti(requestId) {
      let q = sbClient.from('upiti')
        .select('id, request_id, created_at, nacin, dobavljac, status_zahteva, stavke')
        .order('created_at', { ascending: true });
      if (requestId) q = q.eq('request_id', requestId);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return (data || []).map(u => ({
        id: u.id, requestId: u.request_id, createdAt: u.created_at, nacin: u.nacin,
        dobavljac: u.dobavljac || '', statusZahteva: u.status_zahteva, stavke: u.stavke || []
      }));
    },
    async addUpit(upit) {
      const { data, error } = await sbClient.from('upiti').insert({
        request_id: upit.requestId,
        nacin: upit.nacin,
        dobavljac: upit.dobavljac || '',
        status_zahteva: upit.statusZahteva || '',
        stavke: upit.stavke
      }).select('id, request_id, created_at, nacin, dobavljac, status_zahteva, stavke').single();
      if (error) return { error: error.message };
      return { upit: {
        id: data.id, requestId: data.request_id, createdAt: data.created_at, nacin: data.nacin,
        dobavljac: data.dobavljac || '', statusZahteva: data.status_zahteva, stavke: data.stavke || []
      } };
    },
    async deleteUpit(id) {
      const { error } = await sbClient.from('upiti').delete().eq('id', id);
      if (error) return { error: error.message };
      return { ok: true };
    },
    // Potpis za mejl "Zahtev za ponudu" (tabela potpisi, svako vidi samo svoj).
    // Vraća null ako potpis još nije podešen.
    async mojPotpis() {
      const { data: sessionData } = await sbClient.auth.getSession();
      if (!sessionData.session) return null;
      const { data, error } = await sbClient
        .from('potpisi')
        .select('tekst_iznad, logo, tekst_ispod')
        .eq('user_id', sessionData.session.user.id)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data || null;
    },
    async sacuvajPotpis(potpis) {
      const { data: sessionData } = await sbClient.auth.getSession();
      if (!sessionData.session) return { error: 'Niste prijavljeni.' };
      const { error } = await sbClient.from('potpisi').upsert({
        user_id: sessionData.session.user.id,
        tekst_iznad: potpis.tekst_iznad || '',
        logo: potpis.logo || '',
        tekst_ispod: potpis.tekst_ispod || '',
        updated_at: new Date().toISOString()
      });
      if (error) return { error: error.message };
      return { ok: true };
    },
    // Poziva Edge funkciju uz JEDAN automatski ponovni pokušaj ako je greška
    // MREŽNA (npr. Edge funkcija se "budi" iz mirovanja, kratak mrežni hip)
    // — ne ponavlja ako je funkcija stvarno odgovorila sa poslovnom greškom
    // (npr. "Nemate pristup"), jer ponavljanje tu ne bi ništa promenilo.
    async invokeEdgeFunction(name, body) {
      const pokusaj = () => sbClient.functions.invoke(name, { body });
      let rezultat = await pokusaj();
      const mrezniProblem = rezultat.error && !rezultat.data &&
        /Failed to (send|fetch)|NetworkError|Load failed/i.test(rezultat.error.message || '');
      if (mrezniProblem) {
        await new Promise(res => setTimeout(res, 1200));
        rezultat = await pokusaj();
      }
      return rezultat;
    },
    async isAdmin() {
      const { data, error } = await sbClient.rpc('is_admin');
      return !error && !!data;
    },
    async isReferent() {
      const { data, error } = await sbClient.rpc('is_referent');
      return !error && !!data;
    },
    // Korisničko ime i adresa za mejl bilo kog korisnika (npr. upravnika gradilišta).
    async korisnikMail(id) {
      if (!id) return null;
      const { data } = await sbClient.from('profiles_public').select('id, username, email').eq('id', id).maybeSingle();
      if (!data) return null;
      return { username: data.username, email: data.email || (data.username + '@te-enel.rs') };
    },
    async isMagacioner() {
      const { data, error } = await sbClient.rpc('is_magacioner');
      return !error && !!data;
    },
    // Da li trenutni korisnik mora da promeni lozinku pre nastavka rada.
    async mustChangePassword() {
      const { data: sessionData } = await sbClient.auth.getSession();
      if (!sessionData.session) return false;
      const { data, error } = await sbClient
        .from('profiles')
        .select('must_change_password')
        .eq('id', sessionData.session.user.id)
        .maybeSingle();
      if (error || !data) return false;
      return !!data.must_change_password;
    },
    // Menja lozinku trenutno prijavljenog korisnika i skida oznaku
    // "mora da promeni lozinku".
    async promeniLozinku(novaLozinka) {
      const { error } = await sbClient.auth.updateUser({ password: novaLozinka });
      if (error) {
        const poruka = /session/i.test(error.message || '')
          ? 'Sesija nije aktivna (često se dešava u privatnom/inkognito režimu browsera, koji blokira čuvanje prijave). Zatvorite privatni prozor, otvorite stranicu u običnom prozoru, prijavite se ponovo i probajte opet.'
          : error.message;
        return { error: poruka };
      }
      const { error: err2 } = await sbClient.rpc('mark_password_changed');
      if (err2) return { error: err2.message };
      return { ok: true };
    },
    // null = sva gradilišta, [] = nijedno, ['901','902',...] = dodeljena lista
    async myGradilista() {
      const { data: sessionData } = await sbClient.auth.getSession();
      if (!sessionData.session) return null;
      const { data, error } = await sbClient
        .from('profiles')
        .select('gradilista_raw')
        .eq('id', sessionData.session.user.id)
        .maybeSingle();
      if (error || !data) return null; // fail-open: ne blokiraj ako nešto pođe po zlu
      return parseGradiliste_(data.gradilista_raw);
    },
    async signOut() {
      try { await sbClient.auth.signOut(); } catch (e) { /* ignore */ }
    }
  };
})();
