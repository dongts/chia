"""Service keys authenticate as their bot user, against SQLite through the real auth dependency."""
import asyncio
from datetime import datetime, timedelta, timezone
import uuid
from types import SimpleNamespace

import pytest
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from test_finance_routes import ROOT, SQLiteBinding

from chia_api.auth import router, tokens
from chia_api.common import Context, admin_context, auth_context
from chia_api.db import Store

SECRET = 'staging-only-test-secret'
G = '/api/v1/groups/{group_id}'
GROUP_LOCKED = {'detail': 'This key is limited to one group'}
NOT_OWN_RECORD = {'detail': 'This key can change only what it created'}


@pytest.fixture
def key_api(monkeypatch):
    from chia_api import service_keys

    monkeypatch.setattr(service_keys, 'ALLOWED', service_keys.ALLOWED | {('GET', '/probe')})
    binding = SQLiteBinding()
    connection = binding.connection
    connection.executescript((ROOT / 'cloudflare/migrations/0003_service_keys.sql').read_text())
    ids = {name: str(uuid.uuid4()) for name in ('group', 'bot', 'person', 'key')}
    connection.execute('INSERT INTO groups(id,name,invite_code) VALUES (?,?,?)', (ids['group'], 'Company', 'key-test'))
    for name in ('bot', 'person'):
        connection.execute('INSERT INTO users(id,display_name) VALUES (?,?)', (ids[name], name))
    key, key_hash, key_prefix = service_keys.new_key()
    connection.execute(
        'INSERT INTO service_keys(id,name,key_hash,key_prefix,user_id,group_id,created_at) VALUES (?,?,?,?,?,?,?)',
        (ids['key'], 'Agent Fleet', key_hash, key_prefix, ids['bot'], ids['group'], '2026-12-31T00:00:00+00:00'))
    connection.commit()

    env = {'DB': binding, 'CHIA_JWT_SECRET': SECRET}
    app = FastAPI()
    app.state.env = env
    app.include_router(router)

    @app.get('/probe')
    async def probe(request: Request, ctx=Depends(auth_context)):
        return {'service_key': ctx.service_key, 'user_id': request.scope.get('chia_user_id')}

    with TestClient(app) as client:
        yield SimpleNamespace(client=client, connection=connection, ids=ids, key=key, env=env)


def bearer(token):
    return {'Authorization': f'Bearer {token}'.encode()}


def last_used(api):
    return api.connection.execute('SELECT last_used_at FROM service_keys').fetchone()[0]


def test_new_key_returns_prefixed_key_with_its_hash_and_display_prefix():
    from chia_api import service_keys

    key, key_hash, key_prefix = service_keys.new_key()
    assert key.startswith('chia_sk_')
    assert len(key) == len('chia_sk_') + 43  # 32 random bytes, base64url without padding
    assert key_hash == service_keys.hash_key(key)
    assert len(key_hash) == 64 and key not in key_hash
    assert key_prefix == key[:12]
    assert service_keys.new_key()[0] != key


def test_valid_key_authenticates_as_its_user(key_api):
    response = key_api.client.get('/api/v1/users/me', headers=bearer(key_api.key))
    assert response.status_code == 200, response.text
    assert response.json()['id'] == key_api.ids['bot']
    probed = key_api.client.get('/probe', headers=bearer(key_api.key)).json()
    assert probed == {'service_key': {'id': key_api.ids['key'], 'group_id': key_api.ids['group']},
                      'user_id': key_api.ids['bot']}


def test_revoked_key_is_401(key_api):
    key_api.connection.execute("UPDATE service_keys SET revoked_at='2026-12-31T01:00:00+00:00'")
    key_api.connection.commit()
    response = key_api.client.get('/api/v1/users/me', headers=bearer(key_api.key))
    assert response.status_code == 401
    assert response.json() == {'detail': 'Invalid token'}
    assert last_used(key_api) is None


def test_unknown_key_is_401(key_api):
    from chia_api import service_keys

    response = key_api.client.get('/api/v1/users/me', headers=bearer(service_keys.new_key()[0]))
    assert response.status_code == 401
    assert response.json() == {'detail': 'Invalid token'}


