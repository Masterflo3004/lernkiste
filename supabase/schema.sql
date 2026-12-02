-- Lernkiste – Referenzschema
-- Entspricht der eingespielten Migration 20261202085557_lernkiste_schema.
-- Diese Datei nicht nachträglich umschreiben: Änderungen kommen als eigene
-- Migrationen nach supabase/migrations/.

-- ============ Profile ============
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null check (username ~ '^[A-Za-z0-9_.-]{3,20}$'),
  points integer not null default 0,
  streak integer not null default 0,
  best_streak integer not null default 0,
  last_day date,
  answered integer not null default 0,
  correct integer not null default 0,
  rounds integer not null default 0,
  created_at timestamptz not null default now()
);
create unique index profiles_username_lower_idx on public.profiles (lower(username));
create index profiles_points_idx on public.profiles (points desc);
alter table public.profiles enable row level security;
create policy "profiles_select_all" on public.profiles for select to anon, authenticated using (true);
create policy "profiles_update_own" on public.profiles for update to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to anon, authenticated;
grant update (username) on public.profiles to authenticated;

-- Profil automatisch bei Registrierung anlegen
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare base text; candidate text; n int := 0;
begin
  base := left(regexp_replace(coalesce(new.raw_user_meta_data->>'username', ''), '[^A-Za-z0-9_.-]', '', 'g'), 16);
  if length(base) < 3 then base := base || 'lerner'; end if;
  candidate := base;
  while exists (select 1 from public.profiles where lower(username) = lower(candidate)) loop
    n := n + 1;
    candidate := base || floor(random() * 9000 + 1000)::int;
    if n > 20 then candidate := 'user' || substr(replace(new.id::text, '-', ''), 1, 12); exit; end if;
  end loop;
  insert into public.profiles (id, username) values (new.id, candidate);
  return new;
