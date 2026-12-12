import json
import stat
import sqlite3
from pathlib import Path

import pytest

import import_sqlite as importer


def database(path, sql):
    path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(path) as db:
        db.executescript(sql)


def source_tree(tmp_path):
    source = tmp_path / 'source'
    bb = source / 'babybuddy-config/data/db.sqlite3'
    gateway = source / 'gateway-data/little-days.sqlite'
    database(bb, '''
      CREATE TABLE auth_user(id INTEGER, username TEXT, is_active INTEGER, is_staff INTEGER, is_superuser INTEGER, password TEXT);
      INSERT INTO auth_user VALUES(17,'Rowan',1,0,0,'never-import-this');
      CREATE TABLE django_content_type(id INTEGER,app_label TEXT,model TEXT);
      INSERT INTO django_content_type VALUES(1,'core','note');
      CREATE TABLE auth_permission(id INTEGER,content_type_id INTEGER,codename TEXT);
      INSERT INTO auth_permission VALUES(1,1,'view_note');
      CREATE TABLE auth_user_user_permissions(user_id INTEGER,permission_id INTEGER);
      INSERT INTO auth_user_user_permissions VALUES(17,1);
      CREATE TABLE auth_user_groups(user_id INTEGER,group_id INTEGER);
      CREATE TABLE auth_group_permissions(group_id INTEGER,permission_id INTEGER);
      CREATE TABLE core_child(id INTEGER,slug TEXT,first_name TEXT,last_name TEXT,birth_date TEXT,birth_time TEXT,picture TEXT);
      INSERT INTO core_child VALUES(7,'sample','Sample','','2026-01-01',NULL,'');
      CREATE TABLE core_timer(id INTEGER,child_id INTEGER,user_id INTEGER,start TEXT,name TEXT,active INTEGER DEFAULT 1);
      CREATE TABLE core_feeding(id INTEGER,child_id INTEGER,start TEXT,end TEXT,type TEXT,method TEXT,amount REAL,notes TEXT);
      INSERT INTO core_feeding VALUES(42,7,'2026-12-11 12:00:00.123456','2026-12-11 12:10:00.123456','formula','bottle',60,'Synthetic');
      CREATE TABLE core_note(id INTEGER,child_id INTEGER,time TEXT,note TEXT,image TEXT);
      INSERT INTO core_note VALUES(9,7,'2026-12-11 13:00:00','Synthetic photo','notes/test.png');
    ''')
    for table in ['pumping','sleep','diaperchange','medication','temperature','weight','height','headcircumference','tummytime']:
        with sqlite3.connect(bb) as db:
            db.execute('CREATE TABLE core_' + table + '(id INTEGER,child_id INTEGER)')
    png = source / 'babybuddy-config/www/media/notes/test.png'
    png.parent.mkdir(parents=True)
    png.write_bytes(b'\x89PNG\r\n\x1a\nsynthetic')
    database(gateway, '''
      CREATE TABLE settings(scope TEXT,key TEXT,value_json TEXT,PRIMARY KEY(scope,key));
      CREATE TABLE event_metadata(resource TEXT,babybuddy_id TEXT,adult TEXT,metadata_json TEXT);
      CREATE TABLE operations(id TEXT,adult TEXT,resource TEXT,intent_json TEXT,request_json TEXT,metadata_json TEXT,state TEXT,babybuddy_id TEXT,babybuddy_ids_json TEXT);
      CREATE TABLE app_events(id TEXT,adult TEXT,kind TEXT,occurred_at TEXT,details_json TEXT);
      CREATE TABLE sessions(id_hash TEXT,adult TEXT,babybuddy_user_id INTEGER);
      CREATE TABLE cries(id TEXT,adult TEXT,clip BLOB);
      INSERT INTO cries VALUES('sample','Rowan',X'010203');
      INSERT INTO event_metadata VALUES('feedings','42','Rowan','{"unit":"ml","childId":7,"sessionId":"mixed"}');
      INSERT INTO event_metadata VALUES('notes','9','Rowan','{"childId":7}');
      INSERT INTO event_metadata VALUES('feedings','100','Rowan','{"childId":7}');
    ''')
    with sqlite3.connect(gateway) as db:
        for scope,key,value in [('app','people',['Rowan']),('app','child',{'id':7,'slug':'sample'}),('user:17','permissions',['core.view_note']),('user:17','timerDeletePermission',False)]:
            db.execute('INSERT INTO settings VALUES(?,?,?)',(scope,key,json.dumps(value)))
    return source,gateway,bb