@pytest.mark.parametrize('token', ['chia_sk_', 'chia_sk_' + 'x' * 5000, 'chia_sk_ü'],
                         ids=['empty', 'oversized', 'non-ascii'])
def test_malformed_keys_are_401(key_api, token):
    response = key_api.client.get('/api/v1/users/me', headers=bearer(token))
    assert response.status_code == 401


def test_key_of_a_missing_user_is_401(key_api):
    key_api.connection.execute('PRAGMA foreign_keys=OFF')  # the schema forbids this state
    key_api.connection.execute('DELETE FROM users WHERE id=?', (key_api.ids['bot'],))
    key_api.connection.commit()
    response = key_api.client.get('/api/v1/users/me', headers=bearer(key_api.key))
    assert response.status_code == 401


def test_jwt_still_works(key_api):
    access = tokens(SimpleNamespace(**key_api.env), key_api.ids['person'])['access_token']
    response = key_api.client.get('/api/v1/users/me', headers=bearer(access))
    assert response.status_code == 200, response.text
    assert response.json()['id'] == key_api.ids['person']
    probed = key_api.client.get('/probe', headers=bearer(access)).json()
    assert probed == {'service_key': None, 'user_id': key_api.ids['person']}
    assert last_used(key_api) is None


def test_last_used_written_at_most_hourly(key_api):
    def call():
        assert key_api.client.get('/api/v1/users/me', headers=bearer(key_api.key)).status_code == 200
        return last_used(key_api)

    first = call()
    assert first is not None
    assert call() == first

    key_api.connection.execute("UPDATE service_keys SET last_used_at='2026-01-01T00:00:00+00:00'")
    key_api.connection.commit()
    assert call() > first


