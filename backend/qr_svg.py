"""
Generador 100% offline de Códigos QR estándar ISO/IEC 18004 en formato SVG.
Soporta versiones 1 a 10 en Modo Byte (UTF-8) con Corrección de Errores Nivel M (15%).
"""

from html import escape as html_escape
from typing import List, Optional, Tuple

# Tablas de capacidad para Nivel de Corrección de Errores M:
# version: (total_data_codewords, ec_codewords_per_block, num_blocks_g1, data_per_block_g1, num_blocks_g2, data_per_block_g2)
VERSION_PARAMS_M = {
    1: (16, 10, 1, 16, 0, 0),
    2: (28, 16, 1, 28, 0, 0),
    3: (44, 26, 1, 44, 0, 0),
    4: (64, 18, 2, 32, 0, 0),
    5: (86, 24, 2, 43, 0, 0),
    6: (108, 16, 4, 27, 0, 0),
    7: (124, 18, 4, 31, 0, 0),
    8: (154, 22, 2, 38, 2, 39),
    9: (182, 22, 3, 36, 2, 37),
    10: (216, 26, 4, 43, 1, 44),
}

ALIGNMENT_CENTERS = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
}

# Tablas Campo de Galois GF(256) con polinomio primitivo 0x11D
GF_EXP = [0] * 512
GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    GF_EXP[_i] = _x
    GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    GF_EXP[_i] = GF_EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return GF_EXP[GF_LOG[a] + GF_LOG[b]]


def _rs_generator_poly(degree: int) -> List[int]:
    poly = [1]
    for i in range(degree):
        next_poly = [0] * (len(poly) + 1)
        root = GF_EXP[i]
        for j, coef in enumerate(poly):
            next_poly[j] ^= coef
            next_poly[j + 1] ^= _gf_mul(coef, root)
        poly = next_poly
    return poly


def _rs_encode(data: List[int], ec_len: int) -> List[int]:
    gen = _rs_generator_poly(ec_len)
    res = [0] * ec_len
    for byte in data:
        factor = byte ^ res[0]
        res = res[1:] + [0]
        if factor != 0:
            for j in range(ec_len):
                res[j] ^= _gf_mul(gen[j + 1], factor)
    return res


def _seleccionar_version(num_bytes: int) -> int:
    for ver, params in VERSION_PARAMS_M.items():
        total_data = params[0]
        # Modo byte (4 bits) + longitud (8 bits en v1..9, 16 bits en v10+)
        header_bits = 4 + (8 if ver <= 9 else 16)
        capacidad_bytes = (total_data * 8 - header_bits) // 8
        if num_bytes <= capacidad_bytes:
            return ver
    raise ValueError("El texto del código QR excede la longitud máxima permitida.")


def _codificar_codewords(data_bytes: bytes, ver: int) -> List[int]:
    total_data, ec_len, nb1, db1, nb2, db2 = VERSION_PARAMS_M[ver]
    bits: List[int] = []

    def append_bits(val: int, length: int):
        for i in range(length - 1, -1, -1):
            bits.append((val >> i) & 1)

    # Indicador modo Byte = 0100
    append_bits(0b0100, 4)
    append_bits(len(data_bytes), 8 if ver <= 9 else 16)
    for b in data_bytes:
        append_bits(b, 8)

    max_bits = total_data * 8
    terminador = min(4, max_bits - len(bits))
    append_bits(0, terminador)

    while len(bits) % 8 != 0:
        bits.append(0)

    codewords: List[int] = []
    for i in range(0, len(bits), 8):
        val = 0
        for bit in bits[i : i + 8]:
            val = (val << 1) | bit
        codewords.append(val)

    pad_bytes = [0xEC, 0x11]
    p_idx = 0
    while len(codewords) < total_data:
        codewords.append(pad_bytes[p_idx % 2])
        p_idx += 1

    # Dividir en bloques y calcular Reed-Solomon
    data_blocks: List[List[int]] = []
    ec_blocks: List[List[int]] = []
    offset = 0
    for _ in range(nb1):
        blk = codewords[offset : offset + db1]
        offset += db1
        data_blocks.append(blk)
        ec_blocks.append(_rs_encode(blk, ec_len))
    for _ in range(nb2):
        blk = codewords[offset : offset + db2]
        offset += db2
        data_blocks.append(blk)
        ec_blocks.append(_rs_encode(blk, ec_len))

    # Intercalar bloques
    interleaved: List[int] = []
    max_db = max(db1, db2)
    for i in range(max_db):
        for blk in data_blocks:
            if i < len(blk):
                interleaved.append(blk[i])
    for i in range(ec_len):
        for eblk in ec_blocks:
            interleaved.append(eblk[i])

    return interleaved


