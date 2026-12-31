"""Service keys: bearer tokens for a bot user, locked to one group. Only their hash is stored."""
from datetime import datetime, timedelta, timezone
import hashlib
import secrets

KEY_PREFIX = 'chia_sk_'
_DISPLAY_PREFIX_LENGTH = 12
_LAST_USED_INTERVAL = timedelta(hours=1)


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
        await db.batch([db.update('service_keys', {'last_used_at': used_at}, 'id=?', (row['id'],))])
        row['last_used_at'] = used_at.isoformat()
    return row
