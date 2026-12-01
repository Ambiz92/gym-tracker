-- Gym Tracker: the 2026-11-17 barbell sets were imported from the CSV as totals of both sides, so migration 0012
-- must not have doubled them. Put them back to the values saved in public.barbell_total_backup. Only rows that
-- still hold the doubled value are restored, so a set edited since then stays as it is. Idempotent: a second run
-- finds nothing to restore.
begin;

do $migration$
declare
  restored integer;
begin
  if to_regclass('public.barbell_total_backup') is null then
    raise exception 'barbell_total_backup is missing: 0012 was not applied';
  end if;

  update public.set_log s
     set weight_kg = b.old_weight_kg
    from public.barbell_total_backup b
    join public.workout w on w.date = date '2026-11-17'
   where b.id = s.id
     and s.workout_id = w.id
     and s.equipment_used = 'barbell'
     and s.weight_kg = round(b.old_weight_kg * 2, 2);

  get diagnostics restored = row_count;
  raise notice 'restored % sets of 2026-11-17', restored;
end
$migration$;

commit;
