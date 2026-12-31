"""Minimal Sentry error reporting for the Python Worker (standard library only).

sentry-sdk needs threads and sockets, which Pyodide does not have, so events are
collected per request and sent as one JS fetch handed to ctx.waitUntil.

Privacy: only the route template, method, status, user ID and stack trace leave
the Worker. Never add request bodies, headers, query strings or local variables.
"""
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import linecache
import re
import time
from urllib.parse import urlsplit
import uuid

from chia_api.common import env_value

MAX_EVENTS_PER_REQUEST = 3
MAX_FRAMES = 50
REPEAT_SECONDS = 60
_events = ContextVar('sentry_events', default=None)
_last_sent = {}

_SECRETS = re.compile(r'(?i)\b(key|token|access_token|refresh_token|credential|password|secret)=[^&\s\'"]+')
_BEARER = re.compile(r'(?i)bearer\s+[\w.~+/=-]+')
_JWT = re.compile(r'eyJ[\w-]+\.[\w-]+\.[\w-]*')
_SERVICE_KEY = re.compile(r'chia_sk_[\w-]+')
_EMAIL = re.compile(r'[\w.+-]+@[\w-]+\.[\w.-]+')


def scrub(text):
    text = _SECRETS.sub(r'\1=[Filtered]', str(text))
    text = _BEARER.sub('Bearer [Filtered]', text)
    text = _JWT.sub('[Filtered]', text)
    text = _SERVICE_KEY.sub('[Filtered]', text)
    return _EMAIL.sub('[email]', text)[:1000]


def start_request():
    _events.set([])


def collected():
    return _events.get() or []


def _relative(path):
    """Path from the module root (src/ or site-packages)."""
    for marker in ('/python_modules/', '/site-packages/', '/session/metadata/', '/src/'):
        if marker in path:
            return path.rsplit(marker, 1)[1]
    return path


def _frames(tb):
    frames = []
    while tb is not None:
        code = tb.tb_frame.f_code
        path = code.co_filename
        name = _relative(path)
        vendored = '/python_modules/' in path or '/site-packages/' in path or '/lib/python' in path
        frame = {'filename': name, 'abs_path': path, 'function': code.co_name, 'lineno': tb.tb_lineno,
                 'module': tb.tb_frame.f_globals.get('__name__'), 'in_app': not vendored}
        line = linecache.getline(path, tb.tb_lineno).rstrip('\n')
        if line:
            frame['context_line'] = line
            frame['pre_context'] = [linecache.getline(path, n).rstrip('\n')
                                    for n in range(max(1, tb.tb_lineno - 5), tb.tb_lineno)]
            frame['post_context'] = [value.rstrip('\n') for n in range(tb.tb_lineno + 1, tb.tb_lineno + 6)
                                     if (value := linecache.getline(path, n))]
        frames.append(frame)
        tb = tb.tb_next
    return frames[-MAX_FRAMES:]


def _exceptions(exc):
    """Sentry wants the chain oldest cause first."""
    chain, seen = [], set()
    while exc is not None and id(exc) not in seen and len(chain) < 5:
        seen.add(id(exc))
        chain.append(exc)
        exc = exc.__cause__ or (None if exc.__suppress_context__ else exc.__context__)
    values = []
    for error in reversed(chain):
        detail = getattr(error, 'detail', None)
        value = {'type': type(error).__name__, 'module': type(error).__module__,
                 'value': scrub(detail if isinstance(detail, str) else error)}
        frames = _frames(error.__traceback__)
        if frames:
            value['stacktrace'] = {'frames': frames}
        values.append(value)
    return values


def capture(exc, *, method=None, route=None, status=None, user_id=None, level='error', handled=True):
    """Queue an exception for the current request. Never raises."""
    try:
        events = _events.get()
        if events is None or len(events) >= MAX_EVENTS_PER_REQUEST or getattr(exc, '_sentry_seen', False):
            return
        try:
            exc._sentry_seen = True
        except AttributeError:
            pass
        transaction = ' '.join(part for part in (method, route) if part) or 'worker'
        key = (type(exc).__name__, transaction, status)
        current = time.time()
        if current - _last_sent.get(key, 0) < REPEAT_SECONDS:
            return
        _last_sent[key] = current
        values = _exceptions(exc)
        values[-1]['mechanism'] = {'type': 'asgi', 'handled': handled}
        event = {'event_id': uuid.uuid4().hex, 'timestamp': datetime.now(timezone.utc).isoformat(),
                 'platform': 'python', 'level': level, 'logger': 'chia.api', 'transaction': transaction,
                 'exception': {'values': values}, 'sdk': {'name': 'chia.sentry_lite', 'version': '1.0', 'settings': {'infer_ip': 'never'}},
                 'contexts': {'runtime': {'name': 'cloudflare-python-worker'}},
                 'tags': {'handled': 'yes' if handled else 'no'}}
        if status:
            event['tags']['http.status_code'] = str(status)
        if method:
            event['request'] = {'method': method}
        if user_id:
            event['user'] = {'id': str(user_id)}
        events.append(event)
    except Exception:
        pass  # Monitoring must never break a request.


def envelopes(dsn, events, environment, release):
    """Return (url, auth header, [envelope body, ...]) for a DSN."""
    parts = urlsplit(dsn)
    url = f'{parts.scheme}://{parts.hostname}/api/{parts.path.strip("/")}/envelope/'
    auth = f'Sentry sentry_version=7, sentry_client=chia-sentry-lite/1.0, sentry_key={parts.username}'
    bodies = []
    for event in events:
        event = {**event, 'environment': environment}
        if release:
            event['release'] = release
        header = {'event_id': event['event_id'], 'sent_at': datetime.now(timezone.utc).isoformat()}
        bodies.append('\n'.join((json.dumps(header), json.dumps({'type': 'event'}), json.dumps(event))) + '\n')
    return url, auth, bodies


def send(env, ctx):
    """Send what this request collected, after the response. Never raises."""
    try:
        events = collected()
        dsn = env_value(env, 'SENTRY_DSN')
        if not events or not dsn:
            return
        url, auth, bodies = envelopes(dsn, events, env_value(env, 'CHIA_ENV') or 'development',
                                      env_value(env, 'SENTRY_RELEASE'))
        from js import Object, fetch
        from pyodide.ffi import to_js
        for body in bodies:
            # A plain JS promise: nothing has to call back into Python after the response.
            ctx.waitUntil(fetch(url, to_js({'method': 'POST', 'body': body, 'headers': {
                'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': auth}},
                dict_converter=Object.fromEntries)))
    except Exception as error:
        print('sentry send failed:', type(error).__name__)


def _scope_info(scope):
    route = getattr(scope.get('route'), 'path', None)
    # Without a matched route the raw path could carry an invite code.
    return {'method': scope.get('method'), 'route': route or '(unmatched)', 'user_id': scope.get('chia_user_id')}


def capture_http(scope, exc):
    """Report 5xx, and 409/422 that hide an internal error; skip ordinary 4xx."""
    hidden = exc.status_code in (409, 422) and exc.__cause__ is not None
    if exc.status_code >= 500 or hidden:
        capture(exc, status=exc.status_code, level='warning' if hidden else 'error', **_scope_info(scope))


def capture_scope(scope, exc, **options):
    capture(exc, **_scope_info(scope), **options)


class SentryMiddleware:
    """Outermost application middleware: report exceptions nothing handled."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send_message):
        try:
            await self.app(scope, receive, send_message)
        except Exception as exc:
            if scope.get('type') == 'http':
                capture_scope(scope, exc, status=500, handled=False)
            raise
