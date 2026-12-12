"""Import a stopped, verified household snapshot into a new SQLite runtime."""
import argparse
import hashlib
import json
import math
import os
import re
from pathlib import Path, PurePosixPath
import sqlite3
import tempfile
from datetime import date, datetime, timezone


TABLES = {
    'core_child': ('children', 'id slug first_name last_name birth_date birth_time picture'),
    'core_timer': ('timers', 'id child_id user_id start name active'),
    'core_feeding': ('feedings', 'id child_id start end duration type method amount notes'),
    'core_pumping': ('pumping', 'id child_id start end duration amount notes'),
    'core_sleep': ('sleep', 'id child_id start end duration nap notes'),
    'core_diaperchange': ('changes', 'id child_id time wet solid color amount notes'),
    'core_medication': ('medication', 'id child_id time name dosage dosage_unit next_dose_interval notes'),
    'core_note': ('notes', 'id child_id time note image'),
    'core_temperature': ('temperature', 'id child_id time temperature notes'),
    'core_weight': ('weight', 'id child_id date weight notes'),
    'core_height': ('height', 'id child_id date height notes'),
    'core_headcircumference': ('head-circumference', 'id child_id date head_circumference notes'),
    'core_tummytime': ('tummy-times', 'id child_id start end duration milestone notes'),
}
NUMBERS = {'amount', 'temperature', 'weight', 'height', 'head_circumference'}
BOOLEANS = {'nap', 'wet', 'solid', 'active'}
REFERENCE_TABLES = {'core_weightpercentile', 'core_heightpercentile'}
SCHEMA = Path(__file__).resolve().parents[1] / 'runtime/server/local.sql'


def fail(message):
    raise RuntimeError(message)


def quoted(value):
    return '"' + value.replace('"', '""') + '"'


def read_database(path):
    if not path.is_file() or any(part.is_symlink() for part in [path.absolute()] + list(path.absolute().parents)):
        fail('A source database is missing or is a symlink.')
    if any(Path(str(path) + suffix).exists() for suffix in ('-wal', '-shm', '-journal')):
        fail('A source database has an active journal. Use a stopped snapshot.')
    db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)
    db.row_factory = sqlite3.Row
    if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
        db.close()
        fail('A source database failed integrity verification.')
    return db


def table_names(db):
    return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}


def setting(db, scope, key):
    row = db.execute('SELECT value_json FROM settings WHERE scope=? AND key=?', (scope, key)).fetchone()
    return json.loads(row[0]) if row else None


def instant(value):
    if not isinstance(value, str):
        fail('A record has an invalid timestamp.')
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')
    except ValueError:
        fail('A record has an invalid timestamp.')


def json_text(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False)


def source_paths(source, gateway_path):
    if any(part.is_symlink() for part in [source.absolute()] + list(source.absolute().parents)) or not source.is_dir():
        fail('The paired source must be a directory without symlinks.')
    for root, dirs, files in os.walk(source, followlinks=False):
        if any((Path(root) / name).is_symlink() for name in dirs + files):
            fail('The paired source contains a symlink.')
    config = source / 'babybuddy-config'
    baby = config / 'data/db.sqlite3'
    if gateway_path is None:
        candidates = list((source / 'gateway-data').glob('*.sqlite'))
        if len(candidates) != 1:
            fail('Select exactly one gateway database with --gateway-db.')
        gateway_path = candidates[0]
    gateway = gateway_path
    if gateway.is_symlink():
        fail('The gateway database cannot be a symlink.')
    return config, baby, gateway


