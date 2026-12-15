-- ============================================================
--  2026-12-15  Uloga "Referent gradilišta" i korak "Kod upravnika"
--
--  Referent popunjava zahtev i šalje ga upravniku gradilišta.
--  Upravnik (jedan po gradilištu, gradilista.upravnik_id) menja zahtev
--  i šalje ga u postojeći lanac overe ili ga vraća referentu.
--  Referent NE može sam da pošalje zahtev na overu.
--
--  Pokreće se jednom u Supabase SQL Editor-u. Ne dira postojeće podatke
--  (samo dodaje kolonu, nove dozvoljene vrednosti i funkcije) niti šemu bzr.
-- ============================================================
begin;

-- 1) Nova uloga
alter table public.profiles drop constraint profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role = any (array['admin','user','magacioner','referent']));

-- 2) Upravnik gradilišta (jedan po gradilištu)
alter table public.gradilista
  add column if not exists upravnik_id uuid references auth.users(id) on delete set null;

-- 3) Novi statusi zahteva
alter table public.requests drop constraint requests_status_check;
alter table public.requests add constraint requests_status_check
  check (status = any (array['u_izradi','kod_upravnika','vracen_referentu','na_overi','vracen_na_doradu','odobren']));

-- 4) Nove radnje u istoriji
alter table public.request_approval_log drop constraint request_approval_log_action_check;
alter table public.request_approval_log add constraint request_approval_log_action_check
  check (action = any (array['poslato','overeno','vraceno','konacno_odobreno','poslato_upravniku','vraceno_referentu']));

-- 5) Pomoćne funkcije
create or replace function public.is_referent()
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'referent');
$$;

create or replace function public.je_upravnik(g text)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.gradilista where kod = g and upravnik_id = auth.uid());
$$;

-- 6) Referent -> upravnik
create or replace function public.posalji_upravniku(p_request_id uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare
  v_g text;
begin
  if public.is_magacioner() then
    raise exception 'Magacioner nema pravo da šalje zahteve.';
  end if;
  select gradiliste into v_g from public.requests
  where id = p_request_id and public.has_gradiliste_access(gradiliste)
    and status in ('u_izradi','vracen_referentu')
  for update;
  if v_g is null then
    raise exception 'Zahtev nije pronađen ili nemate pravo da ga pošaljete upravniku.';
  end if;
  if not exists (select 1 from public.gradilista where kod = v_g and upravnik_id is not null) then
    raise exception 'Za ovo gradilište nije određen upravnik. Obratite se administratoru.';
  end if;
  update public.requests
  set status = 'kod_upravnika', approval_step = 0, last_return_comment = null
  where id = p_request_id;
  insert into public.request_approval_log (request_id, step, action, actor_id)
  values (p_request_id, 0, 'poslato_upravniku', auth.uid());
end;
$$;

-- 7) Upravnik -> referent (sa obaveznim komentarom)
create or replace function public.vrati_referentu(p_request_id uuid, p_komentar text)
returns void language plpgsql security definer set search_path to 'public' as $$
declare
  v_g text;
  v_autor uuid;
begin
  select gradiliste, created_by into v_g, v_autor from public.requests
  where id = p_request_id and status in ('kod_upravnika','vracen_na_doradu')
  for update;
  if v_g is null then
    raise exception 'Zahtev nije pronađen ili nije kod upravnika.';
  end if;
  if not (public.is_admin() or public.je_upravnik(v_g)) then
    raise exception 'Samo upravnik gradilišta može da vrati zahtev referentu.';
  end if;
  if not exists (select 1 from public.profiles where id = v_autor and role = 'referent') then
    raise exception 'Zahtev nije popunio referent, pa nema kome da se vrati.';
  end if;
  if p_komentar is null or trim(p_komentar) = '' then
    raise exception 'Komentar je obavezan kada se zahtev vraća referentu.';
  end if;
  update public.requests
  set status = 'vracen_referentu', approval_step = 0, last_return_comment = p_komentar
  where id = p_request_id;
  insert into public.request_approval_log (request_id, step, action, actor_id, komentar)
  values (p_request_id, 0, 'vraceno_referentu', auth.uid(), p_komentar);
end;
$$;

-- 8) Slanje na overu: referent ne može; "Kod upravnika" šalje samo upravnik (ili admin)
create or replace function public.posalji_na_overu(p_request_id uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  if public.is_referent() then
    raise exception 'Referent ne šalje zahtev na overu — pošaljite ga upravniku gradilišta.';
  end if;
  update public.requests
  set status = 'na_overi', approval_step = 1, last_return_comment = null
  where id = p_request_id
    and public.has_gradiliste_access(gradiliste)
    and (status in ('u_izradi','vracen_na_doradu')
         or (status = 'kod_upravnika' and (public.is_admin() or public.je_upravnik(gradiliste))));
  if not found then
    raise exception 'Zahtev nije pronađen ili nemate pravo da ga pošaljete na overu.';
  end if;
  insert into public.request_approval_log (request_id, step, action, actor_id)
  values (p_request_id, 1, 'poslato', auth.uid());
end;
$$;

-- 9) Ko sme da menja zahtev
--    - autor: dok je u izradi ili vraćen referentu; vraćen na doradu iz lanca
--      menja autor samo ako nije referent (tada je na potezu upravnik)
--    - upravnik gradilišta: dok je kod njega ili vraćen na doradu
drop policy requests_update on public.requests;
create policy requests_update on public.requests for update
  using (
    public.is_admin()
    or (created_by = auth.uid() and (status in ('u_izradi','vracen_referentu')
                                     or (status = 'vracen_na_doradu' and not public.is_referent())))
    or (public.je_upravnik(gradiliste) and status in ('kod_upravnika','vracen_na_doradu'))
  )
  with check (
    public.is_admin()
    or (created_by = auth.uid() and (status in ('u_izradi','vracen_referentu')
                                     or (status = 'vracen_na_doradu' and not public.is_referent())))
    or (public.je_upravnik(gradiliste) and status in ('kod_upravnika','vracen_na_doradu'))
  );

-- 10) Upravnik uvek vidi zahteve svog gradilišta
drop policy requests_select on public.requests;
create policy requests_select on public.requests for select
  using (
    has_gradiliste_access(gradiliste) or is_admin() or is_current_approver(id)
    or ((status = any (array['na_overi','odobren'])) and is_role4_nabavka())
    or public.je_upravnik(gradiliste)
  );

-- 11) Admin menja ulogu između "Korisnik" i "Referent" (admin i magacioner se ovde ne diraju)
create or replace function public.set_user_role(p_user_id uuid, p_role text)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  if not public.is_admin() then
    raise exception 'Nemate administratorska prava.';
  end if;
  if p_role not in ('user','referent') then
    raise exception 'Dozvoljene uloge su Korisnik i Referent.';
  end if;
  update public.profiles set role = p_role
  where id = p_user_id and role in ('user','referent');
  if not found then
    raise exception 'Ulogu ovog korisnika nije moguće promeniti ovde.';
  end if;
end;
$$;

grant execute on function public.is_referent() to authenticated;
grant execute on function public.je_upravnik(text) to authenticated;
grant execute on function public.posalji_upravniku(uuid) to authenticated;
grant execute on function public.vrati_referentu(uuid, text) to authenticated;
grant execute on function public.set_user_role(uuid, text) to authenticated;

commit;