def test_import_preserves_gateway_and_original_ids_without_django_secrets(tmp_path):
    source,gateway,baby = source_tree(tmp_path)
    with sqlite3.connect(baby) as db:
        db.execute("INSERT INTO core_timer(id,child_id,user_id,start,name) VALUES(4,7,17,'2026-12-11 13:00:00','Sleep')")
        db.executescript('CREATE TABLE core_weightpercentile(id INTEGER,age_in_days INTEGER);INSERT INTO core_weightpercentile VALUES(1,0);')
    with sqlite3.connect(gateway) as db:
        db.execute("INSERT INTO event_metadata VALUES('timers','4','Rowan','{\"childId\":7,\"kind\":\"sleep\"}')")
        db.execute("INSERT INTO event_metadata VALUES('timers','394','Rowan','{\"childId\":7,\"kind\":\"sleep\"}')")
    destination=tmp_path/'new.sqlite'
    preview=importer.run(source,destination,False)
    assert not destination.exists()
    assert preview['records']==4
    report=importer.run(source,destination,True)
    assert stat.S_IMODE(destination.stat().st_mode)==0o600
    before=destination.read_bytes()
    assert importer.run(source,destination,True)==report
    assert destination.read_bytes()==before
    with sqlite3.connect(destination) as db:
        assert db.execute('SELECT bytes FROM local_media').fetchone()[0].startswith(b'\x89PNG')
        assert db.execute('SELECT clip FROM cries').fetchone()[0]==b'\x01\x02\x03'
        record=json.loads(db.execute("SELECT body FROM local_records WHERE resource='feedings' AND id=42").fetchone()[0])
        assert record['child']==7 and record['amount']==60
        assert record['start']=='2026-12-11T12:00:00.123456Z'
        assert db.execute("SELECT last_id FROM local_sequences WHERE resource='feedings'").fetchone()[0]==100
        assert db.execute("SELECT last_id FROM local_sequences WHERE resource='timers'").fetchone()[0]==394
        assert json.loads(db.execute("SELECT body FROM local_records WHERE resource='timers'").fetchone()[0])['active'] is True
        assert db.execute('SELECT user_id,username FROM local_accounts').fetchall()==[(17,'Rowan')]
        assert not db.execute("SELECT name FROM sqlite_master WHERE name='auth_user'").fetchall()
        db.execute("UPDATE local_records SET body='{}' WHERE resource='feedings'")
    with pytest.raises(RuntimeError,match='destination'):
        importer.run(source,destination,True)


@pytest.mark.parametrize('fault',['pending','finishing','actor','grant','media','wal','symlink','unknown','timer','child'])
def test_refuses_incomplete_or_unsupported_sources(tmp_path,fault):
    source,gateway,bb=source_tree(tmp_path)
    if fault in ('pending','finishing'):
        with sqlite3.connect(gateway) as db: db.execute("INSERT INTO operations VALUES('x','Rowan','notes','{}','{}','{}',?,NULL,'[]')",(fault,))
    elif fault=='actor':
        with sqlite3.connect(gateway) as db: db.execute("UPDATE event_metadata SET adult='Unknown'")
    elif fault=='grant':
        with sqlite3.connect(bb) as db: db.execute('DELETE FROM auth_user_user_permissions')
    elif fault=='media': (source/'babybuddy-config/www/media/notes/test.png').unlink()
    elif fault=='wal': Path(str(bb)+'-wal').write_bytes(b'active')
    elif fault=='symlink': (source/'linked').symlink_to(bb)
    elif fault=='unknown':
        with sqlite3.connect(bb) as db: db.executescript('CREATE TABLE core_unknown(id INTEGER);INSERT INTO core_unknown VALUES(1);')
    elif fault=='timer':
        with sqlite3.connect(bb) as db: db.execute("INSERT INTO core_timer(id,child_id,user_id,start,name) VALUES(1,7,17,'2026-12-11 13:00:00','Sleep')")
    elif fault=='child':
        with sqlite3.connect(bb) as db: db.execute('UPDATE core_feeding SET child_id=8')
    with pytest.raises(RuntimeError): importer.run(source,tmp_path/'new.sqlite',True)
    assert not (tmp_path/'new.sqlite').exists()