end $$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create function public.username_available(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_name ~ '^[A-Za-z0-9_.-]{3,20}$'
     and not exists (select 1 from public.profiles where lower(username) = lower(p_name));
$$;
revoke execute on function public.username_available(text) from public;
grant execute on function public.username_available(text) to anon, authenticated;

-- ============ Aufgaben ============
create function public.options_valid(o text[]) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(bool_and(x is not null and char_length(btrim(x)) between 1 and 140), false)
  from unnest(o) as x;
$$;

create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  author_id uuid default auth.uid() references public.profiles(id) on delete set null,
  topic text not null default 'Allgemein' check (char_length(btrim(topic)) between 1 and 40),
  question text not null check (char_length(btrim(question)) between 3 and 300),
  options text[] not null check (array_length(options, 1) between 2 and 6 and public.options_valid(options)),
  correct_index smallint not null,
  explanation text check (explanation is null or char_length(explanation) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tasks_correct_in_range check (correct_index >= 0 and correct_index < array_length(options, 1))
);
create index tasks_author_idx on public.tasks (author_id);
create index tasks_topic_idx on public.tasks (topic);
alter table public.tasks enable row level security;
create policy "tasks_select_all" on public.tasks for select to anon, authenticated using (true);
create policy "tasks_insert_own" on public.tasks for insert to authenticated with check ((select auth.uid()) = author_id);
create policy "tasks_update_own" on public.tasks for update to authenticated
  using ((select auth.uid()) = author_id) with check ((select auth.uid()) = author_id);
create policy "tasks_delete_own" on public.tasks for delete to authenticated using ((select auth.uid()) = author_id);
-- Lösung und Erklärung sind NICHT direkt lesbar (nur über submit_answer / my_tasks)
revoke all on public.tasks from anon, authenticated;
grant select (id, author_id, topic, question, options, created_at) on public.tasks to anon, authenticated;
grant insert (topic, question, options, correct_index, explanation) on public.tasks to authenticated;
grant update (topic, question, options, correct_index, explanation) on public.tasks to authenticated;
grant delete on public.tasks to authenticated;

create function public.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;
create trigger tasks_updated_at before update on public.tasks
  for each row execute function public.set_updated_at();

create function public.my_tasks() returns setof public.tasks
language sql stable security definer set search_path = '' as $$
  select * from public.tasks where author_id = auth.uid() order by created_at desc;
$$;
revoke execute on function public.my_tasks() from public, anon;
grant execute on function public.my_tasks() to authenticated;

-- ============ Runden & Lerntage ============
create table public.rounds (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  task_ids uuid[] not null,
  answered uuid[] not null default '{}',
  correct integer not null default 0,
  combo integer not null default 0,
  points integer not null default 0,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index rounds_user_idx on public.rounds (user_id);
alter table public.rounds enable row level security;
create policy "rounds_select_own" on public.rounds for select to authenticated using ((select auth.uid()) = user_id);
revoke all on public.rounds from anon, authenticated;
grant select on public.rounds to authenticated;

create table public.activity_days (
  user_id uuid not null references public.profiles(id) on delete cascade,
  day date not null,
  rounds integer not null default 1,
  primary key (user_id, day)
);
alter table public.activity_days enable row level security;
create policy "activity_select_own" on public.activity_days for select to authenticated using ((select auth.uid()) = user_id);
revoke all on public.activity_days from anon, authenticated;
grant select on public.activity_days to authenticated;

-- Runde starten: zieht zufällige Aufgaben (ohne Lösung)
create function public.start_round(p_topic text default null, p_count int default 5)
returns table (round_id uuid, task_id uuid, topic text, question text, options text[])
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare uid uuid := auth.uid(); rid uuid; ids uuid[];
begin
  if uid is null then raise exception 'Nicht angemeldet'; end if;
  select array_agg(s.id) into ids from (
    select t.id from public.tasks t
    where p_topic is null or t.topic = p_topic
    order by random()
    limit least(greatest(coalesce(p_count, 5), 1), 10)
  ) s;
  if ids is null then raise exception 'Keine Aufgaben für dieses Thema'; end if;
  insert into public.rounds (user_id, task_ids) values (uid, ids) returning id into rid;
  return query
    select rid, t.id, t.topic, t.question, t.options
    from unnest(ids) with ordinality as u(id, ord)
    join public.tasks t on t.id = u.id
    order by u.ord;
end $$;
revoke execute on function public.start_round(text, int) from public, anon;
grant execute on function public.start_round(text, int) to authenticated;

-- Antwort prüfen, Punkte & Streak serverseitig vergeben
create function public.submit_answer(p_round uuid, p_task uuid, p_choice int)
returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  uid uuid := auth.uid();
  r public.rounds; t public.tasks; p public.profiles;
  ok boolean; gained int := 0; bonus int := 0; is_done boolean; new_streak int;
  v_today date := (now() at time zone 'Europe/Berlin')::date;
begin
  if uid is null then raise exception 'Nicht angemeldet'; end if;
  select * into r from public.rounds where id = p_round and user_id = uid for update;
  if not found then raise exception 'Runde nicht gefunden'; end if;
  if r.finished_at is not null then raise exception 'Runde ist bereits beendet'; end if;
  if r.created_at < now() - interval '3 hours' then raise exception 'Runde ist abgelaufen'; end if;
  if not (p_task = any (r.task_ids)) then raise exception 'Aufgabe gehört nicht zu dieser Runde'; end if;
  if p_task = any (r.answered) then raise exception 'Aufgabe wurde schon beantwortet'; end if;

  select * into t from public.tasks where id = p_task;
  ok := found and p_choice = t.correct_index;
  if ok then
    r.combo := r.combo + 1; r.correct := r.correct + 1;
    gained := 10 + least((r.combo - 1) * 2, 10);
  else
    r.combo := 0;
  end if;
  r.answered := r.answered || p_task;
  is_done := cardinality(r.answered) >= cardinality(r.task_ids);
  if is_done and r.correct = cardinality(r.task_ids) and cardinality(r.task_ids) >= 3 then bonus := 20; end if;
  r.points := r.points + gained + bonus;

  update public.rounds
     set answered = r.answered, correct = r.correct, combo = r.combo, points = r.points,
         finished_at = case when is_done then now() end
   where id = r.id;

  update public.profiles
     set points = points + gained + bonus,
         answered = answered + 1,
         correct = correct + case when ok then 1 else 0 end
   where id = uid returning * into p;

  if is_done then
    new_streak := case when p.last_day = v_today then p.streak
                       when p.last_day = v_today - 1 then p.streak + 1
                       else 1 end;
    update public.profiles
       set rounds = rounds + 1, streak = new_streak,
           best_streak = greatest(best_streak, new_streak), last_day = v_today
     where id = uid returning * into p;
    insert into public.activity_days (user_id, day) values (uid, v_today)
      on conflict (user_id, day) do update set rounds = public.activity_days.rounds + 1;
  end if;

  return jsonb_build_object(
    'correct', ok, 'correct_index', t.correct_index, 'explanation', t.explanation,
    'gained', gained, 'bonus', bonus, 'combo', r.combo,
    'round_points', r.points, 'round_correct', r.correct, 'finished', is_done,
    'profile', jsonb_build_object('points', p.points, 'streak', p.streak,
                                  'best_streak', p.best_streak, 'last_day', p.last_day));
end $$;
revoke execute on function public.submit_answer(uuid, uuid, int) from public, anon;
grant execute on function public.submit_answer(uuid, uuid, int) to authenticated;

-- ============ Bestenliste ============
create view public.leaderboard with (security_invoker = true) as
select id, username, points, best_streak, last_day,
       case when last_day >= (now() at time zone 'Europe/Berlin')::date - 1 then streak else 0 end as current_streak
from public.profiles;
grant select on public.leaderboard to anon, authenticated;
