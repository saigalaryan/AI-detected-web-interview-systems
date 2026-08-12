"""Phase 6: signed interview links.

Replaces the unsigned `?id=&name=&duration=&questions=` query-param link —
today a candidate can edit `?questions=8` down to `?questions=2` in the URL,
and nothing on the server ever checks. A JWT whose only claim is the
session id, verified against a server-held session row, closes that: the
token proves *which* session this is, and duration/max_questions always
come from the row the server controls, never from anything the client sent.
"""

import os
from datetime import datetime, timezone

import jwt
from fastapi import HTTPException

JWT_SECRET = os.getenv("JWT_SECRET", "")
JWT_ALGORITHM = "HS256"
INTERVIEW_LINK_TTL_HOURS = int(os.getenv("INTERVIEW_LINK_TTL_HOURS", "72"))


def mint_interview_token(session_id: str, expires_at: datetime) -> str:
    if not JWT_SECRET:
        raise RuntimeError("JWT_SECRET is not configured on the backend.")
    payload = {
        "sub": session_id,
        "iat": datetime.now(timezone.utc),
        "exp": expires_at,
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def verify_interview_token(token: str) -> str:
    """Returns the session id encoded in the token. Raises a 401 with a
    distinct message for an expired token versus a token that is invalid
    for any other reason (bad signature, malformed, wrong algorithm, no
    `sub` claim) — the prompt asks for these to be told apart, and the
    caller (POST /api/sessions/resolve) is expected to surface that
    difference to the candidate rather than a single generic error."""
    if not JWT_SECRET:
        raise HTTPException(status_code=503, detail="JWT_SECRET is not configured on the backend.")
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="This interview link has expired.")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="This interview link is invalid.")

    session_id = payload.get("sub")
    if not session_id or not isinstance(session_id, str):
        raise HTTPException(status_code=401, detail="This interview link is invalid.")
    return session_id
