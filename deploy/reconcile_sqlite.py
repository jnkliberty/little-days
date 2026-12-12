"""Compare an offline paired snapshot with its imported database without writes."""
import argparse
from collections import Counter
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path, PurePosixPath
import sqlite3
from zoneinfo import ZoneInfo

from import_sqlite import TABLES, read_database, source_paths, table_names, quoted


ADDED_SETTINGS = {('app', 'storageMode'), ('app', 'importSourceDigest')}
LOCAL_TABLES = {'local_accounts', 'local_records', 'local_media', 'local_sequences', 'local_stops'}


def encoded(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def timestamp(value):
    if not isinstance(value, str):
        raise ValueError('Invalid timestamp.')
    result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    # Django stores these source timestamps in UTC without an offset.
    if result.tzinfo is None:
        result = result.replace(tzinfo=timezone.utc)
    return result.astimezone(timezone.utc)


def row_digest(row):
    values = [('blob', len(value), hashlib.sha256(value).hexdigest()) if isinstance(value, bytes)
              else (type(value).__name__, value) for value in row]
    return hashlib.sha256(encoded(values).encode()).hexdigest()


def rows(db, table, settings=False):
    result = []
    for row in db.execute('SELECT * FROM ' + quoted(table)):
        if settings and (row['scope'], row['key']) in ADDED_SETTINGS:
            continue
        result.append(row_digest(tuple(row)))
    return Counter(result)


def media_file(config, reference):
    relative = PurePosixPath(reference)
    if relative.is_absolute() or '..' in relative.parts or '\\' in reference:
        raise ValueError('Invalid media reference.')
    matches = [root.joinpath(*relative.parts) for root in config.rglob('media')
               if root.is_dir() and root.joinpath(*relative.parts).is_file()]
    if len(matches) != 1:
        raise ValueError('Unresolved media reference.')
    return matches[0]


def media_kind(content):
    if content.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if content.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if content.startswith(b'RIFF') and content[8:12] == b'WEBP':
        return 'image/webp'
    raise ValueError('Unknown image type.')


def day_counts(items, zone, boundary):
    result = Counter()
    for resource, occurrence in items:
        if not occurrence:
            continue
        if len(occurrence) == 10:
            # A date-only measurement has no clock time to shift across a care-day boundary.
            day = date.fromisoformat(occurrence)
        else:
            local = timestamp(occurrence).astimezone(zone)
            day = local.date() - timedelta(days=int(local.hour < boundary))
        result[(resource, day.isoformat())] += 1
    return result


def compare(source, database, gateway_db, zone):
    config, baby_path, gateway_path = source_paths(source, gateway_db)
    baby = gateway = native = None
    differences = Counter()
    totals = {}

    def mismatch(kind, expected, actual):
        if expected != actual:
            differences[kind] += 1

    try:
        baby = read_database(baby_path)
        gateway = read_database(gateway_path)
        native = read_database(database)
        files = [baby_path, gateway_path]
        fingerprints = {path: hashlib.sha256(path.read_bytes()).digest() for path in files + [database]}
        source_tables, native_tables = table_names(gateway), table_names(native)
        mismatch('tables', source_tables | LOCAL_TABLES, native_tables)
        for table in sorted(source_tables):
            if table not in native_tables:
                differences['gatewayTables'] += 1
                continue
            source_sql = gateway.execute('SELECT sql FROM sqlite_master WHERE type=? AND name=?', ('table', table)).fetchone()[0]
            native_sql = native.execute('SELECT sql FROM sqlite_master WHERE type=? AND name=?', ('table', table)).fetchone()[0]
            mismatch('gatewaySchema', source_sql, native_sql)
            mismatch('gatewayTables', rows(gateway, table, table == 'settings'), rows(native, table, table == 'settings'))
        if gateway.execute("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").fetchone():
            mismatch('gatewaySequences', list(gateway.execute('SELECT name,seq FROM sqlite_sequence ORDER BY name')),
                     list(native.execute('SELECT name,seq FROM sqlite_sequence ORDER BY name')))
        source_settings = {(row['scope'], row['key']): json.loads(row['value_json']) for row in gateway.execute('SELECT * FROM settings')}
        native_settings = {(row['scope'], row['key']): json.loads(row['value_json']) for row in native.execute('SELECT * FROM settings')}
        mismatch('storageMode', 'sqlite-v1', native_settings.get(('app', 'storageMode')))
        people = source_settings.get(('app', 'people'))
        if not isinstance(people, list) or not people or len(set(people)) != len(people):
            raise ValueError('Invalid configured identities.')
        configured = [row for row in baby.execute('SELECT id,username,is_active,is_staff,is_superuser FROM auth_user') if row['username'] in people]
        accounts = {row['id']: row['username'] for row in configured}
        mismatch('accounts', len(people), len(configured))
        if any(row['is_active'] != 1 or row['is_staff'] != 0 or row['is_superuser'] != 0 for row in configured):
            differences['accountPrivileges'] += 1
        mismatch('accounts', set(people), set(accounts.values()))
        local_accounts = list(native.execute('SELECT * FROM local_accounts'))
        mismatch('accounts', len(accounts), len(local_accounts))
        mismatch('accounts', accounts, {row['user_id']: row['username'] for row in local_accounts})
        for table in source_tables:
            columns = {row[1] for row in gateway.execute('PRAGMA table_info(' + quoted(table) + ')')}
            if not columns.intersection({'adult', 'babybuddy_user_id', 'user_id', 'recipient'}):
                continue
            for row in gateway.execute('SELECT * FROM ' + quoted(table)):
                if 'adult' in columns and row['adult'] not in accounts.values():
                    deleted_cry = (table == 'cries' and {'deleted_at', 'clip_state', 'clip'} <= columns
                                   and row['adult'] is None and row['deleted_at'] is not None
                                   and row['clip_state'] == 'deleted' and row['clip'] is None)
                    if not deleted_cry:
                        differences['actorLinks'] += 1
                for field in columns.intersection({'babybuddy_user_id', 'user_id', 'recipient'}):
                    if row[field] is not None and row[field] not in accounts:
                        differences['actorLinks'] += 1
        metadata = {}
        for row in gateway.execute('SELECT * FROM event_metadata'):
            key = (row['resource'], str(row['babybuddy_id']))
            if key in metadata:
                differences['metadataLinks'] += 1
            metadata[key] = (row['adult'], json.loads(row['metadata_json']))
        expected, images, floors, occurrences = {}, {}, {}, []
        children = {row[0] for row in baby.execute('SELECT id FROM core_child')}
        child_config = source_settings.get(('app', 'child'))
        child_row = baby.execute('SELECT id,slug FROM core_child WHERE id=?', (child_config.get('id'),)).fetchone() if isinstance(child_config, dict) else None
        if child_row is None or child_row['slug'] != child_config.get('slug'):
            differences['childLinks'] += 1
        for table, (resource, allowed) in TABLES.items():
            retired = [int(key) for kind, key in metadata if kind == resource and key.isdecimal()]
            floors[resource] = max([0] + retired)
            for original in baby.execute('SELECT * FROM ' + quoted(table)):
                body = dict(original)
                if set(body) - set(allowed.split()):
                    raise ValueError('Unsupported source fields.')
                record_id = body['id']
                if not isinstance(record_id, int) or not 0 < record_id <= 9007199254740991:
                    raise ValueError('Invalid record identity.')
                key = (resource, record_id)
                if key in expected:
                    differences['duplicateRecords'] += 1
                child = record_id if resource == 'children' else body.pop('child_id')
                if child not in children:
                    differences['childLinks'] += 1
                if resource != 'children':
                    body['child'] = child
                    meta = metadata.get((resource, str(record_id)))
                    if not meta or meta[0] not in accounts.values() or meta[1].get('childId', child) != child:
                        differences['metadataLinks'] += 1
                if resource == 'timers':
                    body['user'] = body.pop('user_id')
                    if body['user'] not in accounts or not meta or meta[0] != accounts.get(body['user']):
                        differences['timerLinks'] += 1
                for field in ('start', 'end', 'time'):
                    if body.get(field) is not None:
                        body[field] = timestamp(body[field]).isoformat().replace('+00:00', 'Z')
                for field in ('birth_date', 'date'):
                    if body.get(field) is not None:
                        if date.fromisoformat(body[field]).isoformat() != body[field]:
                            raise ValueError('Invalid source date.')
                for field in ('nap', 'wet', 'solid', 'active'):
                    if field in body:
                        if body[field] not in (0, 1):
                            raise ValueError('Invalid source flag.')
                        body[field] = bool(body[field])
                for field in ('amount', 'temperature', 'weight', 'height', 'head_circumference'):
                    if body.get(field) is not None and not (field == 'amount' and resource == 'changes'):
                        body[field] = float(body[field])
                body.pop('duration', None)
                field = 'picture' if resource == 'children' else 'image' if resource == 'notes' else ''
                if body.get(field):
                    reference = body[field]
                    path = media_file(config, reference)
                    content = path.read_bytes()
                    digest = hashlib.sha256(content).hexdigest()
                    images[key] = (media_kind(content), digest, len(content))
                    files.append(path)
                    fingerprints[path] = hashlib.sha256(content).digest()
                    body[field] = '/media/' + reference
                occurrence = '' if resource == 'children' else body.get('start') or body.get('time') or body.get('date')
                if not isinstance(occurrence, str):
                    raise ValueError('Missing occurrence.')
                expected[key] = (child, occurrence, encoded(body))
                occurrences.append((resource, occurrence))
                floors[resource] = max(floors[resource], record_id)
        actual, native_occurrences = {}, []
        for row in native.execute('SELECT * FROM local_records'):
            key = (row['resource'], row['id'])
            if key in actual:
                differences['duplicateRecords'] += 1
            body = json.loads(row['body'])
            if not isinstance(body, dict):
                raise ValueError('Invalid stored record.')
            mismatch('recordIdentity', row['id'], body.get('id'))
            actual[key] = (row['child'], row['occurred_at'], encoded(body))
            native_occurrences.append((row['resource'], row['occurred_at']))
        for key in set(expected) | set(actual):
            mismatch('records', expected.get(key), actual.get(key))
        actual_images = {}
        for row in native.execute('SELECT * FROM local_media'):
            content = row['bytes']
            key = (row['resource'], row['id'])
            if key in actual_images:
                differences['duplicateMedia'] += 1
            if not isinstance(content, bytes):
                differences['media'] += 1
                continue
            mismatch('mediaIntegrity', row['digest'], hashlib.sha256(content).hexdigest())
            if key not in actual:
                differences['mediaLinks'] += 1
            actual_images[key] = (row['mime'], row['digest'], len(content))
        for key in set(images) | set(actual_images):
            mismatch('media', images.get(key), actual_images.get(key))
        sequence_rows = list(native.execute('SELECT * FROM local_sequences'))
        sequences = {row['resource']: row['last_id'] for row in sequence_rows}
        mismatch('sequenceResources', len(sequences), len(sequence_rows))
        mismatch('sequenceResources', set(floors), set(sequences))
        for resource, floor in floors.items():
            if not isinstance(sequences.get(resource), int) or sequences[resource] < floor:
                differences['sequenceFloors'] += 1
        mismatch('pendingStops', 0, native.execute('SELECT count(*) FROM local_stops').fetchone()[0])
        def app_resource(kind):
            return 'app:' + kind if kind in {'bath', 'tummy', 'appointment', 'feeding-overlap'} else 'app:other'

        for row in gateway.execute('SELECT kind,occurred_at,details_json FROM app_events'):
            details = json.loads(row['details_json'])
            if not isinstance(details, dict) or details.get('childId') not in children:
                differences['childLinks'] += 1
            occurrences.append((app_resource(row['kind']), row['occurred_at']))
        for row in native.execute('SELECT kind,occurred_at FROM app_events'):
            native_occurrences.append((app_resource(row['kind']), row['occurred_at']))
        count_reports = {}
        for boundary, label in ((0, 'midnightCounts'), (7, 'sevenAmCounts')):
            before, after = day_counts(occurrences, zone, boundary), day_counts(native_occurrences, zone, boundary)
            for key in set(before) | set(after):
                mismatch(label, before[key], after[key])
            # Days receive ordinal numbers. No date or time leaves the verifier.
            days = sorted({day for _, day in before})
            count_reports[label] = {resource: [before[(resource, day)] for day in days]
                                   for resource in sorted({resource for resource, _ in before})}
        digest = hashlib.sha256()
        for path in files[:2] + sorted(set(files[2:])):
            content = path.read_bytes()
            digest.update(len(content).to_bytes(8, 'big'))
            digest.update(content)
        mismatch('importReceipt', digest.hexdigest(), native_settings.get(('app', 'importSourceDigest')))
        for path, fingerprint in fingerprints.items():
            mismatch('changedInputs', fingerprint, hashlib.sha256(path.read_bytes()).digest())
        cry_columns = {row[1] for row in gateway.execute('PRAGMA table_info(cries)')}
        deleted = 0
        if {'deleted_at', 'clip_state'} <= cry_columns:
            deleted = gateway.execute("SELECT count(*) FROM cries WHERE adult IS NULL AND deleted_at IS NOT NULL AND clip_state='deleted' AND clip IS NULL").fetchone()[0]
        totals = {'accounts': len(accounts), 'records': len(expected), 'media': len(images),
                  'gatewayTables': len(source_tables), 'activeTimers': sum(key[0] == 'timers' for key in expected),
                  'clips': gateway.execute('SELECT count(*) FROM cries WHERE clip IS NOT NULL').fetchone()[0],
                  'deletedCries': deleted, 'historicalMetadata': sum((kind, int(key)) not in expected for kind, key in metadata if key.isdecimal())}
        return {'status': 'FAIL' if differences else 'PASS', 'totals': totals,
                'dayCounts': count_reports, 'differences': dict(sorted(differences.items()))}
    finally:
        for db in (native, gateway, baby):
            if db is not None:
                db.close()


def run(source, database, gateway_db=None, zone='America/Mexico_City'):
    try:
        return compare(Path(source), Path(database), Path(gateway_db) if gateway_db else None, ZoneInfo(zone))
    except (RuntimeError, sqlite3.Error, ValueError, TypeError, KeyError, OSError, OverflowError):
        return {'status': 'FAIL', 'totals': {}, 'differences': {'invalidInputs': 1}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--database', type=Path, required=True)
    parser.add_argument('--gateway-db', type=Path)
    parser.add_argument('--zone', default='America/Mexico_City')
    parser.add_argument('--dry-run', action='store_true', help='Run the same read-only comparisons; no mode writes data.')
    args = parser.parse_args()
    result = run(args.source, args.database, args.gateway_db, args.zone)
    print(encoded(result))
    return 0 if result['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
