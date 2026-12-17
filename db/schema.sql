-- Touchline ClickHouse schema. Source: StatsBomb open data.
-- Coordinates: StatsBomb 120x80 pitch, each event's x/y is in the ACTING team's attacking direction (left->right).
-- `t` is monotonic elapsed seconds of play (period offsets summed, half-time gap excluded). The replay clock gates on `t`.

CREATE DATABASE IF NOT EXISTS touchline;

CREATE TABLE IF NOT EXISTS touchline.matches
(
    match_id UInt32,
    competition String,
    season String,
    stage String,
    match_date Date,
    kick_off String,
    stadium String,
    referee String,
    home_team String,
    away_team String,
    home_score UInt8,
    away_score UInt8,
    home_manager String,
    away_manager String,
    period_offsets Array(Float64),
    data_source String
)
ENGINE = ReplacingMergeTree
ORDER BY match_id;

CREATE TABLE IF NOT EXISTS touchline.events
(
    match_id UInt32,
    event_id String,
    idx UInt32,
    period UInt8,
    t Float64,
    minute UInt16,
    second UInt8,
    type LowCardinality(String),
    sub_type LowCardinality(String),
    outcome LowCardinality(String),
    team LowCardinality(String),
    possession UInt32,
    possession_team LowCardinality(String),
    play_pattern LowCardinality(String),
    player String,
    player_id UInt32,
    position LowCardinality(String),
    x Nullable(Float32),
    y Nullable(Float32),
    end_x Nullable(Float32),
    end_y Nullable(Float32),
    under_pressure UInt8,
    counterpress UInt8,
    duration Float32,
    pass_length Nullable(Float32),
    pass_height LowCardinality(String),
    pass_recipient String,
    pass_cross UInt8,
    pass_through UInt8,
    pass_switch UInt8,
    pass_shot_assist UInt8,
    pass_goal_assist UInt8,
    shot_xg Nullable(Float32),
    shot_body_part LowCardinality(String),
    card LowCardinality(String),
    sub_replacement String,
    formation Nullable(UInt32),
    related_events Array(String),
    has_360 UInt8,
    raw String
)
ENGINE = MergeTree
ORDER BY (match_id, t, idx);

CREATE TABLE IF NOT EXISTS touchline.freeze_frames
(
    match_id UInt32,
    event_id String,
    t Float64,
    teammate UInt8,
    actor UInt8,
    keeper UInt8,
    x Float32,
    y Float32
)
ENGINE = MergeTree
ORDER BY (match_id, t, event_id);

CREATE TABLE IF NOT EXISTS touchline.frame_areas
(
    match_id UInt32,
    event_id String,
    t Float64,
    visible_area Array(Float32)
)
ENGINE = MergeTree
ORDER BY (match_id, t, event_id);

CREATE TABLE IF NOT EXISTS touchline.lineups
(
    match_id UInt32,
    team String,
    player_id UInt32,
    player_name String,
    nickname String,
    jersey UInt8,
    starter UInt8,
    start_position String,
    positions String,
    cards String
)
ENGINE = ReplacingMergeTree
ORDER BY (match_id, team, player_id);

-- Decision ledger. Append-only: every status change is a new version row.
-- Agents only ever see rows with t <= the replay clock of their run.
CREATE TABLE IF NOT EXISTS touchline.ledger
(
    session_id String,
    match_id UInt32,
    entry_id String,
    version UInt16,
    run_id String,
    t Float64,
    clock String,
    kind LowCardinality(String),
    status LowCardinality(String),
    team String,
    title String,
    statement String,
    confidence LowCardinality(String),
    payload String,
    created_at DateTime64(3) DEFAULT now64(3)
)
ENGINE = MergeTree
ORDER BY (session_id, match_id, entry_id, version);

-- Agent trace: every model turn, tool call and result, for replay and observability.
CREATE TABLE IF NOT EXISTS touchline.agent_steps
(
    run_id String,
    session_id String,
    match_id UInt32,
    t Float64,
    seq UInt32,
    step LowCardinality(String),
    name String,
    input String,
    output String,
    duration_ms UInt32,
    created_at DateTime64(3) DEFAULT now64(3)
)
ENGINE = MergeTree
ORDER BY (session_id, run_id, seq);

