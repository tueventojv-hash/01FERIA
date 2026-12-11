from decimal import Decimal, InvalidOperation
import hashlib
import hmac
import secrets
import re
from typing import Optional


PBKDF2_ITERATIONS = 200_000


def hash_password(password: str) -> str:
    """Genera un hash seguro PBKDF2-HMAC-SHA256 con sal aleatoria."""
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        bytes.fromhex(salt),
        PBKDF2_ITERATIONS,
    )
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verifica una contraseña en tiempo constante."""
    try:
        algo, iter_str, salt, expected_hex = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iterations = int(iter_str)
        dk = hashlib.pbkdf2_hmac(
            "sha256",
            password.encode("utf-8"),
            bytes.fromhex(salt),
            iterations,
        )
        return hmac.compare_digest(dk.hex(), expected_hex)
    except Exception:
        return False


def generate_token(nbytes: int = 24) -> str:
    return secrets.token_urlsafe(nbytes)


def normalizar_cedula(valor: Optional[str]) -> str:
    """
    Normaliza cualquier documento/cédula:
    - Convierte notación científica de Excel ('1.02030405E9' -> '1020304050')
    - Convierte floats de Excel como '10203045.0' -> '10203045'
    - Elimina espacios, puntos, comas, guiones y símbolos invisibles.
    - Convierte letras (si es pasaporte/cédula alfanumérica) a MAYÚSCULAS.
    """
    if valor is None:
        return ""
    texto = str(valor).strip()
    if re.fullmatch(r"[+-]?\d+(?:\.\d+)?[eE][+-]?\d+", texto):
        try:
            d = Decimal(texto)
            if d == d.to_integral_value() and d >= 0:
                texto = format(d.quantize(Decimal(1)), "f")
        except (InvalidOperation, ValueError):
            pass
    elif re.fullmatch(r"\d+\.0+", texto):
        texto = texto.split(".", 1)[0]
    limpio = re.sub(r"[\s\.\,\-\_\'\"]+", "", texto).upper()
    limpio = re.sub(r"[^A-Z0-9]", "", limpio)
    return limpio
