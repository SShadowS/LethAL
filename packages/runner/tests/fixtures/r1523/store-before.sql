-- A whole results store as LethAL 41adcddcb wrote it, the last commit before R1523 (no `runs.build_inputs`): one finished
-- run of the invented app in r1523-edited-resource.test.ts, dumped 2026-12-29. Only the project path was replaced.
-- Never regenerate it with newer code: its point is that the old code made it.
BEGIN TRANSACTION;
CREATE TABLE baseline_snapshot_reuses (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  from_run_id INTEGER NOT NULL,
  from_batch_index INTEGER NOT NULL,
  PRIMARY KEY (run_id, batch_index)
);
CREATE TABLE baseline_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  batch_index INTEGER NOT NULL,
  batch_hash TEXT NOT NULL,
  test_app_hash TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  payload TEXT NOT NULL
, backend_state TEXT, payload_format INTEGER);
INSERT INTO "baseline_snapshots" VALUES(1,1,0,'a1831dddfc10d995efbc5ecefd16bdc3a9906b9a7f0f7494e92f4bfda9d586fd','package:cbe81d805db1875a3215e3f89475106b48e4cfb423798086d2517f4cee420722','2026-12-29 03:31:01','[{"ref":{"codeunitId":50200,"codeunitName":"Reader Tests","method":"Reads","file":"Reader.Codeunit.al","line":6},"verdict":{"ref":{"codeunitId":50200,"codeunitName":"Reader Tests","method":"Reads","file":"Reader.Codeunit.al","line":6},"outcome":"pass","durationMs":5,"coverage":{"granularity":"procedure","entries":[{"objectType":"Codeunit","objectId":50100,"procedure":"P"}]}}}]',NULL,4);
CREATE TABLE batch_artifacts (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  batch_index INTEGER NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  app_version TEXT NOT NULL,
  -- C02-04b: SHA-256 of JSON.stringify(the manifest the compiler was given). NULL on a row written
  -- before the column existed, which trustedArtifactRecord's callers refuse rather than trust.
  manifest_sha256 TEXT,
  -- C02-06: where step 3d found the compiled package and batch dir. Provenance only since R360:
  -- verify reads the stored bundle (installed_bundles), never these paths.
  app_path TEXT,
  instrumented_dir TEXT, payload_sha256 TEXT, bundle_pruned_by INTEGER,
  PRIMARY KEY (run_id, batch_index)
);
CREATE TABLE bc_prune_audit (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  mutant_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  result TEXT NOT NULL,
  tests TEXT NOT NULL
);
CREATE TABLE bc_prune_shadow (
  run_id INTEGER NOT NULL,
  mutant_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  mode TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (run_id, site_key)
);
CREATE TABLE bc_warm_replays (
  replay_key TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL,
  build_hash TEXT NOT NULL,
  control_version TEXT NOT NULL,
  server TEXT NOT NULL,
  outcome TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE degraded_windows (
  run_id INTEGER NOT NULL PRIMARY KEY REFERENCES runs(id),
  after_mutant_id INTEGER NOT NULL,
  after_snapshot_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE installed_bundle_files (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  path TEXT NOT NULL,
  text_gz BLOB NOT NULL,
  PRIMARY KEY (run_id, batch_index, path)
);
CREATE TABLE installed_bundles (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  app_bytes BLOB NOT NULL,
  app_json_text TEXT NOT NULL,
  manifest_gz BLOB NOT NULL,
  PRIMARY KEY (run_id, batch_index)
);
CREATE TABLE lost_batches (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  batch_index INTEGER NOT NULL,
  note TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (run_id, batch_index)
);
CREATE TABLE mutants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  mutant_code TEXT NOT NULL,
  ast_hash TEXT NOT NULL,
  codeunit_name TEXT NOT NULL,
  procedure_name TEXT,
  operator_name TEXT NOT NULL,
  operator_major INTEGER NOT NULL,
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  killing_test TEXT,
  failure_note TEXT,
  killing_test_failure TEXT,
  kill_position INTEGER,
  stop_evidence TEXT,
  kill_reproduced INTEGER,
  reproduced_failure TEXT,
  duration_ms INTEGER NOT NULL,
  batch_index INTEGER,
  runner TEXT,
  covering_tests TEXT,
  coverage_attribution TEXT,
  unplaceable INTEGER,
  identity_ordinal INTEGER,
  carried INTEGER
, covered_by_start TEXT, member_hash TEXT, reach TEXT);
INSERT INTO "mutants" VALUES(1,1,'M0001','c06c9dc5f9796961ee3f22cf5578ce7e8ab7febcca09d0b9a35ecb41d5bda166','Reader','P','lethal.empty-block',1,'Reader.Codeunit.al',7,'survived',NULL,NULL,NULL,NULL,NULL,NULL,NULL,5,0,NULL,'["Reader Tests.Reads"]','exact',NULL,0,0,NULL,'e6bb7e75defb0a76c325cdd1facb3b3f6d6773374e17d74f183d6cc7f33e39b6',NULL);
INSERT INTO "mutants" VALUES(2,1,'M0002','8037f4fe0779cc1f3fea01b2c23fc93c6270188c71e99326f772d656a0f32981','Reader','P','lethal.remove-assignment',1,'Reader.Codeunit.al',8,'killed','Reads',NULL,'killed',1,NULL,NULL,NULL,5,0,NULL,'["Reader Tests.Reads"]','exact',NULL,0,0,NULL,'e6bb7e75defb0a76c325cdd1facb3b3f6d6773374e17d74f183d6cc7f33e39b6',NULL);
INSERT INTO "mutants" VALUES(3,1,'M0003','7b5887f1e890752bf8945f1c1173b9d1f3eba13794951eafea141f3006c040a1','Reader','P','lethal.delete-additive-right',1,'Reader.Codeunit.al',8,'killed','Reads',NULL,'killed',1,NULL,NULL,NULL,5,0,NULL,'["Reader Tests.Reads"]','exact',NULL,0,0,NULL,'e6bb7e75defb0a76c325cdd1facb3b3f6d6773374e17d74f183d6cc7f33e39b6',NULL);
INSERT INTO "mutants" VALUES(4,1,'M0004','7b5887f1e890752bf8945f1c1173b9d1f3eba13794951eafea141f3006c040a1','Reader','P','lethal.swap-additive',1,'Reader.Codeunit.al',8,'killed','Reads',NULL,'killed',1,NULL,NULL,NULL,5,0,NULL,'["Reader Tests.Reads"]','exact',NULL,0,0,NULL,'e6bb7e75defb0a76c325cdd1facb3b3f6d6773374e17d74f183d6cc7f33e39b6',NULL);
INSERT INTO "mutants" VALUES(5,1,'M0005','707100564c1a8160e82ccf8e7ea1360dd9d10ba6d621a42b360a03bfcc866b9d','Reader','P','lethal.remove-assignment',1,'Reader.Codeunit.al',9,'survived',NULL,NULL,NULL,NULL,NULL,NULL,NULL,5,0,NULL,'["Reader Tests.Reads"]','exact',NULL,0,0,NULL,'e6bb7e75defb0a76c325cdd1facb3b3f6d6773374e17d74f183d6cc7f33e39b6',NULL);
INSERT INTO "mutants" VALUES(6,1,'M0006','b7639fc5337117f99a11c177444ce8ba186aec121acbabc26086c752caa4f696','Reader','P','lethal.shift-integer',1,'Reader.Codeunit.al',9,'survived',NULL,NULL,NULL,NULL,NULL,NULL,NULL,5,0,NULL,'["Reader Tests.Reads"]','exact',NULL,0,0,NULL,'e6bb7e75defb0a76c325cdd1facb3b3f6d6773374e17d74f183d6cc7f33e39b6',NULL);
CREATE TABLE publish_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  tier TEXT NOT NULL,
  guard_count INTEGER NOT NULL,
  file TEXT,
  outcome TEXT NOT NULL
);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  project_path TEXT NOT NULL,
  backend TEXT NOT NULL,
  app_version TEXT NOT NULL,
  batch_count INTEGER,
  baseline_green INTEGER,
  app_id TEXT,
  artifact_id TEXT,
  artifact_sha256 TEXT,
  config_fingerprint TEXT,
  source_sha256 TEXT,
  identity_scheme INTEGER,
  coverage_mode TEXT,
  test_app_hash TEXT,
  test_app_proven INTEGER,
  test_app_deps TEXT,
  test_digests TEXT,
  test_digest_parts TEXT
