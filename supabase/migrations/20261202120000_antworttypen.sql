-- Antworttypen: neben Multiple Choice auch Zahlen- und Wort-Eingabe.
-- Lösungsfelder (correct_index, accepted, number_value, tolerance) bleiben geheim:
-- Sie bekommen KEIN select-Recht und sind nur über submit_answer bzw. my_tasks() lesbar.

-- ============ Spalten ============
alter table public.tasks
  add column kind text not null default 'choice' check (kind in ('choice', 'number', 'text')),
  add column accepted text[],          -- Worteingabe: akzeptierte Antworten (Groß/Klein egal)
  add column number_value numeric,     -- Zahleneingabe: richtige Zahl
  add column tolerance numeric not null default 0 check (tolerance >= 0 and tolerance <= 1e12);

alter table public.tasks alter column correct_index drop not null;
alter table public.tasks alter column options set default '{}';
alter table public.tasks drop constraint tasks_options_check;
alter table public.tasks drop constraint tasks_correct_in_range;

create function public.norm_answer(t text) returns text
language sql immutable set search_path = '' as $$
  select lower(regexp_replace(btrim(coalesce(t, '')), '\s+', ' ', 'g'));
$$;

create function public.accepted_valid(a text[]) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(bool_and(x is not null and char_length(btrim(x)) between 1 and 60), false)
  from unnest(a) as x;
$$;

alter table public.tasks add constraint tasks_kind_fields check (
  case kind
    when 'choice' then array_length(options, 1) between 2 and 6 and public.options_valid(options)
                       and correct_index is not null and correct_index >= 0 and correct_index < array_length(options, 1)
    when 'number' then number_value is not null and cardinality(options) = 0
    when 'text'   then array_length(accepted, 1) between 1 and 10 and public.accepted_valid(accepted)
                       and cardinality(options) = 0
  end
);

-- Neue Spalten nur schreibbar, nicht lesbar
grant insert (kind, accepted, number_value, tolerance) on public.tasks to authenticated;
grant update (kind, accepted, number_value, tolerance) on public.tasks to authenticated;
grant select (kind) on public.tasks to anon, authenticated;  -- der Typ ist kein Geheimnis

-- my_tasks liefert die neuen Spalten automatisch mit (setof public.tasks)
create or replace function public.my_tasks() returns setof public.tasks
language sql stable security definer set search_path = '' as $$
  select * from public.tasks where author_id = auth.uid() order by created_at desc;
$$;
revoke execute on function public.my_tasks() from public, anon;
grant execute on function public.my_tasks() to authenticated;

-- ============ start_round: liefert zusätzlich kind ============
drop function public.start_round(text, int);
create function public.start_round(p_topic text default null, p_count int default 5)
returns table (round_id uuid, task_id uuid, topic text, question text, options text[], kind text)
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
    select rid, t.id, t.topic, t.question, t.options, t.kind
    from unnest(ids) with ordinality as u(id, ord)
    join public.tasks t on t.id = u.id
    order by u.ord;
end $$;
revoke execute on function public.start_round(text, int) from public, anon;
grant execute on function public.start_round(text, int) to authenticated;

-- ============ submit_answer: p_text für Zahl/Wort ============
-- Alte Aufrufe mit (p_round, p_task, p_choice) funktionieren weiter.
drop function public.submit_answer(uuid, uuid, int);
create function public.submit_answer(p_round uuid, p_task uuid, p_choice int default null, p_text text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  uid uuid := auth.uid();
  r public.rounds; t public.tasks; p public.profiles;
  ok boolean := false; gained int := 0; bonus int := 0; is_done boolean; new_streak int;
  v_num text; solution text;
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
  if found then
    if t.kind = 'number' then
      v_num := replace(regexp_replace(coalesce(p_text, ''), '\s', '', 'g'), ',', '.');
      if v_num !~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)$' or length(v_num) > 40 then
        raise exception 'Bitte gib eine Zahl ein';
      end if;
      ok := abs(v_num::numeric - t.number_value) <= t.tolerance;
      solution := replace(trim_scale(t.number_value)::text, '.', ',')
                  || case when t.tolerance > 0 then ' (±' || replace(trim_scale(t.tolerance)::text, '.', ',') || ')' else '' end;
    elsif t.kind = 'text' then
      if public.norm_answer(p_text) = '' or length(p_text) > 200 then raise exception 'Bitte gib eine Antwort ein'; end if;
      ok := public.norm_answer(p_text) = any (select public.norm_answer(x) from unnest(t.accepted) as x);
      solution := t.accepted[1];
    else
      ok := p_choice is not null and p_choice = t.correct_index;
    end if;
  end if;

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
    'correct', ok, 'kind', t.kind, 'correct_index', t.correct_index, 'solution', solution,
    'explanation', t.explanation,
    'gained', gained, 'bonus', bonus, 'combo', r.combo,
    'round_points', r.points, 'round_correct', r.correct, 'finished', is_done,
    'profile', jsonb_build_object('points', p.points, 'streak', p.streak,
                                  'best_streak', p.best_streak, 'last_day', p.last_day));
end $$;
revoke execute on function public.submit_answer(uuid, uuid, int, text) from public, anon;
grant execute on function public.submit_answer(uuid, uuid, int, text) to authenticated;