def accounts(baby, gateway):
    people = setting(gateway, 'app', 'people')
    if not isinstance(people, list) or not people or any(not isinstance(name, str) or not name for name in people) or len(set(people)) != len(people):
        fail('The gateway has no valid configured adults.')
    rows = baby.execute('SELECT id,username,is_active,is_staff,is_superuser FROM auth_user').fetchall()
    matched = {row['username']: row for row in rows if row['username'] in people}
    if set(matched) != set(people):
        fail('A configured adult has no Django identity.')
    for name, row in matched.items():
        if row['is_active'] != 1 or row['is_staff'] != 0 or row['is_superuser'] != 0:
            fail('A configured adult has unsupported Django privileges.')
        user_id = row['id']
        ids = {item[0] for item in baby.execute('SELECT permission_id FROM auth_user_user_permissions WHERE user_id=?', (user_id,))}
        ids.update(item[0] for item in baby.execute('SELECT gp.permission_id FROM auth_group_permissions gp JOIN auth_user_groups ug ON ug.group_id=gp.group_id WHERE ug.user_id=?', (user_id,)))
        grants = set()
        for permission_id in ids:
            permission = baby.execute('SELECT ct.app_label,p.codename FROM auth_permission p JOIN django_content_type ct ON ct.id=p.content_type_id WHERE p.id=?', (permission_id,)).fetchone()
            if permission is None:
                fail('A Django permission link is missing.')
            grants.add(permission[0] + '.' + permission[1])
        configured = setting(gateway, 'user:' + str(user_id), 'permissions')
        if not isinstance(configured, list) or len(set(configured)) != len(configured) or set(configured) != grants:
            fail('The verified grants do not match Django.')
        if setting(gateway, 'user:' + str(user_id), 'timerDeletePermission') != ('core.delete_timer' in grants):
            fail('The verified timer grant does not match Django.')
    return {row['id']: name for name, row in matched.items()}


def validate_gateway(gateway, identities):
    names = set(identities.values())
    pending = gateway.execute("SELECT resource,id FROM operations WHERE state IN ('pending','finishing') ORDER BY id").fetchall()
    if pending:
        labels = [f'{resource} {key}' for resource,key in pending if re.fullmatch(r'[a-z:+-]{1,80}',resource) and re.fullmatch(r'[0-9a-fA-F-]{36}',key)]
        fail('The gateway contains unresolved operations. Check ' + ', '.join(labels or ['the pending saves']) + '.')
    for table in table_names(gateway):
        columns = {row[1] for row in gateway.execute('PRAGMA table_info(' + quoted(table) + ')')}
        if 'adult' in columns:
            # Deleting a cry intentionally erases the actor and the clip.
            where = ''
            if table == 'cries' and {'deleted_at','clip_state','clip'} <= columns:
                where = " WHERE adult IS NOT NULL OR deleted_at IS NULL OR clip_state IS NOT 'deleted' OR clip IS NOT NULL"
            for row in gateway.execute('SELECT DISTINCT adult FROM ' + quoted(table) + where):
                if row[0] not in names:
                    fail('The gateway contains an unknown actor.')
        if 'babybuddy_user_id' in columns:
            for row in gateway.execute('SELECT DISTINCT babybuddy_user_id FROM ' + quoted(table)):
                if row[0] not in identities:
                    fail('A gateway identity link is missing.')
    for row in gateway.execute('SELECT scope FROM settings WHERE scope LIKE ?', ('user:%',)):
        if row[0] not in {'user:' + str(key) for key in identities}:
            fail('A gateway setting belongs to an unknown actor.')


def media_type(data):
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if data.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        return 'image/webp'
    fail('A referenced image has an unsupported format.')