, build_symbols TEXT, resume_inputs TEXT, isolation_choice TEXT, resource_key TEXT, server_generation TEXT, database_id TEXT, resumed_across_restart INTEGER, resumed_from INTEGER, carry_hidden TEXT, generation_source_sha256 TEXT, twin_tuples TEXT, numbering_digest TEXT, dependency_source_sha256 TEXT, al_runner_names INTEGER, runner_build TEXT, test_scope TEXT, test_narrowing TEXT, bc_build TEXT, control_version TEXT);
INSERT INTO "runs" VALUES(1,'2026-12-29 03:31:01','2026-12-29 03:31:01','/invented/app','bcdev','0.0.0.0',1,1,NULL,NULL,NULL,'39d970fb3a9441d86845fc112d1ed031ff7343ac2b21b0ca3191a78dfa97d40e','39a3bec7201835a02881fb698fe1b67e669ed451bc0a6f8dcc3ea535735ff4fa',50,'procedure','package:cbe81d805db1875a3215e3f89475106b48e4cfb423798086d2517f4cee420722',1,'0c2c2c2f0f7ec36d50634dcc1ee97b55a5f91db47e40734c7c6f4e22b55396c7',NULL,NULL,'[]','{"dotnetSidecar":"none","downloadDemoData":true,"testFiles":{"data.txt":"lax"},"ownFiles":[]}',NULL,NULL,NULL,NULL,NULL,NULL,'{"tuples":[],"files":[]}','39a3bec7201835a02881fb698fe1b67e669ed451bc0a6f8dcc3ea535735ff4fa','[]','24526d34de9382d6c241ee92906cf144e382b13d5cf04c5e90dacf9f37b8b334','e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',NULL,'no-kill-ledger','["50200::Reads"]','{"testsOnly":[],"excludeTests":[]}','28.4.53241.56590','1.0.0.32');
CREATE TABLE suspect_snapshots (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  marked_by_run INTEGER NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (run_id, batch_index)
);
CREATE TABLE test_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  mutant_row_id INTEGER REFERENCES mutants(id),
  mutant_code TEXT,
  codeunit_id INTEGER NOT NULL,
  method TEXT NOT NULL,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  failure_message TEXT,
  op_kind TEXT,
  session_id INTEGER,
  codeunit_name TEXT,
  own_duration_ms INTEGER,
  coverage_evidence TEXT
);
INSERT INTO "test_results" VALUES(1,1,NULL,NULL,50200,'Reads','pass',5,NULL,NULL,NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(2,1,1,'M0001',50200,'Reads','pass',5,NULL,'single',NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(3,1,2,'M0002',50200,'Reads','fail',5,'killed','single',NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(4,1,2,NULL,50200,'Reads','pass',5,NULL,NULL,NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(5,1,3,'M0003',50200,'Reads','fail',5,'killed','single',NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(6,1,3,NULL,50200,'Reads','pass',5,NULL,NULL,NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(7,1,4,'M0004',50200,'Reads','fail',5,'killed','single',NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(8,1,4,NULL,50200,'Reads','pass',5,NULL,NULL,NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(9,1,5,'M0005',50200,'Reads','pass',5,NULL,'single',NULL,'Reader Tests',NULL,NULL);
INSERT INTO "test_results" VALUES(10,1,6,'M0006',50200,'Reads','pass',5,NULL,'single',NULL,'Reader Tests',NULL,NULL);
CREATE INDEX idx_publish_outcomes_tier ON publish_outcomes(tier);
CREATE INDEX idx_baseline_snapshots_key ON baseline_snapshots(batch_hash, test_app_hash);
CREATE INDEX idx_mutants_identity ON mutants(ast_hash, codeunit_name, procedure_name, operator_name, operator_major);
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('runs',1);
INSERT INTO "sqlite_sequence" VALUES('test_results',10);
INSERT INTO "sqlite_sequence" VALUES('baseline_snapshots',1);
INSERT INTO "sqlite_sequence" VALUES('mutants',6);
COMMIT;
