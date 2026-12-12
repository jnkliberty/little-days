import hashlib
import json
import sqlite3
import subprocess
import sys

import pytest

import import_sqlite as importer
import reconcile_sqlite as reconcile
from test_import_sqlite import source_tree


def imported(tmp_path):
    source, gateway, baby = source_tree(tmp_path)
    with sqlite3.connect(baby) as db:
        db.execute("INSERT INTO core_feeding VALUES(43,7,'2026-12-11 12:10:00.123456','2026-12-11 12:20:00.123456','breast milk','left breast',NULL,'Nursing')")
        db.execute("INSERT INTO core_timer(id,child_id,user_id,start,name) VALUES(5,7,17,'2026-12-11 13:00:00','Sleep')")
    with sqlite3.connect(gateway) as db:
        db.execute("INSERT INTO event_metadata VALUES('feedings','43','Rowan','{\"unit\":\"ml\",\"childId\":7,\"sessionId\":\"mixed\"}')")
        db.execute("INSERT INTO event_metadata VALUES('timers','5','Rowan','{\"childId\":7,\"kind\":\"sleep\"}')")
        db.executescript('CREATE TABLE duty_history(id INTEGER,adult TEXT,note TEXT); INSERT INTO duty_history VALUES(1,\'Rowan\',\'Private duty note\');')
        db.execute("INSERT INTO settings VALUES('app','unitContract',?)", (json.dumps({'verified': True, 'volume': 'ml'}),))
        db.execute("INSERT INTO settings VALUES('app','duty',?)", (json.dumps('Rowan'),))
        db.execute('INSERT INTO app_events VALUES(?,?,?,?,?)', ('local','Rowan','bath','2026-12-11T12:30:00Z',json.dumps({'childId':7,'entry':{'type':'other','what':'bath'}})))
    destination = tmp_path / 'native.sqlite'
    importer.run(source, destination, True)
    return source, gateway, baby, destination


def test_independent_reconciliation_accepts_complete_import_and_does_not_write(tmp_path):
    source, gateway, baby, destination = imported(tmp_path)
    files = [gateway,baby,destination,source/'babybuddy-config/www/media/notes/test.png']
    before = [hashlib.sha256(path.read_bytes()).hexdigest() for path in files]
    # An unrelated transfer receipt is not part of the care data.
    (source/'transfer-receipt.json').write_text('{"verified":true}')
    report = reconcile.run(source, destination)
    assert report['status'] == 'PASS'
    assert report['totals']['records'] == 5
    assert report['totals']['activeTimers'] == 1
    assert report['totals']['media'] == 1
    assert report['totals']['clips'] == 1
    assert report['totals']['historicalMetadata'] == 1
    assert report['differences'] == {}
    assert before == [hashlib.sha256(path.read_bytes()).hexdigest() for path in files]
    text = json.dumps(report)
    for private in ['Rowan','Sample','Synthetic','2026-','mixed','Private duty note','test.png']:
        assert private not in text


