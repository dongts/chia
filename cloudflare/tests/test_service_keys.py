"""Service keys authenticate as their bot user, against SQLite through the real auth dependency."""
import uuid
from types import SimpleNamespace

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient

from test_finance_routes import ROOT, SQLiteBinding

from chia_api.auth import router, tokens
from chia_api.common import auth_context

SECRET = 'staging-only-test-secret'


@pytest.fixture
def key_api():
    from chia_api import service_keys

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