@pytest.mark.parametrize('table,resource,fields,values,expected',[
    ('sleep','sleep','start TEXT,end TEXT,nap INTEGER,notes TEXT',('2026-12-11 10:00:00','2026-12-11 11:00:00',1,'Rest'),{'nap':True}),
    ('pumping','pumping','start TEXT,end TEXT,amount REAL,notes TEXT',('2026-12-11 10:00:00','2026-12-11 10:10:00',75.5,'Pump'),{'amount':75.5}),
    ('diaperchange','changes','time TEXT,wet INTEGER,solid INTEGER,color TEXT,amount TEXT,notes TEXT',('2026-12-11 10:00:00',1,0,'yellow','small','Change'),{'wet':True,'solid':False,'amount':'small'}),
    ('medication','medication','time TEXT,name TEXT,dosage REAL,dosage_unit TEXT,notes TEXT',('2026-12-11 10:00:00','Synthetic',2,'ml','Dose'),{'dosage':2,'dosage_unit':'ml'}),
    ('temperature','temperature','time TEXT,temperature REAL,notes TEXT',('2026-12-11 10:00:00',36.7,'Temp'),{'temperature':36.7}),
    ('weight','weight','date TEXT,weight REAL,notes TEXT',('2026-12-11',4.6,'Weight'),{'date':'2026-12-11','weight':4.6}),
    ('height','height','date TEXT,height REAL,notes TEXT',('2026-12-11',55.4,'Height'),{'height':55.4}),
    ('headcircumference','head-circumference','date TEXT,head_circumference REAL,notes TEXT',('2026-12-11',34.8,'Head'),{'head_circumference':34.8}),
    ('tummytime','tummy-times','start TEXT,end TEXT,milestone TEXT,notes TEXT',('2026-12-11 10:00:00','2026-12-11 10:10:00','Lift','Tummy'),{'milestone':'Lift'}),
])
def test_logged_table_mapping_preserves_typed_values(tmp_path,table,resource,fields,values,expected):
    source,gateway,bb=source_tree(tmp_path)
    with sqlite3.connect(bb) as db:
        db.execute('DROP TABLE core_'+table)
        db.execute('CREATE TABLE core_'+table+'(id INTEGER,child_id INTEGER,'+fields+')')
        db.execute('INSERT INTO core_'+table+' VALUES('+','.join('?' for _ in range(len(values)+2))+')',(55,7)+values)
    with sqlite3.connect(gateway) as db:
        db.execute('INSERT INTO event_metadata VALUES(?,?,?,?)',(resource,'55','Rowan','{"childId":7}'))
    output=tmp_path/'new.sqlite'
    importer.run(source,output,True)
    with sqlite3.connect(output) as db:
        body=json.loads(db.execute('SELECT body FROM local_records WHERE resource=? AND id=55',(resource,)).fetchone()[0])
        assert body['id']==55 and body['child']==7
        for key,value in expected.items(): assert body[key]==value