@pytest.mark.parametrize('minutes, written', [(59, False), (61, True)])
def test_last_used_interval_is_one_hour(key_api, minutes, written):
    previous = (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat()
    key_api.connection.execute('UPDATE service_keys SET last_used_at=?', (previous,))
    key_api.connection.commit()
    assert key_api.client.get('/api/v1/users/me', headers=bearer(key_api.key)).status_code == 200
    assert (last_used(key_api) != previous) is written


def test_failed_last_used_write_is_reported_but_does_not_fail_the_request(key_api, monkeypatch):
    import sentry_lite
    from chia_api import service_keys

    key_api.connection.execute(
        "CREATE TRIGGER refuse_use BEFORE UPDATE ON service_keys BEGIN SELECT RAISE(ABORT, 'write refused'); END")
    response = key_api.client.get('/api/v1/users/me', headers=bearer(key_api.key))
    assert response.status_code == 200, response.text

    monkeypatch.setattr(sentry_lite, '_last_sent', {})
    sentry_lite.start_request()
    row = asyncio.run(service_keys.resolve(Store(key_api.env['DB']), key_api.key))
    assert row['id'] == key_api.ids['key'] and row['last_used_at'] is None
    event, = sentry_lite.collected()
    assert (event['level'], event['transaction']) == ('warning', 'service_keys.last_used')
    assert key_api.key not in str(event)


@pytest.fixture
def lock_api(key_api):
    """The whole production app. The bot also belongs to a second group, so only the key keeps it out."""
    from chia_api.main import app

    ids, connection = key_api.ids, key_api.connection
    ids.update({name: str(uuid.uuid4()) for name in
                ('other_group', 'category', 'bot_member', 'person_member', 'other_bot', 'other_person')})
    connection.execute('INSERT INTO groups(id,name,invite_code) VALUES (?,?,?)',
                       (ids['other_group'], 'Private', 'other-test'))
    connection.execute('INSERT INTO categories(id,name) VALUES (?,?)', (ids['category'], 'Food'))
    for member, group, user, role in (
            ('bot_member', 'group', 'bot', 'member'), ('person_member', 'group', 'person', 'owner'),
            ('other_bot', 'other_group', 'bot', 'member'), ('other_person', 'other_group', 'person', 'owner')):
        connection.execute('INSERT INTO group_members(id,group_id,user_id,display_name,role) VALUES (?,?,?,?,?)',
                           (ids[member], ids[group], ids[user], user, role))
    connection.commit()
    env = key_api.env | {'CHIA_SUPERADMIN_EMAILS': '[]'}
    access = tokens(SimpleNamespace(**env), ids['person'])['access_token']
    previous_env = getattr(app.state, 'env', None)
    app.state.env = env
    try:
        with TestClient(app) as client:
            yield SimpleNamespace(client=client, connection=connection, ids=ids, env=env, app=app,
                                  key=bearer(key_api.key), person=bearer(access),
                                  base=f"/api/v1/groups/{ids['group']}", other=f"/api/v1/groups/{ids['other_group']}")
    finally:
        app.state.env = previous_env


def created(api, headers, path, body):
    response = api.client.post(path, headers=headers, json=body)
    assert response.status_code == 200, response.text
    return response.json()


def expense_body(api, *members):
    return {'description': 'Lunch', 'amount': '80', 'date': '2026-12-31', 'paid_by': api.ids[members[0]],
            'category_id': api.ids['category'], 'split_type': 'equal',
            'splits': [{'group_member_id': api.ids[member], 'value': '1'} for member in members]}


def registered_operations(app):
    return {(method.upper(), path) for path, operations in app.openapi()['paths'].items() for method in operations}


def test_allowlist_matches_registered_routes():
    from chia_api import service_keys
    from chia_api.main import app

    assert service_keys.ALLOWED <= registered_operations(app)


def test_every_other_authenticated_route_is_refused(lock_api):
    """Closed by default: a route added later is refused here until someone allows it or makes it public."""
    from chia_api import service_keys

    public = {('GET', '/health'), ('GET', '/api/v1/groups/preview/{invite_code}'), ('GET', '/api/v1/auth/config'),
              *(('POST', '/api/v1/auth/' + name) for name in ('register', 'login', 'guest', 'google', 'refresh'))}
    refused = registered_operations(lock_api.app) - service_keys.ALLOWED - public
    assert ('POST', G + '/distributions') in refused
    for method, template in sorted(refused):
        path = template.replace('{group_id}', lock_api.ids['group'])
        while '{' in path:
            path = path[:path.index('{')] + str(uuid.uuid4()) + path[path.index('}') + 1:]
        response = lock_api.client.request(method, path, headers=lock_api.key)
        assert (response.status_code, response.json()) == (403, GROUP_LOCKED), (method, template)


def test_unknown_route_in_scope_is_refused():
    from chia_api import service_keys

    request = Request({'type': 'http', 'method': 'GET', 'path': '/api/v1/users/me', 'headers': []})
    with pytest.raises(HTTPException) as refused:
        service_keys.check_route(request, {'group_id': 'any'})
    assert refused.value.status_code == 403


@pytest.mark.parametrize('path', ['', '/members', '/expenses', '/balances'])
def test_key_allowed_in_own_group(lock_api, path):
    response = lock_api.client.get(lock_api.base + path, headers=lock_api.key)
    assert response.status_code == 200, response.text


def test_group_id_is_compared_without_case(lock_api):
    path = f"/api/v1/groups/{lock_api.ids['group'].upper()}/expenses"
    assert lock_api.client.get(path, headers=lock_api.key).status_code == 200


@pytest.mark.parametrize('method, path', [
    ('GET', '{other}/expenses'),
    ('POST', '/api/v1/groups'),
    ('POST', '/api/v1/groups/join/other-test'),
    ('PATCH', '/api/v1/users/me'),
    ('GET', '/api/v1/admin/stats'),
    ('POST', '{own}/expenses/parse'),
    ('POST', '{own}/distributions'),
    ('PATCH', '{own}'),
    ('POST', '{own}/members'),
])
def test_key_refused_elsewhere(lock_api, method, path):
    url = path.format(own=lock_api.base, other=lock_api.other)
    response = lock_api.client.request(method, url, headers=lock_api.key)
    assert response.status_code == 403
    assert response.json() == GROUP_LOCKED


def test_admin_context_refuses_a_service_key_even_for_a_superadmin_user():
    env = {'CHIA_SUPERADMIN_EMAILS': '["bot@example.test"]'}
    ctx = Context(None, env, {'id': 'bot', 'email': 'bot@example.test'})
    assert asyncio.run(admin_context(ctx)) is ctx
    ctx.service_key = {'id': 'key', 'group_id': 'group'}
    with pytest.raises(HTTPException) as refused:
        asyncio.run(admin_context(ctx))
    assert refused.value.status_code == 403


def test_key_cannot_reach_other_groups_record_through_own_group_path(lock_api):
    expense = created(lock_api, lock_api.person, lock_api.other + '/expenses',
                      expense_body(lock_api, 'other_person', 'other_bot'))
    path = f"{lock_api.base}/expenses/{expense['id']}"
    assert lock_api.client.get(path, headers=lock_api.key).status_code == 404
    assert lock_api.client.patch(path, headers=lock_api.key, json={'description': 'x'}).status_code == 404
    assert lock_api.client.delete(path, headers=lock_api.key).status_code == 404


def test_key_with_deleted_group_or_inactive_member(lock_api):
    def status_after(sql, identifier):
        lock_api.connection.execute(sql, (lock_api.ids[identifier],))
        lock_api.connection.commit()
        return lock_api.client.get(lock_api.base + '/expenses', headers=lock_api.key).status_code

    assert status_after('UPDATE groups SET is_deleted=1 WHERE id=?', 'group') == 404
    assert status_after('UPDATE groups SET is_deleted=0 WHERE id=?', 'group') == 200
    assert status_after('UPDATE group_members SET is_active=0 WHERE id=?', 'bot_member') == 403


def test_bot_logs_expense_for_another_member(lock_api):
    expense = created(lock_api, lock_api.key, lock_api.base + '/expenses',
                      expense_body(lock_api, 'person_member', 'bot_member'))
    assert expense['paid_by'] == lock_api.ids['person_member']
    assert expense['created_by'] == lock_api.ids['bot_member']


def test_bot_edits_own_but_not_others(lock_api, monkeypatch):
    from chia_api import service_keys

    api = lock_api
    bodies = {
        'expenses': (expense_body(api, 'person_member', 'bot_member'), {'description': 'Changed'}),
        'funds': ({'name': 'Kitty'}, {'name': 'Changed'}),
        'settlements': ({'from_member': api.ids['person_member'], 'to_member': api.ids['bot_member'], 'amount': '5'},
                        {'amount': '6'}),
    }

    def patch(headers, kind):
        body, change = bodies[kind]
        record = created(api, headers, f'{api.base}/{kind}', body)
        return api.client.patch(f"{api.base}/{kind}/{record['id']}", headers=api.key, json=change)

    # Editing a settlement is not on the allowlist, so the route lock answers first.
    response = patch(api.key, 'settlements')
    assert (response.status_code, response.json()) == (403, GROUP_LOCKED)

    # Allow it here to prove the handler's own check holds without the route lock.
    monkeypatch.setattr(service_keys, 'ALLOWED',
                        service_keys.ALLOWED | {('PATCH', G + '/settlements/{settlement_id}')})
    for kind in bodies:
        response = patch(api.key, kind)
        assert response.status_code == 200, (kind, response.text)
        response = patch(api.person, kind)
        assert (response.status_code, response.json()) == (403, NOT_OWN_RECORD), kind


def test_member_jwt_can_still_edit_others_expense(lock_api):
    expense = created(lock_api, lock_api.key, lock_api.base + '/expenses',
                      expense_body(lock_api, 'bot_member', 'person_member'))
    response = lock_api.client.patch(f"{lock_api.base}/expenses/{expense['id']}", headers=lock_api.person,
                                     json={'description': 'Changed'})
    assert response.status_code == 200, response.text
    assert response.json()['description'] == 'Changed'


def person_records(api):
    """Paths of an expense, a fund and a fund transaction, all created by the other member."""
    expense = created(api, api.person, api.base + '/expenses', expense_body(api, 'person_member', 'bot_member'))
    fund = created(api, api.person, api.base + '/funds', {'name': 'Kitty'})
    fund_path = f"{api.base}/funds/{fund['id']}"
    transaction = created(api, api.person, fund_path + '/transactions',
                          {'type': 'contribute', 'member_id': api.ids['person_member'], 'amount': '10'})
    return [f"{api.base}/expenses/{expense['id']}", f"{fund_path}/transactions/{transaction['id']}", fund_path]


def set_bot_role(api, role):
    api.connection.execute('UPDATE group_members SET role=? WHERE id=?', (role, api.ids['bot_member']))
    api.connection.commit()


def test_bot_deletes_its_own_records(lock_api):
    api = lock_api
    expense = created(api, api.key, api.base + '/expenses', expense_body(api, 'person_member', 'bot_member'))
    fund_path = f"{api.base}/funds/{created(api, api.key, api.base + '/funds', {'name': 'Kitty'})['id']}"
    transaction = created(api, api.key, fund_path + '/transactions',
                          {'type': 'contribute', 'member_id': api.ids['person_member'], 'amount': '10'})
    for path in (f"{api.base}/expenses/{expense['id']}", f"{fund_path}/transactions/{transaction['id']}"):
        assert api.client.delete(path, headers=api.key).status_code == 200, path

    # Closing a fund still needs the admin role, even for the bot's own fund.
    response = api.client.delete(fund_path, headers=api.key)
    assert (response.status_code, response.json()) == (403, {'detail': 'Requires role: admin, owner'})
    set_bot_role(api, 'admin')
    assert api.client.delete(fund_path, headers=api.key).status_code == 200


@pytest.mark.parametrize('role', ['member', 'admin'])
def test_bot_cannot_delete_others_records_whatever_its_role(lock_api, role):
    set_bot_role(lock_api, role)
    for path in person_records(lock_api):
        response = lock_api.client.delete(path, headers=lock_api.key)
        assert (response.status_code, response.json()) == (403, NOT_OWN_RECORD), path
        assert lock_api.client.delete(path, headers=lock_api.person).status_code == 200, path


def test_admin_jwt_can_still_delete_others_records(lock_api):
    set_bot_role(lock_api, 'admin')
    access = tokens(SimpleNamespace(**lock_api.env), lock_api.ids['bot'])['access_token']
    for path in person_records(lock_api):
        response = lock_api.client.delete(path, headers=bearer(access))
        assert response.status_code == 200, (path, response.text)


def test_member_jwt_deleting_a_missing_fund_is_still_refused_by_role(lock_api):
    access = tokens(SimpleNamespace(**lock_api.env), lock_api.ids['bot'])['access_token']
    response = lock_api.client.delete(f'{lock_api.base}/funds/{uuid.uuid4()}', headers=bearer(access))
    assert (response.status_code, response.json()) == (403, {'detail': 'Requires role: admin, owner'})


def test_group_list_shows_a_key_only_its_own_group(lock_api):
    def listed(headers):
        response = lock_api.client.get('/api/v1/groups', headers=headers)
        assert response.status_code == 200, response.text
        return sorted(group['id'] for group in response.json())

    access = tokens(SimpleNamespace(**lock_api.env), lock_api.ids['bot'])['access_token']
    assert listed(lock_api.key) == [lock_api.ids['group']]
    assert listed(bearer(access)) == sorted([lock_api.ids['group'], lock_api.ids['other_group']])


def test_group_hides_the_invite_code_from_a_key_only(lock_api):
    """With the code, a key holder could join as a guest and outlive both the lock and a revocation."""
    assert lock_api.client.get(lock_api.base, headers=lock_api.key).json()['invite_code'] == ''
    access = tokens(SimpleNamespace(**lock_api.env), lock_api.ids['bot'])['access_token']
    assert lock_api.client.get(lock_api.base, headers=bearer(access)).json()['invite_code'] == 'key-test'


def test_no_readable_route_returns_the_invite_code_to_a_key(lock_api):
    from chia_api import service_keys

    expense_path, _, fund_path = person_records(lock_api)
    created(lock_api, lock_api.person, lock_api.base + '/settlements',
            {'from_member': lock_api.ids['bot_member'], 'to_member': lock_api.ids['person_member'], 'amount': '5'})
    values = {'group_id': lock_api.ids['group'], 'expense_id': expense_path.rsplit('/', 1)[1],
              'fund_id': fund_path.rsplit('/', 1)[1], 'member_id': lock_api.ids['person_member']}
    code, = lock_api.connection.execute('SELECT invite_code FROM groups WHERE id=?', (values['group_id'],)).fetchone()
    templates = sorted(path for method, path in service_keys.ALLOWED if method == 'GET' and path != '/probe')
    leaks = []
    for template in templates:
        response = lock_api.client.get(template.format(**values), headers=lock_api.key)
        assert response.status_code == 200, (template, response.text)
        assert response.json(), template  # An empty answer would prove nothing.
        if code in response.text:
            leaks.append(template)
    assert leaks == []


@pytest.mark.parametrize('role', ['member', 'admin', 'owner'])
def test_member_list_never_shows_a_key_who_claimed_a_member(lock_api, role):
    """An admin sees each member's email, sign-in providers and device; a shared key never does."""
    api = lock_api
    set_bot_role(api, role)
    api.connection.execute("UPDATE users SET email='person@example.test', device_id='device-of-person' WHERE id=?",
                           (api.ids['person'],))
    api.connection.commit()
    response = api.client.get(api.base + '/members', headers=api.key)
    assert response.status_code == 200, response.text
    listed = {member['id']: member for member in response.json()}
    assert set(listed) == {api.ids['bot_member'], api.ids['person_member']}
    assert [member['claimed_user'] for member in listed.values()] == [None, None]
    assert listed[api.ids['person_member']]['user_id'] == api.ids['person']
    assert 'person@example.test' not in response.text and 'device-o' not in response.text

    owner = api.client.get(api.base + '/members', headers=api.person)
    claimed = {member['id']: member['claimed_user'] for member in owner.json()}
    assert claimed[api.ids['person_member']]['email'] == 'person@example.test'
    assert claimed[api.ids['person_member']]['device_id_short'] == 'device-o…'


ADMIN_KEYS = '/api/v1/admin/service-keys'


@pytest.fixture
def admin_api(lock_api):
    """`person` is a superadmin, and `empty` is a group that has never had a key."""
    api = lock_api
    api.connection.execute("UPDATE users SET email='boss@example.test' WHERE id=?", (api.ids['person'],))
    api.env['CHIA_SUPERADMIN_EMAILS'] = '["boss@example.test"]'
    api.ids['empty'] = str(uuid.uuid4())
    api.connection.execute('INSERT INTO groups(id,name,invite_code) VALUES (?,?,?)',
                           (api.ids['empty'], 'Office', 'empty-test'))
    api.connection.commit()
    return api


def create_key(api, group='empty', name='Agent Fleet'):
    response = api.client.post(ADMIN_KEYS, headers=api.person, json={'name': name, 'group_id': api.ids[group]})
    assert response.status_code == 201, response.text
    return response.json()


def rows(api, sql, *params):
    return [tuple(row) for row in api.connection.execute(sql, params).fetchall()]


def members_of(api, group_id):
    return rows(api, 'SELECT id,user_id,display_name,role,is_active FROM group_members WHERE group_id=?', group_id)


def test_admin_creates_key_with_bot_member(admin_api):
    api = admin_api
    made = create_key(api)
    assert set(made) == {'id', 'name', 'key', 'key_prefix', 'group_id', 'user_id', 'member_id'}
    assert (made['name'], made['group_id']) == ('Agent Fleet', api.ids['empty'])
    assert made['key'].startswith('chia_sk_') and made['key_prefix'] == made['key'][:12]
    assert rows(api, 'SELECT email,password_hash,device_id,is_verified,display_name FROM users WHERE id=?',
                made['user_id']) == [(None, None, None, 0, 'Agent Fleet')]
    assert members_of(api, api.ids['empty']) == [(made['member_id'], made['user_id'], 'Agent Fleet', 'member', 1)]
    assert rows(api, 'SELECT member_id,action,performed_by FROM group_member_logs WHERE group_id=?',
                api.ids['empty']) == [(made['member_id'], 'joined', None)]
    stored = rows(api, 'SELECT * FROM service_keys') + rows(api, 'SELECT * FROM group_member_logs')
    assert made['key'] not in str(stored)
    me = api.client.get('/api/v1/users/me', headers=bearer(made['key']))
    assert me.status_code == 200, me.text
    assert me.json()['id'] == made['user_id']


def test_second_key_reuses_bot_member(admin_api):
    api = admin_api
    first = create_key(api)
    base = f"/api/v1/groups/{api.ids['empty']}"
    body = {'description': 'Lunch', 'amount': '80', 'date': '2026-12-31', 'paid_by': first['member_id'],
            'category_id': api.ids['category'], 'split_type': 'equal',
            'splits': [{'group_member_id': first['member_id'], 'value': '1'}]}
    expense = created(api, bearer(first['key']), base + '/expenses', body)
    assert api.client.delete(f"{ADMIN_KEYS}/{first['id']}", headers=api.person).status_code == 200

    second = create_key(api, name='Replacement')  # A revoked key still names the bot.
    assert (second['user_id'], second['member_id']) == (first['user_id'], first['member_id'])
    assert second['key'] != first['key']
    assert len(members_of(api, api.ids['empty'])) == 1
    response = api.client.delete(f"{base}/expenses/{expense['id']}", headers=bearer(second['key']))
    assert response.status_code == 200, response.text


def test_new_key_reactivates_an_inactive_bot_member(admin_api):
    api = admin_api
    first = create_key(api)
    api.connection.execute('UPDATE group_members SET is_active=0 WHERE id=?', (first['member_id'],))
    api.connection.commit()
    second = create_key(api)
    assert second['member_id'] == first['member_id']
    assert members_of(api, api.ids['empty']) == [(first['member_id'], first['user_id'], 'Agent Fleet', 'member', 1)]
    assert rows(api, 'SELECT action FROM group_member_logs WHERE member_id=? ORDER BY rowid',
                first['member_id']) == [('joined',), ('reactivated',)]


def test_new_key_recreates_a_removed_bot_member_for_the_same_user(admin_api):
    api = admin_api
    first = create_key(api)
    path = f"/api/v1/admin/groups/{api.ids['empty']}/members/{first['member_id']}"
    assert api.client.delete(path, headers=api.person).status_code == 200
    second = create_key(api)
    assert second['user_id'] == first['user_id'] and second['member_id'] != first['member_id']
    assert members_of(api, api.ids['empty']) == [(second['member_id'], first['user_id'], 'Agent Fleet', 'member', 1)]


def test_list_hides_hash_and_key(admin_api):
    api = admin_api
    made = create_key(api)
    response = api.client.get(ADMIN_KEYS, headers=api.person)
    assert response.status_code == 200, response.text
    listed = {row['id']: row for row in response.json()}
    assert set(listed) == {made['id'], api.ids['key']}
    assert set(listed[made['id']]) == {'id', 'name', 'key_prefix', 'group_id', 'user_id', 'created_at',
                                      'last_used_at', 'revoked_at'}
    assert listed[made['id']]['key_prefix'] == made['key_prefix']
    key_hash, = rows(api, 'SELECT key_hash FROM service_keys WHERE id=?', made['id'])[0]
    assert key_hash not in response.text and made['key'] not in response.text


def test_revoke_then_401(admin_api):
    api = admin_api
    made = create_key(api)
    path = f"{ADMIN_KEYS}/{made['id']}"
    response = api.client.delete(path, headers=api.person)
    assert (response.status_code, response.json()) == (200, {'ok': True})
    assert api.client.get('/api/v1/users/me', headers=bearer(made['key'])).status_code == 401
    revoked_at = rows(api, 'SELECT revoked_at FROM service_keys WHERE id=?', made['id'])
    assert revoked_at[0][0] is not None
    assert api.client.delete(path, headers=api.person).json() == {'ok': True}
    assert rows(api, 'SELECT revoked_at FROM service_keys WHERE id=?', made['id']) == revoked_at
    assert api.client.delete(f'{ADMIN_KEYS}/{uuid.uuid4()}', headers=api.person).status_code == 404


@pytest.mark.parametrize('caller', ['member', 'service_key'])
def test_non_admin_and_service_key_cannot_manage_keys(admin_api, caller):
    api = admin_api
    # The bot's email is on the superadmin list, so only the key itself can be what refuses it.
    api.connection.execute("UPDATE users SET email='bot@example.test' WHERE id=?", (api.ids['bot'],))
    api.connection.commit()
    api.env['CHIA_SUPERADMIN_EMAILS'] = '["bot@example.test"]'
    headers = api.person if caller == 'member' else api.key
    before = rows(api, 'SELECT * FROM service_keys')
    for method, path, body in (('POST', ADMIN_KEYS, {'name': 'x', 'group_id': api.ids['empty']}),
                               ('GET', ADMIN_KEYS, None),
                               ('DELETE', f"{ADMIN_KEYS}/{api.ids['key']}", None)):
        response = api.client.request(method, path, headers=headers, json=body)
        assert response.status_code == 403, (method, response.text)
    after = rows(api, 'SELECT * FROM service_keys')
    assert [row[:6] for row in after] == [row[:6] for row in before]
    assert rows(api, 'SELECT revoked_at FROM service_keys') == [(None,)]


@pytest.mark.parametrize('deleted', [False, True], ids=['unknown', 'deleted'])
def test_create_for_unknown_group_404(admin_api, deleted):
    api = admin_api
    group_id = api.ids['empty'] if deleted else str(uuid.uuid4())
    api.connection.execute('UPDATE groups SET is_deleted=1 WHERE id=?', (api.ids['empty'],))
    api.connection.commit()
    users = rows(api, 'SELECT COUNT(*) FROM users')
    response = api.client.post(ADMIN_KEYS, headers=api.person, json={'name': 'x', 'group_id': group_id})
    assert (response.status_code, response.json()) == (404, {'detail': 'Group not found'})
    assert rows(api, 'SELECT COUNT(*) FROM users') == users


@pytest.mark.parametrize('name, status', [('', 422), (' \t\n', 422), ('x' * 61, 422), ('x' * 60, 201), ('x', 201)],
                         ids=['empty', 'blank', 'too-long', 'longest', 'shortest'])
def test_key_name_length(admin_api, name, status):
    api = admin_api
    response = api.client.post(ADMIN_KEYS, headers=api.person, json={'name': name, 'group_id': api.ids['empty']})
    assert response.status_code == status, response.text


def test_key_name_is_stored_without_surrounding_spaces(admin_api):
    api = admin_api
    made = create_key(api, name=f"  {'x' * 60} ")  # The length limit applies to the stripped name.
    assert made['name'] == 'x' * 60
    assert rows(api, 'SELECT name FROM service_keys WHERE id=?', made['id']) == [('x' * 60,)]
    assert members_of(api, api.ids['empty'])[0][2] == 'x' * 60


def live_and_revoked_keys(api):
    """Two keys of one bot: the first revoked, the second live."""
    revoked, live = create_key(api), create_key(api)
    assert api.client.delete(f"{ADMIN_KEYS}/{revoked['id']}", headers=api.person).status_code == 200
    return revoked, live


def keys_of_user(api, user_id):
    return rows(api, 'SELECT id FROM service_keys WHERE user_id=?', user_id)


def assert_keys_are_dead(api, *keys):
    for made in keys:
        response = api.client.get('/api/v1/users/me', headers=bearer(made['key']))
        assert (response.status_code, response.json()) == (401, {'detail': 'Invalid token'})


@pytest.mark.parametrize('target', ['group', 'user'])
def test_admin_hard_delete_takes_the_keys_with_it(admin_api, target):
    api = admin_api
    revoked, live = live_and_revoked_keys(api)
    path = {'group': f"/api/v1/admin/groups/{api.ids['empty']}",
            'user': f"/api/v1/admin/users/{live['user_id']}"}[target]
    response = api.client.delete(path, headers=api.person)
    assert response.status_code == 200, response.text
    assert keys_of_user(api, live['user_id']) == []
    assert_keys_are_dead(api, revoked, live)


def test_admin_can_merge_the_bot_user_into_another(admin_api):
    api = admin_api
    revoked, live = live_and_revoked_keys(api)
    response = api.client.post(f"/api/v1/admin/users/{live['user_id']}/merge-into/{api.ids['person']}",
                               headers=api.person)
    assert response.status_code == 200, response.text
    assert rows(api, 'SELECT id FROM users WHERE id=?', live['user_id']) == []
    assert keys_of_user(api, live['user_id']) == []
    assert_keys_are_dead(api, revoked, live)
