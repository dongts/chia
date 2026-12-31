"""Service keys: bearer tokens for a bot user, locked to one group. Only their hash is stored."""
from datetime import datetime, timedelta, timezone
import hashlib
import secrets

from fastapi import HTTPException

KEY_PREFIX = 'chia_sk_'
_DISPLAY_PREFIX_LENGTH = 12
_LAST_USED_INTERVAL = timedelta(hours=1)

G = '/api/v1/groups/{group_id}'
# (method, route template). Anything absent is refused, including routes added later.
ALLOWED = frozenset({
    ('GET', '/api/v1/users/me'), ('GET', '/api/v1/groups'), ('GET', '/api/v1/categories'),
    ('GET', G), ('GET', G + '/members'), ('GET', G + '/categories'),
    ('GET', G + '/expenses'), ('POST', G + '/expenses'),
    ('GET', G + '/expenses/{expense_id}'), ('PATCH', G + '/expenses/{expense_id}'), ('DELETE', G + '/expenses/{expense_id}'),
    ('GET', G + '/balances'), ('GET', G + '/settlements'), ('POST', G + '/settlements'), ('GET', G + '/settlements/suggested'),
    ('GET', G + '/funds'), ('POST', G + '/funds'),
    ('GET', G + '/funds/{fund_id}'), ('PATCH', G + '/funds/{fund_id}'), ('DELETE', G + '/funds/{fund_id}'),
    ('GET', G + '/funds/{fund_id}/transactions'), ('POST', G + '/funds/{fund_id}/transactions'),
    ('DELETE', G + '/funds/{fund_id}/transactions/{transaction_id}'),
    ('GET', G + '/reports/summary'), ('GET', G + '/reports/member/{member_id}'),
})


def hash_key(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def new_key() -> tuple[str, str, str]:
    """Return (key, key_hash, key_prefix). The key itself is never stored or logged."""
    key = KEY_PREFIX + secrets.token_urlsafe(32)
    return key, hash_key(key), key[:_DISPLAY_PREFIX_LENGTH]


async def resolve(db, token: str) -> dict | None:
    """Return the live key row for a token, noting its use at most once an hour."""
    row = await db.one('service_keys', 'key_hash=? AND revoked_at IS NULL', (hash_key(token),))
    if row is None:
        return None
    used_at = datetime.now(timezone.utc)
    previous = row['last_used_at']
    if previous is None or used_at - datetime.fromisoformat(previous) > _LAST_USED_INTERVAL:
        try:
            await db.batch([db.update('service_keys', {'last_used_at': used_at}, 'id=?', (row['id'],))])
            row['last_used_at'] = used_at.isoformat()
        except Exception as error:  # Informational only: never fail the request for it.
            from sentry_lite import capture  # Imported late: sentry_lite imports chia_api.common.
            capture(error, route='service_keys.last_used', level='warning')
    return row


def check_route(request, key: dict) -> None:
    """Refuse any route outside the allowlist, and any group other than the key's own."""
    template = getattr(request.scope.get('route'), 'path', None)
    allowed = (request.method, template) in ALLOWED
    if allowed and '{group_id}' in template:
        allowed = str(request.path_params['group_id']).lower() == str(key['group_id']).lower()
    if not allowed:
        raise HTTPException(403, 'This key is limited to one group')