def test_override_gateway_name_and_preserve_local_payloads(tmp_path):
    source,gateway,_=source_tree(tmp_path)
    renamed=gateway.with_name('custom.sqlite')
    gateway.rename(renamed)
    details=json.dumps({'childId':7,'entry':{'type':'bottle','sid':'mixed','ml':20}})
    with sqlite3.connect(renamed) as db:
        db.execute('INSERT INTO app_events VALUES(?,?,?,?,?)',('overlap','Rowan','feeding-overlap','2026-12-11T14:00:00Z',details))
        db.execute("INSERT INTO operations VALUES('saved','Rowan','app:feeding-overlap','{}','{}','{}','saved',NULL,'[]')")
    output=tmp_path/'new.sqlite'
    importer.run(source,output,True,renamed)
    with sqlite3.connect(output) as db:
        assert db.execute('SELECT details_json FROM app_events').fetchone()[0]==details
        assert db.execute('SELECT state FROM operations').fetchone()[0]=='saved'

def test_deleted_cry_has_no_actor_but_an_active_cry_requires_one(tmp_path):
    source, gateway, _ = source_tree(tmp_path)
    with sqlite3.connect(gateway) as db:
        db.executescript("""
            ALTER TABLE cries ADD COLUMN deleted_at TEXT;
            ALTER TABLE cries ADD COLUMN clip_state TEXT;
            INSERT INTO cries VALUES ('removed',NULL,NULL,'2026-01-01','deleted');
        """)
    destination = tmp_path / 'new.sqlite'
    importer.run(source, destination, True)
    with sqlite3.connect(destination) as db:
        assert db.execute("SELECT adult,clip FROM cries WHERE id='removed'").fetchone() == (None,None)
    with sqlite3.connect(gateway) as db:
        db.execute("UPDATE cries SET deleted_at=NULL WHERE id='removed'")
    with pytest.raises(RuntimeError, match='unknown actor'):
        importer.run(source, tmp_path / 'other.sqlite', False)


def test_ambiguous_gateway_file_requires_an_explicit_choice(tmp_path):
    source, gateway, _ = source_tree(tmp_path)
    (gateway.parent / 'old.sqlite').touch()
    with pytest.raises(RuntimeError, match='gateway database'):
        importer.run(source,tmp_path / 'new.sqlite')
    assert importer.run(source,tmp_path / 'new.sqlite',False,gateway)['accounts'] == 1

def test_blocked_import_lists_only_internal_references(tmp_path):
    source, gateway, _ = source_tree(tmp_path)
    with sqlite3.connect(gateway) as db:
        db.execute("INSERT INTO operations VALUES('143601cc-21a3-4ced-bc39-6cda064331f4','Rowan','timers','{}','{}','{}','pending',NULL,'[]')")
    with pytest.raises(RuntimeError,match='timers.*143601cc') as error:
        importer.run(source,tmp_path/'first.sqlite')
    assert 'Rowan' not in str(error.value)
    with sqlite3.connect(gateway) as db:
        db.execute('DELETE FROM operations')
        db.execute("DELETE FROM event_metadata WHERE resource='notes'")
    with pytest.raises(RuntimeError, match='notes.*9') as error:
        importer.run(source,tmp_path/'second.sqlite')
    assert 'Synthetic' not in str(error.value)

def test_offline_wal_source_yields_one_closed_repeatable_database(tmp_path):
    import shutil
    source, gateway, _ = source_tree(tmp_path)
    # A closed backup can retain WAL mode in its header even without a live journal.
    work = tmp_path / 'writer.sqlite'
    shutil.copyfile(gateway, work)
    db = sqlite3.connect(work)
    try:
        assert db.execute('PRAGMA journal_mode=WAL').fetchone()[0] == 'wal'
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    finally:
        db.close()
    shutil.copyfile(work, gateway)
    out = tmp_path/'output'
    out.mkdir()
    target = out/'new.sqlite'
    first = importer.run(source,target,True)
    assert list(out.iterdir()) == [target]
    assert target.read_bytes()[18:20] == bytes((1,1))
    assert importer.run(source,target,True) == first