def _colocar_finder(matrix: List[List[Optional[bool]]], is_func: List[List[bool]], r: int, c: int, size: int):
    for dr in range(-1, 8):
        for dc in range(-1, 8):
            rr, cc = r + dr, c + dc
            if 0 <= rr < size and 0 <= cc < size:
                if 0 <= dr <= 6 and 0 <= dc <= 6:
                    oscuro = (
                        dr in (0, 6)
                        or dc in (0, 6)
                        or (2 <= dr <= 4 and 2 <= dc <= 4)
                    )
                else:
                    oscuro = False
                matrix[rr][cc] = oscuro
                is_func[rr][cc] = True


def _colocar_alignment(matrix: List[List[Optional[bool]]], is_func: List[List[bool]], cr: int, cc: int):
    for dr in range(-2, 3):
        for dc in range(-2, 3):
            oscuro = max(abs(dr), abs(dc)) in (0, 2)
            matrix[cr + dr][cc + dc] = oscuro
            is_func[cr + dr][cc + dc] = True


def _format_bits_level_m(mask: int) -> int:
    # Nivel M en formato QR = 00
    data = (0b00 << 3) | mask
    rem = data << 10
    for i in range(14, 9, -1):
        if rem & (1 << i):
            rem ^= 0x537 << (i - 10)
    return ((data << 10) | rem) ^ 0x5412


def _escribir_version_bits(matrix: List[List[Optional[bool]]], is_func: List[List[bool]], ver: int, size: int):
    if ver < 7:
        return
    rem = ver << 12
    for i in range(17, 11, -1):
        if rem & (1 << i):
            rem ^= 0x1F25 << (i - 12)
    bits = (ver << 12) | rem
    for i in range(18):
        bit = ((bits >> i) & 1) == 1
        a = size - 11 + (i % 3)
        b = i // 3
        matrix[a][b] = bit
        is_func[a][b] = True
        matrix[b][a] = bit
        is_func[b][a] = True


def _escribir_format_bits(matrix: List[List[bool]], is_func: List[List[bool]], size: int, mask: int):
    bits = _format_bits_level_m(mask)

    def get_bit(i: int) -> bool:
        return ((bits >> i) & 1) == 1

    # Arriba-izquierda
    for i in range(0, 6):
        matrix[8][i] = get_bit(14 - i)
    matrix[8][7] = get_bit(8)
    matrix[8][8] = get_bit(7)
    matrix[7][8] = get_bit(6)
    for i in range(9, 15):
        matrix[14 - i][8] = get_bit(14 - i)

    # Arriba-derecha y abajo-izquierda
    for i in range(0, 8):
        matrix[8][size - 1 - i] = get_bit(i)
    for i in range(8, 15):
        matrix[size - 15 + i][8] = get_bit(i)
    matrix[size - 8][8] = True
    is_func[size - 8][8] = True


