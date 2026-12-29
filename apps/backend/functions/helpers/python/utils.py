"""Shared Lambda helpers, shipped as a Lambda Layer and imported as `utils`."""
import json
import os
import time
from functools import cache
from typing import Protocol

import boto3
import psycopg2
from botocore.client import BaseClient
from psycopg2.extensions import connection

db_host = os.environ.get('DB_HOST')
db_port = int(os.environ.get('DB_PORT', 5432))
db_name = os.environ.get('DB_NAME')
db_user = os.environ.get('DB_USER')
aws_region = os.environ.get('AWS_REGION')
# Default stays under Cognito's 5 s trigger limit; non-trigger functions may set more.
db_connect_timeout = int(os.environ.get('DB_CONNECT_TIMEOUT') or 3)
# Amazon's public RDS root CAs (https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem).
RDS_CA_BUNDLE = os.path.join(os.path.dirname(__file__), 'rds-global-bundle.pem')
# Lowercased libpq connect-failure text -> the category logged instead of the message,
# first match wins. The message is never logged: it can carry hosts and addresses.
CONNECT_FAILURE_KINDS = (
    ('timeout expired', 'timeout'),
    ('authentication', 'auth'),
    ('password', 'auth'),
    ('certificate', 'tls'),
    ('ssl', 'tls'),
    ('could not translate host name', 'dns'),
    ('connection refused', 'refused'),
)

# True until this container's first successful connection: separates cold-start
# connect times from warm ones in the db-connect log.
_cold = True


class LambdaContext(Protocol):
    """The part of the Lambda context object these functions use."""

    def get_remaining_time_in_millis(self) -> int:
        """Milliseconds left before Lambda (or the trigger's caller) gives up."""


@cache
def _rds_client() -> BaseClient:
    """boto3 RDS client, built once per Lambda container (client creation is slow)."""
    return boto3.client('rds', region_name=aws_region)


def get_auth_token() -> str:
    """Generates an RDS IAM auth token for DB_USER (signed locally, valid 15 min).

    Returns: `str`: the token, used as the Postgres password
    """
    return _rds_client().generate_db_auth_token(
        DBHostname=db_host,
        Port=db_port,
        DBUsername=db_user,
        Region=aws_region,
    )


def get_db_connection() -> connection:
    """Opens a TLS Postgres connection to the RDS instance using an IAM token.

    verify-full checks the server certificate and hostname, so the IAM token is never sent to an impostor.
    Logs {"event":"db-connect","token_ms","connect_ms","cold"} on success; numbers only.

    Returns: `connection`: open psycopg2 connection
    """
    global _cold
    started = time.perf_counter()
    token = get_auth_token()
    token_done = time.perf_counter()
    conn = psycopg2.connect(
        host=db_host,
        user=db_user,
        password=token,
        database=db_name,
        port=db_port,
        sslmode='verify-full',
        sslrootcert=RDS_CA_BUNDLE,
        connect_timeout=db_connect_timeout,
    )
    print(json.dumps({
        'event': 'db-connect',
        'token_ms': round((token_done - started) * 1000),
        'connect_ms': round((time.perf_counter() - token_done) * 1000),
        'cold': _cold,
    }))
    _cold = False
    return conn


def connect_failure_kind(error: psycopg2.OperationalError) -> str:
    """Classifies a failed connect so a broken setup (auth, tls, dns) isn't read as slowness.

    Input: `error` (psycopg2.OperationalError): from get_db_connection (no query has run, so it holds no row data)
    Returns: `str`: a CONNECT_FAILURE_KINDS category, else 'other'
    """
    message = str(error).lower()
    return next((kind for needle, kind in CONNECT_FAILURE_KINDS if needle in message), 'other')
