<?php
/**
 * FLOWIM Scan - chiffrement (libsodium : XChaCha20-Poly1305)
 */
declare(strict_types=1);

if (!defined('FLOWIM_SCAN')) { http_response_code(403); exit; }

const ENC_MAGIC = "FSCAN1\0\0";   // 8 octets d'en-tête fichier
const ENC_CHUNK = 65536;

function enc_key_raw(): string
{
    static $k = null;
    if ($k === null) {
        $b = base64_decode((string)cfg('enc_key'), true);
        $k = ($b !== false && strlen($b) === 32) ? $b : '';
    }
    return $k;
}

function enc_key_valid(): bool
{
    return function_exists('sodium_crypto_secretstream_xchacha20poly1305_init_push') && enc_key_raw() !== '';
}

/** Chiffre une chaîne (petits fichiers : index, jetons). */
function seal_string(string $plain): string
{
    $nonce = random_bytes(SODIUM_CRYPTO_AEAD_XCHACHA20POLY1305_IETF_NPUBBYTES);
    return ENC_MAGIC . $nonce . sodium_crypto_aead_xchacha20poly1305_ietf_encrypt($plain, ENC_MAGIC, $nonce, enc_key_raw());
}

function open_string(string $blob): ?string
{
    $nl = SODIUM_CRYPTO_AEAD_XCHACHA20POLY1305_IETF_NPUBBYTES;
    if (strlen($blob) < 8 + $nl + 16 || substr($blob, 0, 8) !== ENC_MAGIC) return null;
    $nonce = substr($blob, 8, $nl);
    $p = sodium_crypto_aead_xchacha20poly1305_ietf_decrypt(substr($blob, 8 + $nl), ENC_MAGIC, $nonce, enc_key_raw());
    return $p === false ? null : $p;
}

/** Chiffre un fichier en flux (mémoire constante). */
function seal_file(string $src, string $dst): bool
{
    $in = fopen($src, 'rb');
    if (!$in) return false;
    $tmp = $dst . '.part';
    $out = fopen($tmp, 'wb');
    if (!$out) { fclose($in); return false; }
    @chmod($tmp, 0600);
    [$state, $header] = sodium_crypto_secretstream_xchacha20poly1305_init_push(enc_key_raw());
    fwrite($out, ENC_MAGIC . $header);
    $size = filesize($src);
    $read = 0;
    do {
        $chunk = fread($in, ENC_CHUNK);
        if ($chunk === false) $chunk = '';
        $read += strlen($chunk);
        $tag = ($read >= $size || feof($in)) ? SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_TAG_FINAL : SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_TAG_MESSAGE;
        fwrite($out, sodium_crypto_secretstream_xchacha20poly1305_push($state, $chunk, '', $tag));
    } while ($tag !== SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_TAG_FINAL);
    fclose($in);
    fclose($out);
    return rename($tmp, $dst);
}

/**
 * Déchiffre un fichier vers un flux ouvert (php://output ou fichier temporaire).
 * Retourne false si le fichier est altéré ou la clé incorrecte.
 */
function open_file_to(string $src, $out): bool
{
    $in = fopen($src, 'rb');
    if (!$in) return false;
    $magic = fread($in, 8);
    $header = fread($in, SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_HEADERBYTES);
    if ($magic !== ENC_MAGIC || strlen((string)$header) !== SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_HEADERBYTES) { fclose($in); return false; }
    $state = sodium_crypto_secretstream_xchacha20poly1305_init_pull($header, enc_key_raw());
    $clen = ENC_CHUNK + SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_ABYTES;
    $ok = false;
    while (!feof($in)) {
        $c = fread($in, $clen);
        if ($c === '' || $c === false) break;
        $r = sodium_crypto_secretstream_xchacha20poly1305_pull($state, $c);
        if ($r === false) { fclose($in); return false; }
        [$plain, $tag] = $r;
        fwrite($out, $plain);
        if ($tag === SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_TAG_FINAL) { $ok = true; break; }
    }
    fclose($in);
    return $ok;
}

/** Déchiffre un document dans un fichier temporaire privé. Le caller doit unlink(). */
function open_file_to_temp(string $src): ?string
{
    $tmp = data_dir('tmp') . '/' . bin2hex(random_bytes(12)) . '.pdf';
    $fh = fopen($tmp, 'wb');
    if (!$fh) return null;
    @chmod($tmp, 0600);
    $ok = open_file_to($src, $fh);
    fclose($fh);
    if (!$ok) { @unlink($tmp); return null; }
    return $tmp;
}
