# CLAUDE.md — Zahtev za nabavku (Termoelektro Enel AD)

Uputstvo za Claude-a koji nastavlja rad na ovom projektu, na bilo kom računaru (PC ili Mac). Ovde su pravila rada i kontekst koji se ne vidi iz koda.

## Šta je projekat

Statička web aplikacija (HTML/CSS/JS, bez build koraka) za nabavku, hostovana na GitHub Pages iz repozitorijuma `TermoelektroEnel/zahtev-za-nabavku` (grana `main`). Push na `main` je u aplikaciji za minut-dva. Podaci su u Supabase-u.

Stranice:
- `pocetna.html` — uvodna stranica.
- `index.html` — Zahtev za nabavku: unos zahteva, lanac overe, Zbirna specifikacija po nalogu, upiti dobavljačima (.eml mejl i Word).
- `ponude.html` — Izveštaji o ponudama: novi izveštaj, dopunski izveštaj (`IP-…-D1`), overa, „Poručeno“, Izveštaj o završenim nabavkama (Excel po nalogu).
- `admin.html` — administracija (korisnici, gradilišta, nalozi, lanac overe).

Zajednički fajlovi: `supabase-backend.js` (sav pristup bazi), `supabase-config.js`, `zbirna.js` (Zbirna specifikacija, koristi se i u `index.html` i u `ponude.html`), `tema.css` (svetla tema, `index.html` i `admin.html`), `tamna.css` (tamni mod, `pocetna.html` i `ponude.html`), `logo.jpg`.
`predlozi-*.html` su stare probne stranice sa varijantama izgleda, nisu deo aplikacije.

## Baza (Supabase)

- Projekat `zahtev-za-nabavku`, ref `yalsccrxelnswxdekzsf`. Isti projekat koristi i aplikacija BZR evidencije (šema `bzr`), pa se ništa van ove aplikacije ne dira.
- Glavne tabele (šema `public`): `requests`, `nalozi`, `gradilista`, `profiles`, `approval_roles`, `request_approval_log`, `ponude_izvestaji`, `ponuda_approval_log`, `upiti`, `potpisi`, `adrese_isporuke`. Logika overe je u RPC funkcijama (`add_request`, `posalji_na_overu`, `overi_zahtev`, `add_ponuda_izvestaj`, `add_dopunski_izvestaj`, `overi_ponudu`, `postavi_porucen_ponuda`, `get_porucene_ponude` …).
- `supabase/schema.sql` je samo početna šema; kasnije izmene su pokretane ručno u SQL editoru. Pre pisanja SQL-a proveri stvarno stanje baze (Supabase konektor). Od 15.12.2026. svaki pokrenuti SQL se čuva u `supabase/migracije/` (datum u imenu fajla).
- Mejlovi se šalju preko Edge Function-a i servisa Resend; korisnici se upravljaju kroz Edge Function `supabase/functions/manage-users`. PAŽNJA: kod u repou NIJE isti kao objavljena verzija (objavljena ima uloge, email, gradilišta); `send-request-email` i `send-approval-reminders` uopšte nisu u repou. Zato se uloga Referent postavlja RPC-om `set_user_role`, a ne preko `manage-users`.

## Uloge

Korisnik koji radi sa Claude-om je **Rukovodilac nabavke** (i administrator). On dobija mejl čim podnosilac pošalje zahtev na overu, kako bi slao upite dobavljačima dok zahtev još prolazi lanac overe.

Uloge u `profiles.role`: `user` (korisnik), `referent`, `magacioner`, `admin`. Lanac overe (`approval_roles`, koraci 1–4) je isti za sva gradilišta.
**Referent gradilišta** (od 15.12.2026.): popunjava zahtev i šalje ga upravniku (`posalji_upravniku` → status `kod_upravnika`); ne može da šalje na overu (blokira `posalji_na_overu`). **Upravnik gradilišta** = `gradilista.upravnik_id` (jedan po gradilištu, bira se u Admin → Gradilišta): menja zahtev, šalje ga u lanac overe ili vraća referentu (`vrati_referentu` → `vracen_referentu`, komentar obavezan). Zahtev referenta vraćen na doradu iz lanca ide upravniku.

## Pravila rada (od korisnika)