def _aplicar_mascara(base: List[List[bool]], is_func: List[List[bool]], size: int, mask: int) -> List[List[bool]]:
    out = [row[:] for row in base]
    for r in range(size):
        for c in range(size):
            if is_func[r][c]:
                continue
            inv = False
            if mask == 0:
                inv = (r + c) % 2 == 0
            elif mask == 1:
                inv = r % 2 == 0
            elif mask == 2:
                inv = c % 3 == 0
            elif mask == 3:
                inv = (r + c) % 3 == 0
            elif mask == 4:
                inv = (r // 2 + c // 3) % 2 == 0
            elif mask == 5:
                inv = ((r * c) % 2 + (r * c) % 3) == 0
            elif mask == 6:
                inv = (((r * c) % 2 + (r * c) % 3) % 2) == 0
            elif mask == 7:
                inv = (((r + c) % 2 + (r * c) % 3) % 2) == 0
            if inv:
                out[r][c] = not out[r][c]
    _escribir_format_bits(out, is_func, size, mask)
    return out


def _penalizacion(m: List[List[bool]], size: int) -> int:
    score = 0
    # Regla 1: rachas >= 5 en filas y columnas
    for r in range(size):
        run = 1
        for c in range(1, size):
            if m[r][c] == m[r][c - 1]:
                run += 1
            else:
                if run >= 5:
                    score += 3 + (run - 5)
                run = 1
        if run >= 5:
            score += 3 + (run - 5)

    for c in range(size):
        run = 1
        for r in range(1, size):
            if m[r][c] == m[r - 1][c]:
                run += 1
            else:
                if run >= 5:
                    score += 3 + (run - 5)
                run = 1
        if run >= 5:
            score += 3 + (run - 5)

    # Regla 2: bloques 2x2 iguales
    for r in range(size - 1):
        for c in range(size - 1):
            v = m[r][c]
            if m[r][c + 1] == v and m[r + 1][c] == v and m[r + 1][c + 1] == v:
                score += 3

    return score


def generar_matriz_qr(texto: str) -> List[List[bool]]:
    data_bytes = (texto or "").encode("utf-8")
    ver = _seleccionar_version(len(data_bytes))
    size = ver * 4 + 17

    matrix: List[List[Optional[bool]]] = [[None] * size for _ in range(size)]
    is_func: List[List[bool]] = [[False] * size for _ in range(size)]

    # 1. Patrones Finder + separadores
    _colocar_finder(matrix, is_func, 0, 0, size)
    _colocar_finder(matrix, is_func, 0, size - 7, size)
    _colocar_finder(matrix, is_func, size - 7, 0, size)

    # 2. Patrones de Alineación
    centers = ALIGNMENT_CENTERS[ver]
    for r in centers:
        for c in centers:
            if (r == 6 and c == 6) or (r == 6 and c == size - 7) or (r == size - 7 and c == 6):
                continue
            _colocar_alignment(matrix, is_func, r, c)

    # 3. Patrones Timing
    for i in range(8, size - 8):
        if not is_func[6][i]:
            matrix[6][i] = (i % 2 == 0)
            is_func[6][i] = True
        if not is_func[i][6]:
            matrix[i][6] = (i % 2 == 0)
            is_func[i][6] = True

    # 4. Reservar zonas de información de formato + módulo oscuro
    for i in range(9):
        if i != 6:
            is_func[8][i] = True
            is_func[i][8] = True
            if matrix[8][i] is None:
                matrix[8][i] = False
            if matrix[i][8] is None:
                matrix[i][8] = False
    for i in range(8):
        is_func[8][size - 1 - i] = True
        if matrix[8][size - 1 - i] is None:
            matrix[8][size - 1 - i] = False
        is_func[size - 1 - i][8] = True
        if matrix[size - 1 - i][8] is None:
            matrix[size - 1 - i][8] = False
    matrix[size - 8][8] = True
    is_func[size - 8][8] = True
    _escribir_version_bits(matrix, is_func, ver, size)

    # 5. Codificar datos + corrección de errores y colocar en zigzag
    codewords = _codificar_codewords(data_bytes, ver)
    bit_stream: List[bool] = []
    for cw in codewords:
        for b in range(7, -1, -1):
            bit_stream.append(((cw >> b) & 1) == 1)

    bit_idx = 0
    upward = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for dc in (0, -1):
                cc = col + dc
                if not is_func[r][cc]:
                    val = bit_stream[bit_idx] if bit_idx < len(bit_stream) else False
                    matrix[r][cc] = val
                    bit_idx += 1
        upward = not upward
        col -= 2

    base_bool: List[List[bool]] = [[bool(cell) for cell in row] for row in matrix]

    # 6. Evaluar las 8 máscaras y elegir la de menor penalización
    mejor_matriz = None
    mejor_score = None
    for mask in range(8):
        cand = _aplicar_mascara(base_bool, is_func, size, mask)
        sc = _penalizacion(cand, size)
        if mejor_score is None or sc < mejor_score:
            mejor_score = sc
            mejor_matriz = cand

    return mejor_matriz  # type: ignore


def generar_svg_qr(texto: str, margin: int = 4, color_oscuro: str = "#111827", color_fondo: str = "#FFFFFF") -> str:
    """Devuelve un string SVG nítido y escalable del código QR."""
    matriz = generar_matriz_qr(texto)
    n = len(matriz)
    total = n + margin * 2

    paths = []
    for r, fila in enumerate(matriz):
        y = r + margin
        c = 0
        while c < n:
            if fila[c]:
                start = c
                while c < n and fila[c]:
                    c += 1
                w = c - start
                x = start + margin
                paths.append(f"M{x},{y}h{w}v1h-{w}z")
            else:
                c += 1

    path_d = "".join(paths)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" '
        f'shape-rendering="crispEdges" role="img" aria-label="{html_escape(texto, quote=True)}">'
        f'<rect width="{total}" height="{total}" fill="{html_escape(color_fondo, quote=True)}"/>'
        f'<path d="{path_d}" fill="{html_escape(color_oscuro, quote=True)}"/>'
        "</svg>"
    )
