-- The recorded chain of the date map vectors (`mainnet-shielded.json`, `mainnet-dust.json`), read from an UmbraDB
-- database in one read-only transaction: for each day j of a sync module's files, the first block whose time is on or
-- after T0 + 86,400 j, found by a binary search on the blocks' primary key, and the module's two counters before it,
-- counted one day of events at a time on the events' primary key.
--
--   psql -v first=<height> -v last=<height> -v k0=<event kind> -v k1=<event kind> -f recorded-chain.sql
--
-- T0 is the time of block `first`; the counters count the events of kinds k0 and k1 at heights from `first`. It prints
-- one NOTICE per row:
--   block|<height>|<time>|<k0 before>|<k1 before>   the first block, the block before and the block at each day's
--                                                   start, and block `last`: every block whose counters a writer
--                                                   needs (a block between two of them crosses no day's start)
--   pointer|<j>|<k0 before>|<k1 before>             pointer j, the counters before the first block of day j
-- Times are seconds since 1970-01-01 UTC, rounded down.
BEGIN READ ONLY;
SELECT set_config('datemap.first', :'first', true), set_config('datemap.last', :'last', true),
       set_config('datemap.k0', :'k0', true), set_config('datemap.k1', :'k1', true);
DO $$
DECLARE
  first_height bigint := current_setting('datemap.first')::bigint;
  last_height bigint := current_setting('datemap.last')::bigint;
  k0 text := current_setting('datemap.k0');
  k1 text := current_setting('datemap.k1');
  t0 bigint;
  last_time bigint;
  j bigint := 1;
  boundary bigint;
  lo bigint;
  hi bigint;
  mid bigint;
  at_time bigint;
  previous bigint;
  before0 bigint := 0;
  before1 bigint := 0;
  day0 bigint;
  day1 bigint;
  block0 bigint;
  block1 bigint;
BEGIN
  SELECT floor(extract(epoch FROM block_time))::bigint INTO t0 FROM core_block_commit.blocks WHERE height = first_height;
  SELECT floor(extract(epoch FROM block_time))::bigint INTO last_time FROM core_block_commit.blocks WHERE height = last_height;
  RAISE NOTICE 'block|%|%|0|0', first_height, t0;
  RAISE NOTICE 'pointer|0|0|0';
  previous := first_height;
  LOOP
    boundary := t0 + 86400 * j;
    EXIT WHEN boundary > last_time;
    lo := previous;
    hi := last_height;
    WHILE lo < hi LOOP
      mid := (lo + hi) / 2;
      SELECT floor(extract(epoch FROM block_time))::bigint INTO at_time FROM core_block_commit.blocks WHERE height = mid;
      IF at_time >= boundary THEN hi := mid; ELSE lo := mid + 1; END IF;
    END LOOP;
    -- lo is the first block at or after the boundary; the counters grow by the events of [previous, lo).
    IF lo > previous THEN
      SELECT count(*) FILTER (WHERE kind = k0), count(*) FILTER (WHERE kind = k1) INTO day0, day1
        FROM core_ledger_state.events WHERE height >= previous AND height < lo;
      SELECT count(*) FILTER (WHERE kind = k0), count(*) FILTER (WHERE kind = k1) INTO block0, block1
        FROM core_ledger_state.events WHERE height = lo - 1;
      before0 := before0 + day0;
      before1 := before1 + day1;
      IF lo - 1 > previous THEN
        SELECT floor(extract(epoch FROM block_time))::bigint INTO at_time FROM core_block_commit.blocks WHERE height = lo - 1;
        RAISE NOTICE 'block|%|%|%|%', lo - 1, at_time, before0 - block0, before1 - block1;
      END IF;
      SELECT floor(extract(epoch FROM block_time))::bigint INTO at_time FROM core_block_commit.blocks WHERE height = lo;
      RAISE NOTICE 'block|%|%|%|%', lo, at_time, before0, before1;
    END IF;
    RAISE NOTICE 'pointer|%|%|%', j, before0, before1;
    previous := lo;
    j := j + 1;
  END LOOP;
  IF last_height > previous THEN
    SELECT count(*) FILTER (WHERE kind = k0), count(*) FILTER (WHERE kind = k1) INTO day0, day1
      FROM core_ledger_state.events WHERE height >= previous AND height < last_height;
    RAISE NOTICE 'block|%|%|%|%', last_height, last_time, before0 + day0, before1 + day1;
  END IF;
END $$;
COMMIT;