- Pre svakog posla: `git pull`, jer se radi i na PC-u i na Mac-u.
- Svaka izmena se prvo proverava na localhost-u. Na PC-u: preview `zahtev-lokalno` iz `.claude/launch.json` (http://localhost:8080). Korisnik u browseru radi Ctrl+F5.
- Kod predloga izgleda: napravi nekoliko varijanti na localhost-u, korisnik bira.
- Push tek kad korisnik napiše „Pushuj“. Posle push-a: „Ugasi ga“ znači ugasi lokalni server.
- Ne briši i ne menjaj postojeće podatke u bazi; SQL prvo pokaži korisniku. Pre izmene baze proveri da ne utiče na BZR (šema `bzr`).
- Interne oznake (npr. „Broj poz. spec.“) ne idu u mejlove i dokumente za dobavljače.
- Korisnik piše na srpskom (latinica). Odgovaraj na srpskom.

## Istorija (ukratko)

- 10/2026: uklonjen „Broj poz. spec.“ iz upita, mejl upita kao .eml sa potpisom, novi izgled (Enel plava), lista izveštaja grupisana po gradilištu i nalogu.
- 15.10.: upiti dobavljačima dok je zahtev na overi + evidencija upita (više dobavljača).
- 27.10.: dopunski izveštaj o ponudama (`-D1`), prazne pozicije se izbacuju pri slanju na overu.
- 29.10.: ispravka otvaranja PDF priloga za Rukovodioca nabavke.
- 2.–5.11.: izmena količine u izveštaju, datum zahteva pored broja, kolona „Napomena“ i status „ne poručuje se“ (zelen red) u Zbirnoj specifikaciji.
- 9.11.: Izveštaj o završenim nabavkama (Excel po nalogu, samo poručeni izveštaji, cena izabranog dobavljača posle rabata).
- 11.11. (Mac): redizajn — tamni mod, uvodna stranica, nova stranica Izveštaji o ponudama (lista levo, tabovi, filter po nalogu).
- 18.11.: Zbirna specifikacija — upis posle jednog klika (posle čuvanja polja osvežava se samo taj red, ne cela tabela; ne vraćati `render()` u `onFieldChange`). Tabela u visini prozora sa skrolom unutar kartice: horizontalni skrol bar uvek na dnu, zaglavlje i filteri lepljivi na vrhu.
- 19.11.: kolona „Ugovorena cena (bez PDV, RSD)“ u Poređenju i izboru i PDF-u.
- 7.12.: Supabase (besplatni plan) je pauzirao projekat posle ~7 dana bez korišćenja, pa prijava nije radila, a aplikacija je to prikazivala kao pogrešnu lozinku. Sada `checkLogin_` razlikuje pogrešnu lozinku od nedostupnog servera (`porukaGreskePrijave_`), a GitHub Action `.github/workflows/supabase-budilnik.yml` svaki dan u 06:00 UTC šalje mali upit bazi da se ne pauzira (ako baza ne odgovori, posao padne i stiže mejl). GitHub gasi zakazane poslove posle 60 dana bez commit-a u repou — tada ga ponovo uključiti u kartici Actions.
- 11.12.: Zbirna specifikacija — kolona „Predviđeni datum isporuke“ (polje `predvidjeniDatumIsporuke`) levo od „Rok isporuke“. RPC `update_isporuka_stavke` čuva samo nabrojana polja (whitelist u `jsonb_build_object`) — svako novo polje u Zbirnoj mora da se doda i tamo (SQL editor).
- 15.12.: uloga Referent gradilišta i korak „Kod upravnika“ (vidi Uloge); SQL u `supabase/migracije/2026-12-15-referent-gradilista.sql`. Na stranicama: kartica „Zahtevi koje vam je poslao referent“ za upravnika, mejl upravniku/referentu preko `send-request-email`, u Adminu uloga Referent i upravnik po gradilištu. Tok sa pravim nalozima još nije isproban (otvoreno).
- 15.12.: PDF (zahtev i izveštaj o ponudama) gubio deo opisa posle tab znaka iz Word-a (jsPDF ne crta tekst posle taba). Sada `ocistiZaPdf_` / `didParseCell: ocistiCelijuPdf_` pretvara tab i slične nevidljive znake u razmak — svaka nova PDF tabela treba isti `didParseCell`.
- 15.12.: „Excel završenih“ (Izveštaj o ponudama) sada uzima sve odobrene izveštaje, ne samo one označene „Poručeno“; nova kolona „Status“: status pozicije iz zbirne specifikacije (Isporučeno ima prednost, važi i kad je „poručeno“ preskočeno), inače „Poručeno“ ako je izveštaj označen kao poručen (`statusPozicijeZaExcel_`). Pre pravljenja Excel-a zahtevi se sveže učitavaju. Pozicija bez izabranog dobavljača i dalje ne ulazi. Zbirna specifikacija i dalje prikazuje sve stavke svih zahteva naloga.
- Stara probna verzija sa podacima na GitHub-u sačuvana je kao tag `arhiva/branch-sa-baza-na-github`.

## Budućnost

Aplikacija će jednog dana postati modul Nabavka u Portalu (`TermoelektroEnel/portal`, vidi `PLAN-PORTAL.md` tamo). Do tada ostaje samostalna i mora da radi kao i do sada.
