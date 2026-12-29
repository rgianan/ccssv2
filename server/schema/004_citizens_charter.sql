-- Whether a programme is listed in the office's Citizen's Charter, which is
-- what puts it in the CSM Summary Report. Separate from `active`, which is
-- whether clients are offered it on the form.
alter table csm.services add column in_charter boolean not null default true;

-- Until now a withdrawn programme was reported only for periods it was used
-- in. One never used was in no report, and stays out.
update csm.services s set in_charter = false
where not s.active
  and not exists (select 1 from csm.responses r where r.service_id = s.service_id)
  and not exists (
    select 1 from csm.service_stats t
    where t.service_id = s.service_id
      and (t.clients is not null or t.transactions is not null)
  );
