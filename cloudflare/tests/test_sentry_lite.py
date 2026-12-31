"""Error reporting: what is sent, what is not, and that it never breaks a request."""
import asyncio
import json

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

import sentry_lite
from chia_api import main

DSN = 'https://publickey@o1.ingest.us.sentry.io/42'


@pytest.fixture(autouse=True)
def fresh():
    sentry_lite._last_sent.clear()
    sentry_lite.start_request()


def raised(exc, cause=None):
    try:
        if cause:
            raise exc from cause
        raise exc
    except Exception as error:
        return error


def scope(**extra):
    return {'type': 'http', 'method': 'GET', 'path': '/api/v1/groups/join/SECRETCODE', **extra}


def test_event_has_chain_frames_and_no_raw_path():
    error = raised(RuntimeError('outer'), raised(KeyError('inner')))
    sentry_lite.capture_scope(scope(chia_user_id='u1'), error, status=500, handled=False)
    event, = sentry_lite.collected()
    assert [v['type'] for v in event['exception']['values']] == ['KeyError', 'RuntimeError']
    frame = event['exception']['values'][-1]['stacktrace']['frames'][-1]
    assert frame['function'] == 'raised' and 'raise exc' in frame['context_line'] and 'vars' not in frame
    assert event['user'] == {'id': 'u1'} and event['transaction'] == 'GET (unmatched)'
    assert 'SECRETCODE' not in json.dumps(event)


@pytest.mark.parametrize('secret', ['key=AIzaSECRET', 'Bearer abc.SECRET', 'someone.SECRET@example.com',
                                    'eyJhbGciOi.eyJzdWIiSECRET.sig',
                                    'chia_sk_ab-SECRET_yz'])
def test_secrets_are_scrubbed(secret):
    sentry_lite.capture(raised(RuntimeError('failed ' + secret)))
    values = [v['value'] for v in sentry_lite.collected()[0]['exception']['values']]
    assert 'SECRET' not in ' '.join(values)


@pytest.mark.parametrize('status,cause,expected', [
    (500, None, 'error'), (503, None, 'error'), (409, ValueError('D1 abort'), 'warning'),
    (422, KeyError('choices'), 'warning'), (409, None, None), (404, None, None),
    (401, ValueError('bad token'), None),
])
def test_http_errors_reported_only_when_they_signal_a_fault(status, cause, expected):
    sentry_lite.capture_http(scope(), raised(HTTPException(status, 'x'), cause))
    assert [e['level'] for e in sentry_lite.collected()] == ([expected] if expected else [])


def test_same_error_is_reported_once_a_minute():
    for _ in range(3):
        sentry_lite.capture(raised(RuntimeError('x')), method='GET', route='/a')
    sentry_lite.capture(raised(RuntimeError('x')), method='GET', route='/b')
    assert [e['transaction'] for e in sentry_lite.collected()] == ['GET /a', 'GET /b']


def test_one_exception_is_not_reported_twice():
    error = raised(RuntimeError('x'))
    sentry_lite.capture(error, route='/a')
    sentry_lite.capture(error, route='entry')
    assert len(sentry_lite.collected()) == 1


def test_capture_outside_a_request_or_with_broken_exception_is_silent():
    class Broken(Exception):
        def __str__(self):
            raise RuntimeError('no string')
    sentry_lite.capture(raised(Broken()))
    sentry_lite._events.set(None)
    sentry_lite.capture(raised(RuntimeError('x')))
    assert sentry_lite.collected() == []


def test_envelope_format():
    sentry_lite.capture(raised(RuntimeError('x')))
    url, auth, (body,) = sentry_lite.envelopes(DSN, sentry_lite.collected(), 'production', 'chia-api@abc')
    assert url == 'https://o1.ingest.us.sentry.io/api/42/envelope/' and 'sentry_key=publickey' in auth
    header, item, event = (json.loads(line) for line in body.strip().split('\n'))
    assert header['event_id'] == event['event_id'] and item == {'type': 'event'}
    assert event['environment'] == 'production' and event['release'] == 'chia-api@abc'


def test_send_without_dsn_or_outside_pyodide_never_raises():
    sentry_lite.capture(raised(RuntimeError('x')))
    sentry_lite.send({}, None)
    sentry_lite.send({'SENTRY_DSN': DSN}, None)


def test_middleware_reports_route_template_and_reraises():
    app = FastAPI()
    app.add_middleware(sentry_lite.SentryMiddleware)

    @app.get('/groups/{group_id}')
    async def boom(group_id: str):
        raise ZeroDivisionError('x')

    events = []
    original = sentry_lite.capture_scope
    try:
        sentry_lite.capture_scope = lambda *a, **k: (sentry_lite.start_request(), original(*a, **k),
                                                     events.extend(sentry_lite.collected()))
        response = TestClient(app, raise_server_exceptions=False).get('/groups/secret-id')
    finally:
        sentry_lite.capture_scope = original
    assert response.status_code == 500
    assert events[0]['transaction'] == 'GET /groups/{group_id}' and 'secret-id' not in json.dumps(events)


def test_app_keeps_http_error_contract():
    request = Request({**scope(), 'headers': [], 'query_string': b''})
    response = asyncio.run(main.http_error(request, HTTPException(403, 'Nope', headers={'x-test': '1'})))
    assert response.status_code == 403 and json.loads(response.body) == {'detail': 'Nope'}
    assert response.headers['x-test'] == '1'
    assert main.HTTPException in main.app.exception_handlers
