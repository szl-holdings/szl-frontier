"""Deterministic evidence receipts for frontier evaluations.

Receipts are intentionally boring cryptography: canonical JSON, SHA-256 content
addresses, and optional HMAC-SHA256 authentication supplied by the caller.  The
module never reads keys from disk or environment variables; secret ownership is
left to the execution boundary (GitHub Actions, A11oy, or an operator session).
"""

from __future__ import annotations

import hashlib
import hmac
import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from .domain import FrontierError

RECEIPT_SCHEMA = "szl.frontier.evidence-receipt.v1"


class ReceiptError(FrontierError):
    """Raised when a receipt is malformed or fails verification."""


def canonical_json(value: object) -> bytes:
    """Return one stable UTF-8 representation suitable for hashing/signing."""

    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def sha256_hex(value: bytes | str | object) -> str:
    """Hash text, bytes, or a JSON-serializable object with SHA-256."""

    if isinstance(value, bytes):
        payload = value
    elif isinstance(value, str):
        payload = value.encode("utf-8")
    else:
        payload = canonical_json(value)
    return hashlib.sha256(payload).hexdigest()


def _snapshot_payload(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Own the JSON value whose canonical bytes the receipt binds."""

    source = dict(payload)
    # Validate with the existing encoder before walking: cyclic containers,
    # unsupported objects and non-finite numbers must still fail closed.
    canonical_json(source)

    def copy_value(value: Any) -> Any:
        if isinstance(value, dict):
            # Preserve accepted Python key types and their canonical ordering.
            # A JSON round-trip would stringify numeric keys and change hashes.
            return {key: copy_value(item) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return [copy_value(item) for item in value]
        return value

    return copy_value(source)


@dataclass(frozen=True, slots=True)
class ReceiptSignature:
    algorithm: str
    key_id: str
    value: str

    def as_mapping(self) -> dict[str, str]:
        return {
            "algorithm": self.algorithm,
            "keyId": self.key_id,
            "value": self.value,
        }


def _receipt_id(
    *,
    schema: str,
    release_id: str,
    created_at: str,
    subject: str,
    payload_digest: str,
    previous_receipt_digest: str | None,
) -> str:
    return "fr_" + sha256_hex(
        {
            "schema": schema,
            "releaseId": release_id,
            "createdAt": created_at,
            "subject": subject,
            "payloadDigest": payload_digest,
            "previousReceiptDigest": previous_receipt_digest,
        }
    )[:24]


@dataclass(frozen=True, slots=True)
class EvidenceReceipt:
    """Content-addressed record of one frontier observation or assessment."""

    receipt_id: str
    release_id: str
    created_at: str
    subject: str
    payload_digest: str
    payload: Mapping[str, Any]
    previous_receipt_digest: str | None = None
    signature: ReceiptSignature | None = None
    schema: str = RECEIPT_SCHEMA

    def __post_init__(self) -> None:
        # Frozen fields alone do not isolate mutable nested caller values.
        object.__setattr__(self, "payload", _snapshot_payload(self.payload))

    def unsigned_mapping(self) -> dict[str, Any]:
        """Canonical fields covered by the optional signature."""

        return {
            "schema": self.schema,
            "receiptId": self.receipt_id,
            "releaseId": self.release_id,
            "createdAt": self.created_at,
            "subject": self.subject,
            "payloadDigest": self.payload_digest,
            "payload": _snapshot_payload(self.payload),
            "previousReceiptDigest": self.previous_receipt_digest,
        }

    def as_mapping(self) -> dict[str, Any]:
        value = self.unsigned_mapping()
        value["signature"] = self.signature.as_mapping() if self.signature else None
        value["receiptDigest"] = self.digest
        return value

    @property
    def digest(self) -> str:
        """Digest the receipt including signature, excluding derived digest field."""

        value = self.unsigned_mapping()
        value["signature"] = self.signature.as_mapping() if self.signature else None
        return sha256_hex(value)

    @property
    def sealed(self) -> bool:
        """Whether the receipt carries a cryptographic signature."""

        return self.signature is not None

    def verify(self, *, hmac_key: bytes | None = None) -> None:
        """Fail closed on identity, chain, payload, or signature drift."""

        if self.schema != RECEIPT_SCHEMA:
            raise ReceiptError(f"unsupported receipt schema: {self.schema}")
        if self.previous_receipt_digest is not None and (
            len(self.previous_receipt_digest) != 64
            or any(
                character not in "0123456789abcdef"
                for character in self.previous_receipt_digest
            )
        ):
            raise ReceiptError("previous receipt digest is not canonical SHA-256")
        expected_payload = sha256_hex(self.payload)
        if not hmac.compare_digest(expected_payload, self.payload_digest):
            raise ReceiptError("receipt payload digest mismatch")
        expected_id = _receipt_id(
            schema=self.schema,
            release_id=self.release_id,
            created_at=self.created_at,
            subject=self.subject,
            payload_digest=self.payload_digest,
            previous_receipt_digest=self.previous_receipt_digest,
        )
        if not hmac.compare_digest(expected_id, self.receipt_id):
            raise ReceiptError("receipt identity or chain fields were modified")
        if self.signature is None:
            return
        if self.signature.algorithm != "HMAC-SHA256":
            raise ReceiptError(
                f"unsupported signature algorithm: {self.signature.algorithm}"
            )
        if hmac_key is None:
            raise ReceiptError("receipt is signed but no verification key was supplied")
        expected = hmac.new(
            hmac_key,
            canonical_json(self.unsigned_mapping()),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(expected, self.signature.value):
            raise ReceiptError("receipt signature verification failed")

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> EvidenceReceipt:
        """Reconstruct a receipt and fail closed if the digest does not bind."""

        if not isinstance(value, Mapping):
            raise ReceiptError("receipt mapping is required")
        raw_sig = value.get("signature")
        signature = None
        if raw_sig is not None:
            if not isinstance(raw_sig, Mapping):
                raise ReceiptError("receipt signature must be an object")
            signature = ReceiptSignature(
                algorithm=str(raw_sig["algorithm"]),
                key_id=str(raw_sig["keyId"]),
                value=str(raw_sig["value"]),
            )
        receipt = cls(
            receipt_id=str(value["receiptId"]),
            release_id=str(value["releaseId"]),
            created_at=str(value["createdAt"]),
            subject=str(value["subject"]),
            payload_digest=str(value["payloadDigest"]),
            payload=dict(value["payload"]),
            previous_receipt_digest=value.get("previousReceiptDigest"),
            signature=signature,
            schema=str(value.get("schema", RECEIPT_SCHEMA)),
        )
        declared = value.get("receiptDigest")
        if declared is not None and not hmac.compare_digest(str(declared), receipt.digest):
            raise ReceiptError("receiptDigest does not match reconstructed digest")
        return receipt


class ReceiptFactory:
    """Construct hash-linked receipts without owning signing secrets."""

    def __init__(
        self,
        *,
        hmac_key: bytes | None = None,
        key_id: str = "runtime",
    ) -> None:
        if hmac_key is not None and not hmac_key:
            raise ValueError("hmac_key must not be empty")
        self._hmac_key = hmac_key
        self._key_id = key_id

    def create(
        self,
        *,
        release_id: str,
        subject: str,
        payload: Mapping[str, Any],
        previous_receipt_digest: str | None = None,
        created_at: datetime | None = None,
    ) -> EvidenceReceipt:
        if not release_id or not subject:
            raise ReceiptError("release_id and subject are required")
        timestamp = (created_at or datetime.now(UTC)).astimezone(UTC)
        timestamp_text = timestamp.isoformat().replace("+00:00", "Z")
        normalized_payload = _snapshot_payload(payload)
        payload_digest = sha256_hex(normalized_payload)

        # Every identity and chain field participates in the content address.
        receipt_id = _receipt_id(
            schema=RECEIPT_SCHEMA,
            release_id=release_id,
            created_at=timestamp_text,
            subject=subject,
            payload_digest=payload_digest,
            previous_receipt_digest=previous_receipt_digest,
        )
        unsigned = EvidenceReceipt(
            receipt_id=receipt_id,
            release_id=release_id,
            created_at=timestamp_text,
            subject=subject,
            payload_digest=payload_digest,
            payload=normalized_payload,
            previous_receipt_digest=previous_receipt_digest,
        )
        if self._hmac_key is None:
            return unsigned
        signature = ReceiptSignature(
            algorithm="HMAC-SHA256",
            key_id=self._key_id,
            value=hmac.new(
                self._hmac_key,
                canonical_json(unsigned.unsigned_mapping()),
                hashlib.sha256,
            ).hexdigest(),
        )
        return EvidenceReceipt(
            receipt_id=unsigned.receipt_id,
            release_id=unsigned.release_id,
            created_at=unsigned.created_at,
            subject=unsigned.subject,
            payload_digest=unsigned.payload_digest,
            payload=unsigned.payload,
            previous_receipt_digest=unsigned.previous_receipt_digest,
            signature=signature,
        )