@pytest.mark.parametrize('fault', ['timestamp','membership','text','media','duty','boundary','timer','unit','clip','sequence','missing','duplicate','unexpected'])
def test_detects_plausible_corruption_without_printing_data(tmp_path, fault):
    source, gateway, baby, destination = imported(tmp_path)
    with sqlite3.connect(destination) as db:
        if fault in ('timestamp','text'):
            raw = db.execute("SELECT body FROM local_records WHERE resource='feedings' AND id=42").fetchone()[0]
            body = json.loads(raw)
            body['start' if fault == 'timestamp' else 'notes'] = '2026-12-11T12:01:00Z' if fault == 'timestamp' else 'A changed private note'
            db.execute("UPDATE local_records SET body=? WHERE resource='feedings' AND id=42", (json.dumps(body),))
        elif fault in ('membership','unit'):
            body = {'unit':'oz' if fault == 'unit' else 'ml','childId':7,'sessionId':'different' if fault == 'membership' else 'mixed'}
            db.execute("UPDATE event_metadata SET metadata_json=? WHERE resource='feedings' AND babybuddy_id='42'", (json.dumps(body),))
        elif fault == 'media': db.execute("UPDATE local_media SET bytes=X'01'")
        elif fault == 'duty': db.execute("UPDATE settings SET value_json='null' WHERE key='duty'")
        elif fault == 'boundary': db.execute("UPDATE local_records SET occurred_at='2026-12-11T13:01:00Z' WHERE resource='feedings' AND id=42")
        elif fault == 'timer': db.execute("DELETE FROM local_records WHERE resource='timers'")
        elif fault == 'clip': db.execute("UPDATE cries SET clip=X'040506'")
        elif fault == 'sequence': db.execute("UPDATE local_sequences SET last_id=1 WHERE resource='feedings'")
        elif fault == 'missing': db.execute("DELETE FROM event_metadata WHERE resource='feedings' AND babybuddy_id='42'")
        elif fault == 'duplicate': db.execute("INSERT INTO event_metadata SELECT * FROM event_metadata WHERE resource='feedings' AND babybuddy_id='42'")
        elif fault == 'unexpected': db.execute("INSERT INTO local_records SELECT resource,99,child,occurred_at,body FROM local_records WHERE resource='feedings' AND id=42")
    result = reconcile.run(source, destination)
    assert result['status'] == 'FAIL'
    assert result['differences']
    text = json.dumps(result)
    assert 'private note' not in text and 'Rowan' not in text and '2026-' not in text
    if fault == 'boundary':
        assert result['differences']['sevenAmCounts'] > 0


def test_deleted_cry_is_accounted_for_without_restoring_its_actor(tmp_path):
    source,gateway,_ = source_tree(tmp_path)
    with sqlite3.connect(gateway) as db:
        db.executescript("ALTER TABLE cries ADD COLUMN deleted_at TEXT; ALTER TABLE cries ADD COLUMN clip_state TEXT; INSERT INTO cries VALUES('deleted',NULL,NULL,'2026-01-01','deleted');")
    destination = tmp_path/'native.sqlite'
    importer.run(source,destination,True)
    report = reconcile.run(source,destination)
    assert report['status'] == 'PASS'
    assert report['totals']['deletedCries'] == 1
    with sqlite3.connect(destination) as db: db.execute("UPDATE cries SET adult='Rowan' WHERE id='deleted'")
    assert reconcile.run(source,destination)['status'] == 'FAIL'


def test_cli_dry_run_is_read_only_and_redacts_values(tmp_path):
    source,gateway,_,destination = imported(tmp_path)
    result = subprocess.run([sys.executable,reconcile.__file__,'--source',str(source),'--database',str(destination),'--gateway-db',str(gateway),'--zone','America/Mexico_City','--dry-run'],capture_output=True,text=True)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)['status'] == 'PASS'
    assert 'Rowan' not in result.stdout and str(source) not in result.stdout


def test_invalid_destination_and_unknown_event_kinds_do_not_leak_values(tmp_path):
    source,gateway,baby,destination = imported(tmp_path)
    with sqlite3.connect(destination) as db: db.execute("UPDATE local_records SET body='[]' WHERE resource='feedings' AND id=42")
    result = subprocess.run([sys.executable,reconcile.__file__,'--source',str(source),'--database',str(destination)],capture_output=True,text=True)
    assert result.returncode == 1
    assert json.loads(result.stdout)['status'] == 'FAIL'
    assert not result.stderr
    with sqlite3.connect(gateway) as db: db.execute("UPDATE app_events SET kind='A private value'")
    other = tmp_path/'another.sqlite'
    importer.run(source,other,True)
    report = reconcile.run(source,other)
    assert report['status'] == 'PASS'
    assert 'A private value' not in json.dumps(report)