CREATE TABLE IF NOT EXISTS touchline.agent_runs
(
    run_id String,
    session_id String,
    match_id UInt32,
    t Float64,
    trigger String,
    model String,
    stop_reason String,
    input_tokens UInt32,
    output_tokens UInt32,
    cache_read_tokens UInt32,
    tool_calls UInt16,
    duration_ms UInt32,
    final_text String,
    created_at DateTime64(3) DEFAULT now64(3)
)
ENGINE = MergeTree
ORDER BY (session_id, created_at);

-- Langfuse accountability links (added for checkpoint 2).
ALTER TABLE touchline.ledger ADD COLUMN IF NOT EXISTS trace_id String DEFAULT '';
ALTER TABLE touchline.agent_runs ADD COLUMN IF NOT EXISTS trace_id String DEFAULT '';
ALTER TABLE touchline.agent_runs ADD COLUMN IF NOT EXISTS trigger_type LowCardinality(String) DEFAULT '';
ALTER TABLE touchline.agent_runs ADD COLUMN IF NOT EXISTS langfuse_status String DEFAULT '';
ALTER TABLE touchline.agent_runs ADD COLUMN IF NOT EXISTS validation_rejections UInt16 DEFAULT 0;
ALTER TABLE touchline.agent_runs ADD COLUMN IF NOT EXISTS audit_checked UInt16 DEFAULT 0;
ALTER TABLE touchline.agent_runs ADD COLUMN IF NOT EXISTS audit_traced UInt16 DEFAULT 0;

-- ClickHouse showcase (checkpoint 3) ---------------------------------------------------------------

-- Native JSON: the heterogeneous StatsBomb event documents, typed as JSON for nested path queries.
-- Additive companion to events.raw (String), which existing code keeps using. Repopulated by `pnpm ingest`.
CREATE TABLE IF NOT EXISTS touchline.event_docs
(
    match_id UInt32,
    event_id String,
    t Float64,
    type LowCardinality(String),
    team LowCardinality(String),
    doc JSON
)
ENGINE = MergeTree
ORDER BY (match_id, t, event_id);

-- Materialised tactical aggregates: per match, team and 5-minute elapsed-play bucket.
-- Refreshable materialised view: each refresh atomically replaces the target table, so re-ingestion never duplicates.
-- Holds whole-match history, so readers must only expose buckets with bucket_end <= replay clock.
CREATE TABLE IF NOT EXISTS touchline.team_buckets_5m
(
    match_id UInt32,
    team LowCardinality(String),
    bucket UInt32,
    bucket_start UInt32,
    bucket_end UInt32,
    passes UInt64,
    passes_completed UInt64,
    final_third_passes UInt64,
    progressive_actions UInt64,
    shots UInt64,
    xg Float64,
    goals UInt64,
    pressures UInt64,
    pressures_opp_half UInt64,
    high_regains UInt64
)
ENGINE = MergeTree
ORDER BY (match_id, team, bucket);

CREATE MATERIALIZED VIEW IF NOT EXISTS touchline.team_buckets_5m_mv
REFRESH EVERY 1 MINUTE TO touchline.team_buckets_5m
AS SELECT
    match_id,
    team,
    intDiv(toUInt32(t), 300) AS bucket,
    bucket * 300 AS bucket_start,
    (bucket + 1) * 300 AS bucket_end,
    countIf(type = 'Pass') AS passes,
    countIf(type = 'Pass' AND outcome = 'Complete') AS passes_completed,
    countIf(type = 'Pass' AND end_x >= 80) AS final_third_passes,
    countIf((type = 'Pass' AND outcome = 'Complete' OR type = 'Carry') AND end_x - x >= 10 AND end_x >= 60) AS progressive_actions,
    countIf(type = 'Shot') AS shots,
    round(sumIf(ifNull(shot_xg, 0), type = 'Shot'), 3) AS xg,
    countIf(type = 'Shot' AND outcome = 'Goal' OR type = 'Own Goal For') AS goals,
    countIf(type = 'Pressure') AS pressures,
    countIf(type = 'Pressure' AND x >= 60) AS pressures_opp_half,
    countIf(type IN ('Ball Recovery', 'Interception') AND x >= 72) AS high_regains
FROM touchline.events
WHERE team != ''
GROUP BY match_id, team, bucket;