def mapped_records(baby, gateway, config, identities):
    names = set(table_names(baby))
    if not set(TABLES).issubset(names):
        fail('A required Baby Buddy table is missing.')
    for table in names - set(TABLES) - REFERENCE_TABLES:
        if table.startswith('core_') and baby.execute('SELECT 1 FROM ' + quoted(table) + ' LIMIT 1').fetchone():
            fail('The source contains unsupported Baby Buddy data.')
    children = {row[0] for row in baby.execute('SELECT id FROM core_child')}
    child = setting(gateway, 'app', 'child')
    if not isinstance(child, dict) or child.get('id') not in children:
        fail('The configured child link is missing.')
    if baby.execute('SELECT slug FROM core_child WHERE id=?', (child['id'],)).fetchone()[0] != child.get('slug'):
        fail('The configured child slug does not match.')
    metadata = {(row['resource'], str(row['babybuddy_id'])): row for row in gateway.execute('SELECT * FROM event_metadata')}
    records, media, files, sequences = [], [], [], {}
    roots = [path for path in config.rglob('media') if path.is_dir()]
    for table, (resource, allowed) in TABLES.items():
        columns = {row[1] for row in baby.execute('PRAGMA table_info(' + quoted(table) + ')')}
        rows = baby.execute('SELECT * FROM ' + quoted(table)).fetchall()
        if rows and columns - set(allowed.split()):
            fail('A logged table has unsupported fields.')
        max_id = 0
        for row in rows:
            body = dict(row)
            record_id = body.get('id')
            if not isinstance(record_id, int) or record_id < 1 or record_id > 9007199254740991:
                fail('A record ID is invalid.')
            max_id = max(max_id, record_id)
            child_id = record_id if resource == 'children' else body.pop('child_id', None)
            if child_id not in children:
                fail('A record child link is missing.')
            if resource != 'children':
                body['child'] = child_id
                meta = metadata.get((resource, str(record_id)))
                if meta is None:
                    fail(f'Missing gateway metadata for {resource} record {record_id}.')
                details = json.loads(meta['metadata_json'])
                if meta['adult'] not in identities.values() or details.get('childId', child_id) != child_id:
                    fail('A care record metadata link is invalid.')
            if resource == 'timers':
                user_id = body.pop('user_id', None)
                if user_id not in identities or metadata[(resource, str(record_id))]['adult'] != identities[user_id]:
                    fail('A timer actor link is invalid.')
                body['user'] = user_id
                if body.get('active', 1) != 1:
                    fail('An inactive timer needs explicit reconciliation.')
            for field in ('start', 'end', 'time'):
                if body.get(field) is not None:
                    body[field] = instant(body[field])
            for field in ('birth_date', 'date'):
                if body.get(field) is not None:
                    try:
                        if date.fromisoformat(body[field]).isoformat() != body[field]:
                            fail('A record date is invalid.')
                    except (TypeError, ValueError):
                        fail('A record date is invalid.')
            for field in BOOLEANS.intersection(body):
                if body[field] not in (0, 1):
                    fail('A record flag is invalid.')
                body[field] = bool(body[field])
            for field in NUMBERS.intersection(body):
                if body[field] is not None and not (field == 'amount' and resource == 'changes'):
                    body[field] = float(body[field])
                    if not math.isfinite(body[field]):
                        fail('A record amount is invalid.')
            if 'duration' in body:
                # The runtime derives elapsed duration from the exact start and end.
                del body['duration']
            reference = body.get('picture' if resource == 'children' else 'image' if resource == 'notes' else '')
            if reference:
                relative = PurePosixPath(reference)
                if relative.is_absolute() or '..' in relative.parts or '\\' in reference:
                    fail('A referenced media path is unsafe.')
                matches = [root.joinpath(*relative.parts) for root in roots if root.joinpath(*relative.parts).is_file()]
                if len(matches) != 1:
                    fail('A referenced media file is missing or ambiguous.')
                data = matches[0].read_bytes()
                digest = hashlib.sha256(data).hexdigest()
                media.append((resource, record_id, media_type(data), digest, data))
                files.append(matches[0])
                body['picture' if resource == 'children' else 'image'] = '/media/' + reference
            occurred = '' if resource == 'children' else body.get('start') or body.get('time') or body.get('date')
            if not isinstance(occurred, str):
                fail('A care record has no occurrence time.')
            records.append((resource, record_id, child_id, occurred, json_text(body)))
        retired = [int(key) for (kind, key) in metadata if kind == resource and key.isdecimal()]
        sequences[resource] = max([max_id] + retired)
    for row in gateway.execute('SELECT details_json FROM app_events'):
        details = json.loads(row[0])
        if not isinstance(details, dict) or details.get('childId') not in children:
            fail('An app event has no child link.')
    return records, media, files, sequences


def source_digest(files):
    result = hashlib.sha256()
    for path in files:
        value = path.read_bytes()
        result.update(len(value).to_bytes(8, 'big'))
        result.update(value)
    return result.hexdigest()


