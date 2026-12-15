begin;

create table if not exists public.med2_progress (
  user_id uuid primary key references auth.users(id) on delete cascade,
  snapshot jsonb not null default '{}',
  revision bigint not null default 0,
  constraint med2_snapshot_object check (jsonb_typeof(snapshot) = 'object'),
  constraint med2_snapshot_size check (octet_length(snapshot::text) <= 4194304)
);

create table if not exists public.med2_progress_writes (
  user_id uuid not null references public.med2_progress(user_id) on delete cascade,
  write_id uuid not null,
  primary key (user_id, write_id)
);

alter table public.med2_progress enable row level security;
alter table public.med2_progress_writes enable row level security;

drop policy if exists med2_owner on public.med2_progress;
create policy med2_owner on public.med2_progress to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists med2_write_owner on public.med2_progress_writes;
create policy med2_write_owner on public.med2_progress_writes to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on public.med2_progress, public.med2_progress_writes from public, anon, authenticated;
grant select, insert, update on public.med2_progress to authenticated;
grant select, insert on public.med2_progress_writes to authenticated;

create or replace function public.med2_set_progress_path(
  document jsonb, keys text[], value jsonb
) returns jsonb language plpgsql immutable security invoker set search_path = '' as $$
declare
  parent jsonb;
begin
  if array_length(keys, 1) = 1 then
    return jsonb_set(document, keys, value, true);
  end if;
  parent := document -> keys[1];
  if jsonb_typeof(parent) is distinct from 'object' then parent := '{}'; end if;
  return jsonb_set(
    document, keys[1:1],
    public.med2_set_progress_path(parent, keys[2:array_length(keys, 1)], value), true
  );
end;
$$;

create or replace function public.med2_sync_progress(account uuid, writes jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  progress public.med2_progress%rowtype;
  pending jsonb;
  operation jsonb;
  keys text[];
  action text;
  old_count jsonb;
  write_applied boolean := false;
begin
  if owner_id is null or owner_id is distinct from account then
    raise exception 'Matching account required';
  end if;
  if jsonb_typeof(writes) is distinct from 'array' or jsonb_array_length(writes) > 60
    or octet_length(writes::text) > 4194304 then
    raise exception 'Invalid progress batch';
  end if;

  insert into public.med2_progress (user_id) values (owner_id)
    on conflict (user_id) do nothing;
  select p.* into strict progress from public.med2_progress p
    where p.user_id = owner_id for update;

  for pending in select value from jsonb_array_elements(writes) loop
    insert into public.med2_progress_writes (user_id, write_id)
      values (owner_id, (pending ->> 'id')::uuid)
      on conflict (user_id, write_id) do nothing;
    if not found then continue; end if;
    write_applied := true;

    if jsonb_typeof(pending -> 'ops') is distinct from 'array'
      or jsonb_array_length(pending -> 'ops') > 20000 then
      raise exception 'Invalid progress operations';
    end if;
    for operation in select value from jsonb_array_elements(pending -> 'ops') loop
      action := operation ->> 0;
      select array_agg(key order by ord) into keys
        from jsonb_array_elements_text(operation -> 1) with ordinality as path(key, ord);
      if keys is null or array_length(keys, 1) > 8
        or keys[1] not in ('focus', 'supplement', 'module')
        or exists (select 1 from unnest(keys) as key
          where key is null or length(key) > 128 or key in ('__proto__', 'prototype', 'constructor')) then
        raise exception 'Invalid progress field';
      end if;
      case action
        when 'set' then
          progress.snapshot := public.med2_set_progress_path(progress.snapshot, keys, operation -> 2);
        when 'remove' then
          progress.snapshot := progress.snapshot #- keys;
        when 'add' then
          if array_length(keys, 1) <> 4 or keys[2] <> 'records' or keys[4] not in ('t', 'c')
            or jsonb_typeof(operation -> 2) is distinct from 'number' then
            raise exception 'Invalid progress counter';
          end if;
          old_count := progress.snapshot #> keys;
          progress.snapshot := public.med2_set_progress_path(
            progress.snapshot, keys,
            to_jsonb(greatest(0, (operation ->> 2)::integer
              + case when jsonb_typeof(old_count) = 'number' then (old_count::text)::integer else 0 end))
          );
        else
          raise exception 'Unknown progress operation';
      end case;
    end loop;
  end loop;

  if write_applied then
    update public.med2_progress p set snapshot = progress.snapshot, revision = p.revision + 1
      where p.user_id = owner_id returning p.* into progress;
  end if;
  return jsonb_build_object('snapshot', progress.snapshot, 'revision', progress.revision);
end;
$$;

revoke all on function public.med2_set_progress_path(jsonb, text[], jsonb) from public, anon;
revoke all on function public.med2_sync_progress(uuid, jsonb) from public, anon;
grant execute on function public.med2_set_progress_path(jsonb, text[], jsonb) to authenticated;
grant execute on function public.med2_sync_progress(uuid, jsonb) to authenticated;

commit;