def contents(db):
    schema = [tuple(row) for row in db.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name')]
    result = [('schema',schema),('pragmas',[db.execute('PRAGMA user_version').fetchone()[0],db.execute('PRAGMA application_id').fetchone()[0]])]
    for table in sorted(table_names(db)):
        schema = db.execute('SELECT sql FROM sqlite_master WHERE type=? AND name=?', ('table', table)).fetchone()[0]
        rows = [tuple(({'blob': hashlib.sha256(value).hexdigest(), 'length': len(value)} if isinstance(value, bytes) else value) for value in row) for row in db.execute('SELECT * FROM ' + quoted(table))]
        result.append((table, schema, sorted(json_text(row) for row in rows)))
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").fetchone():
        result.append(('sequences',sorted(tuple(row) for row in db.execute('SELECT name,seq FROM sqlite_sequence'))))
    return json_text(result)


def run(source, destination, apply=False, gateway_db=None):
    source, destination = Path(source), Path(destination)
    if any(part.is_symlink() for part in [destination.absolute()] + list(destination.absolute().parents)):
        fail('The destination path contains a symlink.')
    config, baby_path, gateway_path = source_paths(source, Path(gateway_db) if gateway_db is not None else None)
    baby, gateway, expected = None, None, None
    try:
        baby, gateway = read_database(baby_path), read_database(gateway_path)
        initial_databases = source_digest([baby_path, gateway_path])
        if any(name.startswith('local_') for name in table_names(gateway)):
            fail('The gateway source is already migrated.')
        identities = accounts(baby, gateway)
        validate_gateway(gateway, identities)
        records, media, files, sequences = mapped_records(baby, gateway, config, identities)
        if source_digest([baby_path, gateway_path]) != initial_databases or any(hashlib.sha256(path.read_bytes()).hexdigest() != item[3] for path, item in zip(files, media)):
            fail('The source changed while records were read.')
        files = [baby_path, gateway_path] + sorted(set(files))
        digest = source_digest(files)
        expected = sqlite3.connect(':memory:')
        gateway.backup(expected)
        expected.executescript(SCHEMA.read_text())
        expected.executemany('INSERT INTO local_accounts(user_id,username) VALUES(?,?)', sorted(identities.items()))
        expected.executemany('INSERT INTO local_records(resource,id,child,occurred_at,body) VALUES(?,?,?,?,?)', records)
        expected.executemany('INSERT INTO local_media(resource,id,mime,digest,bytes) VALUES(?,?,?,?,?)', media)
        expected.executemany('INSERT INTO local_sequences(resource,last_id) VALUES(?,?)', sorted(sequences.items()))
        for key,value in [('storageMode','sqlite-v1'),('importSourceDigest',digest)]:
            expected.execute('INSERT INTO settings(scope,key,value_json) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value_json=excluded.value_json', ('app',key,json_text(value)))
        expected.commit()
        report = {'accounts':len(identities),'records':len(records),'media':len(media),'gatewayTables':len(table_names(gateway)),'sourceDigest':digest}
        if destination.exists() or destination.is_symlink():
            existing = read_database(destination)
            try:
                if contents(existing) != contents(expected):
                    fail('The destination differs from the verified import. It was not modified.')
            finally:
                existing.close()
        elif apply:
            if not destination.parent.is_dir():
                fail('The destination parent directory does not exist.')
            # The gateway can retain WAL mode in a closed snapshot. Keep any SQLite side files
            # in a private staging directory and publish only the verified, closed main file.
            with tempfile.TemporaryDirectory(prefix='.import-', dir=destination.parent) as directory:
                staged = Path(directory) / 'closed.sqlite'
                staged.touch(mode=0o600, exist_ok=False)
                output = sqlite3.connect(staged)
                try:
                    expected.backup(output)
                    if output.execute('PRAGMA journal_mode=DELETE').fetchone()[0] != 'delete':
                        fail('The imported database still needs its journal.')
                    if contents(output) != contents(expected) or output.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                        fail('The destination failed verification.')
                finally:
                    output.close()
                if source_digest(files) != digest:
                    fail('The source changed during verification.')
                os.link(staged,destination)
            return report
        if source_digest(files) != digest:
            fail('The source changed during verification.')
        return report
    finally:
        for db in (expected, gateway, baby):
            if db is not None:
                db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--destination', type=Path, required=True)
    parser.add_argument('--gateway-db', type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true')
    mode.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        print(json_text(run(args.source,args.destination,args.apply,args.gateway_db)))
    except RuntimeError as error:
        parser.exit(1,f'Import stopped. {error} No existing destination was modified.\n')
    except (sqlite3.Error,ValueError,OSError):
        parser.exit(1,'Import verification failed. No existing destination was modified.\n')


if __name__ == '__main__':
    main()
